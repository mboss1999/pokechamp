'use strict';
// Draft practice problem library: team preview problems for one team, precomputed by the strong AI on a cloud
// machine so practice against them is instant (the app's "Precompute problems" button, web/draft-library.js).
//
// - A problem is one opponent six (a real team top players brought on the ladder, web/data/ladder-teams.json; once
//   those run out, a meta-sampled six) analysed like a Strong analysis with every one of my options graded
//   (sim/draft.js analyseProblem), so any pick gets a strong-AI verdict.
// - Problems are built in batches on one EC2 Spot machine (aws/launch.sh running sim/draft-batch.js), the cheapest
//   place to run rollout battles (~8x cheaper than Lambda per vCPU-hour). Finished problems stream back through S3
//   and join the library one by one; a reclaimed machine loses only the problems in progress, which are retried.
// - The library is kept on disk (web/data/draft-library.json), keyed by the team's sets and the simulation results
//   they were analysed against: new results start a fresh library.
// - Cheapest machine: Spot prices differ by type and availability zone (up to 2x in us-east-1), so every batch goes to
//   the (type, zone) with the lowest current price per core, the next ones if it has no capacity.
// - Cost estimate: that Spot price times the expected machine time (boot plus CORE_SECONDS per problem over its
//   cores), corrected by the machine time real batches took.
//
// Env: DRAFT_LIB_DAILY (cloud machines per day, default 20), DRAFT_LIB_INSTANCE_TYPES (candidates, default
// "c7g.16xlarge c8g.16xlarge m8g.16xlarge c7g.8xlarge c8g.8xlarge").

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {execFile} = require('child_process');
const {mulberry32, hash} = require('./util');

const ROOT = path.join(__dirname, '..');
const VERSION = 1; // bump when analyseProblem changes what a problem holds, to start fresh libraries
const MAX_PER_BATCH = 100;
const MAX_BOXES = 3;
const MAX_TRIES = 3; // launches per batch (a reclaimed Spot machine's unfinished problems go to a new one)
const POLL_MS = 10000;
const TYPES = (process.env.DRAFT_LIB_INSTANCE_TYPES || 'c7g.16xlarge c8g.16xlarge m8g.16xlarge c7g.8xlarge c8g.8xlarge').split(/\s+/).filter(Boolean);
const coresOf = type => ({'16xlarge': 64, '12xlarge': 48, '8xlarge': 32, '4xlarge': 16}[type.split('.')[1]] || 64);
// core time per problem before any batch has been measured: ~1.8 core-hours (strong analysis plus grading all
// 60 options, ~9k rollout battles), at ~85% use of the cores
const CORE_SECONDS = 6500, USE = 0.85;
const BOOT_SECONDS = 240; // launch to first battle: boot, Node, npm install
const FALLBACK_PRICE = 0.75; // $/hour if the Spot price can't be read

function sh(cmd, args, opts = {}) {
	return new Promise((resolve, reject) => execFile(cmd, args, {maxBuffer: 64 << 20, ...opts}, (err, stdout, stderr) =>
		err ? reject(Object.assign(err, {stderr})) : resolve(stdout)));
}

function canonical(x) {
	if (Array.isArray(x)) return `[${x.map(canonical).join(',')}]`;
	if (x && typeof x === 'object') return `{${Object.keys(x).sort().map(k => JSON.stringify(k) + ':' + canonical(x[k])).join(',')}}`;
	return JSON.stringify(x === undefined ? null : x);
}

class DraftLibrary {
	constructor({resultsPath, file, ladderPath}) {
		Object.assign(this, {resultsPath, file, ladderPath});
		this.data = this.load();
		this.cloud = null; // {bucket, region} once AWS answers
		this.ready = this.initCloud();
		this.price = null; // {type, dollars, at}
		this.polls = new Set();
		// batches that were running when the server stopped: pick them up again
		this.ready.then(() => {
			for (const t of Object.values(this.data.teams)) {
				const b = t.build;
				if (b && (b.status === 'running' || b.status === 'starting')) {
					if (b.runId) this.poll(t.key);
					else Object.assign(b, {status: 'failed', message: 'The app restarted before the machine started'});
				}
			}
			this.save();
		});
	}

	load() {
		try {
			const d = JSON.parse(fs.readFileSync(this.file, 'utf8'));
			if (d.version === VERSION) return {teams: {}, launches: {}, measured: {problems: 0, machineSeconds: 0}, ...d};
		} catch {}
		return {version: VERSION, teams: {}, launches: {}, measured: {problems: 0, machineSeconds: 0}};
	}

	save() {
		fs.mkdirSync(path.dirname(this.file), {recursive: true});
		fs.writeFileSync(this.file + '.tmp', JSON.stringify(this.data));
		fs.renameSync(this.file + '.tmp', this.file);
	}

	results() {
		const st = fs.statSync(this.resultsPath);
		if (!this._results || this._results.mtime !== st.mtimeMs) {
			this._results = {mtime: st.mtimeMs, data: JSON.parse(fs.readFileSync(this.resultsPath, 'utf8'))};
		}
		return this._results.data;
	}

	/** The library key of a team: its sets and the simulation results its problems are analysed against. */
	key(mine) {
		const sets = mine.map(s => ({species: s.species, item: s.item || '', ability: s.ability || '', nature: s.nature || '',
			moves: (s.moves || []).slice(), evs: s.evs || null, ivs: s.ivs || null, level: s.level || 50}));
		return crypto.createHash('sha1').update(`${VERSION}|${this.results().meta.generatedAt}|${canonical(sets)}`).digest('hex').slice(0, 16);
	}

	team(mine, create = false) {
		const key = this.key(mine);
		let t = this.data.teams[key];
		if (!t && create) {
			t = this.data.teams[key] = {key, mine, species: mine.map(s => s.species), createdAt: new Date().toISOString(),
				problems: [], build: null, history: []};
		}
		return t || null;
	}

	/** What the app shows for a team: its problems, the batch being built, and what more would cost. */
	async status(mine) {
		const t = this.team(mine);
		const key = this.key(mine);
		return {
			key,
			cloud: !!this.cloud,
			problems: t ? t.problems : [],
			build: t && t.build ? this.publicBuild(t.build) : null,
			history: t ? t.history.slice(-10) : [],
			estimates: this.cloud ? await this.estimates([10, 25, 50]) : null,
			launchesLeft: this.cloud ? Math.max(0, this.dailyCap() - this.launchesToday()) : 0,
		};
	}

	publicBuild(b) {
		const {problems, ...pub} = b;
		return {...pub, requested: problems.length, done: problems.filter(p => p.done).length,
			failed: problems.filter(p => p.failed).length};
	}

	// ---------- opponents

	/** The next `n` opponents this team hasn't met: real ladder teams in a fixed shuffled order, then meta samples. */
	opponents(t, n) {
		const results = this.results();
		const known = new Map(results.entries.map(e => [e.species.toLowerCase().replace(/[^a-z0-9]/g, ''), e.species]));
		const norm = sp => known.get(String(sp).toLowerCase().replace(/[^a-z0-9]/g, ''));
		const used = new Set([...t.problems.map(p => p.theirs.join('|')), ...(t.build && t.build.status !== 'done' ? t.build.problems.map(p => p.theirs.join('|')) : [])]);
		const out = [];
		let ladder = [];
		try { ladder = JSON.parse(fs.readFileSync(this.ladderPath, 'utf8')).teams || []; } catch {}
		const rng = mulberry32(hash(`draft-library|${t.key}`));
		const order = ladder.map((x, i) => ({i, r: rng()})).sort((a, b) => a.r - b.r).map(x => ladder[x.i]);
		for (const lt of order) {
			if (out.length >= n) break;
			const theirs = lt.species.map(norm);
			if (theirs.some(x => !x) || theirs.length < 3) continue;
			const k = theirs.join('|');
			if (used.has(k)) continue;
			used.add(k);
			out.push({theirs, rating: lt.rating || null, source: 'ladder'});
		}
		// meta samples, stronger Pokémon more often (as the ladder simulations draw them)
		const entries = results.entries.filter((e, i, a) => a.findIndex(x => x.species === e.species) === i);
		const w = entries.map(e => Math.exp((e.rating - 1500) / 120));
		const total = w.reduce((a, b) => a + b, 0);
		const mrng = mulberry32(hash(`draft-library-meta|${t.key}|${t.problems.length}`));
		for (let tries = 0; out.length < n && tries < 100 * n; tries++) {
			const six = new Set();
			while (six.size < 6) {
				let r = mrng() * total, i = 0;
				while ((r -= w[i]) > 0 && i < entries.length - 1) i++;
				six.add(entries[i].species);
			}
			const theirs = [...six], k = theirs.join('|');
			if (used.has(k)) continue;
			used.add(k);
			out.push({theirs, rating: null, source: 'meta'});
		}
		return out;
	}

	// ---------- cost

	/** Spot offers (type, zone, $/hour), cheapest per core first; refreshed every 15 minutes. */
	async offers() {
		if (this.price && Date.now() - this.price.at < 15 * 60 * 1000) return this.price.offers;
		let offers = [];
		try {
			const out = await sh('aws', ['ec2', 'describe-spot-price-history', '--region', this.cloud.region, '--instance-types', ...TYPES,
				'--product-descriptions', 'Linux/UNIX', '--start-time', new Date().toISOString(),
				'--query', 'SpotPriceHistory[].[InstanceType,AvailabilityZone,SpotPrice]', '--output', 'json'], {timeout: 15000});
			offers = JSON.parse(out).map(([type, az, p]) => ({type, az, hourly: Number(p), cores: coresOf(type), source: 'spot'}))
				.filter(o => o.hourly > 0);
		} catch {}
		if (!offers.length) offers = [{type: TYPES[0], az: null, hourly: FALLBACK_PRICE, cores: coresOf(TYPES[0]), source: 'fallback'}];
		offers.sort((a, b) => a.hourly / a.cores - b.hourly / b.cores);
		this.price = {at: Date.now(), offers};
		return offers;
	}

	/** Machine seconds per problem on 64 cores: from finished batches once there are enough, else the prior. */
	secondsPerProblem() {
		const m = this.data.measured;
		const prior = CORE_SECONDS / (64 * USE);
		if (m.problems >= 10) return m.machineSeconds / m.problems;
		// blend: the prior counts as 10 problems
		return (m.machineSeconds + prior * 10) / (m.problems + 10);
	}

	/** Launch to first battle: the average of real launches once there are a few, else the prior. */
	bootSeconds() {
		const m = this.data.measured;
		return m.boots >= 3 ? m.bootSeconds / m.boots : BOOT_SECONDS;
	}

	async estimate(n) {
		const o = (await this.offers())[0];
		const seconds = this.bootSeconds() + n * this.secondsPerProblem() * 64 / o.cores;
		const dollars = o.hourly * seconds / 3600;
		return {count: n, dollars: Math.round(dollars * 100) / 100, perProblem: Math.round(dollars / n * 1000) / 1000,
			minutes: Math.ceil(seconds / 60), hourly: o.hourly, type: o.type, az: o.az, priceSource: o.source,
			measured: this.data.measured.problems};
	}

	async estimates(ns) {
		return Promise.all(ns.map(n => this.estimate(n)));
	}

	// ---------- the cloud

	async initCloud() {
		try {
			const account = (await sh('aws', ['sts', 'get-caller-identity', '--query', 'Account', '--output', 'text'], {timeout: 15000})).trim();
			const region = process.env.AWS_REGION || (await sh('aws', ['configure', 'get', 'region']).catch(() => '')).trim() || 'us-east-1';
			this.cloud = {bucket: `champions-sim-${account}`, region};
		} catch {
			console.log('AWS is not set up, so draft problems cannot be precomputed.');
		}
	}

	dailyCap() { return Number(process.env.DRAFT_LIB_DAILY) || 20; }
	launchesToday() { return this.data.launches[new Date().toISOString().slice(0, 10)] || 0; }
	boxesRunning() { return Object.values(this.data.teams).filter(t => t.build && (t.build.status === 'running' || t.build.status === 'starting')).length; }

	/** Start precomputing `n` more problems for a team. Returns the status, or throws a message for the player. */
	async build(mine, n) {
		await this.ready;
		if (!this.cloud) throw new Error('AWS is not set up on this server, so problems cannot be precomputed.');
		n = Math.max(1, Math.min(MAX_PER_BATCH, Math.floor(Number(n) || 0)));
		const t = this.team(mine, true);
		if (t.build && (t.build.status === 'running' || t.build.status === 'starting')) throw new Error('This team already has a batch being precomputed.');
		if (this.launchesToday() >= this.dailyCap()) throw new Error(`Daily limit of ${this.dailyCap()} cloud machines reached; try again tomorrow.`);
		if (this.boxesRunning() >= MAX_BOXES) throw new Error(`${MAX_BOXES} batches are already running; try again when one finishes.`);
		const opps = this.opponents(t, n);
		const est = await this.estimate(opps.length);
		const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
		t.build = {id, status: 'starting', message: 'Starting a cloud machine…', createdAt: new Date().toISOString(), estimate: est,
			problems: opps.map((o, i) => ({id: `${id}-${i}`, ...o})), runs: [], tries: 0, spent: 0};
		this.save();
		this.launch(t.key).catch(e => console.error('draft library launch:', e));
		return this.status(mine);
	}

	async launch(key) {
		const t = this.data.teams[key], b = t.build;
		const todo = b.problems.filter(p => !p.done);
		const inFile = `out/draft-lib-${b.id}-${b.tries}.json`;
		fs.mkdirSync(path.join(ROOT, 'out'), {recursive: true});
		fs.writeFileSync(path.join(ROOT, inFile), JSON.stringify({mine: t.mine, problems: todo.map(p => ({id: p.id, theirs: p.theirs}))}));
		b.tries++;
		let runId = null, offer = null, lastErr = '';
		try {
			for (const o of (await this.offers()).slice(0, 6)) {
				const hours = Math.max(2, Math.ceil(2 * (this.bootSeconds() + todo.length * this.secondsPerProblem() * 64 / o.cores) / 3600));
				const day = new Date().toISOString().slice(0, 10);
				this.data.launches = {[day]: this.launchesToday() + 1}; // only today's count matters
				this.save();
				try {
					const out = await sh('bash', [path.join(ROOT, 'aws', 'launch.sh')], {
						cwd: ROOT, timeout: 5 * 60 * 1000,
						env: {...process.env, AWS_REGION: this.cloud.region, KEEP_LAST_RUN: '1', MAX_HOURS: String(hours),
							EXTRA_FILES: inFile, INSTANCE_TYPE: o.type, AZ: o.az || '', COMMAND: `node sim/draft-batch.js ${inFile} out/draft-batch.json`},
					});
					runId = (out.match(/^Run (\S+):/m) || [])[1];
					if (!runId) throw new Error('launch.sh did not report a run id');
					offer = o;
					break;
				} catch (e) {
					lastErr = (e.stderr || e.message || '').toString().trim().split('\n').slice(-3).join(' | ');
					if (!/InsufficientInstanceCapacity|MaxSpotInstanceCountExceeded|capacity/i.test(lastErr)) break;
				}
			}
		} finally {
			fs.rmSync(path.join(ROOT, inFile), {force: true});
		}
		if (!runId) {
			console.error('draft library: launch failed:', lastErr);
			Object.assign(b, {status: 'failed', message: `Could not start a cloud machine (${lastErr.slice(0, 200)})`});
			this.archive(t);
			return;
		}
		console.log(`Draft problems run ${runId} (${offer.type} in ${offer.az || 'any zone'} at ${offer.hourly}/h): ${todo.length} problem(s) for ${t.species.join(', ')}`);
		b.runs.push({runId, type: offer.type, az: offer.az, cores: offer.cores, launchedAt: Date.now(), hourly: offer.hourly, problems: todo.length, doneBefore: b.problems.length - todo.length});
		Object.assign(b, {status: 'running', runId, message: 'Cloud machine starting (about 4 minutes)…'});
		this.save();
		this.poll(key);
	}

	async poll(key) {
		if (this.polls.has(key)) return;
		this.polls.add(key);
		try {
			for (;;) {
				const t = this.data.teams[key], b = t && t.build;
				if (!b || b.status !== 'running') return;
				const run = b.runs[b.runs.length - 1];
				const base = `s3://${this.cloud.bucket}/runs/${b.runId}`;
				const read = k => sh('aws', ['s3', 'cp', '--quiet', `${base}/${k}`, '-', '--region', this.cloud.region], {timeout: 30000}).catch(() => null);
				const [status, out] = await Promise.all([read('status'), read('out/draft-batch.json')]);
				let state = null;
				try { state = out && JSON.parse(out); } catch {}
				const st = (status || '').trim();
				let added = 0;
				if (state) {
					for (const p of b.problems) {
						const d = state.done[p.id];
						if (d && !p.done) {
							p.done = true;
							t.problems.push({id: p.id, theirs: p.theirs, rating: p.rating, source: p.source, result: d.result,
								battles: d.battles, strongBattles: d.strongBattles, at: new Date().toISOString()});
							added++;
						}
						if (state.failed[p.id] && !p.done) p.error = state.failed[p.id];
					}
					if (!run.firstBattleAt && state.started) run.firstBattleAt = Date.parse(state.started);
					if (state.finished) run.finishedAt = Date.parse(state.finished);
				}
				const done = b.problems.filter(p => p.done).length;
				const inProgress = state ? Object.keys(state.progress || {}).length : 0;
				b.message = st === 'running' || state ? `${done} of ${b.problems.length} problems ready${inProgress ? `, ${inProgress} in progress` : ''}` : b.message;
				run.lastSeen = Date.now();
				if (added) this.save();
				const over = Date.now() - run.launchedAt > (2 * (this.bootSeconds() + run.problems * this.secondsPerProblem() * 64 / (run.cores || 64)) + 3600) * 1000;
				// all problems in and the batch's last upload seen (its finish time is what calibrates the estimate)
				const complete = done === b.problems.length && !!(state && state.finished);
				if (st === 'done' || st === 'failed' || over || complete) {
					this.endRun(t, run, st || 'timed out');
					const left = b.problems.filter(p => !p.done && !p.error);
					if (left.length && b.tries < MAX_TRIES && st !== 'done' && !(state && state.finished)) {
						b.message = `Machine ended early (${st || 'timed out'}); ${done} ready, continuing on another machine…`;
						this.save();
						this.polls.delete(key);
						await this.launch(key);
						return;
					}
					const failed = b.problems.length - done;
					Object.assign(b, {status: done ? 'done' : 'failed', finishedAt: new Date().toISOString(),
						message: `${done} of ${b.problems.length} problems ready${failed ? ` (${failed} failed)` : ''}`});
					this.archive(t);
					return;
				}
				await new Promise(r => setTimeout(r, POLL_MS));
			}
		} catch (e) {
			console.error('draft library poll:', e);
		} finally {
			this.polls.delete(key);
		}
	}

	/** Book a finished machine's time: what it cost, and how long problems took (the estimate learns from it). */
	endRun(t, run, how) {
		const b = t.build;
		run.endedAt = Date.now();
		run.how = how;
		// billed from launch until the machine shuts down (a minute after the last upload, at most)
		const seconds = Math.max(60, (run.endedAt - run.launchedAt) / 1000 + 60);
		run.dollars = Math.round(run.hourly * seconds / 3600 * 1000) / 1000;
		b.spent = Math.round(b.runs.reduce((s, r) => s + (r.dollars || 0), 0) * 1000) / 1000;
		const solved = b.problems.filter(p => p.done).length - (run.doneBefore || 0);
		const m = this.data.measured;
		if (run.firstBattleAt && run.finishedAt && solved > 0) {
			m.problems += solved;
			m.machineSeconds += (run.finishedAt - run.firstBattleAt) / 1000 * (run.cores || 64) / 64; // as 64-core seconds
		}
		if (run.firstBattleAt) {
			m.boots = (m.boots || 0) + 1;
			m.bootSeconds = (m.bootSeconds || 0) + (run.firstBattleAt - run.launchedAt) / 1000;
		}
		this.save();
	}

	archive(t) {
		const b = t.build;
		t.history.push({id: b.id, createdAt: b.createdAt, finishedAt: b.finishedAt || new Date().toISOString(), status: b.status,
			requested: b.problems.length, done: b.problems.filter(p => p.done).length, estimate: b.estimate.dollars, spent: b.spent,
			message: b.message});
		this.save();
	}
}

module.exports = {DraftLibrary};
