// Minimal Cloudflare D1 API over node:sqlite, for local tests.
import { DatabaseSync } from 'node:sqlite';

const plain = r => (r ? { ...r } : null);
class Stmt {
  constructor(db, sql, params = []) { this.db = db; this.sql = sql; this.params = params; }
  bind(...p) { return new Stmt(this.db, this.sql, p.map(v => (v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v))); }
  async first(col) { const r = plain(this.db.prepare(this.sql).get(...this.params)); return r ? (col ? r[col] : r) : null; }
  async all() { return { success: true, results: this.db.prepare(this.sql).all(...this.params).map(plain) }; }
  async run() {
    const info = this.db.prepare(this.sql).run(...this.params);
    return { success: true, meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } };
  }
  _execSync() {
    const st = this.db.prepare(this.sql);
    if (/^\s*(select|with)/i.test(this.sql) || /returning/i.test(this.sql)) return { success: true, results: st.all(...this.params).map(plain) };
    const info = st.run(...this.params);
    return { success: true, meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } };
  }
}

export class D1 {
  constructor() { this.db = new DatabaseSync(':memory:'); this.queries = 0; }
  prepare(sql) { this.queries++; return new Stmt(this.db, sql); }
  async batch(stmts) {
    // Synchronous like D1's server-side batch: no interleaving with other queries.
    this.db.exec('BEGIN');
    try { const out = stmts.map(s => s._execSync()); this.db.exec('COMMIT'); return out; }
    catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  async exec(sql) { this.db.exec(sql); return { count: 1 }; }
}
