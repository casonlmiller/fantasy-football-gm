// Serves dashboard.html with a stubbed window.claude whose "mcp" calls go to the real Worker code (fixtures backend).
import http from 'node:http';
import { readFileSync } from 'node:fs';
import pw from '/opt/npm-tools/node_modules/playwright/index.js'; const { chromium } = pw;
import { D1 } from '../d1shim.js';
import { installFetch } from '../fixtures.js';
import { handleRpc, ensureSchema } from '../../src/index.js';
import { TOOL_MAP } from '../../src/tools.js';

installFetch();
const env = { DB: new D1(), ACCESS_TOKEN: 'x', RESEND_API_KEY: 're', ALERT_EMAIL_TO: 'me@example.com' };
await ensureSchema(env);
const configured = process.argv[2] !== 'fresh';
if (configured) await TOOL_MAP.gm_setup.run(env, { username: 'testgm' });

const stub = `<script>
window.claude = { use: async name => {
  if (name === 'sample') return Object.assign(async () => ({ text: 'stub answer' }), { limits: async () => ({}) });
  if (name !== 'mcp') return null;
  const callTool = async (server, tool, input) => {
    const r = await (await fetch('/rpc', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: input || {} } }) })).json();
    if (r.result.isError) throw { code: 'tool_error', message: r.result.content[0].text };
    return { content: r.result.content, payload: r.result.structuredContent };
  };
  return { callTool, invalidate: async () => {}, listTools: async () => ({ servers: [] }),
    watchTool: (s, t, i, h) => { let live = true; setTimeout(() => callTool(s, t, i).then(result => live && h({ type: 'data', result }), error => live && h({ type: 'error', error })), 0); return () => { live = false; }; } };
} };
</script>`;
const html = readFileSync(new URL('../../artifact-dashboard.html', import.meta.url), 'utf8').replace('<head>', `<head>${stub}`);
const server = http.createServer(async (req, res) => {
  if (req.method === 'POST' && req.url === '/rpc') {
    let b = ''; for await (const c of req) b += c;
    const out = await handleRpc(env, JSON.parse(b));
    res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(out));
  }
  res.writeHead(200, { 'content-type': 'text/html' }); res.end(html);
}).listen(8787);

const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
const errors = [];
async function visit(page, hash, wait = 1200) {
  await page.goto(`http://localhost:8787/#${hash}`); await page.waitForTimeout(wait);
}
const page = await browser.newPage({ viewport: { width: 1360, height: 1000 } });
page.on('pageerror', e => errors.push(`pageerror: ${e.message}`));
page.on('console', m => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
const views = ['dashboard', 'all-leagues', 'my-team', 'start-sit', 'waivers', 'trade-center', 'player-research', 'league-intel', 'alerts', 'gm-settings'];
const report = {};
if (!configured) { await visit(page, 'dashboard'); await page.screenshot({ path: 'test/ui/setup.png', fullPage: true }); }
else {
  for (const v of views) {
    await visit(page, v);
    const txt = await page.locator('#view').innerText();
    report[v] = { chars: txt.length, loading: /Loading .* from your backend/.test(txt), errorBanner: await page.locator('#view .banner.err').count() };
  }
  // interactions
  await visit(page, 'trade-center');
  await page.selectOption('#partnerSel', { index: 1 }); await page.waitForTimeout(200);
  await page.locator('input[data-tp=give]').first().check(); await page.locator('input[data-tp=get]').first().check();
  await page.click('[data-act=evaltrade]'); await page.waitForTimeout(800);
  report.tradeVerdict = await page.locator('.verdict').innerText().catch(() => null);
  await page.click('[data-act=finder]'); await page.waitForTimeout(1200);
  report.finderItems = await page.locator('#view details.item').count();
  await visit(page, 'player-research');
  await page.fill('#q', 'Adams'); await page.click('#searchForm button'); await page.waitForTimeout(800);
  await page.locator('#view .pc.click').first().click(); await page.waitForTimeout(1200);
  report.profileChart = await page.locator('#view svg rect').count();
  await visit(page, 'alerts');
  await page.click('[data-act=simulate]'); await page.waitForTimeout(1500);
  report.simulate = await page.locator('#view .banner').first().innerText();
  await visit(page, 'start-sit');
  await page.click('[data-variant=upside]'); await page.waitForTimeout(200);
  await visit(page, 'dashboard', 1500);
  await page.screenshot({ path: 'test/ui/desktop.png', fullPage: false });
  const m = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
  m.on('pageerror', e => errors.push(`mobile pageerror: ${e.message}`));
  await m.goto('http://localhost:8787/#start-sit'); await m.waitForTimeout(1500);
  await m.screenshot({ path: 'test/ui/mobile.png', fullPage: false });
  report.mobileOverflow = await m.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
}
console.log(JSON.stringify({ report, errors }, null, 1));
await browser.close(); server.close();
