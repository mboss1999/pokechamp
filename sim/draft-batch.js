'use strict';
// Precompute draft practice problems on every core of this machine: what the app's cloud machine runs for the
// problem library (see sim/draft-library.js).
//
//   node sim/draft-batch.js <input.json> <output.json>
//
// input:  {mine: [PokemonSet], problems: [{id, theirs: [species], rating?}], gradeRest?, parallel?, budget? (tests only)}
// output: {started, finished?, cores, done: {id: {result, battles, strongBattles, seconds}}, failed: {id: message},
//          progress: {id: battles}}
// Each problem is the strong analysis with every option graded (sim/draft.js analyseProblem). The output is rewritten
// as problems finish; when RUN_OUT is set (by aws/launch.sh) it is also uploaded to $RUN_OUT/<output file name> within
// a few seconds of every change, so the app adds problems to the library as they land and keeps them if the Spot
// machine is reclaimed.

const fs = require('fs');
const path = require('path');
const os = require('os');
const {execFile} = require('child_process');
const {Pool} = require('./pool');
const {analyseProblem} = require('./draft');

const [inFile, outFile] = process.argv.slice(2);
if (!inFile || !outFile) {
	console.error('usage: node sim/draft-batch.js <input.json> <output.json>');
	process.exit(2);
}
const input = JSON.parse(fs.readFileSync(inFile, 'utf8'));
const state = {started: new Date().toISOString(), cores: os.cpus().length, done: {}, failed: {}, progress: {}};

let dirty = true, uploading = null;
function write() {
	fs.mkdirSync(path.dirname(path.resolve(outFile)), {recursive: true});
	fs.writeFileSync(outFile + '.tmp', JSON.stringify(state));
	fs.renameSync(outFile + '.tmp', outFile);
}
function upload() {
	if (!process.env.RUN_OUT || uploading) return uploading;
	dirty = false;
	write();
	const dest = `${process.env.RUN_OUT}/${path.basename(outFile)}`;
	const args = ['s3', 'cp', '--quiet', outFile, dest, ...(process.env.RUN_REGION ? ['--region', process.env.RUN_REGION] : [])];
	uploading = new Promise(resolve => execFile('aws', args, err => {
		if (err) console.error('upload failed:', err.message);
		uploading = null;
		resolve();
	}));
	return uploading;
}
const timer = setInterval(() => { if (dirty) upload(); }, 5000);

(async () => {
	// DRAFT_BATCH_POOL=lambda plays the battles on AWS Lambda (tests from a small machine); the cloud machine uses its cores
	let pool;
	if (process.env.DRAFT_BATCH_POOL === 'lambda') {
		const {LambdaPool} = require('./lambdapool');
		pool = new LambdaPool({concurrency: 400});
		await pool.check();
	} else pool = new Pool();
	const t0 = Date.now();
	const todo = input.problems.slice();
	// several problems at once keep every core busy through each problem's sequential stages
	const parallel = Number(input.parallel) || Math.max(2, Math.round(pool.size / 8));
	console.log(`[draft] ${todo.length} problem(s) on ${pool.size} workers, ${parallel} at a time`);
	let next = 0;
	await Promise.all(Array.from({length: parallel}, async () => {
		while (next < todo.length) {
			const p = todo[next++];
			const started = Date.now();
			try {
				const r = await analyseProblem(pool, input.mine, p.theirs, {
					gradeRest: input.gradeRest || 16,
					budget: input.budget, // tests only
					onProgress: b => { state.progress[p.id] = b; dirty = true; },
				});
				if (r.failed > 0.02 * r.battles) throw new Error(`${r.failed} of ${r.battles} battles failed`);
				state.done[p.id] = {result: r.result, battles: r.battles, strongBattles: r.strongBattles,
					seconds: Math.round((Date.now() - started) / 1000)};
				console.log(`[draft] ${p.id} (${p.theirs.join(', ')}) done in ${state.done[p.id].seconds}s: ${r.battles} battles, ${r.strongBattles} strong`);
			} catch (e) {
				state.failed[p.id] = e.message;
				console.error(`[draft] ${p.id} failed:`, e);
			}
			delete state.progress[p.id];
			// results land in the app as soon as each problem finishes
			while (uploading) await uploading;
			dirty = true;
			await upload();
		}
	}));
	clearInterval(timer);
	state.finished = new Date().toISOString();
	while (uploading) await uploading;
	write();
	if (process.env.RUN_OUT) await upload();
	console.log(`[draft] all done in ${Math.round((Date.now() - t0) / 1000)}s, ${pool.battles} battles`);
	pool.close();
	process.exit(0);
})().catch(e => {
	console.error(e);
	process.exit(1);
});
