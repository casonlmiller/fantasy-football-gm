// Fantasy Football GM — Cloudflare Worker entry point.
//  POST /mcp/<token>    MCP (Streamable HTTP, JSON responses) — add as a Claude custom connector
//  GET  /health/<token> status JSON (for curl checks)
//  POST /run/<token>?job=tick|refresh|briefing|test-email   manual job trigger (owner only)
//  scheduled()          cron tick every 15 minutes
// <token> is the ACCESS_TOKEN secret (the owner) or a personal token from an invite.
import { TOOLS, TOOL_MAP } from './tools.js';
import { tick } from './sync.js';
import { logStart, logEnd } from './store.js';
import { SCHEMA } from './schema.js';
import { resolveUser, ensureOwner, withUser } from './users.js';

const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
let schemaReady = false;

export async function ensureSchema(env) {
  if (schemaReady) return;
  const stmts = SCHEMA.split('\n').filter(l => !l.trim().startsWith('--')).join('\n').split(';').map(s => s.trim()).filter(Boolean);
  await env.DB.batch(stmts.map(s => env.DB.prepare(s)));
  schemaReady = true;
}

const json = (obj, status = 200, headers = {}) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers } });

export async function handleRpc(env, msg) {
  if (!env.USER) env = withUser(env, await ensureOwner(env)); // direct callers (tests, UI harness) act as the owner
  const isAdmin = !!env.USER.is_admin;
  const visible = TOOLS.filter(t => !t.admin || isAdmin);
  const { id, method, params } = msg || {};
  const isNotification = id === undefined || id === null;
  const reply = result => ({ jsonrpc: '2.0', id, result });
  const fail = (code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
  if (!msg || msg.jsonrpc !== '2.0' || typeof method !== 'string') return fail(-32600, 'Invalid Request');
  if (method.startsWith('notifications/')) return null;
  switch (method) {
    case 'initialize': {
      const v = PROTOCOLS.includes(params?.protocolVersion) ? params.protocolVersion : PROTOCOLS[1];
      return reply({ protocolVersion: v, capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'fantasy-football-gm', title: 'Fantasy Football GM', version: '1.0.0' },
        instructions: 'Personal, advisory fantasy football GM for Sleeper leagues. Read-only on Sleeper: it never sets lineups, adds/drops, claims or trades. Start with gm_status; gm_overview for all leagues; gm_league for one league. Data comes from the official Sleeper API plus clearly labelled unofficial projection/stat/kickoff feeds.' });
    }
    case 'ping': return reply({});
    case 'tools/list':
      return reply({ tools: visible.map(({ name, description, inputSchema, annotations }) => ({ name, description, inputSchema, annotations })) });
    case 'tools/call': {
      const tool = TOOL_MAP[params?.name];
      if (!tool || (tool.admin && !isAdmin)) return fail(-32602, `Unknown tool: ${params?.name}`);
      try {
        const payload = await tool.run(env, params?.arguments || {});
        const obj = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : { result: payload };
        return reply({ content: [{ type: 'text', text: JSON.stringify(obj) }], structuredContent: obj });
      } catch (e) {
        return reply({ content: [{ type: 'text', text: `Error: ${e.message || e}` }], isError: true });
      }
    }
    default:
      return isNotification ? null : fail(-32601, `Method not found: ${method}`);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/' || url.pathname === '') return new Response('Fantasy Football GM backend. Advisory only.\n', { headers: { 'content-type': 'text/plain' } });
    const m = url.pathname.match(/^\/(mcp|health|run)\/([^/]+)\/?$/);
    if (!m || !env.ACCESS_TOKEN) return new Response('Not found', { status: 404 });
    await ensureSchema(env);
    const user = await resolveUser(env, m[2]);
    if (!user) return new Response('Not found', { status: 404 });
    env = { ...withUser(env, user), ORIGIN: url.origin };
    const route = m[1];
    if (route === 'run' && !user.is_admin) return new Response('Not found', { status: 404 });
    if (route === 'mcp') {
      if (request.method !== 'POST') return new Response('Method Not Allowed', { status: 405, headers: { allow: 'POST' } });
      let body;
      try { body = await request.json(); } catch { return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400); }
      if (Array.isArray(body)) {
        const out = (await Promise.all(body.map(x => handleRpc(env, x)))).filter(Boolean);
        return out.length ? json(out) : new Response(null, { status: 202 });
      }
      const out = await handleRpc(env, body);
      return out ? json(out) : new Response(null, { status: 202 });
    }
    if (route === 'health') return json(await TOOL_MAP.gm_status.run(env));
    if (route === 'run') {
      if (request.method !== 'POST') return new Response('Use POST', { status: 405, headers: { allow: 'POST' } });
      const job = url.searchParams.get('job') || 'tick';
      const { USER, ...globalEnv } = env; // tick works across all people
      const map = { tick: () => tick(globalEnv, { trigger: 'manual' }), refresh: () => TOOL_MAP.gm_refresh.run(env, {}), briefing: () => TOOL_MAP.gm_send_briefing.run(env), 'test-email': () => TOOL_MAP.gm_test_notification.run(env), simulate: () => TOOL_MAP.gm_simulate_event.run(env, {}) };
      if (!map[job]) return json({ error: `Unknown job ${job}` }, 400);
      try { return json(await map[job]()); } catch (e) { return json({ error: String(e.message || e) }, 500); }
    }
    return new Response('Not found', { status: 404 });
  },

  async scheduled(event, env) {
    await ensureSchema(env);
    const id = await logStart(env, 'tick', 'cron');
    try {
      const r = await tick(env, { trigger: 'cron', now: event.scheduledTime || Date.now() });
      await logEnd(env, id, !(r.refresh?.failed?.length), r);
    } catch (e) {
      await logEnd(env, id, false, String(e.stack || e));
    }
  },
};
