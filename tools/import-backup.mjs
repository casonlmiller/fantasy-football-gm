// Copies the history of the hosted app (daily briefings, alerts, saved advice) from a database export into the local copy.
// Export: `npx wrangler d1 export ffgm --remote --output <file.sql>`.
// Usage: node --no-warnings tools/import-backup.mjs <file.sql> [local database.sqlite] [--write]
// Without --write it only reports what it would add. Stop `wrangler dev` first. Nothing already in the local copy is
// changed or removed, and only people who exist there are imported. League data is not copied: a refresh fetches it.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const TABLES = { briefings: ['user_id', 'local_date'], alerts: ['id'], recommendations: ['user_id', 'league_id', 'week', 'kind', 'fingerprint'] };
const LOCAL = '.wrangler/state/v3/d1/miniflare-D1DatabaseObject';

/** Returns { table: { in_backup, new, first, last } }; writes only when `write` is true, all tables or none. */
export function importBackup(sqlText, target, { write = false } = {}) {
  const src = new DatabaseSync(':memory:');
  try {
    src.exec(sqlText);
    const has = (db, t) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
    const cols = (db, t) => db.prepare(`PRAGMA table_info(${t})`).all().map(c => c.name);
    for (const t of ['users', ...Object.keys(TABLES)]) for (const [name, db] of [['backup', src], ['local copy', target]]) if (!has(db, t)) throw new Error(`The ${name} has no "${t}" table: is it a database of this app?`);
    const people = new Set(target.prepare('SELECT id FROM users').all().map(u => u.id)), out = {};
    target.exec('BEGIN');
    try {
      for (const [t, key] of Object.entries(TABLES)) {
        // Row numbers are local to each database, so recommendations get new ones.
        const shared = cols(src, t).filter(c => cols(target, t).includes(c) && !(t === 'recommendations' && c === 'id'));
        const rows = src.prepare(`SELECT ${shared.join(', ')} FROM ${t} ORDER BY created_at`).all().filter(r => people.has(r.user_id));
        const seen = target.prepare(`SELECT 1 FROM ${t} WHERE ${key.map(k => `${k} = ?`).join(' AND ')}`);
        const add = target.prepare(`INSERT INTO ${t} (${shared.join(', ')}) VALUES (${shared.map(() => '?').join(', ')})`);
        let n = 0;
        for (const r of rows) {
          if (seen.get(...key.map(k => r[k]))) continue;
          // Still open when the hosted copy stopped: history now, not something to act on.
          if (t === 'alerts' && ['new', 'read'].includes(r.status)) r.status = 'expired';
          add.run(...shared.map(c => r[c])); n++;
        }
        out[t] = { in_backup: rows.length, new: n, first: rows[0]?.created_at ?? null, last: rows.at(-1)?.created_at ?? null };
      }
      target.exec(write ? 'COMMIT' : 'ROLLBACK');
    } catch (e) { target.exec('ROLLBACK'); throw e; }
    return out;
  } finally { src.close(); }
}

if (process.argv[1]?.endsWith('import-backup.mjs')) {
  const write = process.argv.includes('--write'), [file, given] = process.argv.slice(2).filter(a => a !== '--write');
  if (!file) { console.error('Usage: node --no-warnings tools/import-backup.mjs <file.sql> [local database.sqlite] [--write]'); process.exit(2); }
  const found = given ? [given] : fs.existsSync(LOCAL) ? fs.readdirSync(LOCAL).filter(f => f.endsWith('.sqlite') && f !== 'metadata.sqlite').map(f => path.join(LOCAL, f)) : [];
  if (found.length !== 1 || !fs.existsSync(found[0])) { console.error(found.length > 1 ? `Several local databases found, name one: ${found.join(', ')}` : 'No local database found. Start the app once with `npx wrangler dev` and finish its setup.'); process.exit(2); }
  const db = new DatabaseSync(found[0]), r = importBackup(fs.readFileSync(file, 'utf8'), db, { write });
  db.close();
  for (const [t, x] of Object.entries(r)) console.log(`${t.padEnd(16)} ${x.in_backup} in the backup${x.first ? ` (${x.first.slice(0, 10)} to ${x.last.slice(0, 10)})` : ''}, ${x.new} ${write ? 'added' : 'would be added'}`);
  if (!write) console.log('Nothing was written. Add --write to import.');
}
