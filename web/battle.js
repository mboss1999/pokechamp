// Battle practice: play a full battle against the AI, every decision graded in the background (sim/practice.js through
// web/serve.cjs). A draft from Draft practice can be played out here too ("Play this draft out"), so a weak pick and
// the battle it leads to are reviewed together.
// Keys: 1-4 moves, 5-6 switches (in the order shown), M toggles Mega Evolution.
import {$, esc, pct, sprite, typeBadges, displayName, TYPE_COLORS} from './ui.js';

const HISTORY_KEY = 'champions-battle-history-v1';
const LIVE_KEY = 'champions-battle-live-grades-v1';
// What a decision costs, in win probability, before it counts as an error (the same scale as Draft practice).
const VERDICTS = [
	{max: 0.02, label: 'Best-level', cls: 'good'},
	{max: 0.05, label: 'Inaccuracy', cls: 'ok'},
	{max: 0.10, label: 'Mistake', cls: 'bad'},
	{max: Infinity, label: 'Blunder', cls: 'bad'},
];
const UNCLEAR = {label: 'Within noise', cls: 'ok'};
const DECIDED = {label: 'Already decided', cls: 'muted'};
/** Verdict for a graded decision: when even the best option wins under 2% (or the worst over 98%), nothing mattered. */
const verdictOf = d => d.options && (d.options[0].value < 0.02 || d.options[d.options.length - 1].value > 0.98) ? DECIDED : verdictFor(d.loss, d.lossSe);
const verdictFor = (loss, lossSe = 0) => loss >= VERDICTS[0].max && loss < 1.96 * lossSe ? UNCLEAR : VERDICTS.find(v => loss < v.max);
const pts = x => (x * 100).toFixed(1);
const key = s => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');

let results, getBuiltTeams, getStrongest, entryById, entryByKey;
let ladderTeams = null;
let game = null; // {view, team, theirs, draft?, busy, error, mega, poll, recorded, open: Set<decision n>}
let previewPick = [];
let history = loadHistory();

function loadHistory() {
	try { return JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]'); } catch { return []; }
}
function saveHistory() {
	try { localStorage.setItem(HISTORY_KEY, JSON.stringify(history.slice(-100))); } catch {}
}
const liveGrades = () => { try { return localStorage.getItem(LIVE_KEY) !== 'off'; } catch { return true; } };

function entryFor(species) {
	const k = key(species);
	if (entryByKey.has(k)) return entryByKey.get(k);
	const mega = results.entries.find(e => e.mega && key(e.mega) === k);
	return mega ? {...mega, species: mega.mega} : {species, types: []};
}

// ------------------------------------------------------------------ setup

function strongestList() {
	const s = getStrongest();
	if (!s) return [];
	const out = [];
	(s.ladder?.teams || []).forEach((t, i) => out.push({label: `Ladder team ${i + 1}`, members: t.members}));
	(s.equilibrium?.teams || []).forEach((t, i) => out.push({label: `Equilibrium team ${i + 1}`, members: t.members}));
	return out.filter(t => t.members.every(m => entryById.has(m.entryId)));
}

function renderSetup() {
	const sel = $('#bt-team');
	const cur = sel.value;
	const built = getBuiltTeams();
	const strong = strongestList();
	const names = members => members.map(m => displayName(entryById.get(m.entryId))).join(', ');
	sel.innerHTML =
		(built.length ? `<optgroup label="Your teams">${built.map((t, n) =>
			`<option value="built:${n}">Team ${n + 1}: ${esc(t.map(m => displayName(m.entry)).join(', '))}</option>`).join('')}</optgroup>` : '') +
		(strong.length ? `<optgroup label="Strongest teams">${strong.map((t, n) =>
			`<option value="strong:${n}">${esc(t.label)}: ${esc(names(t.members))}</option>`).join('')}</optgroup>` : '') +
		`<option value="paste">Paste a Showdown team…</option>`;
	sel.value = [...sel.options].some(o => o.value === cur) ? cur : sel.options[0].value;
	$('#bt-team-paste').hidden = sel.value !== 'paste';
	$('#bt-opp-paste').hidden = $('#bt-opp').value !== 'paste';
	$('#bt-live').checked = liveGrades();
}

/** The chosen team: {label, body (what the server needs), mons: [{species, item, moves}]} */
function teamSource() {
	const v = $('#bt-team').value;
	if (v === 'paste') {
		const text = $('#bt-team-paste').value.trim();
		const blocks = text.split(/\n\s*\n/).filter(b => b.trim());
		if (blocks.length < 3 || blocks.length > 6) throw new Error('Paste a Showdown team of 3 to 6 Pokémon.');
		return {label: 'Pasted team', body: {minePaste: text}};
	}
	const [kind, n] = v.split(':');
	if (kind === 'built') {
		const t = getBuiltTeams()[Number(n)];
		if (!t) throw new Error('Build teams on the Build teams tab first, or paste a team.');
		return {label: `Team ${Number(n) + 1}`, body: {mine: t.map(m => ({entryId: m.entry.id, set: m.set}))}};
	}
	const t = strongestList()[Number(n)];
	return {label: t.label, body: {mine: t.members}};
}

function randomOpponent() {
	if (ladderTeams && ladderTeams.length) return ladderTeams[Math.floor(Math.random() * ladderTeams.length)].species.slice();
	const pool = results.entries.slice().sort((a, b) => b.rating - a.rating).slice(0, 60);
	const out = new Set();
	while (out.size < 6) out.add(pool[Math.floor(Math.random() * pool.length)].species);
	return [...out];
}

function opponentSource() {
	if ($('#bt-opp').value === 'paste') {
		const text = $('#bt-opp-paste').value;
		// a Showdown export: the species from each block's first line ("Nickname (Species) @ Item"); else one per line
		const list = /@|Ability:|\n\s*-\s/.test(text)
			? text.split(/\n\s*\n/).map(b => b.trim()).filter(Boolean).map(block => {
				const head = block.split('\n')[0].split(' @ ')[0].replace(/\((M|F)\)/g, '').trim();
				const inner = /\(([^)]+)\)\s*$/.exec(head);
				return inner ? inner[1].trim() : head;
			})
			: text.split(/[\n,]+/).map(x => x.trim()).filter(Boolean);
		if (list.length < 3 || list.length > 6) throw new Error('Paste 3 to 6 opposing species.');
		return list;
	}
	return randomOpponent();
}

// ------------------------------------------------------------------ server

async function api(url, body) {
	const resp = await fetch(url, body === undefined ? {} : {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});
	const out = await resp.json().catch(() => ({}));
	if (!resp.ok) {
		const err = new Error(out.error || `Simulator unavailable (HTTP ${resp.status}). Start the app with ./start.sh.`);
		err.view = out.view;
		throw err;
	}
	return out;
}

async function begin(team, theirs, {pick = null, draft = null} = {}) {
	$('#bt-error').textContent = '';
	const ai = $('#bt-ai').value;
	game = {view: null, team, theirs, draft, busy: true, mega: false, open: new Set(), ai};
	previewPick = [];
	renderBoard();
	try {
		game.view = await api('api/battle', {...team.body, theirs, ai, pick});
	} catch (e) {
		game = null;
		$('#bt-error').textContent = e.message;
		renderBoard();
		return;
	}
	game.busy = false;
	renderBoard();
	schedulePoll();
}

function start() {
	let team, theirs;
	try {
		team = teamSource();
		theirs = opponentSource();
	} catch (e) {
		$('#bt-error').textContent = e.message;
		return;
	}
	begin(team, theirs);
}

async function choose(choice) {
	if (!game || game.busy || !game.view.request) return;
	game.busy = true;
	game.error = '';
	renderBoard();
	try {
		game.view = await api(`api/battle/${game.view.id}/choose`, {choice});
	} catch (e) {
		game.error = e.message;
		if (e.view) game.view = e.view;
	}
	game.busy = false;
	game.mega = false;
	previewPick = [];
	renderBoard();
	schedulePoll();
}

async function forfeit() {
	if (!game || game.view.ended || !confirm('Forfeit this battle? Your decisions so far are still reviewed.')) return;
	try { game.view = await api(`api/battle/${game.view.id}/forfeit`, {}); } catch (e) { game.error = e.message; }
	renderBoard();
	schedulePoll();
}

const gradingLeft = v => v.decisions.filter(d => d.status === 'queued' || d.status === 'running' || d.status === 'refining').length;

/** While decisions are still being graded, refresh the view every couple of seconds. */
function schedulePoll() {
	if (!game || game.poll) return;
	const g = game;
	if (!gradingLeft(g.view)) {
		if (g.view.ended) record(g);
		return;
	}
	g.poll = setTimeout(async () => {
		g.poll = null;
		if (g !== game) return;
		try {
			const v = await api(`api/battle/${g.view.id}`);
			if (g === game && !g.busy) {
				g.view = v;
				renderBoard({keepLog: true});
			}
		} catch (e) {
			g.error = e.message;
			renderBoard();
			return;
		}
		schedulePoll();
	}, 2000);
}

// ------------------------------------------------------------------ rendering

function hpBar(frac) {
	const cls = frac > 0.5 ? 'good' : frac > 0.2 ? 'ok' : 'bad';
	return `<div class="hpbar"><div class="hp-${cls}" style="width:${Math.max(0, Math.min(100, frac * 100)).toFixed(1)}%"></div></div>`;
}

const STATUS_LABEL = {brn: 'BRN', par: 'PAR', slp: 'SLP', frz: 'FRZ', psn: 'PSN', tox: 'TOX'};
const BOOST_LABEL = {atk: 'Atk', def: 'Def', spa: 'SpA', spd: 'SpD', spe: 'Spe', accuracy: 'Acc', evasion: 'Eva'};
const tags = m => [
	m.status ? `<span class="tag status-${m.status}">${STATUS_LABEL[m.status] || m.status}</span>` : '',
	...Object.entries(m.boosts || {}).map(([k, v]) => `<span class="tag ${v > 0 ? 'up' : 'down'}">${v > 0 ? '+' : ''}${v} ${BOOST_LABEL[k] || k}</span>`),
	...(m.volatiles || []).map(v => `<span class="tag">${esc(v)}</span>`),
].join('');

function activeCard(m, side) {
	if (!m) return `<div class="card active-mon empty-slot">${side === 'theirs' ? 'Waiting for their Pokémon…' : ''}</div>`;
	const e = entryFor(m.species);
	const frac = side === 'mine' ? m.hp / m.maxhp : m.hp / 100;
	const known = side === 'theirs'
		? [m.ability && `Ability: ${esc(m.ability)}`, m.item && `Item: ${esc(m.item)}`, m.moves.length && `Seen: ${m.moves.map(esc).join(', ')}`].filter(Boolean).join(' · ') || 'Nothing revealed yet'
		: `${esc(m.ability)} · ${esc(m.item || 'No item')}`;
	return `<div class="card active-mon ${side}">
		<div class="mon">${sprite(e)}<div><span class="name">${esc(m.species)}</span> ${typeBadges(m.types || [])}
			<div class="hp-line">${hpBar(frac)}<span>${side === 'mine' ? `${m.hp}/${m.maxhp}` : `${m.hp}%`}</span></div>
			<div class="tags">${tags(m)}</div></div></div>
		<div class="set-short">${known}</div>
	</div>`;
}

function benchRow(list, side, previewSpecies) {
	const shown = list.map(m => {
		const e = entryFor(m.species);
		const frac = side === 'mine' ? m.hp / m.maxhp : m.hp / 100;
		return `<div class="bench${m.fainted ? ' fainted' : ''}${m.active ? ' is-active' : ''}" title="${esc(m.species)}">${sprite(e)}
			<span>${esc(m.species)}</span>${m.fainted ? '<span class="muted">fainted</span>' : `${hpBar(frac)}${m.status ? `<span class="tag">${STATUS_LABEL[m.status]}</span>` : ''}`}</div>`;
	});
	// the opponent's preview six, minus those already seen: one of them is their unrevealed third
	const rest = previewSpecies ? previewSpecies.filter(sp => !list.some(m => key(m.baseSpecies) === key(sp)))
		.map(sp => `<div class="bench unseen" title="Not seen yet">${sprite(entryFor(sp))}<span>${esc(sp)}</span></div>`) : [];
	return `<div class="bench-row">${shown.join('')}${rest.length && list.length < 3 ? `<span class="hint unseen-note">${3 - list.length} more from:</span>${rest.join('')}` : ''}</div>`;
}

const EFF = e => e === null || e === undefined ? '' : e === 0 ? '<span class="eff bad">No effect</span>' : e > 1 ? `<span class="eff good">×${e}</span>` : e < 1 ? `<span class="eff ok">×${e}</span>` : '';

function controls(v) {
	const r = v.request;
	if (v.ended) return '';
	if (game.busy) return `<div class="card"><span class="hint">The AI is thinking…</span></div>`;
	if (!r) return `<div class="card"><span class="hint">Waiting…</span></div>`;
	let k = 5;
	const switches = r.switches.map(s => {
		const m = v.mine[s.slot - 1];
		return `<button class="ghost switch-btn" data-choice="switch ${s.slot}" title="Key ${k}">${sprite(entryFor(m.species))}<span>${esc(m.species)}<br><span class="muted">${Math.round(100 * m.hp / m.maxhp)}%${m.status ? ' ' + STATUS_LABEL[m.status] : ''}</span></span><kbd>${k++}</kbd></button>`;
	}).join('');
	const moves = r.moves.map(m => `<button class="move-btn" data-choice="move ${m.slot}" ${m.disabled ? 'disabled' : ''} title="${esc(m.category)}${m.power ? ` · ${m.power} power` : ''}${m.accuracy === true ? '' : ` · ${m.accuracy}% accuracy`}">
		<span class="mv-name">${esc(m.name)}</span>
		<span class="mv-meta"><span class="type" style="background:${TYPE_COLORS[m.type] || '#888'}">${m.type}</span> ${m.power ? m.power : m.category === 'Status' ? 'Status' : ''} ${EFF(m.effectiveness)}</span>
		<span class="muted mv-pp">${m.pp}/${m.maxpp} PP</span><kbd>${m.slot}</kbd></button>`).join('');
	return `<div class="card controls">
		${r.kind === 'switch' ? '<h3>Choose who comes in</h3>' : `<div class="draft-head"><h3>What will ${esc(v.mine.find(m => m.active)?.species || 'you')} do?</h3>
			${r.canMega ? `<label class="check mega-toggle"><input type="checkbox" id="bt-mega" ${game.mega ? 'checked' : ''}> Mega Evolve <kbd>M</kbd></label>` : ''}</div>
			<div class="moves">${moves}</div>`}
		${switches ? `${r.kind === 'switch' ? '' : '<h3 class="sw-head">Switch</h3>'}<div class="switches">${switches}</div>` : r.trapped ? '<p class="hint">You can’t switch out.</p>' : ''}
		${game.error ? `<p class="bad">${esc(game.error)}</p>` : ''}
	</div>`;
}

function previewHtml(v) {
	const mine = v.preview.mine.map((sp, i) => {
		const sel = previewPick.indexOf(i);
		return `<div class="card pickable${sel >= 0 ? ' picked' : ''}${sel === 0 ? ' lead' : ''}" data-pslot="${i}">
			${sel >= 0 ? `<span class="role">${sel === 0 ? 'Lead' : 'Back'}</span>` : ''}
			<div class="mon">${sprite(entryFor(sp))}<div><span class="name">${esc(sp)}</span><br>${typeBadges(entryFor(sp).types || [])}</div></div></div>`;
	}).join('');
	return `<div class="card"><h3>Opponent (you only see species)</h3><div class="opp-row">${v.preview.theirs.map(sp =>
		`<div class="opp">${sprite(entryFor(sp))}<div><span class="name">${esc(sp)}</span><br>${typeBadges(entryFor(sp).types || [])}</div></div>`).join('')}</div></div>
		<div><div class="draft-head"><h3>Team preview: bring 3</h3><span class="hint">${previewPick.length < 3 ? `Choose ${3 - previewPick.length} more; the first leads. Keys 1–6.` : 'Ready.'}</span>
			<div class="spacer"></div><button class="primary" id="bt-preview-go" ${previewPick.length === 3 && !game.busy ? '' : 'disabled'}>Start the battle</button></div>
			<div class="members">${mine}</div>
			<p class="hint">This pick isn’t graded here. To have it graded too, draft on the Draft practice tab and press “Play this draft out”.</p></div>`;
}

function fieldLine(f) {
	const parts = [f.weather, f.terrain, ...f.pseudo].filter(Boolean);
	const side = (label, list) => list.length ? `${label}: ${list.map(esc).join(', ')}` : '';
	return [parts.map(esc).join(' · '), side('Your side', f.mine), side('Their side', f.theirs)].filter(Boolean).join(' &nbsp;|&nbsp; ');
}

function logHtml(v) {
	const byTurn = new Map();
	for (const d of v.decisions) {
		if (!byTurn.has(d.turn)) byTurn.set(d.turn, []);
		byTurn.get(d.turn).push(d);
	}
	const showGrades = liveGrades() || v.ended;
	return v.log.map(t => `<div class="log-turn">${t.turn ? `<div class="log-head">Turn ${t.turn}${showGrades ? (byTurn.get(t.turn) || []).map(chip).join('') : ''}</div>` : ''}
		${t.lines.map(l => `<div class="log-line ${l.cls || ''}">${esc(l.text)}</div>`).join('')}</div>`).join('');
}

/** A small verdict badge for one decision (in the log and the review). */
function chip(d) {
	if (d.status === 'only') return '';
	if (d.status !== 'done') return `<span class="chip muted" title="${esc(d.label)}">${d.status === 'error' ? 'not graded' : d.status === 'refining' ? 'checking closer…' : 'grading…'}</span>`;
	const v = verdictOf(d);
	const counted = v !== UNCLEAR && d.loss >= 0.02;
	return `<span class="chip ${v.cls}" title="${esc(d.label)}: ${v.label}${d.loss > 0.001 ? `, −${pts(d.loss)} ± ${pts(1.96 * d.lossSe)} pts` : ''}">${esc(d.label)} · ${v.label}${counted ? ` −${pts(d.loss)}` : ''}</span>`;
}

function renderBoard({keepLog = false} = {}) {
	const box = $('#bt-board');
	if (!game) {
		box.innerHTML = '';
		return;
	}
	const v = game.view;
	if (!v) {
		box.innerHTML = `<div class="card"><span class="hint">Setting up the battle…</span></div>`;
		return;
	}
	const logEl = $('#bt-log');
	const atBottom = !logEl || logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 40;
	const scroll = logEl ? logEl.scrollTop : 0;
	if (v.request && v.request.kind === 'preview') {
		box.innerHTML = previewHtml(v);
		return;
	}
	const theirActive = v.theirs.find(m => m.active && !m.fainted);
	const myActive = v.mine.find(m => m.active && !m.fainted);
	const graded = v.decisions.filter(d => d.status === 'done');
	const left = gradingLeft(v);
	box.innerHTML = `
		<div class="battle-grid">
			<div class="battle-main">
				<div class="battle-head"><b>${esc(game.team.label)}</b> vs ${esc(v.aiLabel)}${game.draft ? ` · draft: <span class="${game.draft.cls}">${esc(game.draft.label)}</span>` : ''}
					<span class="hint">Turn ${v.turn}${left ? ` · grading ${left} decision${left > 1 ? 's' : ''}…` : graded.length ? ` · ${graded.length} graded` : ''}</span>
					<div class="spacer"></div>${v.ended ? '' : '<button class="ghost small" id="bt-forfeit">Forfeit</button>'}</div>
				${activeCard(theirActive, 'theirs')}
				${benchRow(v.theirs, 'theirs', v.preview.theirs)}
				${fieldLine(v.field) ? `<div class="field-line hint">${fieldLine(v.field)}</div>` : ''}
				${myActive || !v.ended ? activeCard(myActive, 'mine') : ''}
				${benchRow(v.mine, 'mine')}
				${controls(v)}
			</div>
			<div class="card battle-log" id="bt-log">${logHtml(v)}</div>
		</div>
		${v.ended ? reviewHtml(v) : liveGrades() && graded.length ? latestHtml(v) : ''}`;
	const el = $('#bt-log');
	if (el) el.scrollTop = keepLog && !atBottom ? scroll : el.scrollHeight;
}

/** During the battle: the last graded decision, short. */
function latestHtml(v) {
	const d = [...v.decisions].reverse().find(x => x.status === 'done');
	return `<div class="card"><h3>Last graded: turn ${d.turn}</h3>${decisionDetail(d)}</div>`;
}

/** One decision in full: what it was worth, the best option, and how both fare against their likely replies. */
function decisionDetail(d) {
	const v = verdictOf(d);
	const mine = d.options.find(o => o.choice === d.choice);
	const best = d.options[0];
	const noisy = d.loss > 0 && d.loss < 1.96 * d.lossSe;
	const replies = (best.vsReplies || []).map((r, j) => {
		const you = mine?.vsReplies?.[j]?.value;
		const p = d.replies.find(x => x.label === r.label)?.p || 0;
		return `<tr><td>${esc(r.label)}</td><td class="num">${pct(p)}</td><td class="num">${you === undefined ? '' : pct(you)}</td>${mine === best ? '' : `<td class="num">${pct(r.value)}</td>`}</tr>`;
	}).join('');
	const top = d.options.slice(0, 6);
	if (mine && !top.includes(mine)) top.push(mine);
	return `<div class="verdict-head"><span class="verdict-label ${v.cls}">${v.label}</span>
		<span>You chose <b>${esc(d.label)}</b> (wins about ${pct(d.value)})${mine === best || d.loss < 0.001 ? ', as good as any option.' :
			`; <b>${esc(best.label)}</b> wins about ${pct(best.value)}. It cost ${pts(d.loss)} ± ${pts(1.96 * d.lossSe)} points${noisy ? ' (within the noise)' : ''}.`}</span></div>
		<div class="verdict-grid">
			<div><h3>Their likely replies</h3><table class="mini"><thead><tr><th>If they…</th><th class="num">How likely</th><th class="num">You</th>${mine === best ? '' : `<th class="num">${esc(best.label)}</th>`}</tr></thead>
				<tbody>${replies}</tbody></table></div>
			<div><h3>Your options</h3><table class="mini"><thead><tr><th>#</th><th>Option</th><th class="num">Win</th><th class="num">Cost</th></tr></thead><tbody>
				${top.map(o => `<tr class="${o === mine ? 'mine' : ''}"><td>${d.options.indexOf(o) + 1}</td><td>${esc(o.label)}</td><td class="num">${pct(o.value)}</td>
					<td class="num">${o.loss < 0.001 ? '' : `−${pts(o.loss)} <span class="muted">±${pts(1.96 * o.lossSe)}</span>`}</td></tr>`).join('')}
			</tbody></table></div>
		</div>`;
}

function summary(v) {
	const graded = v.decisions.filter(d => d.status === 'done');
	const counts = new Map();
	for (const d of graded) {
		const verdict = verdictOf(d);
		counts.set(verdict, (counts.get(verdict) || 0) + 1);
	}
	// win chance given up per decision, on average (costs inside the noise count as zero). Not a sum: costs at
	// different turns are measured from different positions and don't add up to a win rate.
	const cost = graded.length ? graded.reduce((s, d) => s + (d.loss >= 0.02 && d.loss >= 1.96 * d.lossSe ? d.loss : 0), 0) / graded.length : 0;
	return {graded, counts, cost};
}

function reviewHtml(v) {
	const {graded, counts, cost} = summary(v);
	const left = gradingLeft(v);
	const errors = graded.filter(d => d.loss >= 0.02 && d.loss >= 1.96 * d.lossSe).sort((a, b) => b.loss - a.loss);
	const result = v.winner === 'you' ? '<span class="good">You won.</span>' : v.winner === 'ai' ? '<span class="bad">You lost.</span>' : 'A tie.';
	return `<div class="card verdict">
		<div class="verdict-head"><span class="verdict-label">${result}</span>
			<span>${graded.length} decision${graded.length === 1 ? '' : 's'} graded${left ? `, ${left} still grading…` : ''} ·
			${[...VERDICTS, UNCLEAR, DECIDED].filter(x => counts.get(x)).map(x => `<span class="${x.cls}">${counts.get(x)} ${x.label.toLowerCase()}</span>`).join(' · ')}
			${graded.length ? ` · on average <b>${pts(cost)}</b> points of win chance given up per decision` : ''}</span></div>
		${game.draft ? `<p>Your draft: <span class="${game.draft.cls}">${esc(game.draft.label)}</span>${game.draft.loss > 0.001 ? `, it cost ${pts(game.draft.loss)} points before the battle started` : ''}.</p>` : ''}
		${errors.length ? `<h3>Your biggest errors</h3>` : graded.length && !left ? '<p>No decision cost a clear 2 points or more. Well played.</p>' : ''}
		<div class="review-list">${errors.slice(0, 5).map(d => `<div class="review-item"><h3>Turn ${d.turn}${d.forced ? ' (switch-in)' : ''}</h3>${decisionDetail(d)}</div>`).join('')}</div>
		<details><summary>Every decision (${v.decisions.length})</summary>
			<table class="mini"><thead><tr><th>Turn</th><th>You</th><th>Verdict</th><th>Best</th><th class="num">Cost</th></tr></thead><tbody>
			${v.decisions.map(d => {
				if (d.status !== 'done') return `<tr><td>${d.turn}</td><td>${esc(d.label)}</td><td class="muted">${d.status === 'only' ? 'only option' : d.status === 'error' ? 'not graded' : 'grading…'}</td><td></td><td></td></tr>`;
				const verdict = verdictOf(d);
				return `<tr><td>${d.turn}</td><td>${esc(d.label)}</td><td class="${verdict.cls}">${verdict.label}</td><td>${d.loss < 0.001 ? '' : esc(d.options[0].label)}</td>
					<td class="num">${d.loss < 0.001 ? '' : `${pts(d.loss)} <span class="muted">±${pts(1.96 * d.lossSe)}</span>`}</td></tr>`;
			}).join('')}</tbody></table></details>
		<p class="hint">Each decision was graded from your side of the table: their unseen sets and back Pokémon were re-drawn from
			the meta 8 times (32 when a cost of 2 points or more was still inside the noise), and every (your option, their reply)
			pair was played to the end 8 times by the fast AI. A value is the win chance against their best mix of replies. The fast AI misjudges
			some positions by a point or two, so costs under 2 points are not counted as errors. The AI opponent sees your sets (as in all
			the simulations), so it is a little stronger than a human who doesn't.</p>
		<div class="draft-actions">
			<button class="primary" id="bt-again">Rematch (new opponent)</button>
			<button class="ghost" id="bt-same">Same opponent again</button>
		</div>
	</div>`;
}

function record(g) {
	if (g.recorded || !g.view.ended) return;
	g.recorded = true;
	const {graded, counts, cost} = summary(g.view);
	const errors = graded.filter(d => d.loss >= 0.02 && d.loss >= 1.96 * d.lossSe).sort((a, b) => b.loss - a.loss);
	history.push({
		at: Date.now(), team: g.team.label, theirs: g.theirs, ai: g.view.ai, winner: g.view.winner, turns: g.view.turn,
		graded: graded.length, mistakes: (counts.get(VERDICTS[2]) || 0) + (counts.get(VERDICTS[3]) || 0), cost,
		worst: errors[0] ? `Turn ${errors[0].turn}: ${errors[0].label} (best ${errors[0].options[0].label}, −${pts(errors[0].loss)})` : '',
		draft: g.draft ? g.draft.label : '',
	});
	saveHistory();
	renderHistory();
}

function renderHistory() {
	const box = $('#bt-history');
	if (!history.length) {
		box.innerHTML = '';
		return;
	}
	const recent = history.slice(-20).reverse();
	const wins = recent.filter(h => h.winner === 'you').length;
	const avgCost = recent.reduce((s, h) => s + h.cost, 0) / recent.length;
	box.innerHTML = `<div class="card"><h3>Your last ${recent.length} battles</h3>
		<p>${wins} won · on average <b>${pts(avgCost)}</b> points of win chance given up per decision</p>
		<div class="table-scroll"><table class="mini"><thead><tr><th>When</th><th>vs</th><th>AI</th><th>Result</th><th class="num">Errors</th><th class="num" title="Average points of win chance given up per decision">Per decision</th><th>Worst</th></tr></thead><tbody>
		${recent.map(h => `<tr><td>${new Date(h.at).toLocaleString([], {month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'})}</td>
			<td class="muted">${esc(h.theirs.join(', '))}</td><td>${h.ai === 'strong' ? 'Strong' : 'Normal'}</td>
			<td class="${h.winner === 'you' ? 'good' : h.winner === 'ai' ? 'bad' : ''}">${h.winner === 'you' ? 'Won' : h.winner === 'ai' ? 'Lost' : 'Tie'}</td>
			<td class="num">${h.mistakes}</td><td class="num">${pts(h.cost)}</td><td class="muted why-cell">${esc(h.worst)}${h.draft ? ` · draft: ${esc(h.draft)}` : ''}</td></tr>`).join('')}
		</tbody></table></div>
		<button class="ghost small" id="bt-clear-history">Clear history</button></div>`;
}

// ------------------------------------------------------------------ input

function onKey(ev) {
	if (!game || !game.view || $('#battle').hidden || ev.ctrlKey || ev.metaKey || ev.altKey) return;
	if (/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName)) return;
	const r = game.view.request;
	const digit = /^Digit([1-6])$/.exec(ev.code);
	if (r && r.kind === 'preview') {
		if (digit && Number(digit[1]) <= game.view.preview.mine.length) togglePreview(Number(digit[1]) - 1);
		else if (ev.key === 'Enter' && previewPick.length === 3) submitPreview();
		else return;
	} else if (r && digit) {
		const n = Number(digit[1]);
		const btns = [...document.querySelectorAll('#bt-board [data-choice]')];
		const target = n <= 4 ? btns.find(b => b.dataset.choice === `move ${n}`) : btns.filter(b => b.dataset.choice.startsWith('switch'))[n - 5];
		if (!target || target.disabled) return;
		pick(target.dataset.choice);
	} else if (r && (ev.key === 'm' || ev.key === 'M') && r.canMega) {
		game.mega = !game.mega;
		renderBoard({keepLog: true});
	} else return;
	ev.preventDefault();
}

function pick(choice) {
	if (choice.startsWith('move') && game.mega && game.view.request.canMega) choice += ' mega';
	choose(choice);
}

function togglePreview(i) {
	const at = previewPick.indexOf(i);
	if (at >= 0) previewPick.splice(at, 1);
	else if (previewPick.length < 3) previewPick.push(i);
	renderBoard();
}

function submitPreview() {
	const n = game.view.preview.mine.length;
	const rest = [...Array(n).keys()].filter(i => !previewPick.includes(i));
	choose('team ' + [...previewPick, ...rest].map(i => i + 1).join(''));
}

/** From Draft practice: play the picked three against the same opponent (the AI makes its own team preview pick). */
export function playOut({label, body, theirs, pick, draft}) {
	begin({label, body}, theirs, {pick, draft});
}

export function initBattle(ctx) {
	results = ctx.results;
	getBuiltTeams = ctx.getBuiltTeams;
	getStrongest = ctx.getStrongest;
	entryById = new Map(results.entries.map(e => [e.id, e]));
	entryByKey = new Map();
	for (const e of results.entries) if (!e.megaItem || !entryByKey.has(key(e.species))) entryByKey.set(key(e.species), e);
	fetch('data/ladder-teams.json').then(r => r.ok ? r.json() : null).then(t => {
		if (t && Array.isArray(t.teams)) ladderTeams = t.teams.filter(x => x.species.every(sp => entryByKey.has(key(sp))));
	}).catch(() => {});
	document.addEventListener('keydown', onKey);
	renderSetup();
	renderHistory();
	$('#bt-team').addEventListener('change', renderSetup);
	$('#bt-opp').addEventListener('change', renderSetup);
	$('#bt-live').addEventListener('change', ev => {
		try { localStorage.setItem(LIVE_KEY, ev.target.checked ? 'on' : 'off'); } catch {}
		renderBoard({keepLog: true});
	});
	$('#bt-start').addEventListener('click', start);
	$('#bt-board').addEventListener('click', ev => {
		const c = ev.target.closest('[data-choice]');
		if (c && !c.disabled) { pick(c.dataset.choice); return; }
		const p = ev.target.closest('[data-pslot]');
		if (p) { togglePreview(Number(p.dataset.pslot)); return; }
		if (ev.target.closest('#bt-preview-go')) submitPreview();
		if (ev.target.closest('#bt-forfeit')) forfeit();
		if (ev.target.closest('#bt-again')) begin(game.team, randomOpponent());
		if (ev.target.closest('#bt-same')) begin(game.team, game.theirs);
	});
	$('#bt-board').addEventListener('change', ev => {
		if (ev.target.id === 'bt-mega') game.mega = ev.target.checked;
	});
	$('#bt-history').addEventListener('click', ev => {
		if (!ev.target.closest('#bt-clear-history') || !confirm('Clear your battle practice history?')) return;
		history = [];
		saveHistory();
		renderHistory();
	});
	return {refresh: renderSetup, playOut};
}
