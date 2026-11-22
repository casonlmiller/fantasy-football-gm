// Notification layer. Channels share one interface ({ name, enabled, send(msg) })
// so Discord/Telegram/push can be added without touching alert logic.
import { nowIso, localParts, inWindow, formatLocal } from './time.js';

// The person on env.USER (direct callers without one are treated as the owner).
const person = env => env.USER || { id: 'owner', is_admin: true };
/** Resend's shared sandbox sender only delivers to the Resend account's own address. */
export const sandboxSender = env => !env.EMAIL_FROM || /onboarding@resend\.dev/i.test(env.EMAIL_FROM);
export const DISCORD_WEBHOOK_RE = /^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+$/;

function emailChannel(env) {
  const u = person(env);
  const to = u.email || (u.is_admin ? env.ALERT_EMAIL_TO : null);
  const domainOk = u.is_admin || !sandboxSender(env);
  return {
    name: 'email',
    enabled: !!(env.RESEND_API_KEY && to && domainOk),
    missing: [!env.RESEND_API_KEY && 'RESEND_API_KEY (server)', !to && 'email address', !domainOk && 'a verified sending domain (server)'].filter(Boolean),
    async send(msg) {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json', 'idempotency-key': msg.idempotencyKey || crypto.randomUUID() },
        body: JSON.stringify({ from: env.EMAIL_FROM || 'Fantasy GM <onboarding@resend.dev>', to: [to], subject: msg.subject, html: msg.html, text: msg.text }),
      });
      const body = await res.text();
      if (!res.ok) throw new Error(`Resend ${res.status}: ${body.slice(0, 300)}`);
      return JSON.parse(body || '{}').id || 'sent';
    },
  };
}

// Discord: each person's own webhook (the owner can also use the DISCORD_WEBHOOK_URL secret).
function discordChannel(env) {
  const u = person(env);
  const url = u.discord_webhook || (u.is_admin ? env.DISCORD_WEBHOOK_URL : null);
  return {
    name: 'discord', enabled: !!url, missing: url ? [] : ['Discord webhook URL'],
    async send(msg) {
      const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content: msg.text.slice(0, 1900) }) });
      if (!res.ok) throw new Error(`Discord ${res.status}`);
      return 'sent';
    },
  };
}

export const channels = env => [emailChannel(env), discordChannel(env)];

export async function deliver(env, kind, ref, msg) {
  const results = [];
  for (const ch of channels(env).filter(c => c.enabled)) {
    let ok = false, detail;
    try { detail = await ch.send(msg); ok = true; } catch (e) { detail = String(e.message || e).slice(0, 500); }
    await env.DB.prepare('INSERT INTO deliveries (user_id, channel, kind, ref, attempted_at, ok, detail) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(person(env).id, ch.name, kind, ref || null, nowIso(), ok ? 1 : 0, detail || null).run();
    results.push({ channel: ch.name, ok, detail });
  }
  if (!results.length) return { delivered: false, results, reason: 'No notification channel set up (in-app only). Add an email address or a Discord webhook in Settings.' };
  return { delivered: results.some(r => r.ok), results };
}

/** Decide what happens to a new alert: send now, hold for the digest, or not at all. */
export function route(settings, alert, now = Date.now()) {
  if (!settings.email_enabled) return 'disabled';
  if (settings.categories?.[alert.category] === false) return 'disabled';
  const lp = settings.league_prefs?.[alert.league_id];
  if (lp?.muted) return 'disabled';
  if (alert.severity === 'info') return 'queued_digest';
  if (alert.severity === 'important' && (settings.severities?.important === false || lp?.important === false)) return 'queued_digest';
  if (alert.severity === 'critical' && (settings.severities?.critical === false || lp?.critical === false)) return 'queued_digest';
  const local = localParts(new Date(now), settings.timezone);
  if (alert.severity !== 'critical' && inWindow(local.minutes, settings.quiet_start, settings.quiet_end)) return 'queued_digest';
  return 'send';
}

const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const SEV_COLOR = { critical: '#e5484d', important: '#f5a524', info: '#8b8d98' };

export function alertEmail(alerts, tz, dashboardUrl) {
  const top = alerts[0];
  const subject = alerts.length === 1
    ? `${top.severity === 'critical' ? '🚨' : '⚠️'} ${top.league_name ? `[${top.league_name}] ` : ''}${top.title}`
    : `${alerts.some(a => a.severity === 'critical') ? '🚨' : '⚠️'} ${alerts.length} fantasy alerts need attention`;
  const rows = alerts.map(a => {
    const b = a.body;
    return `<div style="border-left:4px solid ${SEV_COLOR[a.severity]};padding:10px 14px;margin:0 0 14px;background:#16181d;border-radius:6px">
      <div style="font-size:12px;color:${SEV_COLOR[a.severity]};text-transform:uppercase;letter-spacing:.06em">${esc(a.severity)}${a.simulated ? ' · TEST' : ''} · ${esc(a.league_name || 'All leagues')}</div>
      <div style="font-size:16px;font-weight:600;color:#f1f1f3;margin:4px 0 8px">${esc(a.title)}</div>
      <table style="font-size:14px;color:#c9cad1;border-collapse:collapse">
        <tr><td style="padding:2px 10px 2px 0;color:#8b8d98">What changed</td><td>${esc(b.what_changed)}</td></tr>
        <tr><td style="padding:2px 10px 2px 0;color:#8b8d98">Why it matters</td><td>${esc(b.why)}</td></tr>
        <tr><td style="padding:2px 10px 2px 0;color:#8b8d98">Recommended</td><td style="color:#f1f1f3">${esc(b.action)}</td></tr>
        ${b.deadline ? `<tr><td style="padding:2px 10px 2px 0;color:#8b8d98">Deadline</td><td>${esc(formatLocal(b.deadline, tz))}</td></tr>` : ''}
        <tr><td style="padding:2px 10px 2px 0;color:#8b8d98">Source</td><td>${esc(b.source?.name)} · ${esc(formatLocal(b.source?.at, tz))}</td></tr>
      </table>
      ${b.link ? `<div style="margin-top:8px"><a style="color:#7aa2ff" href="${esc(b.link)}">Open league in Sleeper</a></div>` : ''}
    </div>`;
  }).join('');
  const html = `<div style="background:#0d0e11;padding:20px;font-family:-apple-system,Segoe UI,Roboto,sans-serif">${rows}
    ${dashboardUrl ? `<p><a style="color:#7aa2ff" href="${esc(dashboardUrl)}">Open Fantasy GM dashboard</a></p>` : ''}
    <p style="color:#6b6d78;font-size:12px">Fantasy GM is advisory only. It never changes your Sleeper lineup, roster or trades.</p></div>`;
  const text = alerts.map(a => `[${a.severity.toUpperCase()}${a.simulated ? ' TEST' : ''}] ${a.league_name || ''}: ${a.title}\nWhat changed: ${a.body.what_changed}\nWhy: ${a.body.why}\nAction: ${a.body.action}${a.body.deadline ? `\nDeadline: ${formatLocal(a.body.deadline, tz)}` : ''}\nSource: ${a.body.source?.name} (${formatLocal(a.body.source?.at, tz)})${a.body.link ? `\n${a.body.link}` : ''}`).join('\n\n');
  return { subject, html, text };
}
