'use strict';
// A fixed sample of the real-ladder field (sim/field.js) saved as plain teams, so team tuning can play against the
// ladder anywhere the code runs (the app, Lambda, Spot boxes) without the raw in-game data, Showdown stats and
// replays. Same sources and mix as the Strongest teams search (out/strongest3/run.sh): synthetic teams from the
// in-game ranked data + Showdown sets, and real top-player replay teams for half the draws.
//
//   node sim/field-bank.js --ingame out/field/ingame-20261116 --chaos out/ladder-bench/chaos-2026-10-1760.json \
//     --replays out/team-bench/replays --synthetic 4000 --out web/data/field-ladder.json

const fs = require('fs');
const path = require('path');
const {Field} = require('./field');
const {mulberry32, hash} = require('./util');

const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf('--' + n); return i >= 0 ? argv[i + 1] : d; };

const results = JSON.parse(fs.readFileSync(path.resolve(arg('results', path.join(__dirname, '..', 'web', 'data', 'results.json'))), 'utf8'));
const replays = arg('replays')
	? require('./team-bench-lib').realTeams(path.resolve(arg('replays')), results, arg('chaos'), Number(arg('min-rating', 1250))).map(t => t.team)
	: [];
const field = new Field({results, ingame: arg('ingame'), chaos: arg('chaos')});
const rng = mulberry32(hash('field-bank') + Number(arg('salt', 0)));
const synthetic = Array.from({length: Number(arg('synthetic', 4000))}, () => field.syntheticTeam(rng));
const out = {
	generatedAt: new Date().toISOString(),
	results: results.meta.generatedAt,
	sources: {ingame: arg('ingame') ? path.basename(arg('ingame')) : null, chaos: arg('chaos') ? path.basename(arg('chaos')) : null,
		replays: replays.length},
	replayShare: replays.length ? Number(arg('replay-share', 0.5)) : 0,
	replays,
	synthetic,
};
const OUT = path.resolve(arg('out', path.join(__dirname, '..', 'web', 'data', 'field-ladder.json')));
fs.writeFileSync(OUT, JSON.stringify(out));
console.log(`${synthetic.length} synthetic + ${replays.length} replay teams -> ${OUT} (${(fs.statSync(OUT).size / 1e6).toFixed(1)} MB)`);
