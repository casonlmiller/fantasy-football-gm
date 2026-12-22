// Backtest of the pickup rules in src/weekplan.js on real league weeks. Read-only: public GET requests only.
// A: is a projected gain real, and from what size?   B: which bench player is safest to drop?   C: what is a Questionable player worth?
// Usage: node --no-warnings tools/pickuptest.mjs <firstSeason> <lastWeekOfCurrentSeason> <league id> [...]   (HISTORY_CACHE=<dir>)
import { loadPlayers, loadWeek, loadInjuries, cached } from './history.mjs';
import { PPR } from './backtest.mjs';
import { sleeper, pool } from '../src/sources.js';
import { optimizeLineup, starterSlots, fantasyPoints, mean } from '../src/scoring.js';
import { blendProjection } from '../src/projections.js';

const [first, lastWeek, ...ids] = process.argv.slice(2), { players } = await loadPlayers();
const OK = new Set(['QB', 'RB', 'WR', 'TE', 'K', 'DEF']), f = (x, d = 2) => (x == null ? '—' : x.toFixed(d));
const rows = [], drops = [];
/** 95% range of a mean, resampling whole groups (team-seasons or player-weeks share luck). */
function range(items, key, val, n = 1000) {
  const g = Object.values(Object.groupBy(items, key)); let seed = 7; const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  const s = g.map(l => [l.reduce((t, x) => t + val(x), 0), l.length]), m = [];
  for (let k = 0; k < n; k++) { let a = 0, b = 0; for (let i = 0; i < s.length; i++) { const q = s[Math.floor(rnd() * s.length)]; a += q[0]; b += q[1]; } m.push(a / b); }
  m.sort((a, b) => a - b); return `${f(m[Math.floor(n * 0.025)])} to ${f(m[Math.floor(n * 0.975)])}`;
}

for (const firstId of ids) for (let id = firstId; id && id !== '0';) {
  const L = await cached(`league-${id}`, () => sleeper.league(id));
  if (+L.season < +first) break;
  const start = L.settings.playoff_week_start || 15, last = L.status === 'complete' ? Math.min(17, start + 2) : +lastWeek, slots = starterSlots(L.roster_positions), sc = L.scoring_settings;
  const wk = await pool(Array.from({ length: last }, (_, i) => i + 1), 4, async w => {
    const [ms, h] = await Promise.all([cached(`matchups-${id}-${w}`, async () => (await sleeper.matchups(id, w)).map(m => ({ roster_id: m.roster_id, players: m.players, starters: m.starters, points: m.points }))), loadWeek(L.season, w)]);
    const pm = {}, am = {};
    const proj = p => (pm[p] ??= Math.max(0, blendProjection(Object.keys(h.sp[p] || {}).some(k => sc[k]) ? h.sp[p] : null, h.es[p], sc, players[p]?.p).proj ?? 0));
    const act = p => (am[p] ??= h.st[p]?.gp > 0 ? fantasyPoints(h.st[p], sc, players[p]?.p, { actual: true }) : 0);
    const owned = new Set(ms.flatMap(m => m.players || [])), fa = {};
    for (const p of new Set([...Object.keys(h.sp), ...Object.keys(h.es)])) if (!owned.has(p) && OK.has(players[p]?.p) && proj(p) > 0) (fa[players[p].p] ||= []).push(p);
    for (const l of Object.values(fa)) l.sort((a, b) => proj(b) - proj(a));
    return { ms, proj, act, fa };
  });
  for (let w = 3; w <= last; w++) {
    const { ms, proj, act, fa } = wk[w - 1];
    for (const m of ms) {
      if (!(m.points > 0)) continue;
      const mine = m.players.filter(p => OK.has(players[p]?.p)), info = value => p => ({ pos: players[p].fp, value: value(p), locked: false }), empty = slots.map(() => '0');
      const base = optimizeLineup(slots, empty, mine, info(proj)), total = l => l.filter(p => p !== '0').reduce((t, p) => t + act(p), 0), key = `${id}:${m.roster_id}`;
      for (const [pos, list] of Object.entries(fa)) {
        // The best available player at the position, and what he changes this week.
        const o = optimizeLineup(slots, base.optimal, [...mine, list[0]], info(proj)), gain = o.optimal_total - base.optimal_total;
        if (gain >= 0.05) rows.push({ key, season: L.season, w, pos, gain, real: total(o.optimal) - total(base.optimal) });
      }
      if (w + 3 > last) continue;
      // Bench players, and what each really gave over the best free agent at his position in the next three weeks.
      const best = pos => proj(fa[pos]?.[0]) || 0, past = p => { const v = []; for (let k = w - 1; k >= Math.max(1, w - 6); k--) { const x = wk[k - 1].act(p); if (x) v.push(x); } return v.length ? mean(v) : 0; };
      // As in dropOrder: nobody who makes the best lineup in the next two weeks, and those weeks count in the ranking. History only
      // has each week's last projections, so the two later weeks are a little better informed here than they are in the app.
      const next = [w, w + 1].map(k => wk[k]), safe = new Set(next.flatMap(x => optimizeLineup(slots, empty, mine, info(x.proj)).optimal));
      const free = mine.filter(p => !base.optimal.includes(p) && !safe.has(p));
      const bench = free.map(p => {
        const all = [wk[w - 1], ...next], level = all.map(x => x.proj(p)), bar = all.map(x => x.proj(x.fa[players[p].p]?.[0]) || 0);
        const later = [w, w + 1, w + 2, w + 3].map(k => wk[k - 1].act(p)), pos = players[p].p, repl = [w, w + 1, w + 2, w + 3].map(k => { const x = wk[k - 1], q = x.fa[pos]?.[0]; return q ? x.act(q) : 0; });
        const usual = past(p), out = !(proj(p) > 0) && !fa[pos]?.includes(p);
        return { p, pos, over: level.reduce((t, v, i) => t + Math.max(0, v - bar[i]), 0) + (out ? Math.max(0, usual - best(pos)) : 0), sum: level.reduce((t, v) => t + v, 0), usual: usual - best(pos), mix: mean(level.filter(v => v > 0).concat(usual)) - best(pos), proj: proj(p), avg: usual, lost: later.reduce((t, x, i) => t + Math.max(0, x - repl[i]), 0) / 4, pts: mean(later) };
      });
      if (bench.length >= 4) drops.push({ key, season: L.season, redraft: L.settings.type === 0, bench });
    }
  }
  console.error(L.season, L.name, 'through week', last);
  id = L.previous_league_id;
}

console.log('\nA. Best available player per position: projected gain this week against the real one');
for (const [a, b] of [[0.5, 1.5], [1, 1.5], [1.5, 99]]) console.log('DEF by season', `${a}-${b}`, ['2023', '2024', '2025', '2026'].map(s => { const l = rows.filter(r => r.pos === 'DEF' && r.season === s && r.gain >= a && r.gain < b); return `${s} ${f(mean(l.map(r => r.real)))} (n${l.length})`; }).join('  '));
const BINS = [[0.05, 0.5], [0.5, 1], [1, 1.5], [1.5, 2.5], [2.5, 4], [4, 7], [7, 99]];
for (const [name, set] of [['RB/WR/TE', ['RB', 'WR', 'TE']], ['QB', ['QB']], ['K', ['K']], ['DEF', ['DEF']]]) for (const [a, b] of BINS) {
  const l = rows.filter(r => set.includes(r.pos) && r.gain >= a && r.gain < b); if (l.length < 40) continue;
  console.log(name.padEnd(9), `${a}-${b === 99 ? '' : b}`.padEnd(9), 'n', String(l.length).padStart(4), ' projected', f(mean(l.map(r => r.gain))), ' real', f(mean(l.map(r => r.real))), `(${range(l, r => r.key, r => r.real)})`, ` helped ${Math.round(100 * l.filter(r => r.real > 0).length / l.length)}%`);
}

console.log('\nB. Dropping one bench player: points a week lost over the best free agent at his position, the next 4 weeks (lower is better)');
const RULES = {
  'app': (a, b) => a.over - b.over || a.sum - b.sum,
  'app, ties by projections + average': (a, b) => a.over - b.over || a.sum / 3 + a.avg - b.sum / 3 - b.avg,
  'three weeks of projections': (a, b) => a.sum - b.sum,
  'recent average': (a, b) => a.avg - b.avg,
  'projections + average': (a, b) => a.sum / 3 + a.avg - b.sum / 3 - b.avg,
  'usual level over best free agent': (a, b) => a.mix - b.mix,
};
for (const only of [true, false]) {
const set = drops.filter(d => !only || d.redraft);
console.log(only ? '\nredraft leagues (the rule applies as is)' : '\nall leagues (in dynasty the app ranks by trade value first, which has no history)');
const pick = (d, rule) => d.bench.reduce((x, y) => (rule(y, x) < 0 ? y : x));
for (const [name, rule] of Object.entries(RULES)) { const l = set.map(d => ({ key: d.key, season: d.season, v: pick(d, rule) })); console.log(name.padEnd(60), f(mean(l.map(x => x.v.lost))), `(${range(l, x => x.key, x => x.v.lost)})`, ' scored', f(mean(l.map(x => x.v.pts))), ' by season', Object.entries(Object.groupBy(l, x => x.season)).map(([s, q]) => `${s} ${f(mean(q.map(x => x.v.lost)))}`).join('  ')); }
console.log('average bench player'.padEnd(60), f(mean(set.map(d => mean(d.bench.map(b => b.lost))))), ' cases', set.length);
const app = RULES.app;
for (const [name, rule] of Object.entries(RULES)) if (rule !== app) { const l = set.map(d => ({ key: d.key, v: pick(d, app).lost - pick(d, rule).lost, same: pick(d, app).p === pick(d, rule).p })); console.log(`  app minus "${name}"`.padEnd(60), f(mean(l.map(x => x.v))), `(${range(l, x => x.key, x => x.v)})  same player ${Math.round(100 * l.filter(x => x.same).length / l.length)}%`); }
}

console.log('\nC. Questionable players (official report) against players without a tag, by ESPN projection (ESPN keeps it when a player sits)');
const q = [], seasons = [...new Set(rows.map(r => r.season))];
for (const s of seasons) { const inj = await loadInjuries(s); for (let w = 1; w <= (Math.max(...rows.filter(r => r.season === s).map(r => r.w))); w++) { const h = await loadWeek(s, w); for (const [p, line] of Object.entries(h.es)) { const pos = players[p]?.p; if (!['QB', 'RB', 'WR', 'TE'].includes(pos)) continue; const e = blendProjection(null, line, PPR, pos).proj; if (e < 5) continue; const tag = inj[w]?.[p] || null; if (tag && tag !== 'Questionable') continue; const played = h.st[p]?.gp > 0; q.push({ s, key: `${s}:${p}`, tag, e, played, slp: Object.keys(h.sp[p] || {}).some(k => PPR[k]), y: played ? fantasyPoints(h.st[p], PPR, pos, { actual: true }) : 0 }); } } }
for (const [a, b] of [[5, 8], [8, 12], [12, 40]]) for (const tag of ['Questionable', null]) { const l = q.filter(r => r.tag === tag && r.e >= a && r.e < b), pl = l.filter(r => r.played); console.log(`ESPN ${a}-${b}`.padEnd(11), (tag || 'no tag').padEnd(13), 'n', String(l.length).padStart(5), ' played', `${Math.round(100 * pl.length / l.length)}%`, ' projected', f(mean(l.map(r => r.e))), ' scored', f(mean(l.map(r => r.y))), `(${range(l, r => r.key, r => r.y - r.e)} against projection)`, ' when he played', f(mean(pl.map(r => r.y - r.e)))); }
for (const s of seasons) { const g = t => q.filter(r => r.s === s && r.tag === t), gap = l => mean(l.map(r => r.y - r.e)); console.log(s, 'Questionable', f(gap(g('Questionable'))), 'no tag', f(gap(g(null))), 'cost of the tag', f(gap(g('Questionable')) - gap(g(null)))); }

// Would taking points off a Questionable player's projection improve start/sit calls? Fitted on the other seasons, on the app's blend.
const tagged = [];
for (const s of seasons) { const inj = await loadInjuries(s); for (let w = 1; w <= Math.max(...rows.filter(r => r.season === s).map(r => r.w)); w++) { const h = await loadWeek(s, w); for (const [p, line] of Object.entries(h.sp)) { const pos = players[p]?.p; if (!['QB', 'RB', 'WR', 'TE'].includes(pos) || !(h.st[p]?.gp > 0)) continue; const tag = inj[w]?.[p] || null; if (tag && tag !== 'Questionable') continue; const v = blendProjection(Object.keys(line).some(k => PPR[k]) ? line : null, h.es[p], PPR, pos).proj; if (v >= (pos === 'QB' ? 10 : 6)) tagged.push({ s, w, p, g: pos === 'QB' ? 'QB' : 'FLEX', tag, v, y: fantasyPoints(h.st[p], PPR, pos, { actual: true }) }); } } }
const cost = l => { const g = t => l.filter(r => !!r.tag === t); return mean(g(false).map(r => r.y - r.v)) - mean(g(true).map(r => r.y - r.v)); };
console.log('\nPoints a Questionable player who plays falls short, against untagged players, on the blend:', f(cost(tagged)), ' players tagged', tagged.filter(r => r.tag).length);
let N = 0, R = 0, P = 0;
for (const s of seasons) {
  const c = cost(tagged.filter(r => r.s !== s)), t = tagged.filter(r => r.s === s); let n = 0, right = 0, pts = 0;
  for (const wkRows of Object.values(Object.groupBy(t, r => `${r.w}${r.g}`))) for (const a of wkRows.filter(r => r.tag)) for (const b of wkRows.filter(r => !r.tag)) if (a.v > b.v && a.v - c < b.v) { n++; pts += b.y - a.y; right += b.y > a.y ? 1 : b.y === a.y ? 0.5 : 0; }
  const miss = k => Math.sqrt(mean(t.filter(r => r.tag).map(r => (r.y - r.v + k) ** 2)));
  N += n; R += right; P += pts; console.log(s, 'shortfall from other seasons', f(c), ' miss on tagged players', f(miss(0)), '->', f(miss(c)), ' changed calls', n, `right ${(100 * right / n).toFixed(1)}%`, 'avg', f(pts / n), 'pts');
}
console.log('all left-out seasons: changed calls', N, `right ${(100 * R / N).toFixed(1)}%`, 'avg', f(P / N), 'pts');
console.log('Sat out: ESPN still had a projection for', q.filter(r => !r.played).length, 'player-weeks; Sleeper for', q.filter(r => !r.played && r.slp).length);
