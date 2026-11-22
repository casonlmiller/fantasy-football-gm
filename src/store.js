// D1 persistence helpers.
import { nowIso } from './time.js';

const CHUNK = 900_000; // stay well under D1's per-row size limit

export async function kvGet(env, k, fallback = null) {
  const row = await env.DB.prepare('SELECT v, updated_at FROM kv WHERE k = ?').bind(k).first();
  if (!row) return fallback;
  try { return JSON.parse(row.v); } catch { return fallback; }
}

export async function kvMeta(env, k) {
  return env.DB.prepare('SELECT updated_at FROM kv WHERE k = ?').bind(k).first();
}

export async function kvPut(env, k, value) {
  await env.DB.prepare('INSERT INTO kv (k, v, updated_at) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, updated_at = excluded.updated_at')
    .bind(k, JSON.stringify(value), nowIso()).run();
}

/** Large JSON values are split across rows `k#0..k#n` plus a header row `k`. */
export async function blobPut(env, k, value) {
  const s = JSON.stringify(value);
  const parts = [];
  for (let i = 0; i < s.length; i += CHUNK) parts.push(s.slice(i, i + CHUNK));
  const ts = nowIso();
  const stmts = parts.map((p, i) => env.DB.prepare('INSERT INTO kv (k, v, updated_at) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, updated_at = excluded.updated_at')
    .bind(`${k}#${i}`, JSON.stringify(p), ts));
  stmts.push(env.DB.prepare('INSERT INTO kv (k, v, updated_at) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, updated_at = excluded.updated_at')
    .bind(k, JSON.stringify({ chunks: parts.length, bytes: s.length }), ts));
  await env.DB.batch(stmts);
}

const blobCache = new Map(); // per-isolate memo keyed by k + updated_at
export async function blobGet(env, k, fallback = null) {
  const head = await env.DB.prepare('SELECT v, updated_at FROM kv WHERE k = ?').bind(k).first();
  if (!head) return fallback;
  const memo = blobCache.get(k);
  if (memo && memo.updated_at === head.updated_at) return memo.value;
  const { chunks } = JSON.parse(head.v);
  const keys = Array.from({ length: chunks }, (_, i) => `${k}#${i}`);
  const rows = await env.DB.prepare(`SELECT k, v FROM kv WHERE k IN (${keys.map(() => '?').join(',')})`).bind(...keys).all();
  const byKey = Object.fromEntries((rows.results || []).map(r => [r.k, JSON.parse(r.v)]));
  if (keys.some(key => byKey[key] === undefined)) return fallback;
  const value = JSON.parse(keys.map(key => byKey[key]).join(''));
  blobCache.set(k, { updated_at: head.updated_at, value });
  return value;
}

export async function digestOf(str) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return [...new Uint8Array(buf)].slice(0, 12).map(b => b.toString(16).padStart(2, '0')).join('');
}

/** Save a snapshot; returns the previous snapshot (parsed) or null. */
export async function snapshotPut(env, leagueId, kind, data) {
  const s = JSON.stringify(data);
  const digest = await digestOf(s);
  const prev = await env.DB.prepare('SELECT data, digest FROM snapshots WHERE league_id = ? AND kind = ?').bind(leagueId, kind).first();
  await env.DB.prepare('INSERT INTO snapshots (league_id, kind, data, digest, fetched_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(league_id, kind) DO UPDATE SET data = excluded.data, digest = excluded.digest, fetched_at = excluded.fetched_at')
    .bind(leagueId, kind, s, digest, nowIso()).run();
  return { previous: prev ? JSON.parse(prev.data) : null, changed: !prev || prev.digest !== digest };
}

export async function snapshotGet(env, leagueId, kind) {
  const row = await env.DB.prepare('SELECT data, fetched_at FROM snapshots WHERE league_id = ? AND kind = ?').bind(leagueId, kind).first();
  return row ? { data: JSON.parse(row.data), fetched_at: row.fetched_at } : null;
}

export async function snapshotsForLeague(env, leagueId) {
  const rows = await env.DB.prepare('SELECT kind, data, fetched_at FROM snapshots WHERE league_id = ?').bind(leagueId).all();
  const out = {};
  for (const r of rows.results || []) out[r.kind] = { data: JSON.parse(r.data), fetched_at: r.fetched_at };
  return out;
}

export async function logStart(env, job, trigger) {
  const r = await env.DB.prepare('INSERT INTO refresh_log (user_id, job, trigger, started_at) VALUES (?, ?, ?, ?) RETURNING id').bind(env.USER?.id ?? null, job, trigger, nowIso()).first();
  return r?.id;
}

/** Per-person kv key (briefing bookkeeping etc.). */
export const ukey = (env, k) => `u:${env.USER?.id ?? 'owner'}:${k}`;
export const userId = env => env.USER?.id ?? 'owner';
export async function logEnd(env, id, ok, detail) {
  if (!id) return;
  await env.DB.prepare('UPDATE refresh_log SET finished_at = ?, ok = ?, detail = ? WHERE id = ?')
    .bind(nowIso(), ok ? 1 : 0, typeof detail === 'string' ? detail : JSON.stringify(detail).slice(0, 4000), id).run();
}

/** The current person's leagues (or every followed league when no person is attached). */
export async function activeLeagues(env) {
  if (!env.USER) return allActiveLeagues(env);
  const r = await env.DB.prepare('SELECT l.league_id, l.season, l.name FROM leagues l JOIN user_leagues ul ON ul.league_id = l.league_id WHERE ul.user_id = ? AND ul.active = 1 ORDER BY l.name').bind(env.USER.id).all();
  return r.results || [];
}

/** Every league followed by at least one enabled person: what the shared refresh syncs. */
export async function allActiveLeagues(env) {
  const r = await env.DB.prepare('SELECT DISTINCT l.league_id, l.season, l.name FROM leagues l JOIN user_leagues ul ON ul.league_id = l.league_id JOIN users u ON u.id = ul.user_id WHERE ul.active = 1 AND u.disabled = 0 ORDER BY l.name').all();
  return r.results || [];
}

export const DEFAULT_SETTINGS = {
  username: null,
  timezone: 'America/Chicago', // the dashboard replaces this with the device's zone at setup
  briefing_time: '07:00',
  quiet_start: '22:30',
  quiet_end: '07:00',
  email_enabled: true,
  categories: { injury: true, lineup: true, waiver: true, transaction: true },
  severities: { critical: true, important: true },
  league_prefs: {},                // { [league_id]: { muted: bool, critical: bool, important: bool } }
  intervals: { league_minutes: 60, injury_minutes: 60, gameday_minutes: 15 },
  lineup_alert_threshold: 3.0,     // projected points gain that warrants an alert
  waiver_alert_threshold: 4.0,     // value score that warrants a waiver alert
};

export function mergeSettings(s = {}) {
  return { ...DEFAULT_SETTINGS, ...s,
    categories: { ...DEFAULT_SETTINGS.categories, ...(s.categories || {}) },
    severities: { ...DEFAULT_SETTINGS.severities, ...(s.severities || {}) },
    intervals: { ...DEFAULT_SETTINGS.intervals, ...(s.intervals || {}) },
    league_prefs: { ...(s.league_prefs || {}) } };
}

/** Settings of the person on `env.USER` (each person has their own). */
export async function getSettings(env) {
  return mergeSettings(env.USER?.settings || {});
}

export async function saveSettings(env, next) {
  if (!env.USER) throw new Error('No user attached to this request.');
  await env.DB.prepare('UPDATE users SET settings = ? WHERE id = ?').bind(JSON.stringify(next), env.USER.id).run();
  env.USER.settings = next;
  return next;
}
