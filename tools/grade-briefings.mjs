// Grades the start/sit advice in the stored daily briefings: did the player it said to start outscore the one it said to sit?
// Input: JSON from `npx wrangler d1 execute ffgm --remote --json --command "SELECT local_date, data FROM briefings WHERE user_id='owner'"`.
// Usage: node --no-warnings tools/grade-briefings.mjs <file> <Sleeper user id>
import fs from 'node:fs';
import { sleeper } from '../src/sources.js';
import { loadPlayers } from './history.mjs';

const [file, user] = process.argv.slice(2), rows = JSON.parse(fs.readFileSync(file, 'utf8'))[0].results, { players } = await loadPlayers();
const state = await sleeper.state(), last = {}; // the newest briefing that still named the pair is the one that counts
for (const r of rows.sort((a, b) => a.local_date.localeCompare(b.local_date))) {
  const b = JSON.parse(r.data);
  for (const s of b.start_sit || []) for (const c of s.changes) if (c.bench) last[`${s.league_id}|${b.season.week}|${c.start}|${c.bench}`] = { date: r.local_date, league: s.league, id: s.league_id, week: b.season.week, ...c };
}
const memo = {}, get = (k, fn) => (memo[k] ||= fn()), out = [];
for (const c of Object.values(last)) {
  // A later briefing before his kickoff that no longer named the pair: the app itself took the advice back (or you had followed it).
  const later = rows.map(r => JSON.parse(r.data)).some(b => b.local_date > c.date && Date.parse(b.generated_at) < Date.parse(c.kickoff));
  if (c.week >= +state.week && state.season_type === 'regular') continue; // not final yet
  const [rosters, ms] = await Promise.all([get(`r${c.id}`, () => sleeper.rosters(c.id)), get(`m${c.id}:${c.week}`, () => sleeper.matchups(c.id, c.week))]);
  const m = ms.find(x => x.roster_id === rosters.find(r => r.owner_id === user || (r.co_owners || []).includes(user)).roster_id), id = n => m.players.find(p => players[p]?.n === n), a = id(c.start), z = id(c.bench);
  if (!a || !z) { console.log(`skipped, no longer on the roster: week ${c.week} ${c.start} over ${c.bench}`); continue; }
  out.push({ ...c, a: m.players_points[a] ?? 0, z: m.players_points[z] ?? 0, status: m.starters.includes(a) && !m.starters.includes(z) ? 'followed' : later ? 'taken back later that week' : 'not followed' });
}
for (const c of out) console.log(`week ${c.week} ${c.league.padEnd(14)} start ${c.start} (${c.a}) over ${c.bench} (${c.z}): ${(c.a - c.z).toFixed(1).padStart(6)}  projected ${c.gain}  ${c.status}  last advised ${c.date}`);
const t = l => `${l.length} swaps, right ${l.filter(c => c.a > c.z).length}, projected ${l.reduce((s, c) => s + c.gain, 0).toFixed(1)}, actual ${l.reduce((s, c) => s + c.a - c.z, 0).toFixed(1)}`;
const stood = out.filter(c => !c.status.startsWith('taken'));
console.log(`\nadvice that stood until kickoff: ${t(stood)}\n  followed: ${t(stood.filter(c => c.status === 'followed'))}\n  not followed: ${t(stood.filter(c => c.status !== 'followed'))}\ntaken back before kickoff: ${out.length - stood.length}`);
