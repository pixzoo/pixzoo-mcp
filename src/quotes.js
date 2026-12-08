import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { redactKey } from './redact.js';
import { QuoteError } from './catalog.js';
import { safeName } from './names.js';

export const QUOTE_TTL_MS = 600000;
export const ID_PATTERN = /^q_[0-9a-f]{16}$/;

const TEXT_SCENE = { image: 'text-to-image', video: 'text-to-video' };
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function newQuoteId() {
  return 'q_' + randomBytes(8).toString('hex');
}

export function isValidId(id) {
  return typeof id === 'string' && ID_PATTERN.test(id);
}

// Runs fn(); on a transient file-system error waits and retries (delays.length retries, then throws).
export async function withRetry(fn, { sleep = defaultSleep, delays = [50, 100, 200, 400, 800], codes = ['EPERM', 'EACCES', 'EBUSY'] } = {}) {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (!e || !codes.includes(e.code) || i >= delays.length) throw e;
      await sleep(delays[i]);
    }
  }
}

// K4: everything this package stores (data folder, output folder, quotes, records, pages, media)
// is owner-only. The modes apply when a folder or file is created; Windows ignores them.
export const DIR_MODE = 0o700;
export const FILE_MODE = 0o600;

// fsync a directory so a newly created entry in it survives a crash. Not possible on Windows.
// S1: 'r' is correct here: a directory cannot be opened writable (EISDIR), and syncDirTolerant
// never calls this on win32. File fsyncs always open 'r+'.
export async function defaultSyncDir(dir) {
  const h = await fs.open(dir, 'r');
  try {
    await h.sync();
  } finally {
    await h.close().catch(() => {});
  }
}

// G2: a directory fsync the file system does not support is tolerated; any other failure throws.
// (Only directory syncs are tolerant: file syncs stay strict.)
export const DIR_SYNC_UNSUPPORTED = new Set(['EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'EISDIR', 'EPERM']);
export async function syncDirTolerant(dir, syncDir = defaultSyncDir) {
  if (process.platform === 'win32') return;
  try {
    await syncDir(dir);
  } catch (e) {
    if (!(e && DIR_SYNC_UNSUPPORTED.has(e.code))) throw e;
  }
}

// P3: with `durable`, the temp file is fsynced before the rename and the folder after it, so the
// record survives a crash once this returns (used for result files carrying task ids).
export async function writeTextAtomic(file, text, {
  apiKey, rename = fs.rename, writeFile = fs.writeFile, sleep,
  durable = false, syncFile = (h) => h.sync(), syncDir = defaultSyncDir, open = fs.open,
} = {}) {
  const body = redactKey(String(text), apiKey);
  await fs.mkdir(path.dirname(file), { recursive: true, mode: DIR_MODE });
  const tmp = `${file}.tmp-${randomBytes(6).toString('hex')}`;
  try {
    await writeFile(tmp, body, { mode: FILE_MODE });
    if (durable) {
      const h = await open(tmp, 'r+'); // S1: writable, Windows needs it to flush
      try {
        await syncFile(h, tmp);
      } finally {
        await h.close().catch(() => {});
      }
    }
    await withRetry(() => rename(tmp, file), { sleep });
  } catch (e) {
    await fs.unlink(tmp).catch(() => {});
    throw e;
  }
  if (durable) await syncDirTolerant(path.dirname(file), syncDir);
}

export async function writeJsonAtomic(file, value, opts = {}) {
  return writeTextAtomic(file, JSON.stringify(value), opts);
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export async function readJsonWithRetry(file, { readFile = fs.readFile, sleep } = {}) {
  let text;
  try {
    text = await withRetry(() => readFile(file, 'utf8'), { sleep });
  } catch (e) {
    if (e && e.code === 'ENOENT') return null;
    throw e;
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new QuoteError('The saved record is unreadable (not valid JSON).');
  }
  if (!isPlainObject(data)) throw new QuoteError('The saved record is unreadable (not a JSON object).');
  return data;
}

function canonical(v) {
  if (Array.isArray(v)) return v.map(canonical);
  if (isPlainObject(v)) {
    const out = {};
    for (const k of Object.keys(v).sort()) out[k] = canonical(v[k]);
    return out;
  }
  return v;
}

// M1: binds a quote to the key it was made with. sha256 of the trimmed key, first 16 hex chars;
// the key itself is never stored.
export function keyFingerprint(apiKey) {
  return createHash('sha256').update(String(apiKey ?? '').trim()).digest('hex').slice(0, 16);
}

export function contentHash({ prompt, mediaType, items, keyFingerprint: fp }) {
  const parts = [
    prompt,
    mediaType,
    items.map((i) => [i.model, i.scene, canonical(i.options), i.estimatedCredits]),
  ];
  if (fp !== undefined) parts.push(fp); // M1: the key binding is part of what the hash protects
  const payload = JSON.stringify(parts);
  return createHash('sha256').update(payload).digest('hex');
}

export function validateRecord(record, { id, idField, listField }) {
  const bad = (why) => new QuoteError(`The saved record is invalid (${why}).`);
  if (!isPlainObject(record)) throw bad('not an object');
  if (record[idField] !== id) throw bad(`${idField} does not match`);
  const { createdAt, expiresAt, mediaType, prompt } = record;
  if (!Number.isFinite(createdAt) || !Number.isFinite(expiresAt) || expiresAt - createdAt !== QUOTE_TTL_MS) {
    throw bad('bad timestamps');
  }
  if (mediaType !== 'image' && mediaType !== 'video') throw bad('bad mediaType');
  if (typeof prompt !== 'string' || prompt === '') throw bad('bad prompt');
  const list = record[listField];
  if (!Array.isArray(list) || list.length < 2 || list.length > 4) throw bad(`${listField} must have 2 to 4 entries`);
  const ids = new Set();
  const names = new Set();
  let sum = 0;
  for (const it of list) {
    if (!isPlainObject(it)) throw bad('bad entry');
    if (typeof it.model !== 'string' || it.model === '') throw bad('bad model');
    if (it.scene !== TEXT_SCENE[mediaType]) throw bad('bad scene');
    if (!isPlainObject(it.options)) throw bad('bad options');
    if (!Number.isFinite(it.estimatedCredits)) throw bad('bad estimatedCredits');
    if (ids.has(it.model)) throw bad('duplicate model');
    ids.add(it.model);
    const name = safeName(it.model);
    if (names.has(name)) throw bad('duplicate model file name');
    names.add(name);
    sum += it.estimatedCredits;
  }
  if ('totalEstimatedCredits' in record && record.totalEstimatedCredits !== sum) {
    throw bad('totalEstimatedCredits does not match the entries');
  }
  if (typeof record.contentHash !== 'string' || !/^[0-9a-f]{64}$/.test(record.contentHash)) throw bad('bad contentHash');
  if ('keyFingerprint' in record && (typeof record.keyFingerprint !== 'string' || !/^[0-9a-f]{16}$/.test(record.keyFingerprint))) {
    throw bad('bad keyFingerprint');
  }
  if (record.contentHash !== contentHash({ prompt, mediaType, items: list, keyFingerprint: record.keyFingerprint })) {
    throw bad('contentHash mismatch');
  }
}

const quotePath = (homeDir, id) => path.join(homeDir, 'quotes', `${id}.json`);

export async function saveQuote(homeDir, quote, { apiKey, syncFile, syncDir } = {}) {
  // Redact first so the stored hash matches the redacted text that is actually written.
  const clean = JSON.parse(redactKey(JSON.stringify(quote), apiKey));
  const record = { ...clean, contentHash: contentHash(clean) };
  // R1: the quote is durable before anyone can submit it.
  await writeJsonAtomic(quotePath(homeDir, record.quoteId), record, {
    apiKey, durable: true, ...(syncFile ? { syncFile } : {}), ...(syncDir ? { syncDir } : {}),
  });
  return record;
}

export async function loadQuote(homeDir, id) {
  if (!isValidId(id)) return null;
  const record = await readJsonWithRetry(quotePath(homeDir, id));
  if (record === null) return null;
  validateRecord(record, { id, idField: 'quoteId', listField: 'items' });
  return record;
}

export function isExpired({ expiresAt }, now) {
  return now >= expiresAt;
}
