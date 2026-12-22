// Change detection -> deduplicated alerts -> routed notifications.
import { loadShared, buildContext, leagueActions, waiverAnalysis, sleeperLeagueUrl, OUT_STATUSES } from './analysis.js';
import { activeLeagues, kvGet, kvPut, blobGet, digestOf, userId } from './store.js';
import { route, deliver, alertEmail } from './notify.js';
import { SOURCES } from './sources.js';
import { nowIso } from './time.js';
import { recordLineup } from './grade.js';

const STATUS_RANK = { null: 0, Questionable: 1, Doubtful: 2, Out: 3, IR: 3, PUP: 3, Sus: 3, NFI: 3, DNR: 3, COV: 3 };

const DAY = 864e5;
const RENOTIFY_GAIN = 3;     // a changed lineup suggestion is only sent again when it is worth this much more
const USEFUL_PICKUP = 1.5;   // waiver value score below which a dropped player is not worth an alert
const KEEP_DAYS = { dropped: 7, opp: 7, tx: 3 }; // news that nothing else closes goes stale after this long

/**
 * Insert unless this person's latest alert for the same subject has the same state.
 * - An alert that was closed automatically comes back (quietly) when the same situation returns.
 * - A lineup suggestion that is still open is updated in place: projections move all week, and each
 *   small shift used to create and send a new alert.
 */
export async function upsertAlert(env, a) {
  const uid = userId(env);
  const latest = await env.DB.prepare('SELECT id, fingerprint, status, body, created_at FROM alerts WHERE user_id = ? AND dedupe_key = ? ORDER BY created_at DESC LIMIT 1').bind(uid, a.dedupe_key).first();
  const ts = nowIso();
  const isLineup = a.dedupe_key.startsWith('lineup:'), open = latest && ['new', 'read', 'expired'].includes(latest.status);
  if (isLineup && open) {
    const told = JSON.parse(latest.body).notified_gain ?? -Infinity; // alerts from before this field: replace
    if (a.body.gain < told + RENOTIFY_GAIN) {
      await env.DB.prepare("UPDATE alerts SET fingerprint = ?, title = ?, body = ?, status = CASE status WHEN 'expired' THEN 'new' ELSE status END, updated_at = ? WHERE id = ?")
        .bind(a.fingerprint, a.title, JSON.stringify({ ...a.body, notified_gain: told }), ts, latest.id).run();
      return null;
    }
  } else if (latest && latest.fingerprint === a.fingerprint) {
    if (latest.status === 'expired') await env.DB.prepare("UPDATE alerts SET status = 'new', updated_at = ? WHERE id = ?").bind(ts, latest.id).run();
    return null;
  }
  // The newer alert replaces any older open one on the same subject.
  await env.DB.prepare("UPDATE alerts SET status = 'expired', updated_at = ? WHERE user_id = ? AND dedupe_key = ? AND status IN ('new', 'read')").bind(ts, uid, a.dedupe_key).run();
  if (isLineup) a.body = { ...a.body, notified_gain: a.body.gain };
  const id = await digestOf(`${uid}|${a.dedupe_key}|${a.fingerprint}|${ts}`);
  await env.DB.prepare(`INSERT INTO alerts (id, user_id, dedupe_key, fingerprint, severity, category, league_id, league_name, title, body, status, simulated, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', ?, ?, ?)`)
    .bind(id, uid, a.dedupe_key, a.fingerprint, a.severity, a.category, a.league_id || null, a.league_name || null, a.title, JSON.stringify(a.body), a.simulated ? 1 : 0, ts, ts).run();
  return { ...a, id, created_at: ts };
}

/**
 * Close open alerts that no longer need anything: the problem is fixed, the week is over, the player is
 * taken, or the news is old. Nothing is deleted; they stay in the history as 'expired'.
 * @param leagues Map league id -> { ctx, live: Set of dedupe keys that still apply }
 * @param followed Set of league ids this person still follows (null: not known, keep the rest)
 */
export async function closeStale(env, leagues, followed = null, now = Date.now()) {
  const uid = userId(env);
  const rows = (await env.DB.prepare("SELECT id, dedupe_key, league_id, body, created_at FROM alerts WHERE user_id = ? AND simulated = 0 AND status IN ('new', 'read')").bind(uid).all()).results || [];
  const stale = rows.filter(r => {
    const [kind, , third] = r.dedupe_key.split(':');
    const L = leagues.get(r.league_id);
    if (followed && r.league_id && !followed.has(r.league_id)) return true;
    if (['starter', 'lineup', 'waiver'].includes(kind)) return L ? !L.live.has(r.dedupe_key) : false;
    if (KEEP_DAYS[kind] && now - Date.parse(r.created_at) > KEEP_DAYS[kind] * DAY) return true;
    if (!L) return false;
    if (kind === 'dropped') {
      if (L.ctx.owner[third] !== undefined || L.ctx.pinfo(third)?.out) return true;
      if (!L.ctx.week) return false;
      // No longer (or never) useful to this team. Half the opening bar, so it does not flicker.
      L.value ||= Object.fromEntries(waiverAnalysis(L.ctx, { limit: 500 }).candidates.map(c => [c.player.id, c.score]));
      return !(L.value[third] >= USEFUL_PICKUP / 2);
    }
    if (kind === 'opp') {
      const backup = JSON.parse(r.body).player?.id, hurt = L.ctx.pinfo(third);
      return (backup && L.ctx.owner[backup] !== undefined) || !hurt?.out || (hurt.primary !== 'RB' && !(L.ctx.myRoster.players || []).includes(third));
    }
    return false;
  });
  const ts = nowIso();
  for (let i = 0; i < stale.length; i += 50) {
    const ids = stale.slice(i, i + 50).map(r => r.id);
    await env.DB.prepare(`UPDATE alerts SET status = 'expired', updated_at = ? WHERE id IN (${ids.map(() => '?').join(',')})`).bind(ts, ...ids).run();
  }
  return stale.length;
}

/**
 * Injury status changes across the whole player database since the last check.
 * Computed once per refresh for everyone (not per person), so each person's
 * "backup is available" alerts see the same transitions.
 */
export async function injuryTransitions(env) {
  const players = await blobGet(env, 'players', {});
  const prevInj = await kvGet(env, 'injury_map', null);
  const curInj = {};
  for (const [pid, p] of Object.entries(players || {})) if (p.inj) curInj[pid] = p.inj;
  const newlyOut = prevInj ? Object.keys(curInj).filter(pid => OUT_STATUSES.has(curInj[pid]) && !OUT_STATUSES.has(prevInj[pid])) : [];
  await kvPut(env, 'injury_map', curInj);
  return { newlyOut, curInj };
}

function candidateFromAction(ctx, a, sourceAt) {
  const base = { league_id: ctx.leagueId, league_name: ctx.league.name, category: a.category, severity: a.severity };
  const p = a.player ? ctx.pinfo(a.player) : null;
  const link = sleeperLeagueUrl(ctx.leagueId);
  const source = { name: a.category === 'lineup' && a.kind === 'optimize' ? `${SOURCES.sleeper_proj.name}; ${SOURCES.espn_proj.name}` : SOURCES.sleeper.name, at: sourceAt };
  if (['out', 'bye', 'empty', 'risk'].includes(a.kind)) {
    const status = a.kind === 'bye' ? 'BYE' : a.kind === 'empty' ? 'EMPTY' : (p?.inj || 'Out');
    return { ...base, dedupe_key: `starter:${ctx.leagueId}:${ctx.week}:${a.player || a.title}`, fingerprint: status,
      title: a.title,
      body: { player: p ? { id: p.id, name: p.name, pos: p.primary, team: p.team } : null,
        what_changed: a.kind === 'empty' ? 'A starting lineup slot has no player.' : `${p?.name} status: ${status}${p?.inj_body ? ` (${p.inj_body})` : ''}.`,
        why: (a.kind === 'risk' ? `${p?.name} is in your starting lineup and may not play.` : 'This starting slot is projected to score 0 points.')
          + (p?.practice?.practice ? ` Practice report: ${p.practice.practice}.` : '') + (p?.news ? ` Latest news: ${p.news.headline}` : ''),
        action: a.action, deadline: a.deadline || null, source, link } };
  }
  if (a.kind === 'optimize') {
    return { ...base, dedupe_key: `lineup:${ctx.leagueId}:${ctx.week}`, fingerprint: a.fingerprint || a.action, title: a.title,
      body: { what_changed: 'Projections or availability changed, so your optimal lineup differs from your current one.', gain: a.gain, why: `Projected gain of ${a.gain} points this week.`, action: a.action, deadline: a.deadline, source, link } };
  }
  if (a.kind === 'waiver') {
    return { ...base, dedupe_key: `waiver:${ctx.leagueId}:${ctx.week}:${a.player}`, fingerprint: 'available', title: a.title,
      body: { player: p ? { id: p.id, name: p.name, pos: p.primary, team: p.team } : null, what_changed: `${p?.name} is available (not on any roster).`, why: a.action, action: `Consider claiming ${p?.name} before your league's next waiver run.`, deadline: null, source: { name: `${SOURCES.sleeper.name} + ${SOURCES.sleeper_stats.name}`, at: sourceAt }, link } };
  }
  return null;
}

/**
 * Run detection over every league. Options:
 *  leaguePrev: previous snapshots per league (from the refresh that just ran)
 *  override:   { [player_id]: { inj } } — used by the simulation tool
 *  onlyLeague, simulated: restrict / mark (simulation)
 *  inj:        { newlyOut, curInj } from injuryTransitions() (shared across people)
 */
export async function detectAll(env, { leaguePrev = {}, override = null, onlyLeague = null, simulated = false, inj = null } = {}) {
  const shared = await loadShared(env);
  if (override) {
    // Copy, never mutate: these objects are memoised per isolate.
    shared.players = { ...shared.players };
    shared.proj = { ...shared.proj };
    for (const [pid, o] of Object.entries(override)) {
      shared.players[pid] = { ...(shared.players[pid] || {}), ...o };
      if (shared.proj[pid]) shared.proj[pid] = { ...shared.proj[pid], ...o };
    }
  }
  const settings = shared.settings;
  const sourceAt = shared.meta.players?.updated_at || nowIso();
  const leagues = (await activeLeagues(env)).filter(l => !onlyLeague || l.league_id === onlyLeague);
  const created = []; let suppressed = 0;
  const add = async c => { if (!c) return; if (simulated) { c.simulated = true; c.dedupe_key = `sim:${c.dedupe_key}`; c.title = `[TEST] ${c.title}`; } const r = await upsertAlert(env, c); if (r) created.push(r); else suppressed++; };

  // Injury transitions (for "injury creates an opportunity" alerts) come from the shared step.
  const newlyOut = simulated ? [] : (inj?.newlyOut || []);
  const curInj = inj?.curInj || {};
  const checked = new Map();

  for (const l of leagues) {
    const ctx = await buildContext(env, l.league_id, shared);
    if (!ctx || !ctx.myRoster) continue;
    const live = new Set();
    checked.set(l.league_id, { ctx, live });
    // With the title out of reach, pickups are for the daily briefing, not an interruption.
    const pickupSeverity = ctx.playoffs?.title_hopes === false ? 'info' : 'important';
    // The report card needs what was advised before kickoff. A failure here must never stop an alert.
    if (!simulated && !override) await recordLineup(env, ctx).catch(e => console.error('report card:', e.message));
    if (ctx.week) {
      const { actions } = leagueActions(ctx, settings);
      for (const a of actions.filter(x => x.severity !== 'info' || x.kind === 'risk')) {
        if (a.kind === 'waiver') a.severity = pickupSeverity;
        const c = candidateFromAction(ctx, a, sourceAt);
        if (c && a.deadline && Date.parse(a.deadline) <= Date.now()) continue; // already kicked off: nothing left to do
        if (c) live.add(c.dedupe_key);
        if (a.kind === 'risk') {
          const p = ctx.pinfo(a.player);
          const hours = p?.kickoff ? (Date.parse(p.kickoff) - Date.now()) / 3600e3 : Infinity;
          if (p?.inj === 'Questionable' && hours > 24) continue; // only near kickoff
          if (p?.inj === 'Questionable') a.severity = 'important';
        }
        c.severity = a.severity;
        await add(c);
      }
    }
    // Valuable players newly dropped into the pool.
    const prevRosters = leaguePrev[l.league_id]?.rosters;
    if (prevRosters && !simulated) {
      const before = new Set(prevRosters.flatMap(r => [...(r.players || []), ...(r.reserve || [])]));
      const now = new Set(ctx.rosters.flatMap(r => [...(r.players || []), ...(r.reserve || [])]));
      const gone = [...before].filter(pid => !now.has(pid));
      const value = gone.length && ctx.playoffs?.plays !== false ? Object.fromEntries(waiverAnalysis(ctx, { limit: 500 }).candidates.map(c => [c.player.id, c])) : {};
      for (const pid of gone) {
        const p = ctx.pinfo(pid);
        const fit = value[pid];
        if (!p || p.out || !(fit?.score >= USEFUL_PICKUP)) continue; // must help this team, not just be a good player
        await add({ league_id: ctx.leagueId, league_name: ctx.league.name, category: 'waiver', severity: pickupSeverity,
          dedupe_key: `dropped:${ctx.leagueId}:${pid}`, fingerprint: nowIso().slice(0, 10), title: `${p.name} (${p.primary}) was dropped and is available`,
          body: { player: { id: p.id, name: p.name, pos: p.primary, team: p.team }, what_changed: `${p.name} is no longer on any roster in ${ctx.league.name}.`,
            why: `Averaging ${p.avg ?? '—'} pts/game in your scoring; projected ${p.proj ?? '—'} this week. Adds about ${fit.week_gain} points to your best lineup this week and ${fit.ros_gain} a week after that.`, action: `Evaluate a claim for ${p.name}${fit.drop ? ` (drop ${fit.drop.name})` : ''} on the Waivers page.`, deadline: null,
            source: { name: SOURCES.sleeper.name, at: nowIso() }, link: sleeperLeagueUrl(ctx.leagueId) } });
      }
      // Trades in the league and moves on my roster -> digest (info).
      const prevTxIds = new Set((leaguePrev[l.league_id]?.tx || []).map(t => t.transaction_id));
      for (const t of (ctx.snaps.tx?.data || []).filter(t => t.status === 'complete' && !prevTxIds.has(t.transaction_id) && leaguePrev[l.league_id]?.tx)) {
        const mine = (t.roster_ids || []).includes(ctx.myRoster.roster_id);
        if (t.type !== 'trade' && !mine) continue;
        const names = obj => Object.keys(obj || {}).map(pid => ctx.pinfo(pid)?.name || pid).join(', ');
        await add({ league_id: ctx.leagueId, league_name: ctx.league.name, category: 'transaction', severity: 'info', dedupe_key: `tx:${t.transaction_id}`, fingerprint: t.status,
          title: t.type === 'trade' ? `Trade completed${mine ? ' (your team)' : ''}` : `Roster move on your team (${t.type.replace('_', ' ')})`,
          body: { what_changed: `Added: ${names(t.adds) || '—'}. Dropped: ${names(t.drops) || '—'}.`, why: mine ? 'Your roster changed in Sleeper.' : `Trades shift other rosters\' needs and may open ${ctx.trading.open ? 'trade or ' : ''}waiver opportunities.`, action: 'Review on League Intelligence.', source: { name: SOURCES.sleeper.name, at: nowIso() }, link: sleeperLeagueUrl(ctx.leagueId) } });
      }
    }
    // Injury opportunity: a significant player is newly out and his depth-chart backup is available here.
    for (const pid of newlyOut) {
      const inj = ctx.pinfo(pid);
      if (!inj || inj.ros < 10 || !inj.team) continue;
      const backup = Object.entries(shared.players).find(([bid, b]) => bid !== pid && b.t === inj.team && b.p === inj.primary && b.dc === (inj.depth ?? 1) + 1 && ctx.owner[bid] === undefined);
      if (!backup) continue;
      const b = ctx.pinfo(backup[0]);
      // Running back touches pass to the next man up. At other positions it only matters if the injured player is yours.
      const yours = (ctx.myRoster.players || []).includes(pid);
      if (ctx.playoffs?.plays === false || (inj.primary !== 'RB' && !yours)) continue;
      await add({ league_id: ctx.leagueId, league_name: ctx.league.name, category: 'waiver', severity: pickupSeverity, dedupe_key: `opp:${ctx.leagueId}:${pid}`, fingerprint: curInj[pid],
        title: `${inj.name} is ${curInj[pid]} — backup ${b.name} is available`,
        body: { player: { id: b.id, name: b.name, pos: b.primary, team: b.team }, what_changed: `${inj.name} (${inj.team} ${inj.primary}) status changed to ${curInj[pid]}.`,
          why: `${b.name} is listed next on the ${inj.team} depth chart (Sleeper data) and is not rostered in this league.`, action: `Consider adding ${b.name}; confirm the role with current news first.`,
          source: { name: SOURCES.sleeper.name, at: sourceAt }, link: sleeperLeagueUrl(ctx.leagueId) } });
    }
  }
  // Escalation wording: a worsened status is a new fingerprint, so it alerts again.
  for (const a of created) {
    if (a.dedupe_key.includes('starter:')) {
      const prev = await env.DB.prepare('SELECT fingerprint FROM alerts WHERE user_id = ? AND dedupe_key = ? AND id != ? ORDER BY created_at DESC LIMIT 1').bind(userId(env), a.dedupe_key, a.id).first();
      if (prev && (STATUS_RANK[a.fingerprint] ?? 3) < (STATUS_RANK[prev.fingerprint] ?? 3)) {
        a.severity = 'info';
        await env.DB.prepare('UPDATE alerts SET severity = ? WHERE id = ?').bind('info', a.id).run();
      }
    }
  }
  const closed = simulated || override ? 0 : await closeStale(env, checked, onlyLeague ? null : new Set(leagues.map(l => l.league_id)));
  const notify = await notifyNew(env, created, settings);
  return { created: created.length, suppressed, closed, notified: notify };
}

export async function notifyNew(env, created, settings) {
  const send = [];
  for (const a of created) {
    const r = route(settings, a);
    if (r === 'send') send.push(a);
    else await env.DB.prepare('UPDATE alerts SET notify_state = ? WHERE id = ?').bind(r, a.id).run();
  }
  if (!send.length) return { sent: 0 };
  const msg = alertEmail(send, settings.timezone, env.DASHBOARD_URL);
  msg.idempotencyKey = await digestOf(send.map(a => a.id).join(','));
  const res = await deliver(env, 'alert', send.map(a => a.id).join(','), msg);
  const state = res.delivered ? 'sent' : `failed:${(res.reason || res.results.map(r => r.detail).join('; ')).slice(0, 200)}`;
  for (const a of send) {
    await env.DB.prepare('UPDATE alerts SET notify_state = ?, notified_at = ? WHERE id = ?').bind(state, res.delivered ? nowIso() : null, a.id).run();
  }
  return { sent: res.delivered ? send.length : 0, state };
}
