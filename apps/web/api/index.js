// The one Vercel function. vercel.json sends every page and /api request here; files in
// public/ (CSS, browser JS, icons) are served straight from Vercel's CDN.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '@textug/core';

const here = path.dirname(fileURLToPath(import.meta.url));

export default createApp({ viewsDir: path.join(here, '..', 'views') });
