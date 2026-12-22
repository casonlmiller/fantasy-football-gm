// Dynasty mode: draft picks, team direction, aging and trade ideas.
import { D1 } from './d1shim.js';
import { installFetch, fastRetries, net, L2, WEEK } from './fixtures.js';
import worker from '../src/index.js';
import { AGE_CURVE, ageBand, draftPicks, dynastyView } from '../src/dynasty.js';
import { choosePickup } from '../src/weekplan.js';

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
const error = async (...a) => { try { await call(...a); return null; } catch (e) { return e.message; } };

check('age bands cover every age and never improve with the last band', Object.values(AGE_CURVE).every(c => c.at(-1)[0] === 99 && c.at(-1)[2] < c[0][2]));
check('age stages', ageBand('RB', 28).stage === 'aging' && ageBand('RB', 27).stage === 'soon' && ageBand('RB', 23).stage === 'young' && ageBand('WR', 27).stage === 'prime' && ageBand('QB', 22).stage === 'prime' && ageBand('QB', 36).stage === 'aging' && ageBand('K', 30) === null && ageBand('RB', null) === null);
check('pickups: a healthy player within a point beats a Questionable one nobody can cover, but not beyond',
  choosePickup([{ pos: 'WR', week: 4, score: 5, stranded: true }, { pos: 'WR', week: 3.2, score: 3.5, healthy: true }]).week === 3.2
  && choosePickup([{ pos: 'WR', week: 4, score: 5, stranded: true }, { pos: 'WR', week: 2.5, score: 3, healthy: true }]).week === 4);

await call('gm_setup', { username: 'testgm' });
const d = await call('gm_dynasty', { league_id: 'L2' });
check('dynasty: every team ranked by players plus picks', d.available && d.teams.length === 12 && d.teams.every((t, i) => t.rank === i + 1 && t.total === t.players_value + t.picks_value && (!i || t.total <= d.teams[i - 1].total)), JSON.stringify(d.teams[0]));
check('dynasty: my picks include the one I traded for, and only future drafts', d.picks.some(p => p.id === '2027:1:4' && /from Team 4/.test(p.label)) && d.picks.length === 9 && d.picks.every(p => +p.season > 2026 && p.value > 0), JSON.stringify(d.picks.map(p => [p.label, p.value])));
check('dynasty: next year\'s picks depend on the original team\'s standing, later ones do not', d.picks.filter(p => p.season === '2027').every(p => /early|middle|late/.test(p.label)) && d.picks.filter(p => p.season === '2028').every(p => !/early|middle|late/.test(p.label)));
check('dynasty: every pick has exactly one owner', d.teams.reduce((t, x) => t + x.picks_value, 0) > 0 && new Set(d.picks.map(p => p.id)).size === d.picks.length);
const rosters = await call('gm_rosters', { league_id: 'L2' });
check('dynasty: league-wide pick count is teams x rounds x seasons', rosters.teams.reduce((t, x) => t + x.picks.length, 0) === 12 * 4 * 2);
const mine = new Set([...rosters.teams.find(t => t.is_me).players, ...rosters.teams.find(t => t.is_me).picks].map(x => x.id));
const theirs = Object.fromEntries(rosters.teams.map(t => [t.roster_id, new Set([...t.players, ...t.picks].map(x => x.id))]));
check('dynasty: ideas only use pieces each team owns', d.ideas.length > 0 && d.ideas.every(o => o.give.every(x => mine.has(x.id)) && o.get.every(x => theirs[o.partner.roster_id].has(x.id))), `${d.ideas.length} ideas, ${d.me.lane}`);
const ranges = { '1-for-1': [-8, 8], '2-for-1': [4, 20], '1-for-2': [-20, 4] };
check('dynasty: ideas stay inside the stated value range', d.ideas.every(o => { const p = 100 * (o.give_value - o.get_value) / o.get_value, [lo, hi] = ranges[o.kind]; return p >= lo && p <= hi && o.give_value === o.give.reduce((t, x) => t + x.value, 0); }), d.ideas.map(o => `${o.kind} ${o.premium_pct}%`).join(', '));
check('dynasty: 2-for-1 gets the best player in the deal', d.ideas.filter(o => o.kind === '2-for-1').every(o => o.get[0].value > Math.max(...o.give.map(x => x.value))));
check('dynasty: at most two ideas per partner', Object.values(Object.groupBy(d.ideas, o => o.partner.roster_id)).every(l => l.length <= 2));
const re = await call('gm_dynasty', { league_id: 'L1' });
check('dynasty: a redraft league says why there is nothing to show', re.available === false && /redraft/.test(re.reason));

// Trades with picks.
const partner = d.ideas[0].partner.roster_id, them = rosters.teams.find(t => t.roster_id === partner), my = rosters.teams.find(t => t.is_me);
const base = { league_id: 'L2', partner_roster_id: partner, give: [my.players[0].id], get: [them.players[0].id] };
const plain = await call('gm_trade_evaluate', base), withPick = await call('gm_trade_evaluate', { ...base, get_picks: [them.picks[0].id] });
check('trade: a pick adds its market value to its side', withPick.market.get - plain.market.get === them.picks[0].value && withPick.picks.get[0] === them.picks[0].label);
check('trade: picks nobody on that side owns are refused', /not owned/.test(await error('gm_trade_evaluate', { ...base, give_picks: [them.picks[0].id] }) || ''));
check('trade: judged on the lineup while the season is alive', plain.basis === 'lineup');
const only = await call('gm_trade_evaluate', { league_id: 'L2', partner_roster_id: partner, give: [], get: [], give_picks: [my.picks[0].id], get_picks: [them.picks[0].id] });
check('trade: pick for pick works', only.market.give === my.picks[0].value && only.market.get === them.picks[0].value);

// The offseason, and each direction.
net.week = 1; net.seasonType = 'off'; await call('gm_refresh', {});
const off = await call('gm_dynasty', { league_id: 'L2' });
check('dynasty: works in the offseason, with no lineup or week', off.available && off.ideas.length > 0 && off.picks.length === 9);
const offTrade = await call('gm_trade_evaluate', { ...base, get_picks: [them.picks[0].id] });
check('trade: judged on trade value in the offseason', offTrade.basis === 'market' && offTrade.verdict === (offTrade.market.diff_pct >= 8 ? 'Accept' : offTrade.market.diff_pct <= -8 ? 'Decline' : 'Negotiate'), `${offTrade.verdict} ${offTrade.market.diff_pct}%`);
net.week = null; net.seasonType = null;
const me = L2.rosters.find(r => r.owner_id === 'U1'), was = me.settings.fpts;
for (const [fpts, lane, rule] of [
  [9999, 'Contend', o => o.kind !== '1-for-2'],
  [1, 'Rebuild', o => o.get.every(x => x.pick || x.age <= 24) && !o.give.some(x => x.pick)]]) {
  me.settings.fpts = fpts; await call('gm_refresh', {});
  const v = await call('gm_dynasty', { league_id: 'L2' });
  check(`dynasty: ${lane.toLowerCase()} by points, with ideas that fit`, v.me.lane === lane && v.ideas.length > 0 && v.ideas.every(rule), v.ideas.map(o => `${o.kind}: ${o.give.map(x => `${x.pos}${x.age ?? ''}`)} > ${o.get.map(x => `${x.pos}${x.age ?? ''}`)}`).join(' | '));
}
me.settings.fpts = was;
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
