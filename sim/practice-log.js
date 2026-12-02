'use strict';
// Battle log -> readable lines, from one player's side of the table (sim/practice.js). Private lines (|split|) are
// read for the viewer's own Pokémon (exact HP) and the public half for the opponent's (HP in percent).

const STATUS = {brn: 'burned', par: 'paralyzed', slp: 'fell asleep', frz: 'was frozen solid', psn: 'was poisoned', tox: 'was badly poisoned'};
const CURE = {brn: 'burn', par: 'paralysis', slp: 'sleep', frz: 'freeze', psn: 'poison', tox: 'poison'};
const STAT = {atk: 'Attack', def: 'Defense', spa: 'Sp. Atk', spd: 'Sp. Def', spe: 'Speed', accuracy: 'accuracy', evasion: 'evasiveness'};

/**
 * @param log     battle.log
 * @param viewer  0 (p1) or 1 (p2)
 * @returns [{turn, lines: [{text, cls?}]}]  turn 0 holds the lead-in
 */
function formatLog(log, viewer = 0) {
	const mySide = `p${viewer + 1}`;
	const hp = new Map(); // ident -> last HP fraction, for "lost 34%"
	const turns = [{turn: 0, lines: []}];
	const out = (text, cls) => turns[turns.length - 1].lines.push(cls ? {text, cls} : {text});
	const name = ident => {
		const m = /^(p[12])[a-z]?: (.+)$/.exec(ident || '');
		if (!m) return ident || '';
		return m[1] === mySide ? m[2] : `the opposing ${m[2]}`;
	};
	const Name = ident => { const n = name(ident); return n.charAt(0).toUpperCase() + n.slice(1); };
	const mine = ident => String(ident || '').startsWith(mySide);
	const frac = s => {
		const m = /^(\d+)\/(\d+)/.exec(s || '');
		if (!m) return /^0( |$)/.test(s || '') ? 0 : null;
		return Number(m[1]) / Number(m[2]);
	};
	const from = parts => {
		const f = parts.find(p => p.startsWith('[from]'));
		if (!f || /^\[from\] pokemon:/.test(f)) return ''; // e.g. Disguise busting: "[from] pokemon: Mimikyu-Busted"
		return f.replace('[from] ', '').replace(/^(item|ability|move): /, '');
	};

	for (let i = 0; i < log.length; i++) {
		let line = log[i];
		if (line.startsWith('|split|')) {
			line = line.slice(7) === mySide ? log[i + 1] : log[i + 2];
			i += 2;
		}
		const parts = line.split('|').slice(1);
		const [tag, a, b, c] = parts;
		const src = from(parts);
		switch (tag) {
		case 'turn':
			turns.push({turn: Number(a), lines: []});
			break;
		case 'switch': case 'drag': {
			const f = frac(c);
			hp.set(a.slice(0, 2) + a.slice(3), f);
			const who = mine(a) ? 'You' : 'They';
			out(`${tag === 'drag' ? `${Name(a)} was dragged out` : `${who} sent out ${b.split(',')[0]}`}${f !== null && f < 1 ? ` (${Math.round(f * 100)}%)` : ''}.`, 'switch');
			break;
		}
		case 'move':
			out(`${Name(a)} used ${b}!${src ? ` (${src})` : ''}`, mine(a) ? 'mine' : 'theirs');
			break;
		case '-damage': case '-heal': case '-sethp': {
			const key = a.slice(0, 2) + a.slice(3);
			const before = hp.get(key), after = frac(b);
			hp.set(key, after);
			if (after === null) break;
			const delta = before === undefined || before === null ? null : Math.round(100 * Math.abs(after - before));
			const exact = mine(a) && /^\d+\/\d+/.test(b) ? ` (${b.split(' ')[0]})` : '';
			const why = src ? ` from ${src}` : '';
			if (tag === '-damage') out(`${Name(a)} lost ${delta === null ? '' : `${delta}% `}of its HP${why}: ${Math.round(after * 100)}% left${exact}.`, 'dmg');
			else out(`${Name(a)} restored ${delta === null ? '' : `${delta}% `}HP${why}: ${Math.round(after * 100)}%${exact}.`, 'heal');
			break;
		}
		case 'faint':
			out(`${Name(a)} fainted!`, 'faint');
			break;
		case '-supereffective': out('It’s super effective!'); break;
		case '-resisted': out('It’s not very effective…'); break;
		case '-immune': out(`It doesn’t affect ${name(a)}…`); break;
		case '-crit': out('A critical hit!'); break;
		case '-miss': out(`${Name(b || a)} avoided the attack!`); break;
		case '-fail': out(`But it failed!${b ? ` (${b.replace('move: ', '')})` : ''}`); break;
		case '-status': out(`${Name(a)} ${STATUS[b] || `got ${b}`}${src ? ` (${src})` : ''}.`, 'status'); break;
		case '-curestatus': out(`${Name(a)} was cured of its ${CURE[b] || b}.`); break;
		case '-boost': case '-unboost': {
			const n = Number(c);
			const how = n >= 3 ? 'rose drastically' : n === 2 ? 'rose sharply' : 'rose';
			const down = n >= 3 ? 'fell severely' : n === 2 ? 'fell harshly' : 'fell';
			if (n) out(`${Name(a)}’s ${STAT[b] || b} ${tag === '-boost' ? how : down}${src ? ` (${src})` : ''}.`);
			break;
		}
		case '-setboost': out(`${Name(a)} maximized its ${STAT[b] || b}!`); break;
		case '-clearallboost': out('All stat changes were eliminated!'); break;
		case '-clearboost': out(`${Name(a)}’s stat changes were removed.`); break;
		case '-weather':
			if (a === 'none') out('The weather cleared.');
			else if (!parts.includes('[upkeep]')) out(`Weather: ${a}${src ? ` (${src})` : ''}.`);
			break;
		case '-fieldstart': out(`${a.replace('move: ', '')} began.`); break;
		case '-fieldend': out(`${a.replace('move: ', '')} ended.`); break;
		case '-sidestart': out(`${a.startsWith(mySide) ? 'Your side' : 'Their side'}: ${b.replace('move: ', '')} set.`); break;
		case '-sideend': out(`${a.startsWith(mySide) ? 'Your side' : 'Their side'}: ${b.replace('move: ', '')} ended.`); break;
		case '-start': {
			const what = b.replace(/^(move|ability|item): /, '');
			if (/^fallen\d/.test(what)) break; // Supreme Overlord's counter
			if (what === 'typechange') out(`${Name(a)} became ${c} type.`);
			else out(`${Name(a)}: ${what}${src ? ` (${src})` : ''}.`);
			break;
		}
		case '-end': out(`${Name(a)}: ${b.replace(/^(move|ability|item): /, '')} ended.`); break;
		case '-item': out(`${Name(a)} has ${b}${src ? ` (${src})` : ''}.`); break;
		case '-enditem': out(`${Name(a)}’s ${b} ${parts.includes('[eat]') ? 'was eaten' : 'was used up'}.`); break;
		case '-ability': out(`${Name(a)}’s ${b}.`); break;
		case '-mega': out(`${Name(a)} Mega Evolved!`, 'mega'); break;
		case '-activate': out(`${Name(a)}: ${b.replace(/^(move|ability|item): /, '')}.`); break;
		case '-singleturn': out(`${Name(a)}: ${b.replace(/^move: /, '')}.`); break;
		case '-prepare': out(`${Name(a)} is preparing ${b}.`); break;
		case '-hitcount': out(`Hit ${b} time${b === '1' ? '' : 's'}.`); break;
		case '-transform': out(`${Name(a)} transformed into ${name(b)}.`); break;
		case 'cant': out(`${Name(a)} couldn’t move (${String(b).replace(/^(move|ability): /, '')}).`); break;
		case '-message': out(a); break;
		case 'win': out(`${a === 'You' && viewer === 0 ? 'You win!' : `${a} won the battle.`}`, 'win'); break;
		case 'tie': out('The battle ended in a tie.', 'win'); break;
		default: break;
		}
	}
	return turns.filter(t => t.turn === 0 ? t.lines.length : true);
}

module.exports = {formatLog};
