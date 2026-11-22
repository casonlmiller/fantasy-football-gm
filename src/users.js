// People who use this deployment. The owner signs in with the ACCESS_TOKEN secret;
// invited people get their own random token, stored only as a SHA-256 hash.
// A resolved user travels on `env.USER` so the rest of the code keeps `(env, …)`.
import { nowIso } from './time.js';

export const OWNER_ID = 'owner';

export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !b) return false;
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

export async function sha256Hex(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

const randomToken = () => [...crypto.getRandomValues(new Uint8Array(24))].map(b => b.toString(16).padStart(2, '0')).join('');
const parse = (s, fallback) => { try { return s ? JSON.parse(s) : fallback; } catch { return fallback; } };

export function rowToUser(r) {
  if (!r) return null;
  return { id: r.id, name: r.name, is_admin: !!r.is_admin, sleeper_user: parse(r.sleeper_user, null), settings: parse(r.settings, {}),
    email: r.email || null, discord_webhook: r.discord_webhook || null, created_at: r.created_at, last_seen_at: r.last_seen_at, disabled: !!r.disabled };
}

export const withUser = (env, user) => ({ ...env, USER: user });

export async function getUser(env, id) {
  return rowToUser(await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(id).first());
}

/** The owner row is created on first use, so a fresh deployment needs no setup step. */
export async function ensureOwner(env) {
  let u = await getUser(env, OWNER_ID);
  if (u) return u;
  await env.DB.prepare('INSERT OR IGNORE INTO users (id, name, is_admin, settings, created_at) VALUES (?, ?, 1, ?, ?)').bind(OWNER_ID, 'Owner', '{}', nowIso()).run();
  return getUser(env, OWNER_ID);
}

/** Token from the URL -> enabled user, or null (the caller answers 404). */
export async function resolveUser(env, token) {
  if (!token) return null;
  let user;
  if (safeEqual(token, env.ACCESS_TOKEN)) user = await ensureOwner(env);
  else user = rowToUser(await env.DB.prepare('SELECT * FROM users WHERE token_hash = ? AND disabled = 0').bind(await sha256Hex(token)).first());
  if (!user || user.disabled) return null;
  // Record activity at most every 10 minutes to avoid a write per request.
  if (!user.last_seen_at || Date.now() - Date.parse(user.last_seen_at) > 10 * 60e3) {
    await env.DB.prepare('UPDATE users SET last_seen_at = ? WHERE id = ?').bind(nowIso(), user.id).run();
  }
  return user;
}

/** Every enabled person who has connected a Sleeper account. */
export async function configuredUsers(env) {
  const r = await env.DB.prepare('SELECT * FROM users WHERE disabled = 0 AND sleeper_user IS NOT NULL ORDER BY created_at').all();
  return (r.results || []).map(rowToUser);
}

export async function usersFollowing(env, leagueIds) {
  if (!leagueIds.length) return [];
  const r = await env.DB.prepare(`SELECT DISTINCT u.* FROM users u JOIN user_leagues ul ON ul.user_id = u.id WHERE ul.active = 1 AND u.disabled = 0 AND ul.league_id IN (${leagueIds.map(() => '?').join(',')})`).bind(...leagueIds).all();
  return (r.results || []).map(rowToUser);
}

export async function createUser(env, name) {
  const clean = String(name || '').trim();
  if (!clean || clean.length > 40) throw new Error('Enter a name of 1–40 characters.');
  const token = randomToken();
  const id = `u_${randomToken().slice(0, 12)}`;
  await env.DB.prepare('INSERT INTO users (id, token_hash, name, is_admin, settings, created_at) VALUES (?, ?, ?, 0, ?, ?)').bind(id, await sha256Hex(token), clean, '{}', nowIso()).run();
  return { user: await getUser(env, id), token };
}

export async function reissueToken(env, id) {
  if (id === OWNER_ID) throw new Error('The owner signs in with the ACCESS_TOKEN secret; rotate it with wrangler instead.');
  const token = randomToken();
  const r = await env.DB.prepare('UPDATE users SET token_hash = ?, disabled = 0 WHERE id = ?').bind(await sha256Hex(token), id).run();
  if (!(r.meta?.changes ?? 1)) throw new Error('No such person.');
  return token;
}

export async function setDisabled(env, id, disabled) {
  if (id === OWNER_ID) throw new Error('The owner cannot be revoked.');
  await env.DB.prepare('UPDATE users SET disabled = ? WHERE id = ?').bind(disabled ? 1 : 0, id).run();
}

export async function updateUserFields(env, id, fields) {
  const cols = Object.keys(fields);
  if (!cols.length) return;
  const vals = cols.map(c => (fields[c] !== null && typeof fields[c] === 'object' ? JSON.stringify(fields[c]) : fields[c]));
  await env.DB.prepare(`UPDATE users SET ${cols.map(c => `${c} = ?`).join(', ')} WHERE id = ?`).bind(...vals, id).run();
}

export async function listUsers(env) {
  const r = await env.DB.prepare(`SELECT u.*, (SELECT COUNT(*) FROM user_leagues ul WHERE ul.user_id = u.id AND ul.active = 1) AS league_count FROM users u ORDER BY u.is_admin DESC, u.created_at`).all();
  return (r.results || []).map(row => { const u = rowToUser(row); return { id: u.id, name: u.name, is_admin: u.is_admin, sleeper_username: u.sleeper_user?.username || null, leagues: row.league_count, last_seen_at: u.last_seen_at, created_at: u.created_at, disabled: u.disabled }; });
}
