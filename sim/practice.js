'use strict';
// Battle practice: a live battle between the player (p1) and an AI (p2), driven from the app (web/serve.cjs), with
// every decision the player makes graded in the background by the analysis engine (sim/engine.js).
//
// Fair play, both ways:
//   - the player sees what a Champions player sees: the opponent's six species at team preview, then only what the
//     battle reveals (the view is built from the public half of the log);
//   - grading judges each decision from the player's side of the table: the opponent's unseen sets and back Pokémon
//     are re-drawn from the meta (determinizations), never read from the real battle.
// The AI pilots (sim/battle.js) see both teams' sets, as they do in all the simulations: it is a slightly unfair,
// so slightly harder, opponent.

const {Battle} = require('pokemon-showdown');
const {FORMAT_ID} = require('./format');
const {resolveAgent} = require('./battle');
const {legalChoices, analyzeTurn, priorFor} = require('./engine');
const {observe, drawTeam, toID} = require('./belief');
const {mulberry32} = require('./util');
const {formatLog} = require('./practice-log');

// Opponent pilots. Both pick their three at team preview from the 1v1 matrix (~v), like the ladder simulations.
const AI_LEVELS = {
	normal: {agent: 'heuristic2~v', label: 'Normal (fast heuristic AI)'},
	strong: {agent: 'rollout4all~v', label: 'Strong (rollout AI)'},
};
// Decision grading: D determinizations x K rollouts per (my option, their reply) cell, heuristic2 rollouts.
// 8 x 8 measured ~0.5 pp sampling noise per decision (bench 2026-10-23); the heuristic pilot's own bias in battles
// was ~1 pp against a rollout judge. Both are well under the 2 pp line where a choice starts to count as an error.
const GRADE = {D: 8, K: 8, policy: 'heuristic2'};
// Second pass for a decision whose cost is 2+ points but within the noise: 4x the determinizations.
const REFINE = {minLoss: 0.02, D: 32};
const MAX_TURNS = 300;

let nextId = 1;

class PracticeBattle {
	/**
	 * @param mine    my PokemonSet[] (3-6)
	 * @param theirSpecies  the opponent's species (3-6); its sets are drawn from the meta prior, unknown to the player
	 * @param opts    {ai: 'normal'|'strong', pick?: [slot] lead first (end-to-end mode: the draft already chose),
	 *                 pool: a battle pool for grading (sim/pool.js or sim/lambdapool.js), seed?}
	 */
	constructor(mine, theirSpecies, {ai = 'normal', pick = null, pool = null, seed = null, resultsPath} = {}) {
		this.id = (Date.now().toString(36) + (nextId++).toString(36)).slice(-10);
		this.ai = AI_LEVELS[ai] ? ai : 'normal';
		this.agent = resolveAgent(AI_LEVELS[this.ai].agent);
		this.pool = pool;
		this.resultsPath = resultsPath;
		const rnd = () => Math.floor(Math.random() * 0x10000);
		seed = seed || [rnd(), rnd(), rnd(), rnd()];
		const theirs = drawTeam(priorFor(resultsPath), theirSpecies, mulberry32((seed[0] << 16 | seed[1]) >>> 0));
		this.mine = mine;
		this.theirs = theirs;
		this.battle = new Battle({formatid: FORMAT_ID, seed, send: () => {}});
		this.battle.setPlayer('p1', {name: 'You', team: mine});
		this.battle.setPlayer('p2', {name: 'AI', team: theirs});
		this.decisions = [];
		this.createdAt = this.touchedAt = Date.now();
		this.preview = null; // my team preview pick: [slot] lead first
		if (pick) {
			const err = this.choose(previewChoice(pick, mine.length));
			if (err) throw new Error(err);
		}
	}

	get me() { return this.battle.sides[0]; }
	get foe() { return this.battle.sides[1]; }

	/** The player's choice ('move 2', 'move 1 mega', 'switch 3', 'team 312456'). Returns an error message or null. */
	choose(choice) {
		this.touchedAt = Date.now();
		const b = this.battle;
		if (b.ended) return 'The battle is over';
		const req = this.me.activeRequest;
		if (!req || req.wait || this.me.isChoiceDone()) return 'Nothing to choose right now';
		const preview = !!req.teamPreview;
		const turn = b.turn;
		const options = preview ? [] : legalChoices(this.me, {megaOptional: true});
		const option = options.find(o => o.choice === choice);
		if (!preview && !option) return `Not an option now: ${choice}`;
		// a snapshot before anything is submitted: what the decision is graded on
		const snapshot = !preview && options.length > 1 ? {state: b.toJSON(), log: b.log.slice()} : null;
		// the AI decides before the player's choice is entered, so it can't see it
		const aiChoice = this.aiPending() ? this.agent(b, this.foe) : null;
		if (!b.choose(this.me.id, choice)) return this.me.choice.error || `Can't do that: ${choice}`;
		if (preview) this.preview = choice.slice(5, 8).split('').map(c => Number(c) - 1);
		if (aiChoice !== null && !b.ended && !b.choose(this.foe.id, aiChoice)) b.choose(this.foe.id, 'default');
		if (!preview) {
			const d = {
				n: this.decisions.length, turn, choice, label: option.label,
				forced: !!req.forceSwitch, options: options.length, status: snapshot ? 'queued' : 'only',
			};
			this.decisions.push(d);
			if (snapshot) this.grade(d, snapshot, options);
		}
		this.advanceAi();
		return null;
	}

	aiPending() {
		const s = this.foe;
		return !!(s.activeRequest && !s.activeRequest.wait && !s.isChoiceDone());
	}

	/** Let the AI answer requests the player has no part in (its switch after a faint, U-turn, ...). */
	advanceAi() {
		const b = this.battle;
		for (let guard = 0; guard < 50 && !b.ended; guard++) {
			const mine = this.me.activeRequest && !this.me.activeRequest.wait && !this.me.isChoiceDone();
			if (mine || !this.aiPending()) break;
			if (!b.choose(this.foe.id, this.agent(b, this.foe))) b.choose(this.foe.id, 'default');
		}
		if (!b.ended && b.turn > MAX_TURNS) b.tie();
		b.sentLogPos = b.log.length; // see sim/battle.js playOut: nothing is sent, so long games mustn't trip the loop guard
	}

	forfeit() {
		if (!this.battle.ended) this.battle.lose(this.me.id);
	}

	/** Grade one decision in the background: every option's win chance against the opponent's equilibrium replies. */
	grade(d, snapshot, options) {
		if (!this.pool) {
			d.status = 'skipped';
			return;
		}
		d.status = 'running';
		const copy = Battle.fromJSON(snapshot.state);
		copy.log = snapshot.log;
		const opts = {...GRADE, rows: options, salt: `${this.id}|${d.n}`, megaOptional: true};
		if (this.resultsPath) opts.resultsPath = this.resultsPath;
		const finish = res => {
			const mineOpt = res.options.find(o => o.choice === d.choice);
			d.result = res;
			d.loss = mineOpt ? mineOpt.loss : null;
			d.lossSe = mineOpt ? mineOpt.lossSe : null;
			d.value = mineOpt ? mineOpt.value : null;
		};
		d.promise = (async () => {
			try {
				finish(await analyzeTurn(this.pool, copy, 0, opts));
				// a cost big enough to matter but inside the noise: grade again with more determinizations (most of the
				// noise is which sets and back Pokémon they might have, not the dice), so the verdict can be told apart
				if (d.loss >= REFINE.minLoss && d.loss < 1.96 * d.lossSe) {
					d.status = 'refining';
					finish(await analyzeTurn(this.pool, copy, 0, {...opts, D: REFINE.D, salt: `${opts.salt}|r`}));
				}
				d.status = 'done';
			} catch (e) {
				d.status = 'error';
				d.error = e.message;
			} finally {
				copy.destroy();
			}
		})();
	}

	/** Everything the player may see, plus the grades so far. */
	view() {
		const b = this.battle;
		const seen = observe(b.log);
		const req = this.me.activeRequest;
		const waiting = !b.ended && req && !req.wait && !this.me.isChoiceDone();
		let request = null;
		if (waiting && req.teamPreview) request = {kind: 'preview', size: b.ruleTable.pickedTeamSize || 3};
		else if (waiting) {
			const choices = legalChoices(this.me, {megaOptional: true});
			const active = this.me.active[0];
			request = {
				kind: req.forceSwitch ? 'switch' : 'move',
				canMega: !!(req.active && req.active[0] && req.active[0].canMegaEvo),
				trapped: !!(req.active && req.active[0] && req.active[0].trapped),
				moves: req.forceSwitch ? [] : (req.active[0].moves || []).map((m, i) => {
					const mv = b.dex.moves.get(m.id);
					const choice = `move ${i + 1}`;
					return {
						slot: i + 1, name: m.move, type: mv.type, category: mv.category, power: mv.basePower, accuracy: mv.accuracy,
						pp: m.pp, maxpp: m.maxpp, disabled: !choices.some(c => c.choice === choice || c.choice === `${choice} mega`),
						effectiveness: active && !req.forceSwitch ? effectiveness(b, active, mv) : null,
					};
				}),
				switches: this.me.pokemon.map((p, i) => ({slot: i + 1, species: p.species.name, ok: choices.some(c => c.choice === `switch ${i + 1}`)}))
					.filter(s => s.ok),
			};
		}
		return {
			id: this.id, ai: this.ai, aiLabel: AI_LEVELS[this.ai].label, turn: b.turn,
			ended: b.ended, winner: b.ended ? (b.winner === 'You' ? 'you' : b.winner === 'AI' ? 'ai' : 'tie') : null,
			preview: {mine: this.mine.map(s => s.species), theirs: seen[1].preview, pick: this.preview},
			mine: this.me.pokemon.map(p => mineMon(b, p)),
			theirs: this.theirView(seen[1]),
			field: fieldView(b),
			request,
			log: formatLog(b.log, 0),
			decisions: this.decisions.map(d => decisionView(d)),
		};
	}

	/** The opponent as the player knows it: species seen, HP as a percentage, revealed moves, item and ability. */
	theirView(seen) {
		const b = this.battle;
		const out = [];
		for (const p of this.foe.pokemon) {
			const obs = seen.mons.get(p.name);
			if (!obs || !obs.species) continue; // not sent out yet: still a secret which three they brought
			out.push({
				species: p.species.name, baseSpecies: p.set.species, active: p.isActive, fainted: p.fainted,
				hp: p.fainted ? 0 : Math.max(1, Math.round(100 * p.hp / p.maxhp)), status: p.status || '',
				boosts: p.isActive ? nonzero(p.boosts) : {},
				volatiles: p.isActive ? visibleVolatiles(p) : [],
				moves: [...obs.moves].map(id => b.dex.moves.get(id).name),
				item: obs.itemGone ? `${obs.item} (used)` : obs.item, ability: obs.ability,
				types: p.isActive ? p.getTypes() : p.species.types,
			});
		}
		return out;
	}
}

function previewChoice(pick, n) {
	const rest = [...Array(n).keys()].filter(i => !pick.includes(i));
	return 'team ' + [...pick, ...rest].map(i => i + 1).join('');
}

const nonzero = boosts => Object.fromEntries(Object.entries(boosts || {}).filter(([, v]) => v));
const VOLATILES = {
	substitute: 'Substitute', confusion: 'Confused', leechseed: 'Leech Seed', taunt: 'Taunted', encore: 'Encored',
	focusenergy: 'Focus Energy', torment: 'Tormented', yawn: 'Drowsy', perishsong: 'Perish count', destinybond: 'Destiny Bond',
	partiallytrapped: 'Trapped', trapped: 'Can\'t escape', protosynthesis: 'Protosynthesis', quarkdrive: 'Quark Drive',
	dynamax: 'Dynamax', saltcure: 'Salt Cure', curse: 'Cursed', disable: 'Disabled move', charge: 'Charged',
	magnetrise: 'Magnet Rise', aquaring: 'Aqua Ring', ingrain: 'Ingrain', stockpile: 'Stockpile', mustrecharge: 'Must recharge',
};
const visibleVolatiles = p => Object.keys(p.volatiles || {}).filter(k => VOLATILES[k]).map(k => VOLATILES[k]);

function mineMon(b, p) {
	return {
		species: p.species.name, baseSpecies: p.set.species, active: p.isActive, fainted: p.fainted,
		hp: p.hp, maxhp: p.maxhp, status: p.status || '', item: p.item ? b.dex.items.get(p.item).name : '',
		ability: b.dex.abilities.get(p.ability).name, types: p.isActive ? p.getTypes() : p.species.types,
		boosts: p.isActive ? nonzero(p.boosts) : {}, volatiles: p.isActive ? visibleVolatiles(p) : [],
		moves: p.moveSlots.map(m => ({name: m.move, pp: m.pp, maxpp: m.maxpp})),
		stats: p.storedStats,
	};
}

function fieldView(b) {
	const f = b.field;
	const side = s => Object.values(s.sideConditions || {}).map(c => {
		const e = b.dex.conditions.get(c.id);
		return c.layers > 1 ? `${e.name} ×${c.layers}` : e.name;
	});
	return {
		weather: f.weather ? b.dex.conditions.get(f.weather).name : '',
		terrain: f.terrain ? b.dex.conditions.get(f.terrain).name : '',
		pseudo: Object.keys(f.pseudoWeather || {}).map(id => b.dex.conditions.get(id).name),
		mine: side(b.sides[0]), theirs: side(b.sides[1]),
	};
}

/** How a move fares against the opponent's active Pokémon by type alone (what the in-game hint shows). */
function effectiveness(b, user, move) {
	const target = user.side.foe.active[0];
	if (!target || target.fainted || move.category === 'Status') return null;
	if (!b.dex.getImmunity(move, target)) return 0;
	return 2 ** b.dex.getEffectiveness(move, target);
}

function decisionView(d) {
	const out = {n: d.n, turn: d.turn, choice: d.choice, label: d.label, forced: d.forced, status: d.status};
	if (d.status === 'done') {
		const r = d.result;
		Object.assign(out, {
			loss: d.loss, lossSe: d.lossSe, value: d.value,
			options: r.options.map(o => ({choice: o.choice, label: o.label, value: o.value, se: o.se, loss: o.loss, lossSe: o.lossSe, mix: o.mix, vsReplies: o.vsReplies})),
			replies: r.replies, determinizations: r.determinizations, rolloutsPerCell: r.rolloutsPerCell,
		});
	}
	if (d.status === 'error') out.error = d.error;
	return out;
}

module.exports = {PracticeBattle, AI_LEVELS, GRADE, REFINE, previewChoice};
