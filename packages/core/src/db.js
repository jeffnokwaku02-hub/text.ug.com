// Postgres access. On Vercel this is Neon (set DATABASE_URL, which the Neon integration does for
// you). Locally, without DATABASE_URL, it uses PGlite: a real Postgres stored in apps/web/data/pglite.
//
//   await sql.all('SELECT * FROM users WHERE id = ?', [id])   -> rows
//   await sql.one(...)                                         -> first row or undefined
//   await sql.run(...)                                         -> { rowCount, rows }
//   await sql.tx(async (t) => { await t.run(...) })            -> one transaction
//
// Write `?` for parameters; they become $1, $2, … for Postgres.
import path from 'node:path';
import fs from 'node:fs';
import { SCHEMA } from './schema.js';

const toPg = (text) => {
  let i = 0;
  return text.replace(/\?/g, () => `$${++i}`);
};

// BIGINT (timestamps, COUNT) and NUMERIC (SUM) come back as strings; we keep them small enough for numbers.
const NUMERIC_TYPES = new Set([20, 1700]);
function fixRows(res) {
  const cols = (res.fields || []).filter((f) => NUMERIC_TYPES.has(f.dataTypeID)).map((f) => f.name);
  if (cols.length) {
    for (const r of res.rows) for (const c of cols) if (r[c] != null) r[c] = Number(r[c]);
  }
  return res;
}

async function openNeon(url) {
  const { Pool } = await import('@neondatabase/serverless');
  const pool = new Pool({ connectionString: url, max: 5 });
  const wrap = (client) => ({
    async query(text, params = []) {
      const res = fixRows(await client.query(toPg(text), params));
      return { rows: res.rows, rowCount: res.rowCount ?? 0 };
    },
  });
  return {
    kind: 'neon',
    ...wrap(pool),
    exec: (script) => pool.query(script),
    async tx(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const out = await fn(wrap(client));
        await client.query('COMMIT');
        return out;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },
  };
}

async function openPglite() {
  const name = '@electric-sql/pglite'; // loaded by name so Vercel never bundles it
  const { PGlite } = await import(name);
  const dir = process.env.PGLITE_DIR || path.join(process.cwd(), 'data', 'pglite');
  fs.mkdirSync(dir, { recursive: true });
  const db = await PGlite.create(dir);
  const wrap = (t) => ({
    async query(text, params = []) {
      const res = fixRows(await t.query(toPg(text), params));
      return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
    },
  });
  // PGlite has one connection: run transactions one after another.
  let chain = Promise.resolve();
  return {
    kind: 'pglite',
    ...wrap(db),
    exec: (script) => db.exec(script),
    tx(fn) {
      const run = chain.then(() => db.transaction((t) => fn(wrap(t))));
      chain = run.catch(() => {});
      return run;
    },
  };
}

let ready = null;
function open() {
  ready ??= (async () => {
    const url = process.env.DATABASE_URL || process.env.POSTGRES_URL;
    if (!url && process.env.VERCEL) throw new Error('DATABASE_URL is not set. Connect a Neon database to this Vercel project (see DEPLOY.md).');
    const conn = url ? await openNeon(url) : await openPglite();
    await conn.exec(SCHEMA);
    return conn;
  })().catch((err) => { ready = null; throw err; });
  return ready;
}

const helpers = (getConn) => ({
  async all(text, params) { return (await (await getConn()).query(text, params)).rows; },
  async one(text, params) { return (await (await getConn()).query(text, params)).rows[0]; },
  async run(text, params) { return (await getConn()).query(text, params); },
});

export const sql = {
  ...helpers(open),
  async tx(fn) {
    const conn = await open();
    return conn.tx((t) => {
      const inner = helpers(async () => t);
      inner.tx = (f) => f(inner); // already inside a transaction
      return fn(inner);
    });
  },
  async kind() { return (await open()).kind; },
};

export const isUniqueError = (err) => err?.code === '23505' || /unique|duplicate key/i.test(String(err?.message));
