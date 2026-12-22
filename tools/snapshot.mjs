// Saves today's projections, betting lines and trade values, which their sources overwrite and never publish again:
// Sleeper and ESPN replace a week's projections until kickoff, Sleeper then clears players who did not play, and
// FantasyCalc has no history. Works without the Worker. Read-only: public GET requests only.
// Usage: node --no-warnings tools/snapshot.mjs <Sleeper username> [folder]     (default folder: history/, ignored by git)
// Each run adds one file, <folder>/<season>/<time>.json.gz, and never changes an older one. Read them with readSnapshots().
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { sleeper, weeklyProjections, extraFeeds, espnWeek, normTeam, parseCsv } from '../src/sources.js';
import { parseEspnProjections } from '../src/projections.js';
import { marketFormat } from '../src/extras.js';
import { seasonContext } from '../src/analysis.js';

const AHEAD = 3; // coming weeks to save besides the current one
// Draft positions and Sleeper's ready-made totals are not projections of stats; points are computed from the stats.
const stat = k => !/adp|^pts_(ppr|std|half_ppr)$|^gp$/.test(k);

/** Everything worth keeping right now. A source that fails is listed in `failed`; the rest is still returned. */
export async function takeSnapshot(username, now = new Date()) {
  const state = await sleeper.state(), sc = seasonContext(state), failed = [];
  const attempt = async (name, fn) => { try { return await fn(); } catch (e) { failed.push({ source: name, error: String(e.message || e).slice(0, 200) }); return null; } };
  const out = { version: 1, at: now.toISOString(), season: sc.season, mode: sc.mode, week: sc.week, projections: {}, games: null, trade_values: {}, failed };

  if (sc.week && sc.mode === 'regular') {
    const ids = await attempt('id map', async () => Object.fromEntries(parseCsv(await extraFeeds.idMap()).filter(r => r.sleeper_id && r.espn_id).map(r => [r.espn_id, r.sleeper_id])));
    for (let w = sc.week; w <= Math.min(18, sc.week + AHEAD); w++) {
      const players = {}, mine = {};
      const ok = await attempt(`Sleeper week ${w}`, async () => {
        for (const r of await weeklyProjections(sc.season, w)) {
          const id = String(r.player_id), p = r.player || {}, s = Object.fromEntries(Object.entries(r.stats || {}).filter(([k, v]) => stat(k) && typeof v === 'number' && v !== 0));
          players[id] = { n: [p.first_name, p.last_name].filter(Boolean).join(' '), p: p.position, t: normTeam(r.team || p.team) };
          if (Object.keys(s).length || p.injury_status) mine[id] = { ...(Object.keys(s).length ? { s } : {}), ...(p.injury_status ? { inj: p.injury_status } : {}) };
        }
        if (!Object.values(mine).some(x => x.s)) throw new Error('no projections in the response');
        return true;
      });
      const espn = await attempt(`ESPN week ${w}`, async () => {
        const { out: lines } = parseEspnProjections(await extraFeeds.espnProjections(sc.season, w, 700), w, players, ids || {});
        if (!Object.keys(lines).length) throw new Error('no projections in the response');
        return lines;
      });
      out.projections[w] = { sleeper: ok ? mine : null, espn };
    }
    // Kickoffs and lines: they show which games had started when this was saved.
    out.games = await attempt('ESPN scoreboard', async () => (await espnWeek(sc.season, sc.week)).map(({ id, kickoff, state, home, away, odds }) => ({ id, kickoff, state, home, away, odds })));
  }

  await attempt('trade values', async () => {
    const user = await sleeper.user(username);
    if (!user?.user_id) throw new Error(`Sleeper user "${username}" was not found`);
    const formats = {};
    for (const l of await sleeper.leagues(user.user_id, sc.season)) { const f = marketFormat(l); formats[f.key] = f; }
    for (const f of Object.values(formats)) await attempt(`trade values ${f.key}`, async () => {
      const v = Object.fromEntries((await extraFeeds.fantasyCalc(f)).filter(r => r.player?.sleeperId).map(r => [String(r.player.sleeperId), r.value]));
      if (!Object.keys(v).length) throw new Error('no values in the response');
      out.trade_values[f.key] = v;
    });
  });
  if (!Object.values(out.projections).some(p => p.sleeper || p.espn) && !Object.keys(out.trade_values).length) throw new Error(`Nothing to save: ${failed.map(f => `${f.source}: ${f.error}`).join('; ')}`);
  return out;
}

/** Write one snapshot under its own name; an existing file is never replaced. Returns the path. */
export function saveSnapshot(snap, folder) {
  const dir = path.join(folder, String(snap.season)), file = path.join(dir, `${snap.at.slice(0, 19).replace(/:/g, '-')}Z.json.gz`);
  fs.mkdirSync(dir, { recursive: true });
  if (fs.existsSync(file)) throw new Error(`${file} already exists`);
  fs.writeFileSync(`${file}.tmp`, zlib.gzipSync(JSON.stringify(snap)));
  fs.renameSync(`${file}.tmp`, file);
  return file;
}

/** Every saved snapshot of a season, oldest first. */
export function readSnapshots(folder, season) {
  const dir = path.join(folder, String(season));
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(f => f.endsWith('.json.gz')).sort().map(f => JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(dir, f)))));
}

if (process.argv[1]?.endsWith('snapshot.mjs')) {
  const [username, folder = 'history'] = process.argv.slice(2);
  if (!username) { console.error('Usage: node --no-warnings tools/snapshot.mjs <Sleeper username> [folder]'); process.exit(2); }
  const snap = await takeSnapshot(username), file = saveSnapshot(snap, folder), n = o => (o ? Object.values(o).filter(x => !('inj' in x) || x.s).length : 'failed');
  console.log(`Saved ${file} (${Math.round(fs.statSync(file).size / 1024)} KB)`);
  for (const [w, p] of Object.entries(snap.projections)) console.log(`  week ${w}: ${n(p.sleeper)} Sleeper and ${n(p.espn)} ESPN projections`);
  for (const [f, v] of Object.entries(snap.trade_values)) console.log(`  trade values ${f}: ${Object.keys(v).length}`);
  for (const f of snap.failed) console.log(`  FAILED ${f.source}: ${f.error}`);
  if (snap.failed.length) process.exitCode = 1;
}
