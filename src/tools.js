// Tool implementations exposed over MCP (used by the dashboard and by Claude chats).
import { getSettings, saveSettings, kvGet, kvPut, activeLeagues, blobGet, DEFAULT_SETTINGS, userId } from './store.js';
import { discover, refresh } from './sync.js';
import { seasonContext, loadShared, buildContext, leagueDashboard, waiverAnalysis, evaluateTrade, tradeFinder, overview, card, sleeperLeagueUrl } from './analysis.js';
import { detectAll } from './alerts.js';
import { buildBriefing, maybeSendBriefing } from './briefing.js';
import { channels, deliver, sandboxSender, DISCORD_WEBHOOK_RE } from './notify.js';
import { createUser, listUsers, reissueToken, setDisabled, updateUserFields } from './users.js';
import { isValidTimeZone, nowIso } from './time.js';
import { SOURCES } from './sources.js';
import { r1 } from './scoring.js';
import { zeroStarters } from './zeros.js';
import { reportCard } from './grade.js';
import { dynastyView, draftPicks } from './dynasty.js';

const S = (properties = {}, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const str = description => ({ type: 'string', description });
const READ = { readOnlyHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };
const ADMIN = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const maskWebhook = u => (u ? `${u.replace(/\/[\w-]+$/, '/')}…${u.slice(-4)}` : null);
const connectorUrl = (env, token) => `${env.ORIGIN || 'https://<your-worker>.workers.dev'}/mcp/${token}`;
const INVITE_STEPS = [
  'In claude.ai open Customize → Connectors → Add custom connector.',
  'Name it exactly "Fantasy Football GM" and paste the connector URL. Leave OAuth empty.',
  'Open the Fantasy Football GM dashboard link, choose Allow when asked, and enter your Sleeper username.',
];

/** What this person's notifications look like (no secrets returned in full). */
function notificationInfo(env) {
  const u = env.USER || {};
  return { email: u.email || null, discord_webhook: maskWebhook(u.discord_webhook), email_needs_domain: !u.is_admin && sandboxSender(env),
    owner_fallback_email: !!(u.is_admin && !u.email && env.ALERT_EMAIL_TO) };
}

async function requireLeague(env, leagueId) {
  if (!leagueId) throw new Error('league_id is required');
  const ok = (await activeLeagues(env)).some(l => l.league_id === String(leagueId));
  if (!ok) throw new Error(`League ${leagueId} is not one of your connected leagues`);
  return String(leagueId);
}

export const TOOLS = [
  { name: 'gm_status', description: 'Setup state, connected leagues, NFL season/week, data freshness, refresh history, notification channels and settings.', inputSchema: S(), annotations: READ,
    run: async env => {
      const uid = userId(env);
      const [settings, state, last, lastOk, leagues] = await Promise.all([getSettings(env), kvGet(env, 'nfl_state'), kvGet(env, 'last_refresh'), kvGet(env, 'last_success'), activeLeagues(env)]);
      const user = env.USER?.sleeper_user || null;
      const log = await env.DB.prepare('SELECT job, trigger, started_at, finished_at, ok, detail FROM refresh_log WHERE user_id = ? OR user_id IS NULL ORDER BY id DESC LIMIT 12').bind(uid).all();
      const counts = await env.DB.prepare("SELECT severity, COUNT(*) AS n FROM alerts WHERE user_id = ? AND status IN ('new','read') AND simulated = 0 GROUP BY severity").bind(uid).all();
      const deliveries = await env.DB.prepare('SELECT channel, kind, attempted_at, ok, detail FROM deliveries WHERE user_id = ? ORDER BY id DESC LIMIT 8').bind(uid).all();
      const fresh = await env.DB.prepare("SELECT k, updated_at FROM kv WHERE k IN ('players','nfl_state','trending_add') OR k LIKE 'proj:%' OR k LIKE 'proj_espn:%' OR k LIKE 'games:%' OR k LIKE 'job:%' ORDER BY k").all();
      return {
        configured: !!(settings.username && user), user, settings, leagues, nfl_state: state,
        me: { id: uid, name: env.USER?.name || 'Owner', is_admin: !!env.USER?.is_admin }, is_admin: !!env.USER?.is_admin,
        notifications: notificationInfo(env),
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
      await saveSettings(env, { ...s, username: d.user.username });
      // The player database is shared: only fetch it if nobody has yet (or it is a day old).
      const meta = await env.DB.prepare('SELECT updated_at FROM kv WHERE k = ?').bind('players').first();
      const playersStale = !meta || (Date.now() - Date.parse(meta.updated_at)) > 23 * 3600e3;
      const r = await refresh(env, { trigger: 'setup', players: playersStale ? 'force' : false, daily: true, detect: true });
      if (r.ok.includes('players')) await kvPut(env, 'job:players_at', nowIso());
      return { ...d, refresh: r };
    } },
  { name: 'gm_refresh', description: 'Refresh now from Sleeper (rosters, matchups, transactions, projections, kickoffs) for all leagues or one league, then re-run alert detection. Optionally rebuild history.', inputSchema: S({ league_id: str('Optional single league'), full: { type: 'boolean', description: 'Also rebuild stats/history (slower)' } }), annotations: WRITE,
    run: async (env, { league_id, full } = {}) => {
      if (league_id) await requireLeague(env, league_id);
      const meta = await env.DB.prepare('SELECT updated_at FROM kv WHERE k = ?').bind('players').first();
      const playersStale = !meta || (Date.now() - Date.parse(meta.updated_at)) > 23 * 3600e3;
      // Refreshes this person's leagues only; other people's leagues follow the shared schedule.
      return refresh(env, { trigger: 'manual', leagueId: league_id || null, players: playersStale, daily: !!full || playersStale });
    } },
  { name: 'gm_overview', description: 'All-leagues overview: record, rank, matchup projection, issues, playoff odds per league; merged prioritized action queue; cross-league availability of players you roster elsewhere.', inputSchema: S(), annotations: READ,
    run: env => overview(env) },
  { name: 'gm_league', description: 'Full dashboard for one league: settings/format, my lineup (current vs optimal, game-day plan), one combined plan for the week (pickups, drops, lineup), look-ahead to the next two weeks, matchup with a backtested win estimate, standings with playoff odds (and my odds after a win or a loss), strategy, top waivers, transactions, draft picks, scoring check, sources.', inputSchema: S({ league_id: str('Sleeper league id') }, ['league_id']), annotations: READ,
    run: async (env, { league_id }) => { const id = await requireLeague(env, league_id); const d = await leagueDashboard(env, id); if (!d) throw new Error('No data for this league yet. Run gm_refresh.'); return d; } },
  { name: 'gm_rosters', description: 'Every team\'s roster in one league (compact player cards), for building trades.', inputSchema: S({ league_id: str('Sleeper league id') }, ['league_id']), annotations: READ,
    run: async (env, { league_id }) => {
      const id = await requireLeague(env, league_id); const ctx = await buildContext(env, id);
      const picks = ctx.leagueType === 'Redraft' ? [] : draftPicks(ctx);
      return { league_id: id, my_roster_id: ctx.myRoster?.roster_id ?? null, teams: ctx.rosters.map(r => ({ picks: picks.filter(p => p.owner === r.roster_id).map(p => ({ id: p.id, label: p.label, value: p.value })), roster_id: r.roster_id, team: ctx.teamName(r), manager: ctx.managerName(r), is_me: r === ctx.myRoster,
        players: (r.players || []).map(pid => card(ctx, pid)).filter(Boolean).sort((a, b) => (b.avg ?? 0) - (a.avg ?? 0)) })) };
    } },
  { name: 'gm_waivers', description: 'Available players ranked by value to my team in one league, with suggested drops, FAAB ranges and reasons.', inputSchema: S({ league_id: str('Sleeper league id'), position: str('Optional: QB, RB, WR, TE, K, DEF'), limit: { type: 'integer', minimum: 1, maximum: 40 } }, ['league_id']), annotations: READ,
    run: async (env, { league_id, position, limit }) => { const id = await requireLeague(env, league_id); const ctx = await buildContext(env, id); return { league_id: id, ...waiverAnalysis(ctx, { position: position || null, limit: limit || 20 }) }; } },
  { name: 'gm_trade_evaluate', description: 'Evaluate a trade: lineup impact for both teams this week and rest of season, verdict Accept/Negotiate/Decline with reasons and risks.', inputSchema: S({ league_id: str('Sleeper league id'), partner_roster_id: { type: 'integer' }, give: { type: 'array', items: { type: 'string' } }, get: { type: 'array', items: { type: 'string' } }, give_picks: { type: 'array', items: { type: 'string' }, description: 'Draft pick ids from gm_rosters or gm_dynasty (season:round:original roster id)' }, get_picks: { type: 'array', items: { type: 'string' } } }, ['league_id', 'partner_roster_id', 'give', 'get']), annotations: READ,
    run: async (env, a) => { const id = await requireLeague(env, a.league_id); const ctx = await buildContext(env, id); return evaluateTrade(ctx, a.partner_roster_id, a.give || [], a.get || [], { give: a.give_picks || [], get: a.get_picks || [] }); } },
  { name: 'gm_trade_finder', description: 'Find realistic 1-for-1 trades where both teams\' optimal lineups improve. Returns none once the league\'s trade deadline has passed (see trading).', inputSchema: S({ league_id: str('Sleeper league id') }, ['league_id']), annotations: READ,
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
  { name: 'gm_player', description: 'Player profile: status, injury, league-scored weekly log and averages per league, projections, likely scoring range, usage, upcoming schedule, ownership.', inputSchema: S({ player_id: str('Sleeper player id') }, ['player_id']), annotations: READ,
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
          proj: i.proj, proj_by: i.proj_by, avg: i.avg, floor: i.floor, ceiling: i.ceiling, games: i.games, weekly: log.map((x, k) => ({ week: k + 1, pts: x?.g ? x.p : null })), opp: i.opp, kickoff: i.kickoff, locked: i.locked, bye: i.bye,
          actual: i.actual, game_status: i.game_status, implied: i.implied, spread: i.spread, total: i.total, wx: i.wx, market: i.market, flags: i.flags });
      }
      const team = p?.t;
      const sched = (shared.schedule || []).filter(g => (g.home === team || g.away === team) && g.week >= (shared.sc.week || 1)).sort((a, b) => a.week - b.week).slice(0, 6)
        .map(g => ({ week: g.week, opp: g.home === team ? `vs ${g.away}` : `@ ${g.home}`, date: g.date }));
      const weeksWithGame = new Set((shared.schedule || []).filter(g => g.home === team || g.away === team).map(g => g.week));
      const byeWeek = [...Array(18).keys()].map(i => i + 1).find(w => !weeksWithGame.has(w) && weeksWithGame.size > 10) || null;
      return { id: player_id, name: p?.n || shared.proj[player_id]?.n, pos: p?.p, positions: p?.fp, team, status: p?.st, injury: p?.inj ? { status: p.inj, body_part: p.ib, notes: p.in } : null,
        age: p?.age, years_exp: p?.exp, depth_chart_order: p?.dc, news_updated: p?.nu ? new Date(p.nu).toISOString() : null,
        usage: shared.usage[player_id] || [], upcoming: sched, bye_week: byeWeek, leagues: per,
        news: shared.news[player_id] || [], practice: shared.practice[player_id] || null, expected: shared.xfp[player_id] || null,
        notes: 'Projections average Sleeper\'s and ESPN\'s (one source when the other has none); weekly stats come from Sleeper. All are unofficial endpoints, scored with each league\'s settings. Headlines are from ESPN; practice reports from the official NFL injury report (via nflverse); expected points from the ffopportunity model (PPR, last four weeks); market value from FantasyCalc. These are context, not part of the projection.',
        sources: [SOURCES.sleeper, SOURCES.sleeper_proj, SOURCES.espn_proj, SOURCES.sleeper_stats, SOURCES.sleeper_sched, SOURCES.espn_news, SOURCES.nflverse_injuries, SOURCES.ffopportunity, SOURCES.espn_odds, SOURCES.open_meteo, SOURCES.fantasycalc] };
    } },
  { name: 'gm_zero_starters', description: 'Every starting-lineup player who scored exactly 0 or below in a finalized week of one league (all teams): week, team, player, slot, points, plus totals per team and repeat offenders. Pick a past season (followed through Sleeper\'s linked previous leagues) or "all".', inputSchema: S({ league_id: str('Sleeper league id (current season)'), season: str('Season year, e.g. "2025", or "all"; defaults to the current season') }, ['league_id']), annotations: READ,
    run: async (env, { league_id, season }) => {
      const id = await requireLeague(env, league_id);
      const sc = seasonContext(await kvGet(env, 'nfl_state'));
      return zeroStarters(env, id, { season: season || null, meId: env.USER?.sleeper_user?.user_id || null, currentSeason: sc.season, currentWeek: sc.week });
    } },
  { name: 'gm_report_card', description: 'How the advice did in one league: for each finished week, the points you scored, the points the lineup advised before kickoff would have scored, and the best possible lineup in hindsight; plus how suggested pickups scored against the players to drop. Advice is only graded for weeks it was saved.', inputSchema: S({ league_id: str('Sleeper league id') }, ['league_id']), annotations: READ,
    run: async (env, { league_id }) => { const id = await requireLeague(env, league_id); const ctx = await buildContext(env, id); if (!ctx) throw new Error('No data for this league yet. Run gm_refresh.'); return reportCard(env, ctx); } },
  { name: 'gm_dynasty', description: 'Dynasty and keeper leagues: every team ranked by trade value of players plus future draft picks, my aging players, my picks, whether to contend or rebuild, and trade ideas (1-for-1, 2-for-1, with picks) that are close to even in value.', inputSchema: S({ league_id: str('Sleeper league id') }, ['league_id']), annotations: READ,
    run: async (env, { league_id }) => { const id = await requireLeague(env, league_id); const ctx = await buildContext(env, id); if (!ctx) throw new Error('No data for this league yet. Run gm_refresh.'); return dynastyView(ctx); } },
  { name: 'gm_alerts', description: 'Alert history (newest first), optionally filtered by status.', inputSchema: S({ status: str('new | read | acknowledged | dismissed | completed | expired (closed automatically) | open (new+read) | all'), limit: { type: 'integer', minimum: 1, maximum: 200 }, include_simulated: { type: 'boolean' } }), annotations: READ,
    run: async (env, { status = 'all', limit = 60, include_simulated = true } = {}) => {
      const where = ['user_id = ?']; const binds = [userId(env)];
      if (status === 'open') where.push("status IN ('new','read')"); else if (status && status !== 'all') { where.push('status = ?'); binds.push(status); }
      if (!include_simulated) where.push('simulated = 0');
      const rows = await env.DB.prepare(`SELECT * FROM alerts WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT ?`).bind(...binds, limit).all();
      return { alerts: (rows.results || []).map(r => ({ ...r, body: JSON.parse(r.body), simulated: !!r.simulated })) };
    } },
  { name: 'gm_alert_update', description: 'Mark an alert read, acknowledged, dismissed or completed. Status is local bookkeeping only; it never means anything happened in Sleeper.', inputSchema: S({ id: str('Alert id'), status: { type: 'string', enum: ['new', 'read', 'acknowledged', 'dismissed', 'completed'] } }, ['id', 'status']), annotations: { ...WRITE, openWorldHint: false, idempotentHint: true },
    run: async (env, { id, status }) => {
      const r = await env.DB.prepare('UPDATE alerts SET status = ?, updated_at = ? WHERE id = ? AND user_id = ?').bind(status, nowIso(), id, userId(env)).run();
      return { id, status, updated: (r.meta?.changes ?? 1) > 0 };
    } },
  { name: 'gm_briefing', description: 'Get today\'s daily briefing (or a past date), optionally regenerating it from current data. Does not email.', inputSchema: S({ date: str('YYYY-MM-DD local date'), regenerate: { type: 'boolean' } }), annotations: READ,
    run: async (env, { date, regenerate } = {}) => {
      if (regenerate || !date) {
        const latest = date ? null : await env.DB.prepare('SELECT data, emailed_at FROM briefings WHERE user_id = ? ORDER BY local_date DESC LIMIT 1').bind(userId(env)).first();
        if (!regenerate && latest) return { ...JSON.parse(latest.data), emailed_at: latest.emailed_at, stored: true };
        return { ...(await buildBriefing(env)), stored: false };
      }
      const row = await env.DB.prepare('SELECT data, emailed_at FROM briefings WHERE user_id = ? AND local_date = ?').bind(userId(env), date).first();
      if (!row) throw new Error(`No briefing stored for ${date}`);
      return { ...JSON.parse(row.data), emailed_at: row.emailed_at, stored: true };
    } },
  { name: 'gm_settings_update', description: 'Update your own notification and schedule settings (timezone, briefing time, quiet hours, categories, per-league preferences, thresholds, email address, Discord webhook). Refresh intervals apply to everyone and only the owner can change them. Send an empty string to remove the email or webhook.', inputSchema: S({
      timezone: str('IANA zone, e.g. America/Chicago'), briefing_time: str('HH:MM local'), quiet_start: str('HH:MM'), quiet_end: str('HH:MM'), email_enabled: { type: 'boolean', description: 'Push notifications (email/Discord) on or off; alerts always appear in the dashboard' },
      categories: { type: 'object', additionalProperties: { type: 'boolean' } }, severities: { type: 'object', additionalProperties: { type: 'boolean' } },
      league_prefs: { type: 'object' }, intervals: { type: 'object', additionalProperties: { type: 'integer' } },
      lineup_alert_threshold: { type: 'number' }, waiver_alert_threshold: { type: 'number' },
      email: str('Where your alerts are emailed ("" to remove)'), discord_webhook: str('Your Discord webhook URL ("" to remove)') }), annotations: { ...WRITE, openWorldHint: false, idempotentHint: true },
    run: async (env, input = {}) => {
      const { email, discord_webhook, ...patch } = input;
      const s = await getSettings(env);
      if (patch.timezone && !isValidTimeZone(patch.timezone)) throw new Error(`Unknown time zone ${patch.timezone}`);
      for (const k of ['briefing_time', 'quiet_start', 'quiet_end']) if (patch[k] && !/^\d{1,2}:\d{2}$/.test(patch[k])) throw new Error(`${k} must be HH:MM`);
      if (!env.USER?.is_admin) delete patch.intervals; // shared refresh cadence is the owner's call
      if (patch.intervals) for (const [k, v] of Object.entries(patch.intervals)) if (!(k in DEFAULT_SETTINGS.intervals) || v < 15 || v > 1440) throw new Error(`intervals.${k} must be 15–1440 minutes`);
      const fields = {};
      if (email !== undefined) {
        const e = String(email).trim();
        if (e && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw new Error('That email address does not look right.');
        fields.email = e || null;
      }
      if (discord_webhook !== undefined) {
        const w = String(discord_webhook).trim();
        if (w && !DISCORD_WEBHOOK_RE.test(w)) throw new Error('Paste a Discord webhook URL (it starts with https://discord.com/api/webhooks/).');
        fields.discord_webhook = w || null;
      }
      if (Object.keys(fields).length && env.USER) { await updateUserFields(env, env.USER.id, fields); Object.assign(env.USER, fields); }
      const next = { ...s, ...patch, categories: { ...s.categories, ...(patch.categories || {}) }, severities: { ...s.severities, ...(patch.severities || {}) },
        intervals: { ...s.intervals, ...(patch.intervals || {}) }, league_prefs: { ...s.league_prefs, ...(patch.league_prefs || {}) }, username: s.username };
      await saveSettings(env, next);
      return { ...next, notifications: notificationInfo(env) };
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

  // ---- Owner only: people who share this deployment ----
  { name: 'gm_admin_invite', admin: true, description: 'Owner only. Invite a person: creates their account and returns their personal connector URL (shown once).', inputSchema: S({ name: str('Their name, e.g. "Jordan"') }, ['name']), annotations: ADMIN,
    run: async (env, { name }) => {
      const { user, token } = await createUser(env, name);
      return { id: user.id, name: user.name, connector_url: connectorUrl(env, token), steps: INVITE_STEPS, note: 'This link is shown once. Anyone with it can use this person\'s account, so send it privately.' };
    } },
  { name: 'gm_admin_users', admin: true, description: 'Owner only. Everyone with access: name, Sleeper username, league count, last seen, revoked or not.', inputSchema: S(), annotations: { ...READ },
    run: async env => ({ users: await listUsers(env) }) },
  { name: 'gm_admin_revoke', admin: true, description: 'Owner only. Revoke (or restore) a person\'s access. Their link stops working immediately.', inputSchema: S({ id: str('Person id from gm_admin_users'), restore: { type: 'boolean' } }, ['id']), annotations: ADMIN,
    run: async (env, { id, restore }) => { await setDisabled(env, id, !restore); return { id, disabled: !restore }; } },
  { name: 'gm_admin_reissue', admin: true, description: 'Owner only. Replace a person\'s link with a new one (the old link stops working). Returns the new connector URL once.', inputSchema: S({ id: str('Person id from gm_admin_users') }, ['id']), annotations: ADMIN,
    run: async (env, { id }) => ({ id, connector_url: connectorUrl(env, await reissueToken(env, id)), steps: INVITE_STEPS }) },
];

export const TOOL_MAP = Object.fromEntries(TOOLS.map(t => [t.name, t]));
