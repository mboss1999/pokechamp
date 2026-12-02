'use strict';
// Opponent fields a team can be tuned (or searched) against, as opts.opponents(rng) -> PokemonSet[6] for
// sim/refine.js refineTeam and sim/team-search.js:
//   meta         teams drawn from the simulated meta (refineTeam's default; no sampler)
//   ladder       the real ladder: web/data/field-ladder.json (sim/field-bank.js), real replay teams for replayShare
//                of the draws and synthetic in-game-data teams for the rest
//   equilibrium  the equilibrium mix of web/data/strategies.json, each team drawn with its weight
// Tuning against ladder or equilibrium uses the preview-aware pilots, as the Strongest teams search did.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {toPokemonSet} = require('./refine');
const {clean} = require('./util');

const DATA = path.join(__dirname, '..', 'web', 'data');
const FIELDS = ['meta', 'ladder', 'equilibrium'];
const AGENTS = {ladder: {fast: 'heuristic2~v', strong: 'rollout4all~v'}, equilibrium: {fast: 'heuristic2~v', strong: 'rollout4all~v'}};

const fileOf = field => path.join(DATA, field === 'ladder' ? 'field-ladder.json' : 'strategies.json');
const cache = new Map();
function load(field) {
	const f = fileOf(field);
	const mtime = fs.statSync(f).mtimeMs;
	const hit = cache.get(f);
	if (hit && hit.mtime === mtime) return hit;
	const text = fs.readFileSync(f, 'utf8');
	const v = {mtime, data: JSON.parse(text), version: crypto.createHash('sha1').update(text).digest('hex').slice(0, 12)};
	cache.set(f, v);
	return v;
}

/** Changes whenever the field's data does (part of tuning cache keys). */
function fieldVersion(field) {
	return field === 'meta' || !field ? null : load(field).version;
}

/** @returns {null | (rng) => PokemonSet[]}  null for the simulated meta (refineTeam's own gauntlet) */
function makeOpponents(results, field) {
	if (!field || field === 'meta') return null;
	if (!FIELDS.includes(field)) throw new Error(`Unknown field ${field}`);
	const {data} = load(field);
	if (field === 'ladder') {
		const {replays = [], synthetic, replayShare = 0} = data;
		return rng => (replays.length && rng() < replayShare)
			? replays[Math.floor(rng() * replays.length)]
			: synthetic[Math.floor(rng() * synthetic.length)];
	}
	const byId = new Map(results.entries.map(e => [e.id, e]));
	const teams = (data.equilibrium?.teams || []).filter(t => t.weight > 0 && t.members.every(m => byId.has(m.entryId)))
		.map(t => ({w: t.weight, sets: t.members.map(m => clean(toPokemonSet(byId.get(m.entryId), m.set)))}));
	if (!teams.length) throw new Error('No equilibrium teams in strategies.json');
	const total = teams.reduce((a, t) => a + t.w, 0);
	return rng => {
		let r = rng() * total;
		for (const t of teams) if ((r -= t.w) <= 0) return t.sets;
		return teams[teams.length - 1].sets;
	};
}

module.exports = {FIELDS, AGENTS, makeOpponents, fieldVersion};
