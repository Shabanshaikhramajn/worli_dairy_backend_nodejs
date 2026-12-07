import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { badRequest } from '../errors.js';

const MAX_BYTES = 800 * 1024;

/** Saves a base64 JPEG/PNG under uploads/<folder>/ and returns its relative path, e.g. "proofs/ab12.jpg". */
export function saveBase64Image(ctx, folder, b64) {
  if (typeof b64 !== 'string' || b64.length === 0) throw badRequest('Photo is empty.');
  const data = b64.replace(/^data:image\/\w+;base64,/, '');
  const buf = Buffer.from(data, 'base64');
  if (buf.length === 0 || buf.length > MAX_BYTES) throw badRequest('Photo must be under 800 KB.');
  const name = `${crypto.randomBytes(8).toString('hex')}.jpg`;
  const dir = path.join(ctx.config.uploadsDir, folder);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), buf);
  return `${folder}/${name}`;
}
