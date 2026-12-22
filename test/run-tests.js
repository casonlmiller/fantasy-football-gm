// End-to-end tests against the real Worker code with D1 on SQLite and a mocked network.
import { readFileSync } from 'node:fs';
import { D1 } from './d1shim.js';
import { installFetch, fastRetries, net, L1, L1P, L2, MY, players, LOCKED_TEAMS, BYE_TEAMS, WEEK, schedule } from './fixtures.js';
import worker, { handleRpc } from '../src/index.js';
import { SCHEMA } from '../src/schema.js';
import { fantasyPoints, optimizeLineup, eligible } from '../src/scoring.js';
import { localParts, inWindow } from '../src/time.js';
import { route } from '../src/notify.js';
import { DEFAULT_SETTINGS } from '../src/store.js';
import { blendProjection, espnStatLine } from '../src/projections.js';
import { finalWeek, planSummary, choosePickup, lookAhead } from '../src/weekplan.js';
import { upsertAlert } from '../src/alerts.js';
import { playoffStatus, lastWeekStakes, stakesText } from '../src/playoffs.js';
import { playoffOdds, matchupScore, strategy } from '../src/analysis.js';
import { teamOutlook, winChance } from '../src/odds.js';
import { tradeWindow, positionalStrength } from '../src/analysis.js';
import { gamePlan, flexibleOrder, planText } from '../src/gameplan.js';
import { trackRecord, likelyRange, outlook, TRACK_RECORD } from '../src/calibration.js';

installFetch(); fastRetries();
const env = { DB: new D1(), ACCESS_TOKEN: 'tok_test_123456789', RESEND_API_KEY: 're_test', ALERT_EMAIL_TO: 'me@example.com', EMAIL_FROM: 'Fantasy GM <onboarding@resend.dev>', DASHBOARD_URL: 'https://claude.ai/test' };
let pass = 0, fail = 0; const results = [];
function check(name, cond, detail = '') { (cond ? pass++ : fail++); results.push(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`); }
async function mcp(method, params) {
  const res = await worker.fetch(new Request(`https://w.example/mcp/${env.ACCESS_TOKEN}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }), env);
  return res.json();
}
async function call(name, args = {}) {
  const r = await mcp('tools/call', { name, arguments: args });
  if (r.result?.isError) throw new Error(r.result.content[0].text);
  return r.result.structuredContent;
}

check('schema.js matches schema.sql', SCHEMA === readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));

// ---- Unit: scoring ----
{
  const ppr = { pass_yd: 0.04, pass_td: 4, rec: 1, rec_yd: 0.1, rec_td: 6, rush_yd: 0.1, bonus_rec_te: 0.5, pts_allow_0: 10, pts_allow_14_20: 1, sack: 1, bonus_rec_yd_100: 3 };
  check('PPR WR line scores correctly', fantasyPoints({ rec: 7, rec_yd: 95, rec_td: 1 }, ppr, 'WR') === 22.5);
  check('TE premium applied only to TE', fantasyPoints({ rec: 4 }, ppr, 'TE') === 6 && fantasyPoints({ rec: 4 }, ppr, 'WR') === 4);
  check('DEF points-allowed tier derived', fantasyPoints({ pts_allow: 17, sack: 3 }, ppr, 'DEF') === 4);
  check('Yardage bonus only on actual stats', fantasyPoints({ rec_yd: 120 }, ppr, 'WR', { actual: true }) === 15 && fantasyPoints({ rec_yd: 120 }, ppr, 'WR', { actual: false }) === 12);
}
// ---- Unit: optimizer ----
{
  const info = { a: { pos: ['QB'], value: 20 }, b: { pos: ['RB'], value: 15 }, c: { pos: ['RB'], value: 9 }, d: { pos: ['WR'], value: 14 }, e: { pos: ['WR'], value: 11 }, f: { pos: ['TE'], value: 8 }, g: { pos: ['RB'], value: 12, locked: true }, h: { pos: ['WR'], value: 13 } };
  const slots = ['QB', 'RB', 'WR', 'FLEX', 'SUPER_FLEX'];
  const r = optimizeLineup(slots, ['a', 'c', 'e', 'f', '0'], Object.keys(info), pid => info[pid]);
  check('optimizer: every optimal player eligible for its slot', r.optimal.every((pid, i) => pid === '0' || eligible(slots[i], info[pid].pos)));
  check('optimizer: locked bench player is not moved in', !r.optimal.includes('g'));
  check('optimizer: picks the true optimum', r.optimal_total === 20 + 15 + 14 + 13 + 11, `got ${r.optimal_total}`);
  const r2 = optimizeLineup(slots, ['a', 'g', 'e', 'f', '0'], Object.keys(info), pid => info[pid]);
  check('optimizer: locked starter stays in place', r2.optimal[1] === 'g');
  // Two swaps at once at different positions, plus one that goes through a slot shift (real CFFL case, 2026-12-15).
  const P = { qb1: ['QB', 16.8], qb2: ['QB', 21.5], rb1: ['RB', 8.9], wr1: ['WR', 13], wr2: ['WR', 12.2] };
  const inf = pid => ({ pos: [P[pid][0]], value: P[pid][1], locked: false });
  const r3 = optimizeLineup(['QB', 'WR', 'FLEX'], ['qb1', 'wr1', 'rb1'], Object.keys(P), inf);
  const pair = (r, id) => r.changes.find(c => c.start === id)?.bench;
  check('changes pair each newcomer with the player he replaces', pair(r3, 'qb2') === 'qb1' && pair(r3, 'wr2') === 'rb1' && r3.changes.every(c => c.gain >= 0), JSON.stringify(r3.changes));
  const r4 = optimizeLineup(['RB', 'FLEX'], ['rb1', 'te1'], ['rb1', 'te1', 'te2', 'rb2'], pid => ({ rb1: { pos: ['RB'], value: 9 }, te1: { pos: ['TE'], value: 5 }, te2: { pos: ['TE'], value: 4 }, rb2: { pos: ['RB'], value: 12 } }[pid]));
  check('changes follow a starter who only shifts slots', pair(r4, 'rb2') === 'te1' && r4.changes.length === 1 && r4.changes[0].gain === r4.gain, JSON.stringify(r4.changes));
}
{
  const P = { te1: ['TE', 15], te2: ['TE', 8], te3: ['TE', 8], rb1: ['RB', 12], rb2: ['RB', 11], rb3: ['RB', 10], rb4: ['RB', 10] };
  const st = positionalStrength({ slots: ['RB', 'TE', 'FLEX', 'FLEX'], pinfo: id => ({ primary: P[id][0], ros: P[id][1] }), rosters: [{ roster_id: 1, players: ['te1', 'rb1', 'rb2'] }, { roster_id: 2, players: ['te2', 'te3', 'rb3', 'rb4'] }] }).teams;
  check('position strength: one good TE beats two average ones', st[1].by_pos.TE.starters === 15 && st[2].by_pos.TE.starters === 8 && st[1].strengths.includes('TE') && !st[1].weaknesses.includes('TE'), JSON.stringify(st[1].by_pos.TE));
}
// ---- Unit: time ----
{
  const before = localParts(new Date('2026-11-01T05:30:00Z'), 'America/New_York');
  const after = localParts(new Date('2026-11-01T06:30:00Z'), 'America/New_York');
  check('DST: 1:30 EDT then 1:30 EST on fall-back day', before.h === 1 && after.h === 1 && before.mi === 30 && after.mi === 30);
  check('quiet hours wrap midnight', inWindow(23 * 60, '22:30', '07:00') && inWindow(60, '22:30', '07:00') && !inWindow(12 * 60, '22:30', '07:00'));
  const s = { ...DEFAULT_SETTINGS, timezone: 'America/New_York' };
  const night = Date.parse('2026-11-20T04:00:00Z'); // 11pm ET
  check('routing: important held during quiet hours, critical sent', route(s, { severity: 'important', category: 'lineup' }, night) === 'queued_digest' && route(s, { severity: 'critical', category: 'lineup' }, night) === 'send');
  check('routing: info always goes to digest', route(s, { severity: 'info', category: 'transaction' }, Date.parse('2026-11-20T17:00:00Z')) === 'queued_digest');
}

// ---- MCP protocol + auth ----
{
  const bad = await worker.fetch(new Request('https://w.example/mcp/wrong', { method: 'POST', body: '{}' }), env);
  check('wrong token -> 404', bad.status === 404);
  const get = await worker.fetch(new Request(`https://w.example/mcp/${env.ACCESS_TOKEN}`), env);
  check('GET on MCP endpoint -> 405', get.status === 405);
  const init = await mcp('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  check('MCP initialize', init.result?.protocolVersion === '2025-06-18' && init.result?.capabilities?.tools);
  const notif = await worker.fetch(new Request(`https://w.example/mcp/${env.ACCESS_TOKEN}`, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) }), env);
  check('MCP notification -> 202', notif.status === 202);
  const list = await mcp('tools/list', {});
  check('MCP tools/list returns tools with schemas', list.result.tools.length >= 15 && list.result.tools.every(t => t.inputSchema?.type === 'object'), `${list.result.tools.length} tools`);
  const st = await call('gm_status');
  check('status before setup: not configured', st.configured === false);
}

// ---- Setup / discovery (acceptance 1, 2) ----
const setup = await call('gm_setup', { username: 'testgm' });
check('A1 leagues discovered', setup.leagues.length === 2, setup.leagues.map(l => l.name).join(', '));
check('first refresh ran without failures', setup.refresh.failed.length === 0, JSON.stringify(setup.refresh.failed));
const d1 = await call('gm_league', { league_id: 'L1' });
const d2 = await call('gm_league', { league_id: 'L2' });
check('A2 my team identified (L1 roster 3, L2 roster 7)', d1.me.roster_id === 3 && d2.me.roster_id === 7);
check('A2 roster contents correct', d1.lineup.current.filter(Boolean).length + d1.lineup.bench.length === 15);
check('format detection', d1.league.format.includes('PPR') && d2.league.format.includes('Superflex') && d2.league.format.some(f => f.startsWith('TE premium')) && d2.league.type === 'Dynasty', `${d1.league.format} / ${d2.league.format}`);
check('NFL week detected', d1.season.week === WEEK && d1.season.mode === 'regular');

// ---- Scoring (acceptance 3) ----
check('A3 league scoring matches independent calc (L1)', d1.scoring_check.match_rate === 100, `${d1.scoring_check.matched}/${d1.scoring_check.compared}`);
check('A3 league scoring matches independent calc (L2, half-PPR + TE premium + 6pt TD)', d2.scoring_check.match_rate === 100, `${d2.scoring_check.matched}/${d2.scoring_check.compared}`);

// ---- Waivers (acceptance 4) ----
const w1 = await call('gm_waivers', { league_id: 'L1', limit: 25 });
{
  const withTrack = w1.candidates.filter(c => c.track);
  check('waivers: track record compares with the starter he would replace', withTrack.length > 0 && withTrack.every(c => c.replaces && c.week_gain > 0 && c.player.proj > c.replaces.proj && c.reasons.some(r => r.includes(c.replaces.name))), `${withTrack.length} of ${w1.candidates.length}`);
}
const owned1 = new Set(L1.rosters.flatMap(r => r.players));
check('A4 waiver candidates are not on any L1 roster', w1.candidates.length > 0 && w1.candidates.every(c => !owned1.has(c.player.id)), `${w1.candidates.length} candidates`);
check('A4 suggested drops are on my roster', w1.candidates.every(c => !c.drop || L1.rosters[2].players.includes(c.drop.id)));
check('FAAB suggestion present in FAAB league', w1.faab && w1.candidates[0]?.faab_bid?.high >= 1);
{
  check('waivers: no "no drop to suggest" note while someone can go', w1.blocked === null && w1.candidates.length > 0);
  // Monday evening: every game has started, so the bench is locked.
  const { withUser, getUser } = await import('../src/users.js'), { waiverAnalysis, buildContext, loadShared } = await import('../src/analysis.js');
  const uenv = withUser(env, await getUser(env, 'owner')), shared = await loadShared(uenv);
  const ctx = await buildContext(uenv, 'L1', { ...shared, now: Date.now() + 5 * 86400e3 }), w = waiverAnalysis(ctx), ahead = lookAhead(ctx, []);
  check('waivers: once the whole bench has played the page says so instead of staying empty', !w.candidates.length && /already played/.test(w.blocked?.text || ''), JSON.stringify(w.blocked)?.slice(0, 120));
  check('waivers: it then names the same pickups as weeks ahead', ahead.weeks.length === 2 && JSON.stringify(w.blocked.coming) === JSON.stringify(ahead.pickups), `${ahead.pickups.length} pickups`);
}
const w2 = await call('gm_waivers', { league_id: 'L2' });
const owned2 = new Set(L2.rosters.flatMap(r => r.players));
check('A4 L2 availability is league-specific', w2.candidates.every(c => !owned2.has(c.player.id)) && !w2.faab);

// ---- Lineups (acceptance 5) ----
const lu = d1.lineup;
const lockedIds = new Set(Object.keys(players).filter(id => LOCKED_TEAMS.includes(players[id].team)));
check('A5 bye-week starter flagged critical', lu.issues.some(i => i.type === 'bye' && i.player === MY.wr1 && i.severity === 'critical'));
check('A5 locked starter kept in optimal lineup', lu.optimal.some(p => p?.id === MY.rb1) && lu.locked.includes(MY.rb1));
check('A5 locked bench player not recommended', !lu.optimal.some(p => p?.id === MY.lockedBench));
check('A5 optimal lineup respects eligibility', lu.optimal.every((p, i) => !p || eligible(lu.raw_slots[i], [p.pos])));
{
  const ids = a => a.filter(Boolean).map(p => p.id), cur = ids(lu.current), bn = ids(lu.bench);
  check('bench lists every player not in the current lineup, including recommended starters', lu.changes.length > 0 && lu.changes.every(c => bn.includes(c.start.id)) && !bn.some(id => cur.includes(id)) && cur.length + bn.length === 15, `${cur.length} + ${bn.length}`);
}
check('A5 optimizer improves lineup', lu.gain > 0 && lu.changes.some(c => c.bench?.id === MY.wr1), `gain ${lu.gain}`);
{
  const ks = lu.moves.flatMap(m => [m.out, m.in]).filter(p => p && !p.locked && p.kickoff).map(p => p.kickoff).sort();
  check('lineup act_by = earliest kickoff among every player the moves touch', lu.moves.length > 0 && lu.act_by === ks[0], `${lu.moves.length} moves, act by ${lu.act_by}`);
  const applied = lu.current.map(p => p?.id ?? null);
  for (const m of lu.moves) applied[m.index] = m.in?.id ?? null;
  check('slot moves turn the current lineup into the optimal one', lu.moves.every(m => (lu.current[m.index]?.id ?? null) === (m.out?.id ?? null)) && applied.every((id, i) => id === (lu.optimal[i]?.id ?? null)));
}
{
  const rb1 = lu.current.find(p => p?.id === MY.rb1), open = lu.current.find(p => p && !p.locked && !p.bye);
  const mPts = (L1.matchups[WEEK] || []).find(m => m.roster_id === 3)?.players_points?.[MY.rb1];
  check('started game: card shows points scored this week', rb1?.game_status === 'live' && mPts === 11.5 && rb1.actual === 11.5, `${rb1?.actual} (feed ${mPts})`);
  check('game not started: no score shown', open && open.actual === null && open.game_status === null);
}
// ---- Extra sources: lines, weather, practice, news, expected points ----
{
  const all = [...lu.current.filter(Boolean), ...lu.optimal.filter(Boolean), ...lu.bench];
  const byId = id => all.find(p => p.id === id);
  const qb = byId(MY.qb);
  const fav = qb.spread != null && qb.spread < 0;
  check('betting line: total and projected team points', qb.total === 56 && qb.implied === (fav ? 29.8 : 26.3), `total ${qb.total}, implied ${qb.implied}, spread ${qb.spread}`);
  const outdoor = all.filter(p => p.wx);
  const windy = outdoor.find(p => ['QB', 'WR', 'TE', 'K'].includes(p.pos));
  check('weather at kickoff for outdoor games, with a wind flag', outdoor.length > 0 && outdoor.every(p => p.wx.wind === 22) && (!windy || windy.flags.some(f => f.text.startsWith('Wind 22 mph'))), `${outdoor.length} outdoor players`);
  check('indoor games have no weather', all.filter(p => !p.wx && !p.bye && p.kickoff && !p.locked).length > 0);
  const wr2 = byId(MY.wr2), te = byId(MY.te);
  check('practice report: did not practice flagged', wr2.practice?.practice?.startsWith('Did Not') && wr2.flags.some(f => f.text === 'Did not practice' && f.tone === 'bad'));
  const flagged = [...d1.lineup.current, ...d1.lineup.bench].filter(Boolean).flatMap(p => p.flags);
  check('flags: line and weather tags carry their measured size, none for snap share', flagged.every(f => !/^Snap share/.test(f.text) && (/team total|Opponent projected|^Wind|^Rain/.test(f.text) ? typeof f.effect === 'number' : f.effect === undefined)) && flagged.some(f => f.effect), JSON.stringify(flagged.slice(0, 4)));
  check('flags: practice status comes first', wr2.flags[0].text === 'Did not practice');
  check('practice report: full practice flagged as good', te.practice?.status === 'Questionable' && te.flags.some(f => f.text === 'Full practice' && f.tone === 'good'));
  check('news headline attached to the player', /ankle/.test(qb.news?.headline || ''));
  const brb = byId(MY.benchRb);
  check('expected points: unlucky player flagged', brb.xfp?.xfp === 12 && brb.xfp?.fp === 6 && brb.flags.some(f => f.text.startsWith('Unlucky')), JSON.stringify(brb.xfp));
  check('league sources list the new feeds', ['lines', 'weather', 'practice', 'news', 'expected_points', 'market'].every(k => d1.sources[k]?.name));
}
check('no safe/upside lineup is offered (they lost points in the backtest)', lu.variants === undefined && !/upside lineup|safe lineup/i.test(lu.posture_note || ''));
check('likely range surrounds the projection', lu.optimal.filter(p => p?.proj >= 6).every(p => p.floor != null && p.floor < p.proj && p.ceiling > p.proj), JSON.stringify(lu.optimal.filter(Boolean).slice(0, 3).map(p => [p.floor, p.proj, p.ceiling])));
check('likely range: none for tiny projections or untested positions', likelyRange('WR', 3) === null && likelyRange('LB', 12) === null && likelyRange('WR', null) === null && likelyRange('WR', 5)[0] >= 0);
check('playoff odds computed with assumptions', d1.playoff.available && d1.standings.every(s => s.playoff_pct >= 0 && s.playoff_pct <= 100) && d1.playoff.assumptions.length >= 3);
{
  const pl = (value, o = {}) => ({ value, actual: null, game_status: null, kickoff: '2026-12-20T18:00Z', ...o }), at = h => Date.parse('2026-12-20T18:00Z') + h * 3600e3;
  const a = teamOutlook([pl(60), pl(60)], at(-1)), b = teamOutlook([pl(110)], at(-1));
  check('win chance: even teams 50%, symmetric, and as sure as the backtest (10 ahead is about 60%)', Math.abs(winChance(a, a) - 0.5) < 1e-6 && Math.abs(winChance(a, b) + winChance(b, a) - 1) < 1e-6 && winChance(a, b) > 0.58 && winChance(a, b) < 0.63, String(winChance(a, b)));
  const half = teamOutlook([pl(20, { game_status: 'final', actual: 5 }), pl(20)], at(4)), live = teamOutlook([pl(20, { game_status: 'live', actual: 12 })], at(1.625));
  check('win chance: finished players count their points, live players half their projection at halftime', half.mean === 25 && half.left === 0.5 && Math.abs(live.mean - 22) < 1e-9 && Math.abs(live.left - 0.5) < 1e-9, JSON.stringify([half, live]));
  const stale = teamOutlook([pl(20, { game_status: 'live', actual: 0, scored_at: new Date(at(-0.2)).toISOString() })], at(1.5));
  check('win chance: points read before kickoff are not held against a game now under way', stale.mean === 20 && stale.left === 1, JSON.stringify(stale));
  const won = teamOutlook([pl(20, { game_status: 'final', actual: 31 })], at(5)), lost = teamOutlook([pl(40, { game_status: 'final', actual: 30 })], at(5));
  check('win chance: certain once every game is over', winChance(won, lost) === 1 && winChance(lost, won) === 0 && winChance(won, won) === 0.5);
  const me = d1.standings.find(s => s.is_me), p = d1.playoff, c = d1.matchup.chance;
  check('matchup chance agrees with the expected scores', c.pct >= 1 && c.pct <= 99 && (c.my_expected === c.opp_expected || (c.my_expected > c.opp_expected) === (c.pct >= 50)), JSON.stringify(c).slice(0, 120));
  {
    const ov = (await call('gm_overview', {})).leagues.find(l => l.league_id === d1.league.id).matchup, br = (await call('gm_briefing', {})).outlook.find(o => o.league_id === d1.league.id), s = d1.matchup.score, lu = d1.lineup;
    check('matchup: league page, overview and briefing show the same two numbers', JSON.stringify(ov.score) === JSON.stringify(s) && br.matchup.includes(`${s.mine} – ${s.theirs}`) && lu.projected_margin === s.margin, br.matchup);
    check('matchup: the note never contradicts the chance to win', (s.margin >= 0) === (c.pct >= 50) && (lu.posture !== 'underdog' || c.pct < 50) && (lu.posture !== 'favored' || c.pct > 50), `${lu.posture} ${c.pct}%`);
    // CFFL, 2026-12-21: 11.7 behind by projection, but 10 ahead once points scored were counted.
    const base = { opponent: { team: 'x' }, my_projected: 140, opp_projected: 156.3 }, chance = { my_expected: 165.7, opp_expected: 155.7 };
    const before = matchupScore({ ...base, chance: { ...chance, in_progress: false, over: false } }, 144.61), during = matchupScore({ ...base, chance: { ...chance, in_progress: true, over: false } }, 144.61), after = matchupScore({ ...base, chance: { ...chance, in_progress: true, over: true } }, 144.61);
    check('matchup: projections before kickoff, points scored count once games start', before.basis === 'projected' && before.margin === -11.7 && during.basis === 'in_progress' && during.margin === 10 && after.basis === 'final', JSON.stringify([before, during, after]));
    check('matchup: no score without an opponent, projections when there is no estimate', matchupScore({ bye_week: true }, 100) === null && matchupScore({ ...base, chance: null }, 144.61).basis === 'projected');
  }
  {
    // Boomer Scoobs, 2026-12-21: "prioritise waiver adds" beside a plan that suggested none because the title was gone.
    const by = d => Object.fromEntries(['QB', 'RB', 'WR', 'TE'].map(p => [p, { depth: d }])), table = [1, 2, 3].map(i => ({ roster_id: i, is_me: i === 1 }));
    const say = (type, playoffs) => strategy({ leagueType: type, playoffs, settingsL: {}, sc: { mode: 'regular' }, week: 15, trading: { open: false } }, null, table, { teams: { 1: { by_pos: by(1), weaknesses: [] }, 2: { by_pos: by(5) }, 3: { by_pos: by(9) } } }).advice.join(' ');
    const out = { label: 'x', stage: 'consolation', plays: true, title_hopes: false }, alive = { label: 'x', stage: 'alive', plays: true, title_hopes: true };
    check('strategy: no call for waiver adds once the title is out of reach', !/waiver adds/.test(say('Dynasty', out)) && !/waiver adds/.test(say('Redraft', out)) && /young players/.test(say('Dynasty', out)));
    check('strategy: a thin bench still counts while the title is possible', /waiver adds for injury insurance/.test(say('Redraft', alive)));
  }
  check('playoff odds: shares add up to the number of playoff spots', Math.abs(d1.standings.reduce((t, s) => t + s.playoff_pct, 0) - 100 * d1.league.playoff_teams) <= d1.standings.length, JSON.stringify(d1.standings.map(s => s.playoff_pct)));
  check('playoff odds: same number on every page', (await call('gm_overview', {})).leagues.find(l => l.league_id === d1.league.id).playoff_pct === me.playoff_pct);
  check('rooting guide: only other teams\' games that matter', Array.isArray(p.rooting) && p.rooting.every(g => g.pct_if - g.pct_else >= 4 && ![g.root_for, g.against].includes(me.team)));
  check('playoff odds: a win never hurts, and the total lies between', p.if_win != null && p.if_win >= p.if_lose && me.playoff_pct <= p.if_win && me.playoff_pct >= p.if_lose, JSON.stringify([p.if_lose, me.playoff_pct, p.if_win]));
}
{
  // Small league where the race is open: 4 teams, 2 spots, one week left. I (2) play 1; my rival (3) plays 4.
  const roster = (roster_id, wins, fpts) => ({ roster_id, owner_id: String(roster_id), starters: [`p${roster_id}`], players: [`p${roster_id}`], settings: { wins, losses: 13 - wins, fpts } });
  const rosters = [roster(1, 9, 1500), roster(2, 7, 1500), roster(3, 7, 1480), roster(4, 5, 1400)], proj = { p1: 110, p2: 110, p3: 110, p4: 110 };
  const ctx = (o = {}, leg = 13) => ({ week: 14, rosters, myRoster: rosters[1], slots: ['RB'], settingsL: { playoff_week_start: 15, playoff_teams: 2, last_scored_leg: leg }, shared: { now: 0 }, playoffs: null,
    snaps: { sched: { data: { 14: [[1, 2], [3, 4]] } }, 'mh:13': { data: rosters.map(r => ({ roster_id: r.roster_id, points: 110 })) } }, teamName: r => `T${r.roster_id}`, managerName: () => '',
    pinfo: pid => ({ id: pid, pos: ['RB'], value: { ...proj, ...o }[pid], locked: false, game_status: null, actual: null }) });
  const base = playoffOdds(ctx()), up = playoffOdds(ctx({ p2: 140 })), of = (o, id) => o.teams.find(t => t.roster_id === id).playoff_pct;
  check('open race: winning helps, and the app roots against my rival', base.if_win > base.if_lose + 20 && base.rooting.length === 1 && base.rooting[0].root_for === 'T4' && base.rooting[0].against === 'T3' && base.rooting[0].pct_if > base.rooting[0].pct_else, JSON.stringify([base.if_win, base.if_lose, base.rooting]));
  check('open race: a better projected lineup raises my odds and lowers my rival\'s', of(up, 2) > of(base, 2) + 5 && of(up, 3) < of(base, 3), JSON.stringify([of(base, 2), of(up, 2), of(base, 3), of(up, 3)]));
  check('a week already in the standings is not simulated again', playoffOdds(ctx({}, 14)).available === false);
}
check('standings ordered by wins then PF', d1.standings.every((s, i, a) => !i || a[i - 1].wins > s.wins || (a[i - 1].wins === s.wins && a[i - 1].pf >= s.pf)));

// ---- Trades ----
const ros = await call('gm_rosters', { league_id: 'L1' });
const partner = ros.teams.find(t => !t.is_me);
const ev = await call('gm_trade_evaluate', { league_id: 'L1', partner_roster_id: partner.roster_id, give: [MY.benchRb], get: [partner.players[0].id] });
check('trade evaluator returns verdict', ['Accept', 'Negotiate', 'Decline'].includes(ev.verdict) && typeof ev.you.ros_delta === 'number', `${ev.verdict}: ${ev.reasons[0]}`);
check('trade shows FantasyCalc market values beside the verdict', ev.market?.give > 0 && ev.market?.get > 0 && ev.reasons.some(r => r.startsWith('Trade market (FantasyCalc')) && /dynasty|redraft/.test(ev.market.format), `${ev.market?.give} vs ${ev.market?.get} (${ev.market?.format})`);
let rejected = false; try { await call('gm_trade_evaluate', { league_id: 'L1', partner_roster_id: partner.roster_id, give: [partner.players[0].id], get: [] }); } catch { rejected = true; }
check('trade evaluator rejects players not on my roster', rejected);
const tf = await call('gm_trade_finder', { league_id: 'L1' });
check('trade finder: proposals are mutually beneficial', tf.proposals.every(p => p.your_gain >= 0.8 && p.their_gain >= 0.3) && tf.proposals.every(p => ![...p.give, ...p.get].some(x => ['K', 'DEF'].includes(x.pos))), `${tf.proposals.length} proposals`);

{
  const w = (mode, week, settings, games) => tradeWindow({ mode, week, settings, games });
  const s = { trade_deadline: 11 }, done = [{ state: 'post' }, { state: 'post' }], live = [{ state: 'post' }, { state: 'in' }];
  check('trade window: open before and during the deadline week', w('regular', 10, s).open && w('regular', 11, s, live).open && w('regular', 11, s, live).last_week === true);
  check('trade window: closes when the deadline week\'s last game ends', !w('regular', 11, s, done).open && !w('regular', 12, s).open && !w('postseason', 1, s).open);
  check('trade window: no deadline, off-season and trading turned off', w('regular', 17, { trade_deadline: 99 }).open && w('regular', 17, {}).open && w('offseason', null, s).open && !w('regular', 2, { disable_trades: 1 }).open);
  const note = /Trading closed after the last game of week 11/;
  L1.league.settings.trade_deadline = 11;
  await call('gm_refresh', { league_id: 'L1' });
  const f = await call('gm_trade_finder', { league_id: 'L1' });
  const e = await call('gm_trade_evaluate', { league_id: 'L1', partner_roster_id: partner.roster_id, give: [MY.benchRb], get: [partner.players[0].id] });
  const d = await call('gm_league', { league_id: 'L1' });
  check('after the deadline: no trade ideas, and a comparison says it is closed', f.proposals.length === 0 && note.test(f.trading.note) && note.test(e.reasons[0]) && d.league.trading.open === false);
  check('after the deadline: strategy tips do not suggest trading', !/consolidat|Consider selling/i.test(d.strategy.advice.join(' ')), d.strategy.advice.join(' '));
  L1.league.settings.trade_deadline = 13;
  await call('gm_refresh', { league_id: 'L1' });
  check('before the deadline: trading open again', (await call('gm_league', { league_id: 'L1' })).league.trading.open === true);
}

// ---- Playoff status from the brackets ----
{
  // Same shape as Boomer Scoobs 2026: 10 teams, 6 qualify, seeds 10 and 1 have byes.
  const W = [{ m: 1, r: 1, t1: 7, t2: 8, w: null, l: null }, { m: 2, r: 1, t1: 5, t2: 3, w: null, l: null }, { m: 3, r: 2, t1: 10, t2: null, t2_from: { w: 1 }, w: null, l: null }, { m: 4, r: 2, t1: 1, t2: null, t2_from: { w: 2 }, w: null, l: null },
    { m: 5, r: 2, p: 5, t1: null, t2: null, t1_from: { l: 1 }, t2_from: { l: 2 }, w: null, l: null }, { m: 6, r: 3, p: 1, t1: null, t2: null, t1_from: { w: 3 }, t2_from: { w: 4 }, w: null, l: null }, { m: 7, r: 3, p: 3, t1: null, t2: null, t1_from: { l: 3 }, t2_from: { l: 4 }, w: null, l: null }];
  const L = [{ m: 1, r: 1, t1: 4, t2: 9, w: null, l: null }, { m: 2, r: 1, t1: 6, t2: 2, w: null, l: null }];
  const st = (rosterId, week = 15, winners = W, s = {}) => playoffStatus({ mode: 'regular', week, settings: { playoff_week_start: 15, playoff_round_type: 0, last_scored_leg: 14, ...s }, winners, losers: L, rosterId });
  check('playoffs: title game, bye and consolation are told apart', st(7).stage === 'title' && st(7).opponent === 8 && st(10).stage === 'bye' && st(10).plays === false && st(9).stage === 'consolation' && st(9).opponent === 4);
  check('playoffs: nothing claimed before the bracket is final', st(7, 14) === null && st(7, 15, W, { last_scored_leg: 13 }) === null && st(7, 15, []) === null && st(7, 15, W, { playoff_round_type: 1 }) === null && st(7, 18) === null);
  check('playoffs: waiting while last week\'s result is missing', st(7, 16).stage === 'waiting' && st(7, 16).opponent === null && st(9, 16).stage === 'waiting');
  const R2 = structuredClone(W); Object.assign(R2[0], { w: 7, l: 8 }); Object.assign(R2[1], { w: 3, l: 5 }); R2[2].t2 = 7; R2[3].t2 = 3; R2[4].t1 = 8; R2[4].t2 = 5;
  check('playoffs: round 2 and placement game', st(7, 16, R2).opponent === 10 && st(7, 16, R2).title_hopes === true && st(8, 16, R2).stage === 'placement' && st(8, 16, R2).label === 'Playing for 5th place');
  const R3 = structuredClone(R2); Object.assign(R3[2], { w: 10, l: 7 }); Object.assign(R3[3], { w: 1, l: 3 }); Object.assign(R3[4], { w: 8, l: 5 }); R3[5].t1 = 10; R3[5].t2 = 1; R3[6].t1 = 7; R3[6].t2 = 3;
  check('playoffs: final, third place and eliminated', st(10, 17, R3).stage === 'final' && st(7, 17, R3).label === 'Playing for 3rd place' && st(8, 17, R3).stage === 'eliminated' && st(8, 17, R3).plays === false);

  const T = (...w) => w.map((wins, i) => ({ roster_id: i + 1, wins, ties: 0 }));
  const G = [[1, 2], [3, 4]];
  const sk = (table, rosterId = 1, spots = 2, settings = {}) => lastWeekStakes({ table, games: G, rosterId, spots, settings });
  check('last week: win and in, lose and out', JSON.stringify(sk(T(8, 7, 10, 2))) === '{"win":"in","lose":"open"}' && JSON.stringify(sk(T(7, 8, 8, 3), 1, 1)) === '{"win":"open","lose":"out"}');
  check('last week: clinched and eliminated', /clinched/.test(stakesText(sk(T(12, 5, 6, 4)))) && /no longer/.test(stakesText(sk(T(2, 9, 10, 11)))));
  check('last week: not claimed with divisions or median games', sk(T(8, 7, 10, 2), 1, 2, { divisions: 2 }) === null && sk(T(8, 7, 10, 2), 1, 2, { league_average_match: 1 }) === null && stakesText(null) === null);

  // CFFL on 2026-12-21: 100% odds beside "you need other results". Points for and finished games settle it.
  const cffl = [[1, 6, 2099.2], [2, 7, 1977.28], [3, 5, 1874.54], [4, 7, 1969.42], [5, 8, 1953.92], [6, 7, 2057.4], [7, 6, 1962.26], [8, 10, 2059.16]].map(([roster_id, wins, pf]) => ({ roster_id, wins, ties: 0, pf }));
  const wk = { 1: 140.34, 2: 155.68, 3: 105.56, 4: 107.74, 5: 157.8, 6: 143.3, 7: 105.48, 8: 162.54 };
  const cf = open => lastWeekStakes({ table: cffl, games: [[1, 5], [2, 6], [3, 7], [4, 8]], rosterId: 6, spots: 4, live: Object.fromEntries(Object.entries(wk).map(([id, points]) => [id, { points, done: !open.includes(+id) }])) });
  check('last week: a loss is still "in" when finished games and points for settle it', cf([6]).lose === 'in' && stakesText(cf([6])) === 'You have clinched a playoff spot.', JSON.stringify(cf([6])));
  check('last week: a rival still playing for the same record keeps it open', cf([6, 1]).lose === 'open' && cf([6, 1]).win === 'in', JSON.stringify(cf([6, 1])));
  check('last week: a result that can no longer happen is not described', cf([]).win === null && cf([]).lose === 'in', JSON.stringify(cf([])));
  check('last week: the sentence never contradicts a 100% simulation', /every time in the simulation/.test(stakesText({ win: 'in', lose: 'open' }, { if_lose: 100 })) && /need other results/.test(stakesText({ win: 'in', lose: 'open' }, { if_lose: 40 })));

  // Through the app: Sleeper's weekly pairing is stale, the bracket says otherwise.
  const mine = 3, stale = L1.matchups[WEEK].find(m => m.roster_id === mine).matchup_id, staleOpp = L1.matchups[WEEK].find(m => m.matchup_id === stale && m.roster_id !== mine).roster_id;
  const opp = [1, 2, 4, 5, 6].find(x => x !== staleOpp), bye = [7, 8, 9].find(x => x !== staleOpp);
  L1.league.settings.playoff_week_start = WEEK;
  const bracket = t => ({ w: [{ m: 1, r: 1, ...t, w: null, l: null }, { m: 2, r: 2, p: 1, t1: bye, t2: null, t2_from: { w: 1 }, w: null, l: null }], l: [] });
  net.brackets = { L1: bracket({ t1: mine, t2: opp }) };
  await call('gm_refresh', { league_id: 'L1' });
  const a = await call('gm_league', { league_id: 'L1' });
  check('playoff week: opponent comes from the bracket, not the stale pairing', a.matchup.opponent.roster_id === opp && a.matchup.opp_projected > 0 && a.playoff.status.stage === 'title' && a.strategy.label === 'Playoffs, round 1 of 2', `bracket ${opp}, stale ${staleOpp}`);
  net.brackets = { L1: { w: [{ m: 1, r: 1, t1: opp, t2: bye, w: null, l: null }, { m: 2, r: 2, p: 1, t1: mine, t2: null, t2_from: { w: 1 }, w: null, l: null }], l: [] } };
  await call('gm_refresh', { league_id: 'L1' });
  const b = await call('gm_league', { league_id: 'L1' }), o = await call('gm_overview', {});
  check('playoff bye: no opponent and no lineup chores', b.matchup.bye_week === true && b.matchup.label === 'First-round bye' && o.leagues.find(x => x.league_id === 'L1').matchup === null && !o.action_queue.some(x => x.league_id === 'L1' && ['lineup', 'injury'].includes(x.category)));
  L1.league.settings.playoff_week_start = 15; net.brackets = null;
  await call('gm_refresh', { league_id: 'L1' });
  check('regular season: no playoff status', (await call('gm_league', { league_id: 'L1' })).playoff.status === null);
}

// ---- Zero-or-worse starters ----
{
  const z = await call('gm_zero_starters', { league_id: 'L1' });
  // Independent count from the raw fixture: every starter slot scored <= 0 in finalized weeks 1..WEEK-1.
  let expected = 0; for (let w = 1; w < WEEK; w++) for (const m of L1.matchups[w]) m.starters_points.forEach(p => { if (p <= 0) expected++; });
  check('zero starters: current season counts every starter slot scored <= 0', z.season === '2026' && z.rows.length === expected && expected > 0, `${z.rows.length} vs ${expected}`);
  check('zero starters: only finalized weeks (never the week in progress)', z.rows.every(r => r.week < WEEK) && z.per_season[0].through_week === WEEK - 1);
  check('zero starters: lists linked past seasons', z.seasons.map(s => s.season).join() === '2026,2025');
  check('zero starters: per-team totals add up', z.by_team.reduce((t, a) => t + a.count, 0) === z.rows.length && z.totals.count === z.rows.length);
  const p = await call('gm_zero_starters', { league_id: 'L1', season: '2025' });
  const key = r => `${r.week}:${r.roster_id}:${r.slot}:${r.player_id}:${r.points}`;
  check('zero starters: past season rows exact (0, negative, empty slot)', p.rows.map(key).join('|') === [`1:3:DEF:${MY.def}:-2`, `1:3:RB:${MY.rb2}:0`, `2:1:K:${MY.k}:-1.5`, '3:3:FLEX:null:0'].join('|'), p.rows.map(key).join('|'));
  check('zero starters: totals split zeros, negatives and empty slots', p.totals.zeros === 1 && p.totals.negatives === 2 && p.totals.empty === 1 && p.totals.points === -3.5, JSON.stringify(p.totals));
  check('zero starters: my team marked, team names, playoff weeks flagged', p.by_team[0].is_me && p.by_team[0].count === 3 && p.by_team[0].team === 'GM Test Squad' && p.rows.find(r => r.week === 3).phase === 'playoffs' && p.rows.find(r => r.week === 1).phase === 'regular');
  const before = net.calls.filter(c => c.url.includes('/league/L1P/matchups')).length;
  await call('gm_zero_starters', { league_id: 'L1', season: '2025' });
  check('zero starters: a finished season is cached (no refetch)', net.calls.filter(c => c.url.includes('/league/L1P/matchups')).length === before && before === 3, `${before} fetches`);
  const all = await call('gm_zero_starters', { league_id: 'L1', season: 'all' });
  check('zero starters: "all" combines seasons, grouped by manager', all.rows.length === z.rows.length + p.rows.length && all.per_season.length === 2 && all.by_team.reduce((t, a) => t + a.count, 0) === all.rows.length);
  check('zero starters: unknown season rejected', await (async () => { try { await call('gm_zero_starters', { league_id: 'L1', season: '1999' }); return false; } catch { return true; } })());
}

// ---- Player research / overview ----
const search = await call('gm_player_search', { query: players[MY.qb].last_name });
check('player search shows per-league ownership', search.results.some(r => r.id === MY.qb && r.ownership.find(o => o.league_id === 'L1').status === 'mine'));
const prof = await call('gm_player', { player_id: MY.te });
check('player profile has weekly log, schedule, usage', prof.leagues[0].weekly.length === WEEK - 1 && prof.upcoming.length > 0 && prof.usage.length > 0);
const ov = await call('gm_overview');
check('overview covers both leagues + action queue', ov.leagues.length === 2 && ov.action_queue.length > 0 && ov.action_queue[0].severity === 'critical');

// ---- Alerts from setup refresh (bye starter = critical) ----
const al = await call('gm_alerts', { status: 'all' });
check('critical alert created for bye-week starter', al.alerts.some(a => a.severity === 'critical' && a.league_id === 'L1' && a.body.player?.id === MY.wr1));
const crit = al.alerts.find(a => a.severity === 'critical');
check('alert has all required fields', crit && crit.league_name && crit.title && crit.body.what_changed && crit.body.why && crit.body.action && crit.body.source?.name && crit.body.source?.at && crit.body.link?.includes('sleeper.com/leagues/L1'));

// ---- Duplicate suppression (acceptance 10) ----
const before = (await call('gm_alerts')).alerts.length;
await call('gm_refresh', {});
const after = (await call('gm_alerts')).alerts.length;
check('A10 unchanged situation does not re-alert', after === before, `${before} -> ${after}`);

// ---- Simulated critical event + delivery (acceptance 8, 9, 10) ----
const emailsBefore = net.emails.length;
const sim = await call('gm_simulate_event', { league_id: 'L2' });
check('A8 simulated starter-out creates a critical alert', sim.created >= 1, `${sim.simulated_player.name}`);
const simAlert = (await call('gm_alerts')).alerts.find(a => a.simulated && a.body.player?.id === sim.simulated_player.id);
check('A8 simulated alert is critical and marked TEST', simAlert?.severity === 'critical' && simAlert.title.startsWith('[TEST]'));
const hour = localParts(new Date(), DEFAULT_SETTINGS.timezone).minutes;
const quiet = inWindow(hour, DEFAULT_SETTINGS.quiet_start, DEFAULT_SETTINGS.quiet_end);
check('A9 critical alert email delivered via Resend (mocked)', net.emails.length > emailsBefore && net.emails.at(-1).text.includes('[CRITICAL TEST]') && net.emails.at(-1).to[0] === 'me@example.com', quiet ? '(quiet hours: critical still sends)' : '');
const sim2 = await call('gm_simulate_event', { league_id: 'L2' });
check('A10 repeating the same event is suppressed', sim2.created === 0 && sim2.suppressed >= 1);
const del = await env.DB.prepare("SELECT * FROM deliveries WHERE kind = 'alert' ORDER BY id DESC LIMIT 1").first();
check('delivery logged', del?.ok === 1 && del.channel === 'email');

// ---- Escalation: Questionable -> Out re-alerts ----
{
  const target = L2.rosters[6].starters.find(pid => !LOCKED_TEAMS.includes(players[pid].team));
  players[target].injury_status = 'Doubtful';
  await call('gm_refresh', { league_id: 'L2' });
  const a1 = (await call('gm_alerts')).alerts.filter(a => a.body.player?.id === target && !a.simulated);
  players[target].injury_status = 'Out';
  await call('gm_refresh', { league_id: 'L2' });
  const a2 = (await call('gm_alerts')).alerts.filter(a => a.body.player?.id === target && !a.simulated);
  check('status worsening (Doubtful -> Out) alerts again as critical', a1.length >= 1 && a2.length === a1.length + 1 && a2[0].severity === 'critical', `${a1.map(a => a.body.what_changed)} | ${a2[0]?.body.what_changed}`);
  players[target].injury_status = null;
}

// ---- Weeks ahead and the combined weekly plan ----
{
  // Real CFFL case, 2026-12-16: Questionable Monday-night QB with a better week 17 vs a healthy QB projected higher now.
  const risky = { id: 'risky', week: 1.5, score: 2.8, healthy: false, stranded: true }, safe = { id: 'safe', week: 2.5, score: 2.6, healthy: true, stranded: false }, less = { ...safe, id: 'less', week: 0.4, score: 1.2 };
  check('pickup: a Questionable player nobody can cover gives way to a healthy one who gains as much', choosePickup([risky, safe]).id === 'safe' && choosePickup([safe, risky]).id === 'safe');
  check('pickup: he is still picked when no healthy player comes within a point, or when he has a backup', choosePickup([risky, less]).id === 'risky' && choosePickup([risky]).id === 'risky' && choosePickup([{ ...risky, stranded: false }, safe]).id === 'risky' && choosePickup([]) === null);
  const one = new Set(['QB']), later = { id: 'later', pos: 'QB', week: 0.2, score: 2.75, healthy: true }, now = { id: 'now', pos: 'QB', week: 2.5, score: 2.5, healthy: true };
  check('pickup: at a one-starter position, help now beats a similar player who mostly helps later', choosePickup([later, now], one).id === 'now' && choosePickup([{ ...later, score: 6 }, now], one).id === 'later' && choosePickup([later], one).id === 'later' && choosePickup([later, now]).id === 'later');
  check('final week: 6 teams from week 15 and 4 teams from week 16 both end in week 17; unknown formats are not guessed', finalWeek({ playoff_week_start: 15, playoff_teams: 6 }) === 17 && finalWeek({ playoff_week_start: 16, playoff_teams: 4 }) === 17 && finalWeek({ playoff_week_start: 15, playoff_teams: 6, playoff_round_type: 2 }) === null);
  const again = async () => { await env.DB.prepare("UPDATE kv SET updated_at = '2026-01-01T00:00:00Z' WHERE k IN ('proj:2026:13','proj:2026:14')").run(); await call('gm_refresh', { league_id: 'L1' }); return call('gm_league', { league_id: 'L1' }); };
  const d = await again(), rostered = new Set(L1.rosters.flatMap(r => r.players));
  check('weeks ahead: the next two weeks, every starter slot filled', d.ahead.weeks.map(w => w.week).join() === '13,14' && d.ahead.players.length >= d.lineup.slots.length && d.ahead.weeks.every(w => w.total > 50));
  check('weeks ahead: opponents come from that week\'s schedule', d.ahead.players.every(p => p.weeks.slice(1).every(c => { const g = schedule.find(x => x.week === c.week && [x.home, x.away].includes(p.team)); return c.opp === (g.home === p.team ? `vs ${g.away}` : `@ ${g.home}`); })));
  const freeDef = Object.keys(players).find(id => players[id].position === 'DEF' && !rostered.has(id)), starQb = d.ahead.players.find(p => p.pos === 'QB').id;
  net.future = { 13: { [freeDef]: 4, [starQb]: 0.5 } };
  const e = await again();
  const def = e.plan.pickups.find(p => p.add.id === freeDef);
  check('plan: picks up a defense early when its matchup next week is much better', def && def.later[0].gain > 10 && def.later[1].gain < 3 && def.week_gain < 3, JSON.stringify(e.plan.pickups.map(p => [p.add.name, p.week_gain, p.later.map(w => w.gain)])));
  net.future = { 13: { [freeDef]: 1.6, [starQb]: 0.5 } };
  const e2 = await again();
  check('weeks ahead: a smaller edge is listed as an option, not a move to make now', e2.ahead.pickups.some(p => p.id === freeDef && p.weeks[0].gain >= 2) && !e2.plan.pickups.some(p => p.add.id === freeDef), JSON.stringify([e2.ahead.pickups.map(p => [p.name, p.gain]), e2.plan.pickups.map(p => [p.add.name, p.week_gain])]));
  check('weeks ahead: a tough week is marked for my own player', e.ahead.players.find(p => p.id === starQb)?.weeks.find(w => w.week === 13).tone === 'tough');
  check('weeks ahead: this week\'s projections are untouched', JSON.stringify(e.lineup.optimal.map(p => p?.proj)) === JSON.stringify(d.lineup.optimal.map(p => p?.proj)));

  // A star nobody owns: the plan must add him, start him and drop someone it does not need.
  const other = L1.rosters.find(r => r !== L1.rosters[0] && r.owner_id !== 'U1'), keep = { players: [...other.players], starters: [...other.starters] };
  const meL1 = L1.rosters.find(r => r.owner_id === 'U1');
  const star = other.players.filter(id => players[id].position === 'WR' && !LOCKED_TEAMS.includes(players[id].team) && !BYE_TEAMS.includes(players[id].team) && !players[id].injury_status).sort((a, b) => players[a].search_rank - players[b].search_rank)[0];
  net.future = null;
  other.players = other.players.filter(id => id !== star); other.starters = other.starters.map(id => (id === star ? '0' : id));
  const f = await again(), plan = f.plan;
  const starts = new Set(plan.lineup.moves.filter(m => m.in).map(m => m.in.id)), mineNow = new Set(meL1.players);
  check('plan: pickups and lineup add up in one total', Math.abs(plan.gain - (plan.total - plan.current_total)) < 0.11 && plan.pickups.every(p => !mineNow.has(p.add.id) && !rostered.has(p.add.id) || p.add.id === star) && plan.total >= f.lineup.optimal_total, JSON.stringify(plan.pickups.map(p => [p.add.name, p.drop?.name, p.week_gain])));
  const dropped = plan.pickups.map(p => p.drop?.id).filter(Boolean), aheadStarts = f.ahead.players.filter(p => p.weeks.some(w => w.starts)).map(p => p.id);
  const addedPos = [d, e, e2, f].map(x => x.plan.pickups.map(p => p.add.pos).filter(p => ['QB', 'K', 'DEF'].includes(p)));
  check('plan: at most one new QB, K and DEF', f.lineup.raw_slots.filter(s => s === 'QB' || s === 'SUPER_FLEX').length !== 1 || addedPos.every(a => new Set(a).size === a.length), JSON.stringify(addedPos));
  check('plan: never drops a starter, a coming-week starter or a game-day backup', dropped.every(id => mineNow.has(id) && !starts.has(id) && !aheadStarts.includes(id) && !plan.lineup.game_plan.plans.some(g => g.if_out.start.some(x => x.id === id))));
  check('plan: drops and the waivers page agree', !plan.pickups[0]?.drop || f.waivers.candidates.find(c => c.player.id === plan.pickups[0].add.id)?.drop?.id === plan.pickups[0].drop.id);
  check('plan: says what to do if the pickup falls through', !plan.pickups.length || Math.abs(plan.without_pickups.total - f.lineup.optimal_total) < 0.11);
  check('plan: one-line version for the briefing', !plan.pickups.length || /^1\) Add .+ projected points in all\./.test(planSummary(plan)));
  Object.assign(other, keep);
  await again();
}

// ---- Alerts stay current ----
{
  const rows = async where => (await env.DB.prepare(`SELECT * FROM alerts WHERE simulated = 0 AND ${where} ORDER BY created_at`).all()).results;
  const refresh = () => call('gm_refresh', { league_id: 'L2' });
  await refresh();
  const target = L2.rosters[6].starters.find(pid => !LOCKED_TEAMS.includes(players[pid].team));
  await env.DB.prepare('DELETE FROM alerts').run();
  players[target].injury_status = 'Out'; await refresh();
  const mine = async () => (await rows(`dedupe_key LIKE 'starter:L2:%:${target}'`));
  const open1 = await mine();
  players[target].injury_status = null; await refresh();
  const closed = await mine();
  check('alerts: closed automatically once the problem is fixed', open1.length === 1 && open1[0].status === 'new' && closed.length === 1 && closed[0].status === 'expired');
  players[target].injury_status = 'Out'; await refresh();
  const back = await mine();
  check('alerts: the same problem coming back reopens the alert', back.length === 1 && back[0].status === 'new');
  await env.DB.prepare('UPDATE alerts SET status = ? WHERE id = ?').bind('dismissed', back[0].id).run(); await refresh();
  check('alerts: one you dismissed stays dismissed', (await mine())[0].status === 'dismissed');
  players[target].injury_status = null; await refresh();

  const lineup = (gain, fp) => ({ dedupe_key: 'lineup:L2:99', fingerprint: fp, severity: 'important', category: 'lineup', league_id: 'L2', league_name: 'x', title: `Lineup can gain +${gain}`, body: { gain, what_changed: '', why: '', action: fp } });
  const key = "dedupe_key = 'lineup:L2:99'";
  const n1 = await upsertAlert(env, lineup(4, 'a')), n2 = await upsertAlert(env, lineup(4.6, 'b')), n3 = await upsertAlert(env, lineup(3.2, 'c'));
  let l = await rows(key);
  check('lineup alert: small shifts update it in place without a new one', n1 && !n2 && !n3 && l.length === 1 && l[0].title.endsWith('3.2') && JSON.parse(l[0].body).action === 'c');
  const n4 = await upsertAlert(env, lineup(7.1, 'd'));
  l = await rows(key);
  check('lineup alert: a gain 3+ points bigger alerts again and replaces the old one', n4 && l.length === 2 && l.filter(x => x.status === 'new').length === 1 && l.find(x => x.status === 'new').title.endsWith('7.1'));
  await env.DB.prepare(`UPDATE alerts SET status = 'completed' WHERE ${key} AND status = 'new'`).run();
  check('lineup alert: after you mark it done, a new suggestion is a new alert', !!(await upsertAlert(env, lineup(3.5, 'e'))));
  await refresh();
  check('lineup alert: an old week is closed', (await rows(key)).every(x => x.status !== 'new'));

  // News that nothing else closes: old, taken, or recovered.
  const put = (dedupe_key, days, playerId) => upsertAlert(env, { dedupe_key, fingerprint: 'x', severity: 'important', category: 'waiver', league_id: 'L2', league_name: 'x', title: dedupe_key, body: { player: { id: playerId } } })
    .then(a => env.DB.prepare('UPDATE alerts SET created_at = ? WHERE id = ?').bind(new Date(Date.now() - days * 864e5).toISOString(), a.id).run());
  const owned = L2.rosters[0].players[0], other = L2.rosters[0], before = { players: [...other.players], starters: [...other.starters] };
  // Another team drops a top receiver: that is a real, useful alert, created by the refresh itself.
  const free = other.players.filter(id => players[id].position === 'WR' && !players[id].injury_status && !LOCKED_TEAMS.includes(players[id].team) && players[id].team).sort((a, b) => players[a].search_rank - players[b].search_rank)[0];
  other.players = other.players.filter(id => id !== free); other.starters = other.starters.map(id => (id === free ? '0' : id));
  await refresh();
  const useless = Object.keys(players).find(id => players[id].position === 'QB' && players[id].depth_chart_order === 3 && !L2.rosters.some(r => r.players.includes(id)));
  await put(`dropped:L2:${owned}`, 1, owned); await put('dropped:L2:old', 8, free); await put(`opp:L2:${free}`, 1, owned); await put(`dropped:L2:${useless}`, 1, useless); await put('tx:1', 4); await put('tx:2', 1); await put('dropped:GONE:1', 1, free);
  await env.DB.prepare("UPDATE alerts SET league_id = 'GONE' WHERE dedupe_key = 'dropped:GONE:1'").run();
  await refresh();
  const st = Object.fromEntries((await rows("dedupe_key LIKE 'dropped:%' OR title LIKE 'opp:%' OR title LIKE 'tx:%'")).map(x => [x.dedupe_key, x.status]));
  check('alerts: taken, old and recovered news closes, current news stays', st[`dropped:L2:${owned}`] === 'expired' && st[`dropped:L2:${free}`] === 'new' && st['dropped:L2:old'] === 'expired' && st[`dropped:L2:${useless}`] === 'expired' && st[`opp:L2:${free}`] === 'expired' && st['tx:1'] === 'expired' && st['tx:2'] === 'new' && st['dropped:GONE:1'] === 'expired', JSON.stringify(st));
  check('alerts: closed ones stay in the history', (await call('gm_alerts', { status: 'expired' })).alerts.length >= 5 && (await call('gm_alerts', { status: 'open' })).alerts.every(a => a.status !== 'expired'));
  Object.assign(other, before); await refresh();
  await env.DB.prepare('DELETE FROM alerts').run();
}

// ---- Real-data regressions: empty projection stub + Questionable near kickoff ----
{
  // Skip the escalation test's player: its earlier Out alert would make Questionable an improvement (info).
  const escalated = L2.rosters[6].starters.find(pid => !LOCKED_TEAMS.includes(players[pid].team));
  const target = L2.rosters[6].starters.find(pid => pid !== escalated && !LOCKED_TEAMS.includes(players[pid].team) && players[pid].position !== 'DEF' && players[pid].position !== 'K');
  players[target].injury_status = 'Questionable';
  const espnDue = () => env.DB.prepare("DELETE FROM kv WHERE k LIKE 'proj_espn:%'").run();
  net.projStub.add(target);
  await call('gm_refresh', { league_id: 'L2' });
  {
    const lu = (await call('gm_league', { league_id: 'L2' })).lineup;
    const p = [...lu.current, ...lu.optimal, ...lu.bench].find(x => x?.id === target);
    check('ESPN fills in when Sleeper has no projection', p.proj > 0 && p.value_source === 'projection' && p.proj_by.sleeper === null && p.proj_by.espn === p.proj, JSON.stringify(p.proj_by));
  }
  net.espnDrop.add(target); await espnDue(); // now neither source has him
  await call('gm_refresh', { league_id: 'L2' });
  const lu2 = (await call('gm_league', { league_id: 'L2' })).lineup;
  const c = [...lu2.current, ...lu2.optimal, ...lu2.bench].find(p => p?.id === target);
  check('stub projection falls back to recent average', c && c.proj === null && c.value_source === 'recent_avg' && c.avg > 0, `${c?.name} avg ${c?.avg}`);
  const benchedFor = lu2.changes.find(ch => ch.bench?.id === target);
  check('stub-projection starter not benched for a lower-valued player', !benchedFor || (benchedFor.start.proj ?? 0) >= c.avg, benchedFor ? `${benchedFor.start.name} ${benchedFor.start.proj}` : 'kept');
  const qAlerts = async () => (await call('gm_alerts')).alerts.filter(a => !a.simulated && a.body.player?.id === target && a.title.includes('Questionable'));
  const qFar = await qAlerts();
  check('Questionable >24h before kickoff: no alert', qFar.length === 0);
  net.kickoffHours = 6;
  await call('gm_refresh', { league_id: 'L2' });
  const qNear = await qAlerts();
  check('Questionable starter <24h before kickoff alerts as important', qNear.length === 1 && qNear[0].severity === 'important' && qNear[0].category === 'injury', qNear[0]?.title);
  net.kickoffHours = 72; net.projStub.delete(target); net.espnDrop.delete(target); await espnDue(); players[target].injury_status = null;
  await call('gm_refresh', { league_id: 'L2' });
}

// ---- Game-day plan for Questionable starters ----
{
  const at = h => new Date(Date.UTC(2026, 11, 20, 18) + h * 3600e3).toISOString(); // hours from the Sunday 1 pm ET games
  const P = (id, pos, value, h, extra = {}) => ({ id, name: id, pos: [pos], primary: pos, value, proj: value, kickoff: at(h), locked: false, inj: null, practice: null, ...extra });
  const q = practice => ({ inj: 'Questionable', practice: { status: 'Questionable', practice } });
  const run = (players, slots, optimal) => { const m = Object.fromEntries(players.map(p => [p.id, p])); return gamePlan({ slots, optimal, pool: Object.keys(m), pinfo: id => m[id] || null }); };

  // Sunday night starter: the better backup plays early, so only the late one is still usable.
  let g = run([P('star', 'WR', 15, 7, q('Limited Participation in Practice')), P('early', 'WR', 12, 0), P('late', 'WR', 8, 8)], ['WR'], ['star']);
  check('plan: backup is the best player whose game has not started', g.plans[0].if_out.start[0].id === 'late' && g.plans[0].if_out.cost === 7);
  check('plan: waiting beats switching when the odds support it', g.plans[0].verdict === 'hold' && g.plans[0].play_rate.pct === 67 && /start late \(8 proj\)/.test(planText(g.plans[0])), planText(g.plans[0]));
  check('plan: check time is 90 minutes before kickoff', Date.parse(g.plans[0].player.kickoff) - Date.parse(g.plans[0].check_from) === 90 * 60e3);
  g = run([P('star', 'WR', 13, 7, q('Did Not Participate In Practice')), P('early', 'WR', 12, 0), P('late', 'WR', 5, 8)], ['WR'], ['star']);
  check('plan: switches when waiting is worth less on past play rates', g.plans[0].verdict === 'switch' && g.plans[0].switch_to[0].id === 'early' && g.plans[0].switch_gain === 2.8, planText(g.plans[0]));
  g = run([P('star', 'WR', 13, 7, q('Did Not Participate In Practice')), P('early', 'WR', 12, 0)], ['WR'], ['star']);
  check('plan: says so when nobody could replace him late', g.plans[0].verdict === 'no_backup' && /No one on your bench/.test(planText(g.plans[0])));
  g = run([P('star', 'WR', 13, 7, { inj: 'Questionable' }), P('late', 'WR', 5, 8)], ['WR'], ['star']);
  check('plan: no play rate is claimed before the official report', g.plans[0].play_rate === null && g.plans[0].official === false && g.plans[0].switch_gain === null);
  check('plan: none for healthy or locked players', run([P('a', 'WR', 9, 0), P('b', 'WR', 5, 0)], ['WR'], ['a']).plans.length === 0 && run([P('a', 'WR', 9, 0, { ...q('Full'), locked: true })], ['WR'], ['a']).plans.length === 0);

  // Thursday player in FLEX: move him to his own position so the FLEX stays open.
  const pl = { thu: P('thu', 'WR', 12, -64), sun: P('sun', 'WR', 13, 0), mon: P('mon', 'RB', 14, 31), te: P('te', 'TE', 9, 0) };
  const o = flexibleOrder(['RB', 'WR', 'TE', 'FLEX'], ['mon', 'sun', 'te', 'thu'], id => pl[id]);
  check('slots: early player leaves the FLEX, same starters, all legal', o.order[1] === 'thu' && o.order[3] === 'sun' && o.swaps.length === 1 && [...o.order].sort().join() === 'mon,sun,te,thu');
  check('slots: no advice for games close together', flexibleOrder(['WR', 'FLEX'], ['a', 'b'], id => ({ a: P('a', 'WR', 9, 1), b: P('b', 'WR', 9, 0) }[id])).swaps.length === 0);
  check('slots: locked players are never moved', flexibleOrder(['WR', 'FLEX'], ['a', 'b'], id => ({ a: P('a', 'WR', 9, 20), b: P('b', 'WR', 9, 0, { locked: true }) }[id])).swaps.length === 0);
}
{
  // End to end: a Doubtful starter is worth 0 and gets replaced.
  const before = (await call('gm_league', { league_id: 'L1' })).lineup;
  const star = before.optimal.find((p, i) => p && !p.locked && ['RB', 'WR'].includes(p.pos) && before.bench.concat(before.current).some(b => b && b.pos === p.pos && b.id !== p.id && b.proj > 0 && !before.optimal.some(x => x?.id === b.id)));
  players[star.id].injury_status = 'Doubtful';
  await call('gm_refresh', { league_id: 'L1' });
  const lu = (await call('gm_league', { league_id: 'L1' })).lineup;
  check('Doubtful player is not in the recommended lineup', !lu.optimal.some(p => p?.id === star.id) && Array.isArray(lu.game_plan.plans), star.name);
  players[star.id].injury_status = null;
  await env.DB.prepare('DELETE FROM alerts').run();
  await call('gm_refresh', { league_id: 'L1' });
}

// ---- Outlook for the coming weeks ----
{
  check('outlook: the projection wins over a hot recent average', outlook('WR', { proj: 10.9, avg: 18, games: 6 }) === 10.9);
  const gap = pos => outlook(pos, { proj: 12 }) - outlook(pos, { proj: 10 });
  check('outlook: kicker, defense and QB gaps fade, kickers most', gap('K') < gap('QB') && gap('QB') < gap('DEF') && gap('DEF') < gap('WR'));
  check('outlook: without a projection, hot kickers and defenses fall back to about average', outlook('K', { proj: null, avg: 14, games: 6 }) < 9.5 && outlook('DEF', { proj: 0, avg: 12, games: 6 }) < 7.5);
  check('outlook: an injured star keeps most of his value', outlook('WR', { proj: 0, avg: 22, games: 7 }) > 17);
  check('outlook: thin data is left alone, no data is 0', outlook('WR', { proj: null, avg: 9, games: 2 }) === 9 && outlook('WR', { proj: null, avg: 1, games: 8 }) === 1 && outlook('WR', { proj: null, avg: null, games: 0 }) === 0);
}

// ---- Track record of projected edges ----
{
  const p = (pos, proj, has_proj = true) => ({ pos, proj, has_proj });
  check('track record: bins are contiguous and rise with the edge', Object.values(TRACK_RECORD).every(rows => rows[0][0] === 0 && rows.at(-1)[1] === null && rows.every((r, i) => !i || (r[0] === rows[i - 1][1] && r[2] > rows[i - 1][2]))));
  check('track record: RB vs WR uses the flex table', trackRecord(p('RB', 14), p('WR', 10)).pct === 67 && trackRecord(p('WR', 10.5), p('TE', 10)).label === 'Coin flip');
  check('track record: nothing claimed for untested pairs', trackRecord(p('QB', 20), p('WR', 10)) === null && trackRecord(p('WR', 10), p('WR', 0)) === null && trackRecord(p('WR', 10, false), p('WR', 5)) === null && trackRecord(p('WR', 5), p('WR', 9)) === null && trackRecord(p('WR', 9), null) === null);
  const lu = (await call('gm_league', { league_id: 'L1' })).lineup;
  check('track record: attached to lineup changes', lu.track_record.table.FLEX && lu.changes.every(c => 'track' in c), JSON.stringify(lu.changes.map(c => c.track?.pct ?? null)));
}

// ---- Two projection sources blended ----
{
  const ppr = { pass_yd: 0.04, rec: 1, rec_yd: 0.1, rec_td: 6, fgm_0_19: 3, fgm_20_29: 3, fgm_30_39: 3, fgm_50p: 5, xpm: 1, pts_allow_7_13: 4, pts_allow_14_20: 1, pts_allow_21_27: 0, pts_allow_35p: -4, sack: 1, def_td: 6, bonus_rec_te: 0.5, bonus_rec_yd_100: 3 };
  const b = blendProjection({ rec: 5, rec_yd: 50 }, { rec: 7, rec_yd: 70 }, ppr, 'WR');
  check('blend is the plain average of the two league-scored projections', b.sleeper === 10 && b.espn === 14 && b.proj === 12, JSON.stringify(b));
  check('blend uses the only source available, or none', blendProjection(null, { rec: 7 }, ppr, 'WR').proj === 7 && blendProjection({ rec: 5 }, null, ppr, 'WR').proj === 5 && blendProjection(null, null, ppr, 'WR').proj === null);
  check('stats ESPN lacks come from Sleeper; TE premium is re-derived from ESPN receptions', blendProjection({ rec: 4, bonus_rec_te: 4, bonus_rec_yd_100: 0.1 }, { rec: 6 }, ppr, 'TE').espn === 9.3);
  check('kicker: ESPN under-40 bucket is not double counted with Sleeper distances', blendProjection({ fgm_20_29: 0.5, fgm_30_39: 0.5, fgm_50p: 0.2, xpm: 2 }, espnStatLine({ 80: 1, 74: 0.2, 86: 2 }, 'K'), ppr, 'K').espn === 6);
  const d = espnStatLine({ 89: 0, 91: 0.2, 92: 0.2, 121: 0.2, 122: 0.2, 124: 0.1, 125: 0.1, 99: 3, 103: 0.1, 104: 0.1 }, 'DEF');
  check('defense: ESPN tiers map to Sleeper tiers', Math.abs(d.pts_allow_14_20 - 0.35) < 1e-9 && Math.abs(d.pts_allow_21_27 - 0.25) < 1e-9 && d.pts_allow_35p === 0.2 && d.def_td === 0.2 && d.sack === 3);
  check('ESPN empty stat line means no projection, not zero', espnStatLine({}, 'WR') === null);

  // End to end: ESPN disagrees about two of my players (one known only by name).
  const find = (lu, id) => [...lu.current, ...lu.optimal, ...lu.bench].find(p => p?.id === id);
  const before = (await call('gm_league', { league_id: 'L1' })).lineup;
  const base = find(before, MY.benchRb);
  check('matching sources change nothing and are both shown', base.proj_by.sleeper === base.proj && base.proj_by.espn === base.proj, JSON.stringify(base.proj_by));
  net.espnScale[MY.benchRb] = 0.2; net.espnUnknown.add(MY.benchRb);
  await env.DB.prepare("DELETE FROM kv WHERE k LIKE 'proj_espn:%'").run();
  await call('gm_refresh', { league_id: 'L1' });
  const L = await call('gm_league', { league_id: 'L1' }), rb = find(L.lineup, MY.benchRb);
  check('a player missing from the ID map is matched by name, position and team', rb.proj_by.espn != null && rb.proj_by.espn < base.proj_by.espn);
  check('projection is the average of both sources', Math.abs(rb.proj - (rb.proj_by.sleeper + rb.proj_by.espn) / 2) <= 0.11, `${rb.proj} from ${JSON.stringify(rb.proj_by)}`);
  check('lineup reports whether each source alone prefers it', L.lineup.source_check && L.lineup.source_check.agree === (L.lineup.source_check.sleeper > 0 && L.lineup.source_check.espn > 0), JSON.stringify(L.lineup.source_check));
  check('both projection sources are credited with timestamps', L.sources.projections_espn.used && L.sources.projections_espn.fetched_at && /ESPN/.test(L.sources.projections_espn.name));
  // An ESPN outage keeps the last copy; a copy over a day old is ignored.
  net.fail.add('lm-api-reads');
  await env.DB.prepare("UPDATE kv SET updated_at = ? WHERE k LIKE 'proj_espn:%'").bind(new Date(Date.now() - 2 * 3600e3).toISOString()).run();
  const r = await call('gm_refresh', { league_id: 'L1' });
  const kept = find((await call('gm_league', { league_id: 'L1' })).lineup, MY.benchRb);
  check('ESPN outage: reported, last copy still used', r.failed.some(f => f.step === 'espn_projections') && kept.proj === rb.proj);
  await env.DB.prepare("UPDATE kv SET updated_at = ? WHERE k LIKE 'proj_espn:%'").bind(new Date(Date.now() - 25 * 3600e3).toISOString()).run();
  const old = await call('gm_league', { league_id: 'L1' });
  check('ESPN copy over a day old is ignored', find(old.lineup, MY.benchRb).proj === base.proj && !old.sources.projections_espn.used && old.lineup.source_check === null);
  net.fail.clear(); delete net.espnScale[MY.benchRb]; net.espnUnknown.clear();
  await env.DB.prepare("DELETE FROM kv WHERE k LIKE 'proj_espn:%'").run();
  await call('gm_refresh', { league_id: 'L1' });
}

// ---- Manual refresh retrieves updates (acceptance 6) ----
{
  const fa = w1.candidates[0].player.id;
  L1.rosters[0].players.push(fa); // another manager picks up the top free agent
  await call('gm_refresh', { league_id: 'L1' });
  const w = await call('gm_waivers', { league_id: 'L1', limit: 40 });
  check('A6 manual refresh reflects new Sleeper data', !w.candidates.some(c => c.player.id === fa));
}

// ---- API failure handling (acceptance 11) ----
{
  net.fail.add('/v1/league/L1/rosters');
  const r = await call('gm_refresh', { league_id: 'L1' });
  net.fail.clear();
  const d = await call('gm_league', { league_id: 'L1' });
  check('A11 failed source reported, not thrown', r.failed.some(f => f.step === 'league:L1'));
  check('A11 last-good data retained after failure', d.standings.length === 12 && d.me.roster_id === 3);
  const st = await call('gm_status');
  check('A11 failure visible in refresh history', st.refresh_history.some(h => h.ok === 0));
  net.fail.add('api.sleeper.app/projections');
  const r2 = await call('gm_refresh', {});
  net.fail.clear();
  check('A11 projection outage keeps previous projections', r2.failed.some(f => f.step === 'projections') && (await call('gm_league', { league_id: 'L1' })).lineup.current.some(p => p?.proj > 0));
}

// ---- An optional source failing is reported but does not mark the refresh as failed ----
{
  await env.DB.prepare("DELETE FROM kv WHERE k = 'news'").run(); // make the news step due
  net.fail.add('/nfl/news');
  const r = await call('gm_refresh', {});
  net.fail.clear();
  const st = await call('gm_status');
  check('optional source failure is reported, data still counts as fresh', r.failed.some(f => f.step === 'news') && st.last_success === r.at, JSON.stringify(r.failed));
}

// ---- Background job via scheduled() (acceptance 7, local) ----
{
  await env.DB.prepare("DELETE FROM kv WHERE k LIKE 'job:%'").run();
  const callsBefore = net.calls.length;
  await worker.scheduled({ scheduledTime: Date.now(), cron: '*/15 * * * *' }, env);
  const log = await env.DB.prepare("SELECT * FROM refresh_log WHERE job = 'tick' ORDER BY id DESC LIMIT 1").first();
  const jobs = await env.DB.prepare("SELECT k FROM kv WHERE k LIKE 'job:%'").all();
  check('A7 (local) cron tick runs a refresh with no client attached', log && log.finished_at && net.calls.length > callsBefore && jobs.results.length >= 3, `ok=${log?.ok}`);
  const callsMid = net.calls.length;
  await worker.scheduled({ scheduledTime: Date.now(), cron: '*/15 * * * *' }, env);
  const sleeperCalls = net.calls.slice(callsMid).filter(c => c.url.includes('sleeper'));
  check('cron tick is idempotent (nothing due -> no Sleeper calls)', sleeperCalls.length === 0, `${sleeperCalls.length} calls`);
}

// ---- Briefing ----
{
  const b = await call('gm_briefing', { regenerate: true });
  check('briefing: executive summary + sections', /leagues? monitored/.test(b.executive_summary) && b.actions.length > 0 && b.outlook.length === 2, b.executive_summary);
  const before2 = net.emails.length;
  await env.DB.prepare('DELETE FROM briefings').run();
  const late = new Date(); // any time after 00:00 with briefing_time 00:00
  await call('gm_settings_update', { briefing_time: '00:00' });
  const { withUser, getUser } = await import('../src/users.js');
  const ownerEnv = withUser(env, await getUser(env, 'owner'));
  const r1 = await (await import('../src/briefing.js')).maybeSendBriefing(ownerEnv, { now: late.getTime() });
  const r2 = await (await import('../src/briefing.js')).maybeSendBriefing(ownerEnv, { now: late.getTime() + 60000 });
  check('briefing emailed once per local date', r1.emailed === true && r2.skipped === 'already sent' && net.emails.length === before2 + 1, net.emails.at(-1)?.subject);
}

// ---- Settings validation ----
{
  let bad = false; try { await call('gm_settings_update', { timezone: 'Mars/Olympus' }); } catch { bad = true; }
  const ok = await call('gm_settings_update', { timezone: 'America/Chicago', quiet_start: '23:00', league_prefs: { L2: { important: false } } });
  check('settings: validates time zone, saves prefs', bad && ok.timezone === 'America/Chicago' && ok.league_prefs.L2.important === false);
  const t = await call('gm_test_notification');
  check('test notification delivered', t.delivered === true);
}
// ---- Alert status bookkeeping ----
{
  const a = (await call('gm_alerts')).alerts[0];
  await call('gm_alert_update', { id: a.id, status: 'completed' });
  const again = (await call('gm_alerts', { status: 'completed' })).alerts;
  check('alert status update is local only', again.some(x => x.id === a.id));
}

// ---- Multi-user: invites, isolation, shared refresh ----
{
  const mcpAs = async (token, method, params) => (await worker.fetch(new Request(`https://w.example/mcp/${token}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }), env));
  const callAs = async (token, name, args = {}) => {
    const res = await mcpAs(token, 'tools/call', { name, arguments: args });
    if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
    const r = await res.json();
    if (r.error) throw new Error(r.error.message);
    if (r.result?.isError) throw new Error(r.result.content[0].text);
    return r.result.structuredContent;
  };
  const rejects = async fn => { try { await fn(); return false; } catch { return true; } };
  const ownerTools = (await mcp('tools/list', {})).result.tools.map(t => t.name);
  check('owner sees admin tools', ownerTools.includes('gm_admin_invite') && ownerTools.includes('gm_admin_users'));

  const inv = await call('gm_admin_invite', { name: 'Jordan' });
  const tok = inv.connector_url.split('/mcp/')[1];
  check('invite returns a personal connector URL', inv.connector_url.startsWith('https://w.example/mcp/') && tok.length >= 40 && tok !== env.ACCESS_TOKEN && inv.steps.length === 3);
  const stored = await env.DB.prepare('SELECT token_hash FROM users WHERE id = ?').bind(inv.id).first();
  check('only a hash of the token is stored', stored?.token_hash && !stored.token_hash.includes(tok));

  const friendTools = (await (await mcpAs(tok, 'tools/list', {})).json()).result.tools.map(t => t.name);
  check('invited person does not see admin tools', !friendTools.some(n => n.startsWith('gm_admin_')) && friendTools.includes('gm_league'));
  check('invited person cannot call admin tools', await rejects(() => callAs(tok, 'gm_admin_users')));
  const runRes = await worker.fetch(new Request(`https://w.example/run/${tok}?job=tick`, { method: 'POST' }), env);
  check('invited person cannot trigger server jobs', runRes.status === 404);
  check('invited person starts unconfigured', (await callAs(tok, 'gm_status')).configured === false);

  const fs = await callAs(tok, 'gm_setup', { username: 'friendgm' });
  check('second person discovers only their own leagues', fs.leagues.length === 1 && fs.leagues[0].league_id === 'L1', fs.leagues.map(l => l.name).join(', '));
  const fl1 = await callAs(tok, 'gm_league', { league_id: 'L1' });
  const ol1 = await call('gm_league', { league_id: 'L1' });
  check('shared league: each person sees their own team', fl1.me.roster_id === 1 && ol1.me.roster_id === 3, `friend ${fl1.me.roster_id}, owner ${ol1.me.roster_id}`);
  check('a person cannot open a league they do not follow', await rejects(() => callAs(tok, 'gm_league', { league_id: 'L2' })));
  const fz = await callAs(tok, 'gm_zero_starters', { league_id: 'L1', season: '2025' });
  check('zero starters: "my team" is per person', fz.rows.filter(r => r.is_me).every(r => r.roster_id === 1) && fz.rows.some(r => r.is_me) && await rejects(() => callAs(tok, 'gm_zero_starters', { league_id: 'L2' })));
  check('owner still follows both leagues', (await call('gm_status')).leagues.length === 2);

  await callAs(tok, 'gm_settings_update', { timezone: 'America/Los_Angeles' });
  check('settings are per person', (await callAs(tok, 'gm_status')).settings.timezone === 'America/Los_Angeles' && (await call('gm_status')).settings.timezone === 'America/Chicago');
  check('detection ran for both people after the second setup', fs.refresh.alerts?.people_checked === 2);
  await callAs(tok, 'gm_simulate_event', { league_id: 'L1' }); // the friend's fixture lineup is clean, so create one alert for them
  const fa = (await callAs(tok, 'gm_alerts')).alerts, oa = (await call('gm_alerts')).alerts;
  check('alerts are per person', fa.length > 0 && fa.every(a => a.user_id === inv.id) && oa.every(a => a.user_id === 'owner'), `${fa.length} friend / ${oa.length} owner`);
  const fb = await callAs(tok, 'gm_briefing', { regenerate: true });
  check('briefing is per person', fb.outlook.length === 1 && fb.outlook[0].league_id === 'L1');

  // Notifications: Discord works for anyone; email for invited people needs a verified domain.
  check('bad Discord webhook rejected', await rejects(() => callAs(tok, 'gm_settings_update', { discord_webhook: 'https://example.com/hook' })));
  const fsu = await callAs(tok, 'gm_settings_update', { discord_webhook: 'https://discord.com/api/webhooks/123/abcDEF', email: 'jordan@example.com' });
  check('webhook is masked when returned', fsu.notifications.discord_webhook && !fsu.notifications.discord_webhook.includes('abcDEF'));
  const emailsBefore = net.emails.length, discordBefore = net.discord.length;
  const ft = await callAs(tok, 'gm_test_notification');
  check('per-person Discord delivery', ft.delivered && net.discord.length === discordBefore + 1 && net.discord.at(-1).url.endsWith('/123/abcDEF'));
  check('email for invited people waits for a verified sending domain', net.emails.length === emailsBefore && fsu.notifications.email_needs_domain === true && !ft.results.some(r => r.channel === 'email'));
  const fdel = await env.DB.prepare("SELECT user_id FROM deliveries WHERE kind = 'test' ORDER BY id DESC LIMIT 1").first();
  check('deliveries are recorded per person', fdel?.user_id === inv.id);

  // One cron tick syncs a shared league once and checks every person.
  await env.DB.prepare("DELETE FROM kv WHERE k LIKE 'job:%'").run();
  const c0 = net.calls.length;
  await worker.scheduled({ scheduledTime: Date.now(), cron: '*/15 * * * *' }, env);
  const l1Rosters = net.calls.slice(c0).filter(c => c.url.endsWith('/v1/league/L1/rosters')).length;
  const tickLog = await env.DB.prepare("SELECT detail FROM refresh_log WHERE job = 'tick' ORDER BY id DESC LIMIT 1").first();
  check('cron syncs a shared league once for everyone', l1Rosters === 1, `${l1Rosters} fetches`);
  check('cron runs detection for every person', JSON.parse(tickLog.detail).refresh?.alerts?.people === 2 && JSON.parse(tickLog.detail).briefings.length === 2);

  const ul = (await call('gm_admin_users')).users;
  check('owner can list people', ul.length === 2 && ul.find(u => u.id === inv.id)?.sleeper_username === 'friendgm');
  await call('gm_admin_revoke', { id: inv.id });
  check('revoked link stops working', (await mcpAs(tok, 'tools/list', {})).status === 404);
  const re = await call('gm_admin_reissue', { id: inv.id });
  const tok2 = re.connector_url.split('/mcp/')[1];
  check('new link works and the old one stays dead', (await mcpAs(tok2, 'tools/list', {})).status === 200 && (await mcpAs(tok, 'tools/list', {})).status === 404);
  check('owner cannot be revoked', await rejects(() => call('gm_admin_revoke', { id: 'owner' })));
}

// ---- Acceptance 12: no Sleeper writes ----
const sleeperWrites = net.calls.filter(c => c.url.includes('sleeper') && c.method !== 'GET');
check('A12 no non-GET request ever sent to Sleeper', sleeperWrites.length === 0, `${net.calls.filter(c => c.url.includes('sleeper')).length} Sleeper GETs total`);
const src = ['sources.js', 'sync.js', 'tools.js', 'alerts.js', 'analysis.js'].map(f => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8')).join('\n');
check('A12 code contains no Sleeper write calls', !/method:\s*['"](POST|PUT|PATCH|DELETE)['"][^\n]*sleeper/i.test(src) && !/sleeper[^\n]*method:\s*['"](POST|PUT|PATCH|DELETE)/i.test(src));
check('players endpoint fetched at most once per day', net.calls.filter(c => c.url.endsWith('/v1/players/nfl')).length === 1, `${net.calls.filter(c => c.url.endsWith('/v1/players/nfl')).length}`);

// payload sizes (connector responses should stay small)
const sizes = { league: JSON.stringify(d1).length, overview: JSON.stringify(ov).length, waivers: JSON.stringify(w1).length };
check('payload sizes reasonable (<400 KB)', Object.values(sizes).every(s => s < 400_000), JSON.stringify(sizes));

console.log(results.join('\n'));
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
