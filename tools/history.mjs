// Shared download for the backtests: weekly projections (Sleeper, ESPN), stats and official injury tags.
// Read-only: public GET requests only. HISTORY_CACHE=<dir> keeps each week on disk between runs.
import fs from 'node:fs';
import path from 'node:path';
import { weeklyProjections, weeklyStats, extraFeeds, sleeper, parseCsv, pool } from '../src/sources.js';
import { parseEspnProjections } from '../src/projections.js';

const DIR = process.env.HISTORY_CACHE || null;
/** Run `fn` once and keep its JSON result in the cache folder (when there is one). */
export async function cached(name, fn) {
  const file = DIR && path.join(DIR, `${name}.json`);
  if (file && fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  const v = await fn();
  if (file) { fs.mkdirSync(DIR, { recursive: true }); fs.writeFileSync(`${file}.tmp`, JSON.stringify(v)); fs.renameSync(`${file}.tmp`, file); }
  return v;
}

/** { players: { id: { n, p, t, fp, born } }, espn: { espn id: sleeper id }, gsis: { gsis id: sleeper id } } */
export const loadPlayers = () => cached('players', async () => {
  const all = await sleeper.allPlayers(), players = {}, espn = {}, gsis = {};
  for (const [pid, p] of Object.entries(all)) players[pid] = { n: p.full_name || `${p.first_name} ${p.last_name}`, p: p.position, t: p.team, e: p.espn_id, fp: p.fantasy_positions || [p.position], born: p.birth_date || null };
  for (const r of parseCsv(await extraFeeds.idMap())) if (r.sleeper_id) { if (r.espn_id) espn[r.espn_id] = r.sleeper_id; if (r.gsis_id) gsis[r.gsis_id] = r.sleeper_id; }
  return { players, espn, gsis };
});

/** One week: { sp: { id: stats }, es: { id: stat line }, st: { id: actual stats } }. `st` only lists players with a stat row. */
export async function loadWeek(season, w) {
  const { players, espn } = await loadPlayers();
  return cached(`week-${season}-${w}`, async () => {
    const [sp, st, es] = await Promise.all([weeklyProjections(season, w), weeklyStats(season, w), extraFeeds.espnProjections(season, w, 700)]);
    const by = rows => Object.fromEntries(rows.filter(r => players[r.player_id]).map(r => [String(r.player_id), r.stats || {}]));
    return { sp: by(sp), st: by(st), es: parseEspnProjections(es, w, players, espn).out };
  });
}

/** Official game status per player and week: { "<week>": { id: 'Questionable' | ... } } */
export async function loadInjuries(season) {
  const { gsis } = await loadPlayers();
  return cached(`injuries-${season}`, async () => {
    const out = {};
    for (const r of parseCsv(await extraFeeds.injuries(season))) if (r.report_status && gsis[r.gsis_id]) (out[r.week] ||= {})[gsis[r.gsis_id]] = r.report_status;
    return out;
  });
}

/** Every week of the given seasons, a few at a time. seasons: [[2025, 18], [2026, 14]] */
export async function loadSeasons(seasons) {
  await loadPlayers();
  const jobs = seasons.flatMap(([s, last]) => Array.from({ length: last }, (_, i) => [s, i + 1]));
  const weeks = await pool(jobs, 4, async ([s, w]) => ({ season: s, w, ...(await loadWeek(s, w)) }));
  return weeks;
}
