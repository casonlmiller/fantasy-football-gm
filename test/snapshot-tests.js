// Snapshots of projections and trade values: complete, never overwritten, and honest about a source that failed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { installFetch, fastRetries, net, MY, WEEK, projections } from './fixtures.js';
import { takeSnapshot, saveSnapshot, readSnapshots } from '../tools/snapshot.mjs';
import { blendProjection } from '../src/projections.js';

installFetch(); fastRetries();
let pass = 0, fail = 0;
function check(name, cond, detail = '') { (cond ? pass++ : fail++); console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`); }
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffgm-snap-'));
try {
  const a = await takeSnapshot('testgm', new Date('2026-11-10T12:00:00Z')), id = MY.qb, row = projections.find(r => r.player_id === id);
  check('snapshot: this week and the next three, from both sources', Object.keys(a.projections).join() === [0, 1, 2, 3].map(i => WEEK + i).join() && Object.values(a.projections).every(p => p.sleeper?.[id] && p.espn) && !a.failed.length, JSON.stringify(a.failed));
  const rules = { pass_yd: 0.04, pass_td: 4 }, now = a.projections[WEEK];
  check('snapshot: saved stats score the same as the feed', blendProjection(now.sleeper[id].s, null, rules, 'QB').proj === blendProjection(row.stats, null, rules, 'QB').proj && !('pts_ppr' in now.sleeper[id].s));
  check('snapshot: ESPN players carry Sleeper ids', now.espn[id]?.pass_yd > 0);
  check('snapshot: kickoffs show which games had started', a.games.some(g => g.state === 'in') && a.games.some(g => g.state === 'pre' && g.odds));
  check('snapshot: trade values for each league format, picks included', Object.keys(a.trade_values).length === 2 && Object.entries(a.trade_values).some(([k, v]) => k.startsWith('d-') && Object.keys(v).some(x => x.startsWith('FP_'))), Object.keys(a.trade_values).join());

  saveSnapshot(a, dir);
  let refused = false; try { saveSnapshot({ ...a, week: 99 }, dir); } catch { refused = true; }
  net.fail.add('lm-api-reads.fantasy.espn.com');
  const b = await takeSnapshot('testgm', new Date('2026-11-11T12:00:00Z')); saveSnapshot(b, dir);
  const read = readSnapshots(dir, a.season);
  check('snapshot: an older file is never replaced', refused && read[0].week === WEEK && JSON.stringify(read[0]) === JSON.stringify(a));
  check('snapshot: read back oldest first', read.length === 2 && read[0].at < read[1].at && readSnapshots(dir, '1999').length === 0);
  check('snapshot: a failed source is named and the rest is kept', b.failed.some(f => f.source === `ESPN week ${WEEK}`) && b.projections[WEEK].espn === null && !!b.projections[WEEK].sleeper[id].s);
  net.fail.add('/projections/nfl/'); net.fail.add('api.fantasycalc.com');
  let empty = false; try { await takeSnapshot('testgm'); } catch { empty = true; }
  check('snapshot: nothing is saved when every source fails', empty);
  check('snapshot: only GET requests', net.calls.every(c => c.method === 'GET'));
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
