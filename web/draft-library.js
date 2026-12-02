// Draft practice problem library: for the team chosen in Draft practice, the problems the strong AI precomputed on a
// cloud machine (sim/draft-library.js through web/serve.cjs), a button to precompute more with its cost estimate,
// and the next problem to practise (unseen ones first; once all are seen they come round again).
import {$, esc} from './ui.js';

const SEEN_KEY = 'champions-draft-library-seen-v1';
let body = null, sig = null; // the team's request body ({mine} or {minePaste}) and its signature
let state = null; // the server's answer for that team
let error = '';
let timer = null, onUpdate = () => {};
let fetching = null;

const dollars = x => '$' + x.toFixed(x < 0.1 ? 3 : 2);
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

function loadSeen() {
	try { return new Set(JSON.parse(localStorage.getItem(SEEN_KEY) || '[]')); } catch { return new Set(); }
}
function saveSeen(seen) {
	try { localStorage.setItem(SEEN_KEY, JSON.stringify([...seen].slice(-5000))); } catch {}
}
const seenKey = p => `${state.key}|${p.id}`;

export function initLibrary(opts) {
	onUpdate = opts.onUpdate || onUpdate;
	$('#dt-library').addEventListener('click', ev => {
		if (ev.target.closest('#dt-lib-build')) build();
	});
	$('#dt-library').addEventListener('change', ev => {
		if (ev.target.closest('#dt-lib-count')) render();
	});
}

/** The team Draft practice is set to (its request body), or null when there is none (an empty paste box). */
export function setLibraryTeam(b) {
	const s = b ? JSON.stringify(b) : null;
	if (s === sig) return;
	sig = s;
	body = b;
	state = null;
	error = '';
	clearTimeout(timer);
	render();
	if (b) refresh();
}

/** Problems in the library of the current team (0 until the server has answered). */
export function libraryCount() {
	return state ? state.problems.length : 0;
}

export function libraryReady() {
	return !!state;
}

/** The next problem to practise: unseen first, in random order. Returns {problem, note} or null if there are none. */
export function nextLibraryProblem(current = null) {
	if (!state || !state.problems.length) return null;
	const seen = loadSeen();
	let pool = state.problems.filter(p => !seen.has(seenKey(p)) && p !== current);
	let note = '';
	if (!pool.length) {
		state.problems.forEach(p => seen.delete(seenKey(p)));
		pool = state.problems.filter(p => p !== current);
		if (!pool.length) pool = state.problems;
		note = `You've practised all ${plural(state.problems.length, 'problem')} in this team's library, so they come round again. Precompute more below for new ones.`;
	}
	const problem = pool[Math.floor(Math.random() * pool.length)];
	seen.add(seenKey(problem));
	saveSeen(seen);
	const left = state.problems.filter(p => !seen.has(seenKey(p))).length;
	if (!note && left === 0) note = `This is the last new problem in this team's library. Precompute more below.`;
	render();
	return {problem, note};
}

async function refresh() {
	if (!body) return;
	const mySig = sig;
	const p = fetching = fetch('api/draft-library', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)})
		.then(async r => {
			const out = await r.json().catch(() => ({}));
			if (!r.ok) throw new Error(out.error || `Simulator unavailable (HTTP ${r.status})`);
			return out;
		});
	try {
		const out = await p;
		if (mySig !== sig) return;
		const before = state ? state.problems.length : -1;
		state = out;
		error = '';
		if (state.problems.length !== before) onUpdate();
	} catch (e) {
		if (mySig !== sig) return;
		error = e.message;
	} finally {
		if (fetching === p) fetching = null;
	}
	render();
	clearTimeout(timer);
	const busy = state && state.build && (state.build.status === 'running' || state.build.status === 'starting');
	if (busy) timer = setTimeout(refresh, 5000);
}

async function build() {
	if (!state || !state.estimates) return;
	const n = Number(($('#dt-lib-count') || {}).value) || 25;
	const est = state.estimates.find(e => e.count === n);
	if (est && !confirm(`Precompute ${n} draft problems on an AWS Spot machine?\n\nEstimated cost: about ${dollars(est.dollars)} (${est.minutes} min of machine time at ${dollars(est.hourly)}/hour).`)) return;
	error = '';
	try {
		const r = await fetch('api/draft-library/build', {method: 'POST', headers: {'Content-Type': 'application/json'},
			body: JSON.stringify({...body, count: n})});
		const out = await r.json().catch(() => ({}));
		if (!r.ok) throw new Error(out.error || `Simulator unavailable (HTTP ${r.status})`);
		state = out;
	} catch (e) {
		error = e.message;
	}
	render();
	clearTimeout(timer);
	timer = setTimeout(refresh, 3000);
}

function buildHtml(b) {
	if (!b) return '';
	const running = b.status === 'running' || b.status === 'starting';
	const frac = b.requested ? b.done / b.requested : 0;
	if (running) {
		return `<div class="lib-build"><span>Precomputing ${plural(b.requested, 'problem')} on a cloud machine: ${esc(b.message || '')}
			<span class="hint">(estimate ${dollars(b.estimate.dollars)}, ~${b.estimate.minutes} min; new problems join the library as they finish)</span></span>
			<div class="bar"><div style="width:${Math.round(frac * 100)}%"></div></div></div>`;
	}
	const cls = b.status === 'failed' ? 'bad' : '';
	return `<div class="lib-build hint ${cls}">Last batch: ${esc(b.message || '')}${b.spent ? ` · cost about ${dollars(b.spent)} (estimate was ${dollars(b.estimate.dollars)})` : ''}.</div>`;
}

function render() {
	const box = $('#dt-library');
	if (!box) return;
	if (!body) { box.innerHTML = ''; return; }
	if (!state) {
		box.innerHTML = `<div class="card library"><b>Problem library</b> <span class="hint">${error ? `<span class="bad">${esc(error)}</span>` : 'loading…'}</span></div>`;
		return;
	}
	const seen = loadSeen();
	const n = state.problems.length;
	const fresh = state.problems.filter(p => !seen.has(seenKey(p))).length;
	const b = state.build;
	const running = b && (b.status === 'running' || b.status === 'starting');
	const counts = state.estimates ? state.estimates.map(e => e.count) : [];
	const cur = Number(($('#dt-lib-count') || {}).value) || 25;
	const est = state.estimates && (state.estimates.find(e => e.count === cur) || state.estimates[0]);
	const spent = (state.history || []).reduce((s, h) => s + (h.spent || 0), 0) + (running && b.spent ? b.spent : 0);
	box.innerHTML = `<div class="card library">
		<div><b>Problem library</b> for this team: ${n ? `${plural(n, 'problem')}, ${fresh} not practised yet` : 'no problems yet'}.
			${n ? '<span class="hint">Choose “My problem library” under Analysis to practise them instantly.</span>' : ''}</div>
		${buildHtml(b)}
		${state.cloud ? `<div class="lib-new">
			<label>Precompute <select id="dt-lib-count" ${running ? 'disabled' : ''}>${counts.map(c => `<option value="${c}"${c === (est && est.count) ? ' selected' : ''}>${c}</option>`).join('')}</select> more problems</label>
			${est ? `<span>≈ <b>${dollars(est.dollars)}</b> (${dollars(est.perProblem)} each), ready in ~${est.minutes} min</span>` : ''}
			<button class="primary" id="dt-lib-build" ${running || !state.launchesLeft ? 'disabled' : ''}>Precompute</button>
		</div>
		<p class="hint">Each problem is a real ladder team (then meta-sampled ones) analysed by the strong AI, with every pick graded:
			~9,000 rollout battles on an AWS Spot machine (${est ? `${esc(est.type)}${est.az ? ` in ${esc(est.az)}` : ''} at ${dollars(est.hourly)}/hour${est.priceSource === 'spot' ? ', current Spot price' : ', assumed price'}` : 'Spot'}),
			far cheaper than a live Strong analysis (~$0.80 of Lambda). ${est && est.measured ? `Estimate calibrated on ${plural(est.measured, 'precomputed problem')}.` : 'The estimate is calibrated as batches finish.'}
			${spent ? `Spent on this team so far: about ${dollars(spent)}.` : ''}${!state.launchesLeft ? ' Daily limit of cloud machines reached.' : ''}</p>`
		: '<p class="hint">AWS is not set up on this server, so problems can’t be precomputed here.</p>'}
		${error ? `<p class="bad">${esc(error)}</p>` : ''}
	</div>`;
}
