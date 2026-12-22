// How much of a starter's production is left one and two seasons later, by age and position (PPR points).
// Produces AGE_CURVE in src/dynasty.js. Players who are out of the league count as 0. Read-only: public GET requests only.
// Usage: node --no-warnings tools/agetest.mjs 2012 2025     (HISTORY_CACHE=<dir> keeps downloads)
import { loadPlayers, cached } from './history.mjs';
import { fetchJson, pool } from '../src/sources.js';
import { mean } from '../src/scoring.js';

const [first, last] = process.argv.slice(2).map(Number), { players } = await loadPlayers(), MIN_PPG = { QB: 14, RB: 9, WR: 9, TE: 7 };
const years = Array.from({ length: last - first + 1 }, (_, i) => first + i), S = {};
await pool(years, 3, async y => { S[y] = await cached(`season-${y}`, async () => Object.fromEntries(Object.entries(await fetchJson(`https://api.sleeper.app/v1/stats/nfl/regular/${y}`)).filter(([id, s]) => s.gp > 0 && ['QB', 'RB', 'WR', 'TE'].includes(players[id]?.p)).map(([id, s]) => [id, { g: s.gp, p: s.pts_ppr || 0 }]))); });
const rows = []; let noBirth = 0;
for (const y of years) for (const [id, s] of Object.entries(S[y])) {
  const pos = players[id].p; if (s.g < 8 || s.p / s.g < MIN_PPG[pos]) continue;
  if (!players[id].born) { noBirth++; continue; }
  const age = (Date.parse(`${y + 1}-01-01`) - Date.parse(players[id].born)) / (365.25 * 864e5), games = y >= 2021 ? 17 : 16;
  const at = k => (S[y + k] ? (S[y + k][id]?.p || 0) / (y + k >= 2021 ? 17 : 16) / (s.p / games) : null); // season total, per team game
  rows.push({ y, id, pos, age: Math.floor(age), one: at(1), two: at(2) });
}
console.log('starter seasons', rows.length, ' without a birth date (left out)', noBirth);
/** Bootstrap by player, because one player gives several seasons. */
function range(l, k) { const g = Object.values(Object.groupBy(l, r => r.id)); let seed = 11; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647, m = []; for (let i = 0; i < 800; i++) { const q = []; for (let j = 0; j < g.length; j++) q.push(...g[Math.floor(rnd() * g.length)]); m.push(mean(q.map(r => r[k]))); } m.sort((a, b) => a - b); return `${Math.round(100 * m[20])}-${Math.round(100 * m[779])}%`; }
const pct = (l, k) => { const q = l.filter(r => r[k] != null); return q.length < 15 ? '—'.padStart(16) : `${String(Math.round(100 * mean(q.map(r => r[k])))).padStart(4)}% (${range(q, k)})`; };
for (const pos of ['QB', 'RB', 'WR', 'TE']) for (const [a, b] of pos === 'QB' ? [[21, 24], [25, 28], [29, 32], [33, 35], [36, 45]] : [[21, 22], [23, 24], [25, 26], [27, 27], [28, 28], [29, 29], [30, 31], [32, 40]]) {
  const l = rows.filter(r => r.pos === pos && r.age >= a && r.age <= b), half = Math.floor((first + last) / 2);
  console.log(pos, `${a}-${b}`.padEnd(6), 'n', String(l.length).padStart(3), ' next season', pct(l, 'one'), ' two seasons', pct(l, 'two'), ' next season, early/late years', [l.filter(r => r.y <= half), l.filter(r => r.y > half)].map(q => { const z = q.filter(r => r.one != null); return z.length ? `${Math.round(100 * mean(z.map(r => r.one)))}%` : '—'; }).join(' / '));
}
console.log('\nAGE_CURVE bands: [oldest age, % left next season, % left two seasons later, cases]');
for (const [pos, ends] of Object.entries({ QB: [35, 99], RB: [24, 26, 27, 99], WR: [24, 26, 29, 99], TE: [24, 27, 31, 99] })) console.log(pos, JSON.stringify(ends.map((e, i) => { const l = rows.filter(r => r.pos === pos && r.age <= e && r.age > (ends[i - 1] ?? 0)), m = k => Math.round(100 * mean(l.filter(r => r[k] != null).map(r => r[k]))); return [e, m('one'), m('two'), l.length]; })));
