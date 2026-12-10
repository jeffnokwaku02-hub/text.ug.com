// Run TextUG on your own computer: `npm run dev` from the repository root.
// Without DATABASE_URL / ABLY_API_KEY / BLOB_READ_WRITE_TOKEN it needs no accounts at all:
// data goes to apps/web/data/ (a local Postgres via PGlite, plus uploaded files).
// Put those variables in apps/web/.env to try the real services from here.
import path from 'node:path';
import express from 'express';
import { fileURLToPath } from 'node:url';
import { createApp, realtime, sql } from '@textug/core';

const here = path.dirname(fileURLToPath(import.meta.url));
const app = createApp({ viewsDir: path.join(here, 'views') });
app.use(express.static(path.join(here, 'public'), { index: false }));

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || undefined;
await sql.kind(); // open the database (and create tables) before taking requests
app.listen(PORT, HOST, async () => {
  console.log(`TextUG running at http://${HOST || 'localhost'}:${PORT}`);
  console.log(`  database: ${await sql.kind()} · realtime: ${realtime.name}`);
});
