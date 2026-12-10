// Where photos and voice notes are kept.
// On Vercel: Vercel Blob (set BLOB_READ_WRITE_TOKEN, which connecting a Blob store does for you).
// Locally: apps/web/data/uploads.
// File names are 128-bit random, and the app only hands a file's address to people allowed to see it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const useBlob = !!process.env.BLOB_READ_WRITE_TOKEN;
// (on Vercel without Blob, files only last as long as the function instance: connect Blob)
const localDir = process.env.UPLOADS_DIR
  || (process.env.VERCEL ? path.join(os.tmpdir(), 'uploads') : path.join(process.cwd(), 'data', 'uploads'));
if (!useBlob) fs.mkdirSync(localDir, { recursive: true });
if (!useBlob && process.env.VERCEL) console.warn('BLOB_READ_WRITE_TOKEN is not set: uploads will not be kept on Vercel.');

export const storageKind = useBlob ? 'blob' : 'local';

// Saves a file. Returns its Blob URL, or null when stored locally.
export async function saveFile(name, buffer, contentType) {
  if (!useBlob) {
    fs.writeFileSync(path.join(localDir, name), buffer);
    return null;
  }
  const { put } = await import('@vercel/blob');
  const blob = await put(`uploads/${name}`, buffer, {
    access: 'public', contentType, addRandomSuffix: true, cacheControlMaxAge: 31536000,
  });
  return blob.url;
}

export const localPath = (name) => path.join(localDir, name);

export async function removeFile(name, url) {
  if (url) {
    const { del } = await import('@vercel/blob');
    await del(url).catch(() => {});
  } else {
    fs.rmSync(path.join(localDir, name), { force: true });
  }
}
