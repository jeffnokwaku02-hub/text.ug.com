// Make a consistent copy of the SQLite database (safe while TextUG is running) and keep the
// newest N copies.   node backup.mjs <db-file> <backup-folder> [keep=14]
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const [dbFile, dir, keepArg = '14'] = process.argv.slice(2);
if (!dbFile || !dir) {
  console.error('Usage: node backup.mjs <db-file> <backup-folder> [keep]');
  process.exit(1);
}
if (!fs.existsSync(dbFile)) {
  console.log('No database yet, nothing to back up.');
  process.exit(0);
}
fs.mkdirSync(dir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 23); // to the millisecond
const target = path.join(dir, `textug-${stamp}.db`);

const db = new DatabaseSync(dbFile);
db.exec('PRAGMA busy_timeout = 5000');
db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
db.close();
console.log(`Backed up to ${target}`);

const keep = Math.max(1, Number(keepArg) || 14);
const old = fs.readdirSync(dir).filter((f) => /^textug-.*\.db$/.test(f)).sort().slice(0, -keep);
for (const f of old) fs.rmSync(path.join(dir, f));
