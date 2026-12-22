// Report card: advice saved before kickoff, frozen per player, then graded against real scores.
import { D1 } from './d1shim.js';
import { installFetch, fastRetries, net, L1, L2, MY, WEEK, players } from './fixtures.js';
import worker, { ensureSchema } from '../src/index.js';
import { recordLineup, bestPossible } from '../src/grade.js';

installFetch(); fastRetries();
let pass = 0, fail = 0;
function check(name, cond, detail = '') { (cond ? pass++ : fail++); console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`); }
const env = { DB: new D1(), ACCESS_TOKEN: 'tok_test_123456789' };
async function call(name, args = {}) {
  const res = await worker.fetch(new Request(`https://w.example/mcp/${env.ACCESS_TOKEN}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) }), env);
  const r = await res.json();
  if (r.result?.isError) throw new Error(r.result.content[0].text);
  return r.result.structuredContent;
}
const row = async (league, week) => { const r = await env.DB.prepare("SELECT data FROM recommendations WHERE league_id = ? AND week = ? AND kind = 'lineup'").bind(league, week).first(); return r && JSON.parse(r.data); };

// ---- Freezing advice at kickoff ----
{
  await ensureSchema(env);
  const P = { thu: ['WR', 14], wrA: ['WR', 10], wrB: ['WR', 12], rb: ['RB', 9] }, locked = new Set();
  const ctx = { leagueId: 'T', week: 5, sc: { mode: 'regular', season: '2026' }, slots: ['WR', 'WR', 'RB'], myRoster: { starters: ['wrA', 'wrB', 'rb'], players: Object.keys(P) }, playoffs: null,
    pinfo: pid => (P[pid] ? { id: pid, pos: [P[pid][0]], primary: P[pid][0], value: P[pid][1], locked: locked.has(pid) } : null) };
  await recordLineup(env, ctx);
  const a = await row('T', 5);
  check('advice: best lineup is saved before kickoff', [...a.lineup].sort().join() === 'rb,thu,wrB' && !a.late, JSON.stringify(a.lineup));
  // The user leaves the Thursday player on the bench; his game starts. The advice to start him must stand.
  locked.add('thu'); P.thu[1] = 0; P.wrA[1] = 15;
  await recordLineup(env, ctx);
  const b = await row('T', 5);
  check('advice: a player whose game started stays as advised, others follow new projections', b.lineup.includes('thu') && b.lineup.includes('wrA') && !b.lineup.includes('wrB') && b.proj.thu === 14, JSON.stringify(b));
  locked.add('wrA'); locked.add('wrB'); locked.add('rb'); P.wrB[1] = 40;
  const s = await recordLineup(env, ctx);
  check('advice: nothing changes once every game has started', s.skipped && JSON.stringify(await row('T', 5)) === JSON.stringify(b));
  locked.delete('rb'); ctx.week = 6; ctx.myRoster.starters = ['wrA', 'wrB', 'rb'];
  await recordLineup(env, ctx);
  check('advice: first saved after games had started is marked late', (await row('T', 6)).late === true);
  ctx.week = 7; locked.clear(); await recordLineup(env, ctx); ctx.myRoster.players = ['thu', 'wrA', 'rb'];
  await recordLineup(env, ctx);
  check('advice: a player dropped before kickoff is no longer in it', !(await row('T', 7)).lineup.includes('wrB'));
  ctx.week = 8; ctx.playoffs = { plays: false };
  check('advice: none saved for a week without a game', (await recordLineup(env, ctx)).skipped && !(await row('T', 8)));
}
{
  const pos = { q: ['QB'], r1: ['RB'], r2: ['RB'], w: ['WR'], d: ['DEF'] };
  const b = bestPossible(['QB', 'RB', 'FLEX'], Object.keys(pos), { q: 20, r1: 3, r2: 18, w: 11, d: 30 }, p => pos[p]);
  check('best possible lineup respects positions', b.optimal_total === 49 && !b.optimal.includes('d'), JSON.stringify(b.optimal));
}

// ---- Through the app ----
{
  await call('gm_setup', { username: 'testgm' });
  const early = await call('gm_report_card', { league_id: 'L1' });
  check('report: finished weeks are listed without claiming advice that was never saved', early.weeks.length === WEEK - 1 && early.weeks.every(w => w.advised === null && w.actual > 0 && w.best > 0 && w.followed === null) && early.advice === null, `${early.weeks.length} weeks`);
  check('report: the open week is not graded', !early.weeks.some(w => w.week >= WEEK));
  const saved = await row('L1', WEEK);
  check('report: a refresh saves this week\'s advice', saved?.lineup.length === 9 && saved.late === true, JSON.stringify(saved));
  await call('gm_simulate_event', { league_id: 'L1' });
  check('report: a simulated injury never changes the saved advice', JSON.stringify((await row('L1', WEEK)).lineup) === JSON.stringify(saved.lineup));

  // Pretend it had been saved from the start of the week, then let the week finish.
  const started = L1.rosters[2].starters, told = started.map(p => (p === MY.wr2 ? MY.benchWr : p));
  await env.DB.prepare("UPDATE recommendations SET data = ? WHERE league_id = 'L1' AND week = ?").bind(JSON.stringify({ ...saved, late: false, lineup: told }), WEEK).run();
  const m = L1.matchups[WEEK].find(x => x.roster_id === 3);
  m.players_points = Object.fromEntries(m.players.map(p => [p, 5])); m.players_points[MY.wr2] = 3; m.players_points[MY.benchWr] = 17; m.players_points[MY.bench4] = 30; m.points = 43; m.starters = started;
  net.week = WEEK + 1;
  await call('gm_refresh', { full: true });
  const rc = await call('gm_report_card', { league_id: 'L1' }), w = rc.weeks.at(-1);
  check('report: advised, actual and best are graded once the week is over', w.week === WEEK && w.actual === 43 && w.advised === 57 && w.advice_gain === 14 && w.best >= 57 + 25, JSON.stringify(w));
  check('report: names who was advised and who started instead', w.followed === false && w.not_started[0].id === MY.benchWr && w.not_started[0].pts === 17 && w.started_instead[0].id === MY.wr2, JSON.stringify([w.not_started, w.started_instead]));
  check('report: totals cover only weeks with saved advice', rc.advice.weeks === 1 && rc.advice.gain === 14 && rc.advice.better === 1 && rc.totals.weeks === WEEK);

  // Pickups.
  await env.DB.prepare("INSERT INTO recommendations (user_id, league_id, season, week, kind, fingerprint, data, created_at) VALUES ('owner', 'L1', '2026', 9, 'waiver', 'x', ?, '2026-11-01')").bind(JSON.stringify({ add: { id: MY.qb, name: 'A', pos: 'QB' }, drop: { id: MY.bench5, name: 'B', pos: 'RB' }, week_gain: 4 })).run();
  const p = (await call('gm_report_card', { league_id: 'L1' })).pickups.find(x => x.week === 9);
  check('report: pickups are followed for three weeks and marked as made when he joined the team', p.weeks.join() === '9,10,11' && p.made === true && p.add_pts > p.drop_pts, JSON.stringify(p));

  // Fantasy playoffs: stored apart from regular-season scores, so averages and odds do not move.
  for (const L of [L1, L2]) { L.league.settings.playoff_week_start = WEEK; }
  net.week = WEEK + 2;
  await call('gm_refresh', { full: true });
  const kinds = (await env.DB.prepare("SELECT kind FROM snapshots WHERE league_id = 'L1' AND kind LIKE 'pw:%'").all()).results.map(r => r.kind);
  const po = await call('gm_report_card', { league_id: 'L1' });
  check('report: playoff weeks are included', kinds.includes(`pw:${WEEK}`) && po.weeks.some(x => x.playoffs), kinds.join());
  let denied = ''; try { await call('gm_report_card', { league_id: 'nope' }); } catch (e) { denied = e.message; }
  check('report: only for your own leagues', /not one of your connected leagues/.test(denied));
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
