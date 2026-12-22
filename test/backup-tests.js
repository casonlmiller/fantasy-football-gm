// Importing the hosted copy's history into a local database.
import { DatabaseSync } from 'node:sqlite';
import { SCHEMA } from '../src/schema.js';
import { importBackup } from '../tools/import-backup.mjs';

let pass = 0, fail = 0;
function check(name, cond, detail = '') { (cond ? pass++ : fail++); console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`); }
const user = id => `INSERT INTO "users" ("id","name","settings","created_at") VALUES('${id}','x','{}','2026-11-22');`;
const alert = (id, u, status) => `INSERT INTO "alerts" ("id","user_id","dedupe_key","fingerprint","severity","category","title","body","status","simulated","created_at","updated_at") VALUES('${id}','${u}','k','f','info','injury','It''s; a "title"','{"a":"line\\nbreak"}','${status}',0,'2026-12-0${id.slice(1)}T00:00:00Z','2026-12-01');`;
const brief = (u, d, x) => `INSERT INTO "briefings" ("user_id","local_date","data","created_at") VALUES('${u}','${d}','{"from":"${x}"}','${d}');`;
const reco = (id, week, x) => `INSERT INTO "recommendations" ("id","user_id","league_id","season","week","kind","fingerprint","data","created_at") VALUES(${id},'owner','L','2026',${week},'lineup','followed','${x}','2026-12-01');`;
// Same layout as `wrangler d1 export` (checked on a real local export, 2026-12-21).
const backup = ['PRAGMA defer_foreign_keys=TRUE;', SCHEMA, user('owner'), user('friend'), alert('a1', 'owner', 'new'), alert('a2', 'owner', 'dismissed'), alert('a3', 'friend', 'new'), alert('a4', 'owner', 'new'),
  brief('owner', '2026-12-01', 'hosted'), brief('owner', '2026-12-02', 'hosted'), reco(1, 14, 'hosted'), reco(2, 15, 'hosted')].join('\n');
const local = () => { const db = new DatabaseSync(':memory:'); db.exec([SCHEMA, user('owner'), alert('a4', 'owner', 'completed'), brief('owner', '2026-12-02', 'local'), reco(1, 15, 'local')].join('\n')); return db; };
const all = db => JSON.stringify(['alerts', 'briefings', 'recommendations'].map(t => db.prepare(`SELECT * FROM ${t}`).all()));

const db = local(), before = all(db), dry = importBackup(backup, db);
check('import: a trial run counts but writes nothing', all(db) === before && dry.alerts.new === 2 && dry.briefings.new === 1 && dry.recommendations.new === 1, JSON.stringify(dry));
importBackup(backup, db, { write: true });
const status = Object.fromEntries(db.prepare('SELECT id, status FROM alerts').all().map(a => [a.id, a.status]));
check('import: alerts still open become history, ones you handled keep their state', status.a1 === 'expired' && status.a2 === 'dismissed', JSON.stringify(status));
check('import: nothing already in the local copy changes', status.a4 === 'completed' && db.prepare("SELECT data FROM briefings WHERE local_date = '2026-12-02'").get().data.includes('local') && db.prepare('SELECT data FROM recommendations WHERE week = 15').get().data === 'local');
check('import: advice whose row number is taken is still added', db.prepare('SELECT data FROM recommendations WHERE week = 14').get()?.data === 'hosted');
check('import: people who are not in the local copy are left out', !('a3' in status));
check('import: text arrives unchanged', db.prepare("SELECT title FROM alerts WHERE id = 'a1'").get().title === 'It\'s; a "title"');
const again = importBackup(backup, db, { write: true });
check('import: running it twice adds nothing', Object.values(again).every(x => x.new === 0));
let msg = ''; try { importBackup('CREATE TABLE other (x);', local(), { write: true }); } catch (e) { msg = e.message; }
check('import: a file from something else is refused', /backup has no "users"/.test(msg), msg);
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
