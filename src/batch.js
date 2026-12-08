import fs from 'node:fs/promises';
import path from 'node:path';
import { QuoteError } from './catalog.js';
import { randomBytes } from 'node:crypto';
import { redactKey } from './redact.js';
import { safeName } from './names.js';
import { UNKNOWN_OUTCOME } from './api.js';
import {
  isValidId, withRetry, writeJsonAtomic, readJsonWithRetry, validateRecord, loadQuote, isExpired, DIR_MODE, FILE_MODE, defaultSyncDir, syncDirTolerant,
} from './quotes.js';
import { notSentHint } from './report.js';

export const SUBMITTING_WINDOW_MS = 250000;

const RESULT_STATES = new Set(['submitted', 'rejected', 'unknown', 'not_sent']);

const batchDir = (homeDir, id) => path.join(homeDir, 'batches', id);
const batchFile = (homeDir, id) => path.join(batchDir(homeDir, id), 'batch.json');
const claimFile = (homeDir, id, model) => path.join(batchDir(homeDir, id), `${safeName(model)}.claim`);
const resultFile = (homeDir, id, model) => path.join(batchDir(homeDir, id), `${safeName(model)}.result.json`);

function requireId(id) {
  if (!isValidId(id)) throw new QuoteError('Comparison not found.');
}

// null = no batch.json (only ENOENT). Corrupt / non-object / invalid structure throws QuoteError.
// batch.json alone (read and validated), without comparing it to the quote file.
export async function readBatchRecord(homeDir, id) {
  if (!isValidId(id)) return null;
  const batch = await readJsonWithRetry(batchFile(homeDir, id));
  if (batch === null) return null;
  validateRecord(batch, { id, idField: 'batchId', listField: 'models' });
  return batch;
}

export async function readBatch(homeDir, id) {
  const batch = await readBatchRecord(homeDir, id);
  if (batch === null) return null;
  // When the quote file is still there, both must describe exactly the same content and validity window.
  const quote = await loadQuote(homeDir, id);
  if (quote && !sameQuote(quote, batch)) {
    throw new QuoteError('The saved record is invalid (batch does not match its quote).');
  }
  return batch;
}

// Content hash, createdAt and expiresAt must all match (the hash does not cover the timestamps).
export function sameQuote(quote, batch) {
  return quote.contentHash === batch.contentHash
    && quote.createdAt === batch.createdAt
    && quote.expiresAt === batch.expiresAt;
}

// Errors meaning "this file system cannot make hard links" (exFAT/FAT, some network homes).
const NO_LINK = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'ENOSYS']);

const defaultSyncFile = (h) => h.sync();

// R1: fsync one file by name (strict: any failure throws).
// S1: opened 'r+': on Windows FlushFileBuffers needs write access ('r' gives EPERM).
async function syncFileAt(file, syncFile, open = fs.open) {
  const h = await open(file, 'r+');
  try {
    await syncFile(h, file);
  } finally {
    await h.close().catch(() => {});
  }
}

const notSavedSafely = (e) => new QuoteError(
  `Could not save the comparison record safely (${(e && e.code) || 'error'}), so nothing was sent.`);

export async function ensureBatch(homeDir, quote, {
  apiKey, link = fs.link, sleep, syncDir = defaultSyncDir, syncFile = defaultSyncFile, open = fs.open,
} = {}) {
  const id = quote && quote.quoteId;
  requireId(id);
  validateRecord(quote, { id, idField: 'quoteId', listField: 'items' });
  if ((await readBatch(homeDir, id)) === null) {
    const record = {
      batchId: id,
      prompt: quote.prompt,
      mediaType: quote.mediaType,
      createdAt: quote.createdAt,
      expiresAt: quote.expiresAt,
      contentHash: quote.contentHash,
      ...(quote.keyFingerprint !== undefined ? { keyFingerprint: quote.keyFingerprint } : {}),
      models: quote.items,
    };
    const file = batchFile(homeDir, id);
    try {
      await mkdirDurable(path.dirname(file), syncDir);
    } catch (e) {
      throw new QuoteError(`Could not save the comparison record safely (${(e && e.code) || 'error'}), so nothing was sent.`);
    }
    const content = redactKey(JSON.stringify(record), apiKey);
    const tmp = `${file}.tmp-${randomBytes(6).toString('hex')}`;
    let linkFailed = null;
    try {
      await fs.writeFile(tmp, content, { mode: FILE_MODE });
      // R1: the content is on disk before the name becomes visible.
      try {
        await syncFileAt(tmp, syncFile, open);
      } catch (e) {
        throw notSavedSafely(e);
      }
      // Exclusive create: the first hard link wins, later ones never overwrite.
      await withRetry(() => link(tmp, file), { sleep });
    } catch (e) {
      if (e && NO_LINK.has(e.code)) linkFailed = e;
      else if (!e || e.code !== 'EEXIST') throw e;
    } finally {
      await fs.unlink(tmp).catch(() => {});
    }
    if (linkFailed) {
      // R2: no hard links here. Exclusive create of batch.json itself; whoever loses (EEXIST) reads
      // the winner's file. A partly written file reads back as unreadable (QuoteError): never sends.
      try {
        await fs.writeFile(file, content, { flag: 'wx', mode: FILE_MODE });
      } catch (e) {
        if (!e || e.code !== 'EEXIST') throw e;
      }
    }
  }
  const batch = await readBatch(homeDir, id);
  if (batch === null) throw new QuoteError('The batch record could not be created.');
  // R1: whoever created it (this call, a racing one, or the no-link fallback), batch.json and its
  // folder entry are durable before any paid request. File sync strict, folder sync tolerant.
  const file = batchFile(homeDir, id);
  try {
    await syncFileAt(file, syncFile, open);
    await syncDirTolerant(path.dirname(file), syncDir);
  } catch (e) {
    throw notSavedSafely(e);
  }
  return batch;
}

// defaultSyncDir / syncDirTolerant (G2) live in quotes.js; the marker FILE sync in tryClaim stays strict.

// mkdir -p; when it created directories, fsync each new directory's parent (up to the first one
// created), so the new entries themselves survive a crash before anything is sent.
async function mkdirDurable(dir, syncDir) {
  const created = await fs.mkdir(dir, { recursive: true, mode: DIR_MODE });
  if (created === undefined) return;
  let d = path.resolve(dir);
  const first = path.resolve(created);
  for (;;) {
    await syncDirTolerant(path.dirname(d), syncDir);
    if (d === first || path.dirname(d) === d) break;
    d = path.dirname(d);
  }
}

// G4: true / false, or null when it cannot be told (then promise nothing about the marker).
export async function markerExists(homeDir, id, model) {
  if (!isValidId(id)) return null;
  try {
    await fs.stat(claimFile(homeDir, id, model));
    return true;
  } catch (e) {
    return e && e.code === 'ENOENT' ? false : null;
  }
}

// Test-only overrides for tryClaim (openClaim, syncDir); production deps carry neither.
export function claimOptions(deps) {
  const o = {};
  if (deps.openClaim) o.open = deps.openClaim;
  if (deps.syncDir) o.syncDir = deps.syncDir;
  return o;
}

// Creates the per-model marker exclusively. It is never deleted. The marker content is fsynced and,
// off Windows, so is the batch directory (C5): only then may the caller send. Any failure is
// reason 'error' (nothing may be sent); a partly written marker stays and still blocks sending.
export async function tryClaim(homeDir, id, model, now, { open = fs.open, syncDir = defaultSyncDir } = {}) {
  if (!isValidId(id)) return { ok: false, reason: 'error', error: new QuoteError('Comparison not found.') };
  try {
    await mkdirDurable(batchDir(homeDir, id), syncDir);
    // H1: on every claim (not only when a folder was just created), make the path to the batch
    // folder durable before the marker exists: a failure here leaves no marker, so nothing is
    // sent now and a later call can still send this model once.
    await syncDirTolerant(path.dirname(batchDir(homeDir, id)), syncDir); // batches/
    await syncDirTolerant(path.dirname(path.dirname(batchDir(homeDir, id))), syncDir); // data folder
  } catch (e) {
    return { ok: false, reason: 'error', error: e };
  }
  let handle;
  try {
    handle = await open(claimFile(homeDir, id, model), 'wx', FILE_MODE);
  } catch (e) {
    if (e && e.code === 'EEXIST') return { ok: false, reason: 'taken' };
    return { ok: false, reason: 'error', error: e };
  }
  try {
    await handle.writeFile(JSON.stringify({ createdAt: now }));
    await handle.sync();
  } catch (e) {
    await handle.close().catch(() => {});
    return { ok: false, reason: 'error', error: e };
  }
  try {
    await handle.close();
  } catch (e) {
    return { ok: false, reason: 'error', error: e };
  }
  try {
    await syncDirTolerant(batchDir(homeDir, id), syncDir);
  } catch (e) {
    return { ok: false, reason: 'error', error: e };
  }
  return { ok: true };
}

export async function writeResult(homeDir, id, model, result, { apiKey, rename, sleep, syncFile, syncDir } = {}) {
  requireId(id);
  const record = {};
  for (const k of ['state', 'taskId', 'message', 'detail']) {
    if (result[k] !== undefined) record[k] = result[k];
  }
  // P3: a result (task id) is fsynced before the caller reports it.
  await writeJsonAtomic(resultFile(homeDir, id, model), record, {
    apiKey, rename, sleep, durable: true, ...(syncFile ? { syncFile } : {}), ...(syncDir ? { syncDir } : {}),
  });
}

const UNKNOWN = () => ({ state: 'unknown', message: UNKNOWN_OUTCOME });

// R1: batch.json is unreadable. Read the marker and result files directly (by file name, nothing is
// written). Returns [] when the folder holds no markers or results. Every entry is
// {name, state, taskId?}: a result's own state, or unknown for a marker without a result.
export async function readSavedRecords(homeDir, id) {
  if (!isValidId(id)) return [];
  let entries;
  try {
    entries = await fs.readdir(batchDir(homeDir, id));
  } catch (e) {
    if (e && e.code === 'ENOENT') return [];
    throw e;
  }
  const names = new Set();
  for (const f of entries) {
    if (f.endsWith('.result.json')) names.add(f.slice(0, -'.result.json'.length));
    else if (f.endsWith('.claim')) names.add(f.slice(0, -'.claim'.length));
  }
  const out = [];
  for (const name of [...names].sort()) {
    let r = null;
    try {
      const raw = await readJsonWithRetry(path.join(batchDir(homeDir, id), `${name}.result.json`));
      r = raw === null ? null : parseResult(raw);
    } catch {
      r = UNKNOWN();
    }
    if (r === null) out.push({ name, state: 'unknown' });
    else out.push({ name, state: r.state, ...(r.taskId !== undefined ? { taskId: r.taskId } : {}) });
  }
  return out;
}

function parseResult(r) {
  if (!RESULT_STATES.has(r.state)) return UNKNOWN();
  if (r.state === 'submitted' && (typeof r.taskId !== 'string' || r.taskId === '')) return UNKNOWN();
  const out = { state: r.state };
  if (typeof r.taskId === 'string') out.taskId = r.taskId;
  if (typeof r.message === 'string') out.message = r.message;
  if (typeof r.detail === 'string') out.detail = r.detail;
  if (r.state === 'unknown' && out.message === undefined) out.message = UNKNOWN_OUTCOME;
  return out;
}

async function resultOrNull(homeDir, id, model, readFile = fs.readFile) {
  try {
    const r = await readJsonWithRetry(resultFile(homeDir, id, model), { readFile });
    return r === null ? null : parseResult(r);
  } catch (e) {
    // T3: an I/O error may pass; a damaged (unparsable or invalid) result stays unknown.
    return isIoError(e) ? READ_ERROR(e) : UNKNOWN();
  }
}

// T3: a saved record that could not be read right now (an I/O error, not a missing or damaged
// file). Not final: nothing is sent, sealed or rewritten for the model; querying again may work.
export const readErrorMessage = (code) => `Could not read the saved record (${code}); query again.`;
const READ_ERROR = (e) => {
  const code = String((e && e.code) || 'error');
  return { state: 'read_error', code, message: readErrorMessage(code) };
};
const isIoError = (e) => !(e instanceof QuoteError) && Boolean(e && typeof e.code === 'string') && e.code !== 'ENOENT';

export async function modelState(homeDir, id, model, now, { stat = fs.stat, readFile = fs.readFile } = {}) {
  requireId(id);
  const claimPath = claimFile(homeDir, id, model);
  let st;
  try {
    st = await withRetry(() => stat(claimPath));
  } catch (e) {
    if (e && e.code === 'ENOENT') {
      // No claim: a stray result file still wins (never report not_started when a result exists).
      return (await resultOrNull(homeDir, id, model, readFile)) ?? { state: 'not_started' };
    }
    // A claim we cannot look at is never resent. T3: an I/O error is retryable, not final.
    return isIoError(e) ? READ_ERROR(e) : UNKNOWN();
  }
  const result = await resultOrNull(homeDir, id, model, readFile);
  if (result !== null) return result;

  let createdAt = st.mtimeMs;
  try {
    const body = JSON.parse(await withRetry(() => readFile(claimPath, 'utf8')));
    if (body && Number.isFinite(body.createdAt)) createdAt = Math.min(body.createdAt, st.mtimeMs);
  } catch (e) {
    if (isIoError(e)) return READ_ERROR(e); // T3
    // empty or invalid content: fall back to mtime
  }
  if (now - createdAt >= SUBMITTING_WINDOW_MS) return UNKNOWN();
  return { state: 'submitting' };
}

// Pure read: per-model state in batch order. Does not look at expiry.
// Test-only injection of the record readers (T3).
const stateReaders = (deps) => ({
  ...(deps && deps.statRecordFile ? { stat: deps.statRecordFile } : {}),
  ...(deps && deps.readRecordFile ? { readFile: deps.readRecordFile } : {}),
});

export async function readAllStates(homeDir, batch, deps) {
  const now = deps.now();
  return Promise.all(
    batch.models.map(async (m) => ({ model: m.model, ...(await modelState(homeDir, batch.batchId, m.model, now, stateReaders(deps))) })),
  );
}

// SEAL (ruling C3). Called only after expiry was confirmed, for a model about to be named as
// "not submitted". Claims the model's marker and stores a permanent not_sent result, so the model can
// never be sent afterwards, even if the clock rolls back. Returns the state to report:
//  - marker created and result written -> not_sent (nothing was sent; nothing ever will be);
//  - marker already taken -> that model's real state, re-read (never not_sent on our say-so);
//  - marker or result could not be written -> unknown (never named as not submitted).
export async function sealNotSent(homeDir, batch, model, deps) {
  await deps.hooks?.beforeSeal?.(model);
  const claim = await tryClaim(homeDir, batch.batchId, model, deps.now(), claimOptions(deps));
  if (claim.ok) {
    const result = { state: 'not_sent', message: notSentHint(model) };
    try {
      await (deps.writeResult || writeResult)(homeDir, batch.batchId, model, result, { apiKey: deps.apiKey });
    } catch {
      return { model, ...UNKNOWN() }; // marker stays, so it is never sent, but the hint could not be made permanent
    }
    return { model, ...result };
  }
  if (claim.reason === 'taken') {
    let state;
    try {
      state = await modelState(homeDir, batch.batchId, model, deps.now(), stateReaders(deps));
    } catch {
      state = UNKNOWN();
    }
    if (state.state === 'not_started') state = UNKNOWN();
    return { model, ...state };
  }
  return { model, ...UNKNOWN() };
}

// Read states, then judge expiry; when expired, re-read the batch and every marker/result so a model
// another process has just claimed is never reported as "not submitted". A model that is still
// not_started after the re-read is sealed (sealNotSent) before it may be reported as not_sent.
// Shared by submit and get (ruling P10a). Returns {expired, batch, states}.
export async function readStatesJudgeExpiry(homeDir, batch, deps) {
  let states = await readAllStates(homeDir, batch, deps);
  await deps.hooks?.afterStateRead?.();
  if (!isExpired(batch, deps.now())) return { expired: false, batch, states };
  const again = await readBatch(homeDir, batch.batchId);
  if (again === null || again.contentHash !== batch.contentHash) {
    throw new QuoteError('The saved record is invalid (batch changed while reading).');
  }
  states = await readAllStates(homeDir, again, deps);
  return {
    expired: true,
    batch: again,
    states: await Promise.all(states.map((s) => (s.state === 'not_started' ? sealNotSent(homeDir, again, s.model, deps) : s))),
  };
}
