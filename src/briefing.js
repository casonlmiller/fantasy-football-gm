// Daily GM briefing: built deterministically from current data, stored per local
// date, emailed once (idempotent across cron ticks).
import { weeklyPlan, planSummary } from './weekplan.js';
import { recordPickups } from './grade.js';
import { loadShared, buildContext, leagueActions, lineupMoveText, tradeFinder, teamTable, playoffOdds, positionalStrength, strategy, sleeperLeagueUrl } from './analysis.js';
import { activeLeagues, getSettings, kvGet, kvPut, ukey, userId } from './store.js';
import { localParts, hhmmToMin, nowIso, formatLocal } from './time.js';
import { deliver, channels } from './notify.js';

export async function buildBriefing(env, { now = Date.now(), record = false } = {}) {
  const shared = await loadShared(env);
  const settings = shared.settings;
  const leagues = await activeLeagues(env);
  const out = { generated_at: nowIso(new Date(now)), local_date: localParts(new Date(now), settings.timezone).date, season: shared.sc,
    actions: [], plans: [], start_sit: [], waivers: [], trades: [], injuries: [], outlook: [], digest: [] };
  let lineupDecisions = 0, waiverOpps = 0, critical = 0;
  for (const l of leagues) {
    const ctx = await buildContext(env, l.league_id, shared);
    if (!ctx || !ctx.myRoster) continue;
    const { actions, lineup, matchup, waivers } = leagueActions(ctx, settings);
    for (const a of actions) out.actions.push({ ...a, league_name: ctx.league.name, league_id: ctx.leagueId });
    critical += actions.filter(a => a.severity === 'critical').length;
    if (lineup && ctx.playoffs?.plays !== false && (lineup.gain >= 1 || lineup.issues.some(i => i.severity !== 'info'))) {
      lineupDecisions++;
      out.start_sit.push({ league: ctx.league.name, league_id: ctx.leagueId, gain: lineup.gain, current_total: lineup.current_total, optimal_total: lineup.optimal_total,
        changes: lineup.changes.map(c => ({ start: c.start.name, start_proj: c.start.proj, start_opp: c.start.opp, bench: c.bench?.name || null, bench_proj: c.bench?.proj ?? null, gain: c.gain, track: c.track, kickoff: c.start.kickoff })),
        moves_text: lineupMoveText(lineup), act_by: lineup.act_by,
        posture: lineup.posture, posture_note: lineup.posture_note });
    }
    const weekPlan = weeklyPlan(ctx), plan = planSummary(weekPlan);
    if (record) await recordPickups(env, ctx, weekPlan).catch(e => console.error('report card:', e.message));
    if (plan) out.plans.push({ league: ctx.league.name, league_id: ctx.leagueId, text: plan });
    const topW = waivers.candidates.slice(0, 3);
    if (topW[0] && topW[0].score >= settings.waiver_alert_threshold) waiverOpps++;
    if (topW.length) out.waivers.push({ league: ctx.league.name, league_id: ctx.leagueId, faab: waivers.faab, items: topW.map(w => ({ add: `${w.player.name} (${w.player.pos}, ${w.player.team})`, drop: w.drop?.name || null, score: w.score, reason: w.reasons[0] || '', bid: w.faab_bid })) });
    try {
      const tf = tradeFinder(ctx, { maxPerPartner: 1, limit: 1 });
      if (tf.proposals[0]) { const p = tf.proposals[0]; out.trades.push({ league: ctx.league.name, partner: p.partner.team, give: p.give.map(x => x.name).join(', '), get: p.get.map(x => x.name).join(', '), your_gain: p.your_gain, their_gain: p.their_gain, fairness: p.fairness }); }
    } catch { /* trade finder is best-effort */ }
    for (const pid of ctx.myRoster.players || []) {
      const p = ctx.pinfo(pid);
      if (p?.inj) out.injuries.push({ league: ctx.league.name, player: p.name, pos: p.primary, team: p.team, status: p.inj, body: p.inj_body, starting: (ctx.myRoster.starters || []).includes(pid) });
    }
    const table = teamTable(ctx), odds = playoffOdds(ctx), strat = strategy(ctx, odds, table, positionalStrength(ctx));
    const me = table.find(t => t.is_me);
    out.outlook.push({ league: ctx.league.name, league_id: ctx.leagueId, link: sleeperLeagueUrl(ctx.leagueId), record: me ? `${me.wins}-${me.losses}${me.ties ? `-${me.ties}` : ''}` : null, rank: me?.rank, teams: table.length,
      playoff_pct: strat?.playoff_pct ?? null, label: strat?.label, advice: strat?.advice?.[0] || null,
      matchup: matchup?.opponent ? `vs ${matchup.opponent.team}: ${matchup.score.mine ?? '—'} – ${matchup.score.theirs ?? '—'} ${{ final: 'final', in_progress: 'expected, points so far included', projected: 'projected' }[matchup.score.basis]}` : null });
  }
  const rank = { critical: 0, important: 1, info: 2 };
  out.actions.sort((a, b) => rank[a.severity] - rank[b.severity] || (b.gain ?? 0) - (a.gain ?? 0));
  const since = await kvGet(env, ukey(env, 'last_briefing_at'), '1970-01-01T00:00:00Z');
  const dg = await env.DB.prepare("SELECT id, severity, league_name, title, body, created_at FROM alerts WHERE user_id = ? AND status != 'expired' AND created_at > ? AND (notify_state = 'queued_digest' OR notify_state IS NULL OR severity = 'info') ORDER BY created_at DESC LIMIT 25").bind(userId(env), since).all();
  out.digest = (dg.results || []).map(r => ({ ...r, body: JSON.parse(r.body) }));
  const injCrit = out.injuries.filter(i => i.starting && ['Out', 'IR', 'Doubtful', 'Sus', 'PUP'].includes(i.status)).length;
  out.executive_summary = leagues.length
    ? `${leagues.length} league${leagues.length === 1 ? '' : 's'} monitored. ${lineupDecisions || 'No'} lineup decision${lineupDecisions === 1 ? '' : 's'} need${lineupDecisions === 1 ? 's' : ''} attention, ${waiverOpps || 'no'} high-value waiver opportunit${waiverOpps === 1 ? 'y was' : 'ies were'} detected, and ${critical ? `${critical} critical issue${critical === 1 ? '' : 's'}` : 'no critical injury alerts'} ${critical === 1 ? 'is' : 'are'} outstanding${injCrit && !critical ? ` (${injCrit} starter${injCrit === 1 ? '' : 's'} carry injury designations)` : ''}.`
    : 'No leagues connected yet.';
  if (shared.sc.mode === 'offseason') out.executive_summary = `NFL offseason (${shared.sc.season}). ${out.executive_summary}`;
  return out;
}

const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
export function briefingEmail(b, tz, dashboardUrl) {
  const h = t => `<h2 style="font-size:15px;color:#f1f1f3;margin:22px 0 8px;border-bottom:1px solid #2a2c33;padding-bottom:6px">${t}</h2>`;
  const li = items => `<ul style="margin:0;padding-left:18px;color:#c9cad1;font-size:14px;line-height:1.5">${items.join('')}</ul>`;
  const sev = { critical: '🚨', important: '⚠️', info: '•' };
  let html = `<div style="background:#0d0e11;padding:22px;font-family:-apple-system,Segoe UI,Roboto,sans-serif;color:#c9cad1">
  <div style="font-size:12px;color:#8b8d98;letter-spacing:.08em;text-transform:uppercase">Fantasy GM · Daily briefing · ${esc(b.local_date)}${b.season?.week ? ` · Week ${b.season.week}` : ''}</div>
  <p style="font-size:16px;color:#f1f1f3;line-height:1.5">${esc(b.executive_summary)}</p>`;
  if (b.actions.length) html += h('Action required') + li(b.actions.filter(a => a.severity !== 'info').slice(0, 10).map(a => `<li>${sev[a.severity]} <b>${esc(a.league_name)}</b>: ${esc(a.title)} — ${esc(a.action)}${a.deadline ? ` <span style="color:#8b8d98">(by ${esc(formatLocal(a.deadline, tz))})</span>` : ''}</li>`));
  if (b.plans?.length) html += h('Plan for the week') + li(b.plans.map(p => `<li><b>${esc(p.league)}</b>: ${esc(p.text)}</li>`));
  if (b.start_sit.length) html += h('Start / sit') + li(b.start_sit.map(s => `<li><b>${esc(s.league)}</b> (+${s.gain} proj): ${s.changes.length ? esc(s.moves_text) : 'resolve flagged starters'}${s.posture_note ? `<br><span style="color:#8b8d98">${esc(s.posture_note)}</span>` : ''}</li>`));
  if (b.waivers.length) html += h('Waiver opportunities') + li(b.waivers.map(w => `<li><b>${esc(w.league)}</b>: ${w.items.map(i => `${esc(i.add)}${i.drop ? ` (drop ${esc(i.drop)})` : ''}${i.bid ? ` FAAB $${i.bid.low}–${i.bid.high}` : ''}`).join(' · ')}</li>`));
  if (b.trades.length) html += h('Trade ideas') + li(b.trades.map(t => `<li><b>${esc(t.league)}</b>: give ${esc(t.give)} for ${esc(t.get)} with ${esc(t.partner)} (you +${t.your_gain}, them +${t.their_gain}/wk · ${esc(t.fairness)})</li>`));
  if (b.injuries.length) html += h('Injuries on your rosters') + li(b.injuries.map(i => `<li>${esc(i.player)} (${esc(i.pos)}, ${esc(i.team)}) — ${esc(i.status)}${i.body ? `, ${esc(i.body)}` : ''} · ${esc(i.league)}${i.starting ? ' · <b>starting</b>' : ''}</li>`));
  if (b.outlook.length) html += h('Strategic outlook') + li(b.outlook.map(o => `<li><b>${esc(o.league)}</b>: ${esc(o.record || '—')}, ${o.rank ? `#${o.rank} of ${o.teams}` : ''}${o.playoff_pct != null ? ` · ${o.playoff_pct}% playoff odds (model)` : ''} · ${esc(o.label || '')}${o.matchup ? `<br>${esc(o.matchup)}` : ''}${o.advice ? `<br><span style="color:#8b8d98">${esc(o.advice)}</span>` : ''}</li>`));
  if (b.digest.length) html += h('Other updates') + li(b.digest.slice(0, 12).map(d => `<li>${esc(d.league_name || '')}: ${esc(d.title)}</li>`));
  html += `${dashboardUrl ? `<p style="margin-top:22px"><a style="color:#7aa2ff" href="${esc(dashboardUrl)}">Open the dashboard</a></p>` : ''}
  <p style="color:#6b6d78;font-size:12px;margin-top:18px">Projections: Sleeper (unofficial feed), scored with each league's settings. Playoff odds are a simulation from projected lineups; see assumptions in the dashboard. Advisory only — nothing is changed in Sleeper.</p></div>`;
  const text = [`Fantasy GM daily briefing ${b.local_date}`, b.executive_summary, '', ...b.actions.filter(a => a.severity !== 'info').slice(0, 10).map(a => `- [${a.league_name}] ${a.title}: ${a.action}`)].join('\n');
  return { subject: `🏈 GM briefing ${b.local_date}: ${b.actions.filter(a => a.severity !== 'info').length} action${b.actions.filter(a => a.severity !== 'info').length === 1 ? '' : 's'}`, html, text };
}

/** Called every tick: builds + sends the briefing once per local date after the configured time. */
export async function maybeSendBriefing(env, { now = Date.now(), force = false } = {}) {
  const settings = await getSettings(env);
  if (!settings.username) return { skipped: 'not configured' };
  const local = localParts(new Date(now), settings.timezone);
  if (!force && local.minutes < hhmmToMin(settings.briefing_time, 420)) return { skipped: 'before briefing time' };
  const uid = userId(env);
  const row = await env.DB.prepare('SELECT local_date, emailed_at FROM briefings WHERE user_id = ? AND local_date = ?').bind(uid, local.date).first();
  if (!force && row?.emailed_at) return { skipped: 'already sent', local_date: local.date };
  const pushes = settings.email_enabled && channels(env).some(c => c.enabled);
  if (!force && row && !pushes) return { skipped: 'already built; in-app only', local_date: local.date };
  const attemptsKey = ukey(env, `briefing_attempts:${local.date}`);
  const attempts = (await kvGet(env, attemptsKey, 0)) || 0;
  if (!force && attempts >= 3) return { skipped: 'delivery failed 3 times today; see deliveries', local_date: local.date };
  const b = await buildBriefing(env, { now, record: true });
  await env.DB.prepare('INSERT INTO briefings (user_id, local_date, data, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(user_id, local_date) DO UPDATE SET data = excluded.data, created_at = excluded.created_at')
    .bind(uid, local.date, JSON.stringify(b), nowIso()).run();
  if (!pushes) return { built: true, emailed: false, reason: settings.email_enabled ? 'no notification channel set up (in-app only)' : 'notifications turned off in settings' };
  await kvPut(env, attemptsKey, attempts + 1);
  const res = await deliver(env, 'digest', local.date, { ...briefingEmail(b, settings.timezone, env.DASHBOARD_URL), idempotencyKey: `briefing-${uid}-${local.date}${force ? `-${Date.now()}` : ''}` });
  if (res.delivered) {
    await env.DB.prepare('UPDATE briefings SET emailed_at = ? WHERE user_id = ? AND local_date = ?').bind(nowIso(), uid, local.date).run();
    await kvPut(env, ukey(env, 'last_briefing_at'), b.generated_at);
    await env.DB.prepare("UPDATE alerts SET notify_state = 'digested' WHERE user_id = ? AND notify_state = 'queued_digest'").bind(uid).run();
  }
  return { built: true, emailed: res.delivered, local_date: local.date, detail: res.reason || res.results };
}
