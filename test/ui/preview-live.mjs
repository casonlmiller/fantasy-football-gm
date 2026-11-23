// Local UI preview against the LIVE local Worker (wrangler dev on :8787).
// Serves artifact-dashboard.html with a stubbed window.claude whose "mcp" calls are proxied
// to http://127.0.0.1:8787/mcp/<ACCESS_TOKEN from .dev.vars>. The AI assistant ("sample") is stubbed.
// Usage: node test/ui/preview-live.mjs [port] [--token <personal token>] [--prod]   (default 8790, owner token, local Worker)
// With --token the page acts as that invited person instead of the owner.
import http from 'node:http';
import { readFileSync } from 'node:fs';

const root = new URL('../../', import.meta.url);
const args = process.argv.slice(2);
const ti = args.indexOf('--token');
const port = +(args.find((a, i) => /^\d+$/.test(a) && args[i - 1] !== '--token') || 8790);
// --prod: use the deployed Worker via the gitignored prod-connector-url.local.txt.
const upstream = args.includes('--prod')
  ? readFileSync(new URL('prod-connector-url.local.txt', root), 'utf8').match(/https:\S+/)[0]
  : `http://127.0.0.1:8787/mcp/${ti >= 0 ? args[ti + 1] : readFileSync(new URL('.dev.vars', root), 'utf8').match(/ACCESS_TOKEN=(\w+)/)[1]}`;

const stub = `<script>
window.claude = { use: async name => {
  if (name === 'sample') return Object.assign(async () => ({ text: '(AI assistant is not available in the local preview.)' }), { limits: async () => ({}) });
  if (name !== 'mcp') return null;
  const callTool = async (server, tool, input) => {
    const r = await (await fetch('/rpc', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: input || {} } }) })).json();
    if (r.error) throw { code: 'rpc_error', message: r.error.message };
    if (r.result.isError) throw { code: 'tool_error', message: r.result.content[0].text };
    return { content: r.result.content, payload: r.result.structuredContent };
  };
  return { callTool, invalidate: async () => {}, listTools: async () => ({ servers: [] }),
    watchTool: (s, t, i, h) => { let live = true; setTimeout(() => callTool(s, t, i).then(result => live && h({ type: 'data', result }), error => live && h({ type: 'error', error })), 0); return () => { live = false; }; } };
} };
</script>`;

http.createServer(async (req, res) => {
  if (req.method === 'POST' && req.url === '/rpc') {
    let b = ''; for await (const c of req) b += c;
    try {
      const r = await fetch(upstream, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: b });
      res.writeHead(r.status, { 'content-type': 'application/json' }); return res.end(await r.text());
    } catch (e) { res.writeHead(502); return res.end(JSON.stringify({ error: { message: `Local Worker unreachable: ${e.message}` } })); }
  }
  // Re-read on every request so edits show up on reload.
  const html = readFileSync(new URL('artifact-dashboard.html', root), 'utf8').replace('<head>', `<head>${stub}`);
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(html);
}).listen(port, () => console.log(`Dashboard preview (live data) on http://localhost:${port}`));
