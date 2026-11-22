// Tool implementations exposed over MCP (used by the dashboard and by Claude chats).
import { getSettings, kvGet, kvPut, activeLeagues, blobGet, DEFAULT_SETTINGS } from './store.js';
import { discover, refresh } from './sync.js';
import { seasonContext, loadShared, buildContext, leagueDashboard, waiverAnalysis, evaluateTrade, tradeFinder, overview, card, sleeperLeagueUrl } from './analysis.js';
import { detectAll } from './alerts.js';
import { buildBriefing, maybeSendBriefing } from './briefing.js';
import { channels, deliver } from './notify.js';
import { isValidTimeZone, nowIso } from './time.js';
import { SOURCES } from './sources.js';
import { r1 } from './scoring.js';

const S = (properties = {}, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const str = description => ({ type: 'string', description });
const READ = { readOnlyHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };

async function requireLeague(env, leagueId) {
  if (!leagueId) throw new Error('league_id is required');
  const ok = (await activeLeagues(env)).some(l => l.league_id === String(leagueId));
  if (!ok) throw new Error(`League ${leagueId} is not one of your connected leagues`);
  return String(leagueId);
}

export const TOOLS = [
  { name: 'gm_status', description: 'Setup state, connected leagues, NFL season/week, data freshness, refresh history, notification channels and settings.', inputSchema: S(), annotations: READ,
    run: async env => {
      const [settings, user, state, last, lastOk, leagues] = await Promise.all([getSettings(env), kvGet(env, 'sleeper_user'), kvGet(env, 'nfl_state'), kvGet(env, 'last_refresh'), kvGet(env, 'last_success'), activeLeagues(env)]);
      const log = await env.DB.prepare('SELECT job, trigger, started_at, finished_at, ok, detail FROM refresh_log ORDER BY id DESC LIMIT 12').all();
      const counts = await env.DB.prepare("SELECT severity, COUNT(*) AS n FROM alerts WHERE status IN ('new','read') AND simulated = 0 GROUP BY severity").all();
      const deliveries = await env.DB.prepare('SELECT channel, kind, attempted_at, ok, detail FROM deliveries ORDER BY id DESC LIMIT 8').all();
      const fresh = await env.DB.prepare("SELECT k, updated_at FROM kv WHERE k IN ('players','nfl_state','trending_add') OR k LIKE 'proj:%' OR k LIKE 'games:%' OR k LIKE 'job:%' ORDER BY k").all();
      return {
        configured: !!settings.username, user, settings, leagues, nfl_state: state,
        season: seasonContext(state),
        last_refresh: last, last_success: lastOk,
        refresh_history: (log.results || []).map(r => ({ ...r, detail: r.detail?.slice(0, 600) })),
        open_alerts: Object.fromEntries((counts.results || []).map(r => [r.severity, r.n])),
        channels: channels(env).map(c => ({ name: c.name, enabled: c.enabled, missing: c.missing })),
        recent_deliveries: deliveries.results || [], data_freshness: fresh.results || [], server_time: nowIso(), sources: SOURCES,
      };
    } },
  { name: 'gm_setup', description: 'Connect a Sleeper username: discovers its NFL leagues for the current season and runs a full first refresh. Read-only on Sleeper; no password needed.', inputSchema: S({ username: str('Sleeper username') }, ['username']), annotations: WRITE,
    run: async (env, { username }) => {
      if (!username || !/^[\w.-]{2,40}$/.test(username.trim())) throw new Error('Enter a valid Sleeper username.');
      const d = await discover(env, username);
      const s = await getSettings(env);
      await kvPut(env, 'settings', { ...s, username: d.user.username });
      const r = await refresh(env, { trigger: 'setup', players: 'force', daily: true, detect: true });
      const ts = nowIso();
      for (const k of ['job:league_at', 'job:week_at', 'job:daily_at']) await kvPut(env, k, ts);
      if (r.ok.includes('players')) await kvPut(env, 'job:players_at', ts);
      return { ...d, refresh: r };
    } },
  { name: 'gm_refresh', description: 'Refresh now from Sleeper (rosters, matchups, transactions, projections, kickoffs) for all leagues or one league, then re-run alert detection. Optionally rebuild history.', inputSchema: S({ league_id: str('Optional single league'), full: { type: 'boolean', description: 'Also rebuild stats/history (slower)' } }), annotations: WRITE,
    run: async (env, { league_id, full } = {}) => {
      if (league_id) await requireLeague(env, league_id);
      const meta = await env.DB.prepare('SELECT updated_at FROM kv WHERE k = ?').bind('players').first();
      const playersStale = !meta || (Date.now() - Date.parse(meta.updated_at)) > 23 * 3600e3;
      const r = await refresh(env, { trigger: 'manual', leagueId: league_id || null, players: playersStale, daily: !!full || playersStale });
      if (!league_id) { await kvPut(env, 'job:league_at', nowIso()); await kvPut(env, 'job:week_at', nowIso()); }
      return r;
    } },
  { name: 'gm_overview', description: 'All-leagues overview: record, rank, matchup projection, issues, playoff odds per league; merged prioritized action queue; cross-league availability of players you roster elsewhere.', inputSchema: S(), annotations: READ,
    run: env => overview(env) },
  { name: 'gm_league', description: 'Full dashboard for one league: settings/format, my lineup (current vs optimal, safe/upside), matchup, standings with playoff odds, strategy, top waivers, transactions, draft picks, scoring check, sources.', inputSchema: S({ league_id: str('Sleeper league id') }, ['league_id']), annotations: READ,
    run: async (env, { league_id }) => { const id = await requireLeague(env, league_id); const d = await leagueDashboard(env, id); if (!d) throw new Error('No data for this league yet. Run gm_refresh.'); return d; } },
  { name: 'gm_rosters', description: 'Every team\'s roster in one league (compact player cards), for building trades.', inputSchema: S({ league_id: str('Sleeper league id') }, ['league_id']), annotations: READ,
    run: async (env, { league_id }) => {
      const id = await requireLeague(env, league_id); const ctx = await buildContext(env, id);
      return { league_id: id, my_roster_id: ctx.myRoster?.roster_id ?? null, teams: ctx.rosters.map(r => ({ roster_id: r.roster_id, team: ctx.teamName(r), manager: ctx.managerName(r), is_me: r === ctx.myRoster,
        players: (r.players || []).map(pid => card(ctx, pid)).filter(Boolean).sort((a, b) => (b.avg ?? 0) - (a.avg ?? 0)) })) };
    } },
  { name: 'gm_waivers', description: 'Available players ranked by value to my team in one league, with suggested drops, FAAB ranges and reasons.', inputSchema: S({ league_id: str('Sleeper league id'), position: str('Optional: QB, RB, WR, TE, K, DEF'), limit: { type: 'integer', minimum: 1, maximum: 40 } }, ['league_id']), annotations: READ,
    run: async (env, { league_id, position, limit }) => { const id = await requireLeague(env, league_id); const ctx = await buildContext(env, id); return { league_id: id, ...waiverAnalysis(ctx, { position: position || null, limit: limit || 20 }) }; } },
  { name: 'gm_trade_evaluate', description: 'Evaluate a trade: lineup impact for both teams this week and rest of season, verdict Accept/Negotiate/Decline with reasons and risks.', inputSchema: S({ league_id: str('Sleeper league id'), partner_roster_id: { type: 'integer' }, give: { type: 'array', items: { type: 'string' } }, get: { type: 'array', items: { type: 'string' } }, give_picks: { type: 'array', items: { type: 'string' } }, get_picks: { type: 'array', items: { type: 'string' } } }, ['league_id', 'partner_roster_id', 'give', 'get']), annotations: READ,
    run: async (env, a) => { const id = await requireLeague(env, a.league_id); const ctx = await buildContext(env, id); return evaluateTrade(ctx, a.partner_roster_id, a.give || [], a.get || [], { give: a.give_picks || [], get: a.get_picks || [] }); } },
  { name: 'gm_trade_finder', description: 'Find realistic 1-for-1 trades where both teams\' optimal lineups improve.', inputSchema: S({ league_id: str('Sleeper league id') }, ['league_id']), annotations: READ,
    run: async (env, { league_id }) => { const id = await requireLeague(env, league_id); const ctx = await buildContext(env, id); return tradeFinder(ctx); } },
  { name: 'gm_player_search', description: 'Search NFL players by name; shows ownership in each of my leagues.', inputSchema: S({ query: str('Player name (or part)'), limit: { type: 'integer', minimum: 1, maximum: 25 } }, ['query']), annotations: READ,
    run: async (env, { query, limit }) => {
      const shared = await loadShared(env);
      const toks = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
      if (!toks.length) return { results: [] };
      const hits = Object.entries(shared.players).filter(([, p]) => { const n = (p.n || '').toLowerCase(); return toks.every(t => n.includes(t)); })
        .sort((a, b) => (a[1].r ?? 9999) - (b[1].r ?? 9999)).slice(0, limit || 12);
      const ctxs = []; for (const l of await activeLeagues(env)) { const c = await buildContext(env, l.league_id, shared); if (c) ctxs.push(c); }
      return { results: hits.map(([pid, p]) => ({ id: pid, name: p.n, pos: p.p, team: p.t, inj: p.inj, age: p.age,
        ownership: ctxs.map(c => { const rid = c.owner[pid]; const r = c.rosters.find(x => x.roster_id === rid); return { league: c.league.name, league_id: c.leagueId, status: rid === undefined ? 'available' : r === c.myRoster ? 'mine' : 'rostered', team: r ? c.teamName(r) : null }; }) })) };
    } },
  { name: 'gm_player', description: 'Player profile: status, injury, league-scored weekly log and averages per league, projections, floor/ceiling, usage, upcoming schedule, ownership.', inputSchema: S({ player_id: str('Sleeper player id') }, ['player_id']), annotations: READ,
    run: async (env, { player_id }) => {
      const shared = await loadShared(env);
      const p = shared.players[player_id];
      if (!p && !shared.proj[player_id]) throw new Error('Unknown player id');
      const per = [];
      for (const l of await activeLeagues(env)) {
        const c = await buildContext(env, l.league_id, shared); if (!c) continue;
        const i = c.pinfo(player_id); const rid = c.owner[player_id]; const r = c.rosters.find(x => x.roster_id === rid);
        const log = (await blobGet(env, `pts:${l.league_id}`, {}))[player_id] || [];
        per.push({ league: c.league.name, league_id: c.leagueId, format: c.formatTags, ownership: rid === undefined ? 'available' : r === c.myRoster ? 'mine' : `rostered by ${c.teamName(r)}`,
          proj: i.proj, avg: i.avg, floor: i.floor, ceiling: i.ceiling, games: i.games, weekly: log.map((x, k) => ({ week: k + 1, pts: x?.g ? x.p : null })), opp: i.opp, kickoff: i.kickoff, locked: i.locked, bye: i.bye });
      }
      const team = p?.t;
      const sched = (shared.schedule || []).filter(g => (g.home === team || g.away === team) && g.week >= (shared.sc.week || 1)).sort((a, b) => a.week - b.week).slice(0, 6)
        .map(g => ({ week: g.week, opp: g.home === team ? `vs ${g.away}` : `@ ${g.home}`, date: g.date }));
      const weeksWithGame = new Set((shared.schedule || []).filter(g => g.home === team || g.away === team).map(g => g.week));
      const byeWeek = [...Array(18).keys()].map(i => i + 1).find(w => !weeksWithGame.has(w) && weeksWithGame.size > 10) || null;
      return { id: player_id, name: p?.n || shared.proj[player_id]?.n, pos: p?.p, positions: p?.fp, team, status: p?.st, injury: p?.inj ? { status: p.inj, body_part: p.ib, notes: p.in } : null,
        age: p?.age, years_exp: p?.exp, depth_chart_order: p?.dc, news_updated: p?.nu ? new Date(p.nu).toISOString() : null,
        usage: shared.usage[player_id] || [], upcoming: sched, bye_week: byeWeek, leagues: per,
        notes: 'Sleeper\'s public API provides injury status and a news timestamp but not news articles. Projections and weekly stats come from Sleeper\'s unofficial endpoints, scored with each league\'s settings.',
        sources: [SOURCES.sleeper, SOURCES.sleeper_proj, SOURCES.sleeper_stats, SOURCES.sleeper_sched] };
    } },
  { name: 'gm_alerts', description: 'Alert history (newest first), optionally filtered by status.', inputSchema: S({ status: str('new | read | acknowledged | dismissed | completed | open (new+read) | all'), limit: { type: 'integer', minimum: 1, maximum: 200 }, include_simulated: { type: 'boolean' } }), annotations: READ,
    run: async (env, { status = 'all', limit = 60, include_simulated = true } = {}) => {
      const where = []; const binds = [];
      if (status === 'open') where.push("status IN ('new','read')"); else if (status && status !== 'all') { where.push('status = ?'); binds.push(status); }
      if (!include_simulated) where.push('simulated = 0');
      const rows = await env.DB.prepare(`SELECT * FROM alerts ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT ?`).bind(...binds, limit).all();
      return { alerts: (rows.results || []).map(r => ({ ...r, body: JSON.parse(r.body), simulated: !!r.simulated })) };
    } },
  { name: 'gm_alert_update', description: 'Mark an alert read, acknowledged, dismissed or completed. Status is local bookkeeping only; it never means anything happened in Sleeper.', inputSchema: S({ id: str('Alert id'), status: { type: 'string', enum: ['new', 'read', 'acknowledged', 'dismissed', 'completed'] } }, ['id', 'status']), annotations: { ...WRITE, openWorldHint: false, idempotentHint: true },
    run: async (env, { id, status }) => {
      const r = await env.DB.prepare('UPDATE alerts SET status = ?, updated_at = ? WHERE id = ?').bind(status, nowIso(), id).run();
      return { id, status, updated: (r.meta?.changes ?? 1) > 0 };
    } },
  { name: 'gm_briefing', description: 'Get today\'s daily briefing (or a past date), optionally regenerating it from current data. Does not email.', inputSchema: S({ date: str('YYYY-MM-DD local date'), regenerate: { type: 'boolean' } }), annotations: READ,
    run: async (env, { date, regenerate } = {}) => {
      if (regenerate || !date) {
        const latest = date ? null : await env.DB.prepare('SELECT data, emailed_at FROM briefings ORDER BY local_date DESC LIMIT 1').first();
        if (!regenerate && latest) return { ...JSON.parse(latest.data), emailed_at: latest.emailed_at, stored: true };
        return { ...(await buildBriefing(env)), stored: false };
      }
      const row = await env.DB.prepare('SELECT data, emailed_at FROM briefings WHERE local_date = ?').bind(date).first();
      if (!row) throw new Error(`No briefing stored for ${date}`);
      return { ...JSON.parse(row.data), emailed_at: row.emailed_at, stored: true };
    } },
  { name: 'gm_settings_update', description: 'Update notification and schedule settings (timezone, briefing time, quiet hours, categories, per-league preferences, intervals, thresholds).', inputSchema: S({
      timezone: str('IANA zone, e.g. America/New_York'), briefing_time: str('HH:MM local'), quiet_start: str('HH:MM'), quiet_end: str('HH:MM'), email_enabled: { type: 'boolean' },
      categories: { type: 'object', additionalProperties: { type: 'boolean' } }, severities: { type: 'object', additionalProperties: { type: 'boolean' } },
      league_prefs: { type: 'object' }, intervals: { type: 'object', additionalProperties: { type: 'integer' } },
      lineup_alert_threshold: { type: 'number' }, waiver_alert_threshold: { type: 'number' } }), annotations: { ...WRITE, openWorldHint: false, idempotentHint: true },
    run: async (env, patch = {}) => {
      const s = await getSettings(env);
      if (patch.timezone && !isValidTimeZone(patch.timezone)) throw new Error(`Unknown time zone ${patch.timezone}`);
      for (const k of ['briefing_time', 'quiet_start', 'quiet_end']) if (patch[k] && !/^\d{1,2}:\d{2}$/.test(patch[k])) throw new Error(`${k} must be HH:MM`);
      if (patch.intervals) for (const [k, v] of Object.entries(patch.intervals)) if (!(k in DEFAULT_SETTINGS.intervals) || v < 15 || v > 1440) throw new Error(`intervals.${k} must be 15–1440 minutes`);
      const next = { ...s, ...patch, categories: { ...s.categories, ...(patch.categories || {}) }, severities: { ...s.severities, ...(patch.severities || {}) },
        intervals: { ...s.intervals, ...(patch.intervals || {}) }, league_prefs: { ...s.league_prefs, ...(patch.league_prefs || {}) }, username: s.username };
      await kvPut(env, 'settings', next);
      return next;
    } },
  { name: 'gm_test_notification', description: 'Send a test notification through every configured channel and report delivery results.', inputSchema: S(), annotations: { ...WRITE, idempotentHint: false },
    run: async env => {
      const s = await getSettings(env);
      return deliver(env, 'test', null, { subject: '✅ Fantasy GM test notification', text: `Test from Fantasy GM at ${nowIso()}. If you can read this, alerts will reach you.`,
        html: `<div style="font-family:sans-serif"><h3>✅ Fantasy GM test notification</h3><p>Sent ${nowIso()} (${s.timezone}). Alerts and daily briefings will arrive here.</p></div>`, idempotencyKey: crypto.randomUUID() });
    } },
  { name: 'gm_simulate_event', description: 'Acceptance test: pretend one of my unlocked starters was ruled Out and run the real alert pipeline (dedupe, routing, email). Alerts are marked TEST. Run twice to verify duplicate suppression.', inputSchema: S({ league_id: str('Optional league; defaults to the first') }), annotations: { ...WRITE, idempotentHint: false },
    run: async (env, { league_id } = {}) => {
      const leagues = await activeLeagues(env);
      const id = league_id ? await requireLeague(env, league_id) : leagues[0]?.league_id;
      if (!id) throw new Error('No leagues connected');
      const ctx = await buildContext(env, id);
      if (!ctx?.week) throw new Error('No active NFL week, so there is no lineup to test against.');
      const target = (ctx.myRoster?.starters || []).map(pid => ctx.pinfo(pid)).find(p => p && !p.locked && !p.out && !p.bye);
      if (!target) throw new Error('No unlocked healthy starter available to simulate.');
      const res = await detectAll(env, { override: { [target.id]: { inj: 'Out', ib: 'Simulated' } }, onlyLeague: id, simulated: true });
      return { simulated_player: { id: target.id, name: target.name, pos: target.primary }, league: ctx.league.name, ...res,
        note: res.created ? 'A TEST alert was created and routed.' : 'No new alert: an identical simulated alert already exists (duplicate suppressed).' };
    } },
  { name: 'gm_send_briefing', description: 'Build today\'s briefing and email it now (even if already sent).', inputSchema: S(), annotations: { ...WRITE, idempotentHint: false },
    run: env => maybeSendBriefing(env, { force: true }) },
];

export const TOOL_MAP = Object.fromEntries(TOOLS.map(t => [t.name, t]));
