// Should Sleeper's and ESPN's projections count equally? Tests a weight per position on seasons it was not fitted on.
// Read-only: public GET requests only. HISTORY_CACHE=<dir> keeps downloads.
// Usage: node --no-warnings tools/weighttest.mjs 2023:18 2024:18 2025:18 2026:14
import { loadPlayers, loadSeasons } from './history.mjs';
import { PPR } from './backtest.mjs';
import { fantasyPoints } from '../src/scoring.js';
import { blendProjection } from '../src/projections.js';

const MIN = { QB: 10, RB: 5, WR: 5, TE: 5, K: 4, DEF: 3 }, POS = Object.keys(MIN), W = Array.from({ length: 21 }, (_, i) => i / 20);
const seasons = process.argv.slice(2).map(a => a.split(':').map(Number)), { players } = await loadPlayers(), rows = [];
for (const wk of await loadSeasons(seasons)) for (const [id, s] of Object.entries(wk.sp)) {
  const pos = players[id]?.p, st = wk.st[id];
  if (!MIN[pos] || !(st?.gp > 0) || !Object.keys(s).some(k => PPR[k]) || !wk.es[id]) continue;
  const b = blendProjection(s, wk.es[id], PPR, pos);
  if ((b.sleeper + b.espn) / 2 >= MIN[pos]) rows.push({ season: wk.season, w: wk.w, pos, s: b.sleeper, e: b.espn, y: fantasyPoints(st, PPR, pos, { actual: true }) });
}
const val = (r, w) => w * r.s + (1 - w) * r.e; // w = Sleeper's share
const rmse = (l, wOf) => Math.sqrt(l.reduce((t, r) => t + (r.y - val(r, wOf(r))) ** 2, 0) / l.length);
const fit = l => W.reduce((best, w) => { const e = rmse(l, () => w); return e < best[0] ? [e, w] : best; }, [Infinity])[1];
const group = p => (['RB', 'WR', 'TE'].includes(p) ? 'FLEX' : p);
/** Of the same-week pairs the two versions order differently, how often the new one is right (this is all that changes advice). */
function flips(l, wOf) {
  const by = {}; let n = 0, right = 0, pts = 0;
  for (const r of l) (by[`${r.season}:${r.w}:${group(r.pos)}`] ||= []).push({ y: r.y, a: val(r, 0.5), b: val(r, wOf(r)) });
  for (const g of Object.values(by)) for (let i = 0; i < g.length; i++) for (let j = i + 1; j < g.length; j++) {
    const x = g[i], z = g[j]; if ((x.a - z.a) * (x.b - z.b) >= 0) continue;
    const d = x.b > z.b ? x.y - z.y : z.y - x.y; n++; pts += d; right += d > 0 ? 1 : d === 0 ? 0.5 : 0;
  }
  return { n, right: n ? 100 * right / n : 0, pts: n ? pts / n : 0 };
}
console.log('rows', rows.length, seasons.map(([s]) => `${s}: ${rows.filter(r => r.season === s).length}`).join('  '));
console.log('\nbest Sleeper share by season (RMSE), then all seasons');
for (const p of POS) console.log(p.padEnd(4), seasons.map(([s]) => `${s} ${fit(rows.filter(r => r.pos === p && r.season === s)).toFixed(2)}`).join('  '), ' all', fit(rows.filter(r => r.pos === p)).toFixed(2));
console.log('\nleft-out season: weights fitted on the other seasons');
let tot = { n: 0, right: 0, pts: 0 };
for (const [s] of seasons) {
  const train = rows.filter(r => r.season !== s), test = rows.filter(r => r.season === s), w = Object.fromEntries(POS.map(p => [p, fit(train.filter(r => r.pos === p))])), f = flips(test, r => w[r.pos]);
  tot.n += f.n; tot.right += f.right * f.n; tot.pts += f.pts * f.n;
  console.log(s, 'RMSE equal', rmse(test, () => 0.5).toFixed(3), 'weighted', rmse(test, r => w[r.pos]).toFixed(3), '| changed pairs', f.n, `right ${f.right.toFixed(1)}%  avg ${f.pts.toFixed(2)} pts |`, POS.map(p => { const t = test.filter(r => r.pos === p); return `${p} ${(rmse(t, () => 0.5) - rmse(t, () => w[p])).toFixed(3)}`; }).join(' '));
}
console.log(`all left-out seasons: changed pairs ${tot.n}, right ${(tot.right / tot.n).toFixed(1)}%, avg ${(tot.pts / tot.n).toFixed(2)} pts (RMSE change per position above: positive = weighted is better)`);
