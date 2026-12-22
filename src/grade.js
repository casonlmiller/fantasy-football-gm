// Report card: what this app advised before kickoff, compared with what you started and the best lineup you had.
// The advice is saved on every refresh while a week is open and frozen player by player at kickoff.
import { snapshotsForLeague, blobGet, userId } from './store.js';
import { optimizeLineup, eligible, slotLabel, r1, mean } from './scoring.js';
import { nowIso } from './time.js';

const PICKUP_WEEKS = 3; // pickups are followed for the week they were advised and the two after it
const padded = (ctx, list) => ctx.slots.map((_, i) => list?.[i] || '0');

/**
 * Save the lineup you would have if you had followed every piece of advice this week.
 * Each refresh starts from the previously advised lineup, not from the one set in Sleeper: a player whose game has
 * started stays as advised, everyone else follows today's projections. So ignoring Thursday's advice still counts.
 */
export async function recordLineup(env, ctx) {
  if (!ctx.week || ctx.sc.mode !== 'regular' || !ctx.myRoster || ctx.playoffs?.plays === false) return { skipped: 'no game this week' };
  const uid = userId(env);
  const row = await env.DB.prepare("SELECT data FROM recommendations WHERE user_id = ? AND league_id = ? AND week = ? AND kind = 'lineup' AND fingerprint = 'followed'").bind(uid, ctx.leagueId, ctx.week).first();
  const prev = row ? JSON.parse(row.data) : null;
  const out = new Set([...(ctx.myRoster.reserve || []), ...(ctx.myRoster.taxi || [])]);
  const pool = (ctx.myRoster.players || []).filter(pid => !out.has(pid));
  const locked = pid => !!ctx.pinfo(pid)?.locked;
  // Someone who left the roster before kickoff can no longer be started.
  const base = padded(ctx, prev?.lineup.length === ctx.slots.length ? prev.lineup : ctx.myRoster.starters).map(pid => (pid === '0' || locked(pid) || pool.includes(pid) ? pid : '0'));
  if (base.some(pid => pid !== '0') && base.every(pid => pid === '0' || locked(pid)) && !pool.some(pid => !locked(pid))) return { skipped: 'every game has started' };
  const opt = optimizeLineup(ctx.slots, base, pool, pid => { const p = ctx.pinfo(pid); return p ? { pos: p.pos, value: p.value, locked: p.locked } : null; });
  const now = nowIso();
  const data = {
    lineup: opt.optimal, at: now, first_at: prev?.first_at || now,
    // First seen after some games had started: those starters were your choice, not advice.
    late: prev ? prev.late : base.some(locked),
    proj: Object.fromEntries(opt.optimal.filter(pid => pid !== '0').map(pid => [pid, locked(pid) && prev?.proj?.[pid] != null ? prev.proj[pid] : r1(ctx.pinfo(pid)?.value ?? 0)])),
  };
  await env.DB.prepare("INSERT INTO recommendations (user_id, league_id, season, week, kind, fingerprint, data, created_at) VALUES (?, ?, ?, ?, 'lineup', 'followed', ?, ?) ON CONFLICT(user_id, league_id, week, kind, fingerprint) DO UPDATE SET data = excluded.data")
    .bind(uid, ctx.leagueId, String(ctx.sc.season), ctx.week, JSON.stringify(data), now).run();
  return { saved: true };
}

/** Save the pickups named in the daily briefing, once each. */
export async function recordPickups(env, ctx, plan) {
  for (const p of plan?.pickups || []) {
    await env.DB.prepare("INSERT INTO recommendations (user_id, league_id, season, week, kind, fingerprint, data, created_at) VALUES (?, ?, ?, ?, 'waiver', ?, ?, ?) ON CONFLICT(user_id, league_id, week, kind, fingerprint) DO NOTHING")
      .bind(userId(env), ctx.leagueId, String(ctx.sc.season), ctx.week, `${p.add.id}>${p.drop?.id || ''}`,
        JSON.stringify({ add: { id: p.add.id, name: p.add.name, pos: p.add.pos }, drop: p.drop ? { id: p.drop.id, name: p.drop.name, pos: p.drop.pos } : null, week_gain: p.week_gain, later: p.later }), nowIso()).run();
  }
}

/** Points from the best legal lineup in hindsight. */
export function bestPossible(slots, players, points, posOf) {
  const pool = players.filter(pid => slots.some(s => eligible(s, posOf(pid))));
  return optimizeLineup(slots, slots.map(() => '0'), pool, pid => ({ pos: posOf(pid), value: points[pid] ?? 0, locked: false }));
}

export async function reportCard(env, ctx) {
  const rid = ctx.myRoster?.roster_id;
  if (rid == null) return { weeks: [], note: 'Your team was not found in this league.' };
  const snaps = ctx.snaps || await snapshotsForLeague(env, ctx.leagueId);
  const log = (await blobGet(env, `pts:${ctx.leagueId}`, {})) || {};
  const rows = (await env.DB.prepare("SELECT week, kind, data, created_at FROM recommendations WHERE user_id = ? AND league_id = ? ORDER BY week, id").bind(userId(env), ctx.leagueId).all()).results || [];
  const advice = Object.fromEntries(rows.filter(r => r.kind === 'lineup').map(r => [r.week, JSON.parse(r.data)]));
  const taxi = new Set(ctx.myRoster.taxi || []);
  const name = pid => ctx.pinfo(pid)?.name || pid, posOf = pid => ctx.pinfo(pid)?.pos || [];
  const played = Object.entries(snaps).filter(([k]) => /^(mh|pw):/.test(k)).map(([k, v]) => [+k.slice(3), v.data.find(x => x.roster_id === rid)])
    .filter(([w, m]) => m && m.points > 0 && (ctx.sc.mode !== 'regular' || w < ctx.week)).sort((a, b) => a[0] - b[0]);
  const roster = {}; // week -> my players that week
  const weeks = played.map(([week, m]) => {
    const pts = m.players_points || {}, of = pid => pts[pid] ?? log[pid]?.[week - 1]?.p ?? 0;
    const pool = Object.keys(pts).filter(pid => !taxi.has(pid));
    roster[week] = new Set(Object.keys(pts));
    const best = bestPossible(ctx.slots, pool, pts, posOf), a = advice[week];
    const total = list => list.filter(p => p && p !== '0').reduce((t, pid) => t + of(pid), 0);
    const started = m.starters?.length ? m.starters.filter(p => p && p !== '0') : null, told = a?.lineup.filter(p => p !== '0');
    const item = pid => ({ id: pid, name: name(pid), pos: posOf(pid)[0], pts: r1(of(pid)) });
    const in_ = a && started ? told.filter(p => !started.includes(p)).map(item) : null, out_ = a && started ? started.filter(p => !told.includes(p)).map(item) : null;
    return {
      week, playoffs: week >= (+ctx.settingsL.playoff_week_start || 99),
      actual: r1(m.points), best: r1(best.optimal_total), left_on_bench: r1(Math.max(0, best.optimal_total - m.points)),
      advised: a ? r1(total(a.lineup)) : null, advice_gain: a ? r1(total(a.lineup) - m.points) : null,
      projected: a ? r1(Object.values(a.proj).reduce((t, x) => t + x, 0)) : null,
      late: a?.late || false, saved_at: a?.at || null,
      followed: in_ ? in_.length === 0 && out_.length === 0 : null, not_started: in_, started_instead: out_,
    };
  });
  const graded = weeks.filter(w => w.advised != null && !w.late);
  const sum = (list, k) => r1(list.reduce((t, w) => t + (w[k] || 0), 0));
  const seen = new Set();
  const pickups = rows.filter(r => r.kind === 'waiver').map(r => ({ week: r.week, ...JSON.parse(r.data) })).filter(p => { const k = `${p.add.id}>${p.drop?.id}`; if (seen.has(k)) return false; seen.add(k); return true; }).map(p => {
    const span = weeks.map(w => w.week).filter(w => w >= p.week && w < p.week + PICKUP_WEEKS);
    const pts = pid => (pid ? span.map(w => log[pid]?.[w - 1]?.p ?? 0) : span.map(() => 0));
    const a = pts(p.add.id), d = pts(p.drop?.id);
    return { week: p.week, add: p.add, drop: p.drop, projected_gain: p.week_gain, weeks: span, add_pts: r1(a.reduce((t, x) => t + x, 0)), drop_pts: r1(d.reduce((t, x) => t + x, 0)), made: span.length ? span.some(w => roster[w]?.has(p.add.id)) : null };
  });
  return {
    league_id: ctx.leagueId, league: ctx.league.name, weeks,
    totals: { weeks: weeks.length, actual: sum(weeks, 'actual'), best: sum(weeks, 'best'), share_of_best: weeks.length ? Math.round(1000 * sum(weeks, 'actual') / Math.max(1, sum(weeks, 'best'))) / 10 : null },
    advice: graded.length ? { weeks: graded.length, advised: sum(graded, 'advised'), actual: sum(graded, 'actual'), best: sum(graded, 'best'), gain: r1(sum(graded, 'advised') - sum(graded, 'actual')),
      projected: sum(graded, 'projected'), better: graded.filter(w => w.advice_gain > 0.05).length, worse: graded.filter(w => w.advice_gain < -0.05).length, average: r1(mean(graded.map(w => w.advice_gain))) } : null,
    pickups,
    note: 'Advised = the lineup you would have had by following every suggestion, saved before each kickoff. It assumes your roster as it was, without the suggested pickups. Best = the highest-scoring legal lineup in hindsight; nobody can know it in advance. A few weeks say little: one player\'s score moves these totals more than good advice does.',
  };
}
