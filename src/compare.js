import fs from 'node:fs/promises';
import path from 'node:path';
import { fetchCatalog, findModels, resolveModelParams, QuoteError } from './catalog.js';
import { estimateCredits, ESTIMATE_NOTE } from './pricing.js';
import {
  DIR_MODE, FILE_MODE, newQuoteId, saveQuote, keyFingerprint, QUOTE_TTL_MS, loadQuote, isExpired, isValidId, writeTextAtomic,
} from './quotes.js';
import { redactKey, redactUrl, redactDeep, urlContainsKey } from './redact.js';
import { resultBaseName, MAX_RESULT_INDEX, safeName } from './names.js';
import {
  downloadResult, ALLOWED_EXTENSIONS, PrivateAddressError, KeyInUrlError, TooLargeError, UnsupportedFormatError,
  fileMatchesSignature,
} from './download.js';
import {
  readBatch, readBatchRecord, readSavedRecords, ensureBatch, tryClaim, writeResult as writeResultFile, readAllStates, readStatesJudgeExpiry,
  sealNotSent, sameQuote, claimOptions, markerExists,
} from './batch.js';
import { createApi, UNKNOWN_OUTCOME } from './api.js';
import {
  MISSING_KEY_MESSAGE, KEY_REJECTED_MESSAGE, keyRejectedWithRecords, CANNOT_CONFIRM, SUBMITTING_MESSAGE, rejectedHint, notSentHint, cancelledHint, DIFFERENT_KEY_MESSAGE, differentKeyWithRecords, expiryNotRecorded, expiryPartlyRecorded, OTHER_KEY_COMPARISON, unsavedNote, expiredHint, claimFailedMessage, joinSentences,
  markerLeftNote, postSendReadFailed, DOWNLOAD_FAILED, URL_REJECTED, TOO_LARGE, UNSUPPORTED_FORMAT, renderReport, cellText,
} from './report.js';

export const DEFAULT_MODELS = {
  image: ['nano-banana-2', 'gpt-image-2', 'seedream-5.0', 'z-image-turbo'],
  video: ['seedance-2.0-mini', 'grok-imagine-video', 'wan3.0-video'],
};

const TEXT_SCENE = { image: 'text-to-image', video: 'text-to-video' };

export async function listModels(deps) {
  const catalog = await fetchCatalog(deps);
  const models = [];
  for (const mediaType of ['image', 'video']) {
    for (const m of catalog) {
      if (!m || m.mediaType !== mediaType || !Array.isArray(m.scenes) || !m.scenes.includes(TEXT_SCENE[mediaType])) continue;
      models.push({
        id: m.id,
        label: m.label || m.id,
        mediaType,
        textScene: TEXT_SCENE[mediaType],
        resolutions: Array.isArray(m.supportedResolutions) ? m.supportedResolutions : [],
        aspectRatios: Array.isArray(m.supportedAspectRatios) ? m.supportedAspectRatios : [],
        durations: Array.isArray(m.durationOptions) ? m.durationOptions.filter((n) => Number.isInteger(n) && n > 0) : [],
        pricing: m.pricing ?? null,
        default: DEFAULT_MODELS[mediaType].includes(m.id),
      });
    }
  }
  return { models, note: ESTIMATE_NOTE };
}

export async function quoteComparison(args, deps) {
  const { prompt: rawPrompt, mediaType = 'image', models, aspectRatio, resolution, duration } = args || {};
  if (typeof rawPrompt !== 'string' || rawPrompt.trim() === '') {
    throw new QuoteError('The prompt must be a non-empty string.');
  }
  const prompt = rawPrompt.trim();
  if (mediaType !== 'image' && mediaType !== 'video') {
    throw new QuoteError('mediaType must be "image" or "video".');
  }
  if (deps.apiKey && redactKey(prompt, deps.apiKey) !== prompt) {
    throw new QuoteError('The prompt contains your API key. Remove it and try again.');
  }

  const ids = models == null ? DEFAULT_MODELS[mediaType] : models;
  if (!Array.isArray(ids) || ids.some((x) => typeof x !== 'string')) {
    throw new QuoteError('models must be a list of model ids.');
  }
  if (new Set(ids).size !== ids.length) {
    throw new QuoteError('Each model may appear only once (duplicate model id).');
  }
  if (ids.length < 2 || ids.length > 4) {
    throw new QuoteError('Compare between 2 and 4 models.');
  }

  const catalog = await fetchCatalog(deps);
  const picked = findModels(catalog, mediaType, ids);

  const items = picked.map((m) => {
    const params = resolveModelParams(m, mediaType, { aspectRatio, resolution, duration });
    let estimatedCredits;
    try {
      estimatedCredits = estimateCredits(m, params.options);
    } catch (e) {
      throw new QuoteError(`Cannot estimate the price for ${m.id}: ${e.message}`);
    }
    return { ...params, estimatedCredits };
  });

  // R3: setup check. Free auth probe (fixed probe task id, never a generation) before the quote is
  // written. A network error on the probe does not block the quote; submit probes again anyway.
  if (typeof deps.apiKey !== 'string' || deps.apiKey === '') throw new QuoteError(MISSING_KEY_MESSAGE);
  const probe = createApi({ fetch: deps.fetch, postOnce: deps.postOnce, apiKey: deps.apiKey, baseUrl: deps.baseUrl });
  if ((await probe.checkAuth()) === 'rejected') throw new QuoteError(KEY_REJECTED_MESSAGE);

  const createdAt = deps.now();
  const quote = {
    quoteId: newQuoteId(),
    prompt,
    mediaType,
    createdAt,
    expiresAt: createdAt + QUOTE_TTL_MS,
    items,
    totalEstimatedCredits: items.reduce((s, i) => s + i.estimatedCredits, 0),
    // M1: bound to the key in use now; submit refuses another key.
    ...(deps.apiKey ? { keyFingerprint: keyFingerprint(deps.apiKey) } : {}),
  };
  const saved = await saveQuote(deps.homeDir, quote, {
    apiKey: deps.apiKey,
    ...(deps.syncFile ? { syncFile: deps.syncFile } : {}), // test-only
    ...(deps.syncDir ? { syncDir: deps.syncDir } : {}), // test-only
  });
  // L4: show the resolution each model will produce (display only; not sent, not saved). When no
  // resolution is sent the model uses its catalog default.
  const shown = saved.items.map((item, i) => {
    const m = picked[i];
    if (item.options && item.options.resolution != null) return { ...item, effectiveResolution: item.options.resolution };
    const def = m.defaultResolution != null ? m.defaultResolution
      : (Array.isArray(m.supportedResolutions) ? m.supportedResolutions[0] : undefined);
    return def ? { ...item, effectiveResolution: `${def} (model default)` } : item;
  });
  return { ...saved, items: shown, note: ESTIMATE_NOTE };
}

// Every failure before the first marker is created is a QuoteError; raw file-system errors
// (EISDIR, EACCES, ...) are wrapped so nothing is ever treated as "no record".
async function guarded(work, apiKey) {
  try {
    return await work();
  } catch (e) {
    if (e instanceof QuoteError) throw e;
    throw new QuoteError(`The saved record is unreadable (${redactKey(errorWord(e), apiKey)}).`);
  }
}

const couldNotAsk = (reason) => `Could not ask for confirmation (${reason}); nothing was sent.`;
const confirmReason = (e) => {
  const text = String((e && e.message) || (e && e.code) || e || 'error').replace(/[\r\n]+/g, ' ').trim() || 'error';
  return text.length > 200 ? `${text.slice(0, 200)}...` : text;
};
const nothingSent = (expiresAt) => `Nothing was sent. Try submit_comparison again with the same quoteId before ${new Date(expiresAt).toISOString()}.`;
const notConfirmed = (expiresAt) => `Not confirmed; nothing was sent. The quote stays valid until ${new Date(expiresAt).toISOString()}.`;

const PROBE_UNREACHABLE = 'Could not reach pixzoo.ai to check the API key; nothing was sent. '
  + 'Try submit_comparison again in a moment with the same quoteId.';

const errorWord = (e) => String((e && (e.code || e.message)) || e || '');

const recordsWithoutQuote = (id) => `The quote file for ${id} is missing, but records for this comparison exist. This call sent nothing new. `
  + `Check it with get_comparison ${id}, or see your task history at https://pixzoo.ai/activity/ai-tasks/.`;
// G1: expired quote, batch.json missing, but markers or results exist.
const recordsWithoutBatch = (id) => `This quote has expired and its batch record is missing, but records for this comparison exist. This call sent nothing new. `
  + `Check it with get_comparison ${id}, or see your task history at https://pixzoo.ai/activity/ai-tasks/.`;

// True when the batch directory holds anything (batch.json, a marker or a result). Anything other
// than "directory missing" (including an unreadable directory) counts as records existing.
async function batchRecordsExist(homeDir, id) {
  try {
    return (await fs.readdir(path.join(homeDir, 'batches', id))).length > 0;
  } catch (e) {
    return !(e && e.code === 'ENOENT');
  }
}

function composeResult(model, r) {
  if (r.state === 'submitted') return { state: 'submitted', taskId: r.taskId };
  if (r.state === 'rejected') return { state: 'rejected', message: joinSentences(r.message, rejectedHint(model)) };
  const out = { state: 'unknown', message: r.message };
  if (r.detail !== undefined) out.detail = r.detail;
  return out;
}

// judgedExpired must be decided BEFORE the states were (re-)read: a model another process sent
// between an "unexpired" read and a later clock reading must never be told to be generated again.
// A model is only ever named as "not submitted" after it was sealed (ruling C3): expiry is confirmed
// again now, then each still-unstarted model is sealed; a model somebody else claimed in the
// meantime is reported in its real state instead.
async function finish(batch, rawStates, judgedExpired, claimErrors, deps, unsaved = {}) {
  let states = rawStates;
  const unstarted = states.some((s) => s.state === 'not_started');
  const hasNotSent = states.some((s) => s.state === 'not_sent');
  if (unstarted && (judgedExpired || hasNotSent) && isExpired(batch, deps.now())) {
    states = await Promise.all(states.map((s) => (s.state === 'not_started'
      ? sealNotSent(deps.homeDir, batch, s.model, deps)
      : s)));
  }
  // G4: "the marker stays" is only promised when a marker file can be shown to exist.
  const markerLeft = {};
  for (const s of states) {
    if (claimErrors[s.model] && (s.state === 'submitting' || s.state === 'unknown')) {
      markerLeft[s.model] = (await markerExists(deps.homeDir, batch.batchId, s.model)) === true;
    }
  }
  const models = states.map((s) => {
    const out = { model: s.model, state: s.state };
    if (s.taskId !== undefined) out.taskId = s.taskId;
    if (s.message !== undefined) out.message = s.message;
    // C6: an unknown outcome shows only the fixed text; the server's detail stays in the result file.
    if (s.state === 'unknown') out.message = UNKNOWN_OUTCOME;
    if (s.state === 'submitting') out.message = SUBMITTING_MESSAGE;
    if (claimErrors[s.model] && ['not_started', 'submitting', 'unknown'].includes(s.state)) {
      // This call's marker attempt failed, so this call sent nothing. If a (partial) marker file
      // exists it still blocks sending; never turn this into a "generate it again" hint.
      if (s.state === 'not_started') out.message = claimErrors[s.model];
      else if (markerLeft[s.model]) out.message = `${claimErrors[s.model]} ${markerLeftNote(s.model)}`;
      else out.message = `${claimErrors[s.model]} ${CANNOT_CONFIRM}`;
    }
    // L2: this call sent the model but could not save the answer; on disk it reads as submitting /
    // unknown (the marker stays, so it is never resent). Report what the site answered this time.
    const u = unsaved[s.model];
    // V1: also over a read_error: for a model this call sent, its own outcome always wins here.
    if (u && ['submitting', 'unknown', 'read_error'].includes(s.state)) {
      out.state = u.outcome.state;
      if (u.outcome.taskId !== undefined) out.taskId = u.outcome.taskId;
      else delete out.taskId;
      const base = u.outcome.state === 'unknown' ? UNKNOWN_OUTCOME : u.outcome.message;
      out.message = joinSentences(base, unsavedNote(u.code, u.outcome.taskId));
    }
    return out;
  });
  // Only sealed / stored not_sent models are named; a not_started model (our marker failed, quote
  // not confirmed expired) is never part of the "generate it separately" hint.
  // M4: a model sealed because this or an earlier call was cancelled (L1) keeps its own reason and
  // does not make the batch "expired"; only a not_sent caused by expiry does.
  const allNotSent = models.filter((m) => m.state === 'not_sent');
  const notSubmitted = allNotSent.filter((m) => m.message !== cancelledHint(m.model));
  const expired = notSubmitted.length > 0;
  const status = expired ? 'expired' : (allNotSent.length > 0 ? 'cancelled' : 'ok');
  const result = { batchId: batch.batchId, status, models };
  // W2: the reply always names the next step.
  result.next = `Next: call get_comparison with batchId ${batch.batchId} to check progress and download the results.`;
  // W1: the quote is still valid and no model of it was sent by anyone (every one still not
  // started, e.g. its marker failed): an error, with the retry advice and no get_comparison step.
  if (!expired && status === 'ok' && models.length > 0 && models.every((m) => m.state === 'not_started')) {
    result.status = 'not_sent';
    result.message = nothingSent(batch.expiresAt);
    delete result.next;
    return result;
  }
  if (expired) {
    result.message = expiredHint(
      notSubmitted.map((m) => m.model),
      models.filter((m) => m.state === 'submitted' && m.taskId).map((m) => ({ model: m.model, taskId: m.taskId })),
    );
  }
  return result;
}

// The only flow that spends credits. Follows「防重复扣费的状态机」: one marker per model, created
// exclusively before its single POST; markers are never deleted; no retries anywhere.
// L1: `signal` is the MCP request's cancellation. Once aborted no further model is claimed or sent;
// a POST already in flight is never aborted and its result is recorded.
export async function submitComparison(args, deps, { signal, confirm } = {}) {
  const { apiKey, homeDir } = deps;
  if (typeof apiKey !== 'string' || apiKey === '') throw new QuoteError(MISSING_KEY_MESSAGE);
  const quoteId = args && args.quoteId;
  if (!isValidId(quoteId)) throw new QuoteError('Quote not found. Call quote_comparison first.');
  const hooks = deps.hooks || {};
  const writeResult = deps.writeResult || writeResultFile;
  const api = createApi({ fetch: deps.fetch, postOnce: deps.postOnce, apiKey, baseUrl: deps.baseUrl });

  // F3: one free query before the first marker is created, so a wrong key is refused with nothing
  // created and nothing sent. Only a clear "no auth" answer refuses; anything else continues.
  let probed = false;
  const checkKey = async () => {
    if (probed) return;
    probed = true;
    const auth = await api.checkAuth();
    if (auth === 'ok') return;
    // T1: an outage or an unrecognised answer never continues to a paid request.
    if (auth !== 'rejected') throw new QuoteError(PROBE_UNREACHABLE);
    // G5: only say "nothing was sent" when no record of this comparison exists at all.
    if (await batchRecordsExist(homeDir, quoteId)) throw new QuoteError(keyRejectedWithRecords(quoteId));
    throw new QuoteError(KEY_REJECTED_MESSAGE);
  };

  const ctx = await guarded(async () => {
    const quote = await loadQuote(homeDir, quoteId);
    if (quote === null) {
      // C4: without the quote nothing is ever sent, but if any record exists for this id some models
      // may already have been sent: never tell the user to start over in that case.
      if (await batchRecordsExist(homeDir, quoteId)) throw new QuoteError(recordsWithoutQuote(quoteId));
      throw new QuoteError('Quote not found. Call quote_comparison first.');
    }
    // M1: before anything is created or sent (also when resuming unsent models).
    if (quote.keyFingerprint !== keyFingerprint(apiKey)) {
      // N2: with records, models may already be submitted: never suggest a new quote then.
      if (await batchRecordsExist(homeDir, quoteId)) throw new QuoteError(differentKeyWithRecords(quoteId));
      throw new QuoteError(DIFFERENT_KEY_MESSAGE);
    }
    let batch = await readBatch(homeDir, quoteId);
    if (batch === null) {
      if (isExpired(quote, deps.now())) {
        await hooks.afterBatchMissing?.();
        batch = await readBatch(homeDir, quoteId);
        if (batch === null) {
          if (await batchRecordsExist(homeDir, quoteId)) throw new QuoteError(recordsWithoutBatch(quoteId));
          // N1: make the expiry permanent through the seal path, so a clock rolled back into the
          // quote's validity never sends it and get_comparison shows the same "not submitted".
          // P1: a new quote is suggested only when every model is confirmed sealed as not_sent.
          let sealed;
          try {
            sealed = await ensureBatch(homeDir, quote, {
              apiKey,
              ...(deps.link ? { link: deps.link } : {}), // test-only
              ...(deps.syncDir ? { syncDir: deps.syncDir } : {}), // test-only
              ...(deps.syncFile ? { syncFile: deps.syncFile } : {}), // test-only
            });
          } catch (e) {
            throw new QuoteError(expiryNotRecorded(redactKey(errorWord(e), apiKey)));
          }
          const states = [];
          for (const m of sealed.models) states.push(await sealNotSent(homeDir, sealed, m.model, deps));
          if (states.every((s) => s.state === 'not_sent')) {
            throw new QuoteError('This quote has expired and nothing was submitted. Call quote_comparison for a new quote.');
          }
          return { batch: sealed, states, expired: true, unconfirmed: true };
        }
      } else {
        await checkKey();
        batch = await ensureBatch(homeDir, quote, {
          apiKey,
          ...(deps.link ? { link: deps.link } : {}), // test-only
          ...(deps.syncDir ? { syncDir: deps.syncDir } : {}), // test-only
          ...(deps.syncFile ? { syncFile: deps.syncFile } : {}), // test-only
        });
      }
    }
    if (!sameQuote(quote, batch)) {
      throw new QuoteError('The saved record is invalid (batch does not match its quote).');
    }
    return readStatesJudgeExpiry(homeDir, batch, deps);
  }, apiKey);

  const { batch } = ctx;
  if (ctx.expired) {
    const out = await finish(batch, ctx.states, true, {}, deps);
    if (ctx.unconfirmed && out.models.some((m) => m.state === 'unknown' || m.state === 'submitting')) {
      // P1: a model whose seal could not be confirmed may still be sent by this quote later: never
      // advise a new quote or a separate generation for it.
      for (const m of out.models) if (m.state === 'unknown' || m.state === 'submitting') m.message = CANNOT_CONFIRM;
      const sealedModels = out.models.filter((m) => m.state === 'not_sent').map((m) => m.model);
      out.message = expiryPartlyRecorded(sealedModels);
    }
    return out;
  }

  const claimErrors = {};
  const unsaved = {};
  const notStarted = new Set(ctx.states.filter((s) => s.state === 'not_started').map((s) => s.model));
  if (notStarted.size > 0) {
    await checkKey();
    // U1: `confirm` is only given when the connected client declared MCP elicitation; then the user
    // confirms the models this call would actually send, and only an explicit yes continues.
    if (confirm) {
      const items = batch.models.filter((m) => notStarted.has(m.model))
        .map((m) => ({ model: m.model, label: m.label, estimatedCredits: m.estimatedCredits }));
      const summary = {
        prompt: batch.prompt,
        mediaType: batch.mediaType,
        items,
        totalEstimatedCredits: items.reduce((sum, i) => sum + (Number(i.estimatedCredits) || 0), 0),
        expiresAt: batch.expiresAt,
      };
      let yes;
      try {
        yes = (await confirm(summary)) === true;
      } catch (e) {
        // V2: asking itself failed (protocol error, unsupported mode, ...): not a decline, still
        // nothing is sent.
        throw new QuoteError(couldNotAsk(redactKey(confirmReason(e), apiKey)));
      }
      if (!yes) throw new QuoteError(notConfirmed(batch.expiresAt));
    }
  }

  await Promise.allSettled(batch.models.filter((m) => notStarted.has(m.model)).map(async (item) => {
    const { model } = item;
    await hooks.beforeClaim?.(model);
    if (signal?.aborted) return; // not claimed: stays not started, the quote can be submitted again
    const claim = await tryClaim(homeDir, batch.batchId, model, deps.now(), claimOptions(deps));
    if (!claim.ok) {
      if (claim.reason === 'error') claimErrors[model] = claimFailedMessage(model, redactKey(errorWord(claim.error), apiKey));
      return; // taken by another call, or no marker could be made: nothing is sent
    }
    // Expiry is one-way: re-check after the marker exists and before sending.
    if (isExpired(batch, deps.now())) {
      await writeResult(homeDir, batch.batchId, model, { state: 'not_sent', message: notSentHint(model) }, { apiKey });
      return;
    }
    // L1: cancelled after this marker was made but before its POST: seal it as not sent (the marker
    // stays, so it is never sent later).
    if (signal?.aborted) {
      await writeResult(homeDir, batch.batchId, model, { state: 'not_sent', message: cancelledHint(model) }, { apiKey });
      return;
    }
    const r = await api.generate({
      schemaVersion: 1,
      mediaType: batch.mediaType,
      model,
      prompt: batch.prompt,
      scene: item.scene,
      options: item.options,
    });
    // If this write fails the marker stays without a result: submitting now, unknown later, never
    // resent. L2: this reply still carries the site's answer (state, task id) from memory.
    const outcome = composeResult(model, r);
    try {
      await writeResult(homeDir, batch.batchId, model, outcome, { apiKey });
    } catch (e) {
      unsaved[model] = { outcome, code: redactKey(errorWord(e), apiKey) || 'error' };
    }
  }));

  // Judge expiry first, then re-read (same order as readStatesJudgeExpiry).
  let judgedExpired;
  let states;
  try {
    judgedExpired = isExpired(batch, deps.now());
    states = await readAllStates(homeDir, batch, deps);
  } catch (e) {
    throw new QuoteError(postSendReadFailed(redactKey(errorWord(e), apiKey)));
  }
  try {
    return await finish(batch, states, judgedExpired, claimErrors, deps, unsaved);
  } catch (e) {
    throw new QuoteError(postSendReadFailed(redactKey(errorWord(e), apiKey)));
  }
}

// ---------- get_comparison ----------

const COMPARISON_NOT_FOUND = 'Comparison not found. Use the batchId returned by submit_comparison.';
// Statuses after which nothing more will change for this cell. not_sent covers "quote expired and
// still no marker after the re-read" (ruling P5); not_submitted (unexpired, not started) is not complete.
// url_rejected (W4): pixzoo.ai returned a result address that carries the key; it is never fetched
// and querying again cannot change that, so it is final.
const FINAL_STATUSES = new Set(['done', 'failed', 'canceled', 'rejected', 'unknown', 'not_sent', 'url_rejected', 'too_large', 'unsupported_format']);
const HAS_URLS = new Set(['done', 'download_failed', 'url_rejected', 'too_large', 'unsupported_format']);
const MAX_LOCAL_FILES = MAX_RESULT_INDEX;

// Name of an already-downloaded `<base>.<ext>` in dir, or null.
async function existingFile(dir, base) {
  for (const ext of ALLOWED_EXTENSIONS) {
    const name = `${base}.${ext}`;
    // K3: a 0-byte file is a broken earlier download, not a result: download it again.
    // U2: so is a file whose first bytes do not match its type.
    if (await fileMatchesSignature(path.join(dir, name), ext)) return name;
  }
  return null;
}

// Files downloaded by earlier calls for this model (kept on the page when this query did not finish).
async function localFiles(dir, model) {
  const files = [];
  for (let i = 1; i <= MAX_LOCAL_FILES; i++) {
    const name = await existingFile(dir, resultBaseName(model, i));
    if (name) files.push(name); // a missing index does not hide later ones
  }
  return files;
}

// Downloads each result URL once (skips files already on disk). Any failure, including a URL that
// contains the key (never fetched), makes the cell download_failed; other URLs are still tried.
// T2: a result over the size cap leaves `<base>.too-large` in the output folder, so later queries
// report it again without downloading.
const tooLargeMarker = (destDir, base) => path.join(destDir, `${base}.too-large`);
// W2: same for a result in a format the page cannot show.
const unsupportedMarker = (destDir, base) => path.join(destDir, `${base}.unsupported`);

async function downloadAll(urls, model, destDir, deps) {
  const files = [];
  let ok = true;
  let keyInUrl = false;
  let tooLarge = false;
  let unsupported = false;
  for (let i = 0; i < Math.min(urls.length, MAX_RESULT_INDEX); i++) { // M2: names stay unique up to this index
    if (urlContainsKey(urls[i], deps.apiKey)) {
      keyInUrl = true;
      continue;
    }
    const base = resultBaseName(model, i + 1);
    if (await fs.access(tooLargeMarker(destDir, base)).then(() => true, () => false)) {
      tooLarge = true;
      continue;
    }
    if (await fs.access(unsupportedMarker(destDir, base)).then(() => true, () => false)) {
      unsupported = true;
      continue;
    }
    const have = await existingFile(destDir, base);
    if (have) {
      files.push(have);
      continue;
    }
    try {
      const r = await downloadResult(
        {
          // P2: downloads use the pinned transport unless a test injects one (downloadFetch).
          ...(deps.downloadFetch ? { fetch: deps.downloadFetch } : {}),
          apiKey: deps.apiKey, trustedOrigin: deps.baseUrl, ...(deps.lookup ? { lookup: deps.lookup } : {}),
          ...(deps.maxDownloadBytes ? { maxBytes: deps.maxDownloadBytes } : {}), // test-only
        }, urls[i], destDir, base,
      );
      files.push(path.basename(r.file));
    } catch (e) {
      // N4: an address on a local or private network is rejected for safety, like a key in the URL
      // (W4): final, querying again cannot change it.
      // Q3: a key found in the URL or in a redirect hop is just as final.
      if (e instanceof PrivateAddressError || e instanceof KeyInUrlError) keyInUrl = true;
      else if (e instanceof TooLargeError) {
        tooLarge = true;
        await fs.mkdir(destDir, { recursive: true, mode: DIR_MODE })
          .then(() => fs.writeFile(tooLargeMarker(destDir, base), '', { mode: FILE_MODE }))
          .catch(() => {}); // without the marker the next query only tries (and refuses) again
      } else if (e instanceof UnsupportedFormatError) {
        unsupported = true;
        await fs.mkdir(destDir, { recursive: true, mode: DIR_MODE })
          .then(() => fs.writeFile(unsupportedMarker(destDir, base), '', { mode: FILE_MODE }))
          .catch(() => {});
      } else ok = false;
    }
  }
  return { ok, keyInUrl, tooLarge, unsupported, files };
}

// One page cell per model. Messages stored in result files are already composed (ruling P3) and are
// passed through verbatim; failed cells carry only the site's raw reason (renderReport adds the rest).
async function buildCell(state, item, { api, destDir, deps }) {
  const cell = {
    model: state.model,
    label: (item && item.label) || state.model,
    estimatedCredits: item ? item.estimatedCredits : undefined,
    status: 'unknown',
  };
  if (state.taskId !== undefined) cell.taskId = state.taskId;
  switch (state.state) {
    case 'submitted': {
      const q = await api.query(state.taskId); // exactly one query per task per call
      if (q.status === 'done') {
        cell.urls = q.urls;
        const { ok, keyInUrl, tooLarge, unsupported, files } = await downloadAll(q.urls, state.model, destDir, deps);
        cell.files = files;
        // A transient download failure stays retryable; otherwise a key-carrying address is final (W4).
        if (!ok) {
          cell.status = 'download_failed';
          cell.reason = DOWNLOAD_FAILED;
        } else if (unsupported) {
          cell.status = 'unsupported_format';
          cell.reason = UNSUPPORTED_FORMAT;
        } else if (tooLarge) {
          cell.status = 'too_large';
          cell.reason = TOO_LARGE;
        } else if (keyInUrl) {
          cell.status = 'url_rejected';
          cell.reason = URL_REJECTED;
        } else {
          cell.status = 'done';
        }
      } else {
        cell.status = q.status; // running / failed / canceled / no_output / unknown_status / query_error
        if (q.status === 'failed') cell.reason = q.reason;
        const files = await localFiles(destDir, state.model);
        if (files.length) cell.files = files;
      }
      break;
    }
    case 'rejected':
    case 'not_sent':
      cell.status = state.state;
      cell.reason = state.message;
      break;
    case 'unknown':
      break; // C6: only the fixed UNKNOWN_OUTCOME text is shown (renderReport / cellText)
    case 'submitting':
      cell.status = 'submitting';
      break;
    case 'read_error':
      cell.status = 'read_error'; // T3: retryable, never final
      cell.reason = state.message;
      break;
    case 'not_started':
      cell.status = 'not_submitted'; // only reached while the quote is unexpired
      break;
    default:
      break; // unknown
  }
  return cell;
}

function replyCell(cell, destDir, apiKey) {
  const out = { model: cell.model, status: cell.status, estimatedCredits: cell.estimatedCredits };
  if (cell.taskId !== undefined) out.taskId = cell.taskId;
  if (HAS_URLS.has(cell.status) && Array.isArray(cell.urls)) out.urls = cell.urls.map((u) => redactUrl(u, apiKey));
  if (Array.isArray(cell.files) && cell.files.length) out.files = cell.files.map((f) => path.join(destDir, f));
  const text = cellText(cell);
  if (text) out.reason = text;
  return out;
}

const BATCH_DAMAGED = (id, missing) => `The batch record for ${id} is ${missing ? 'missing' : 'damaged'}, so this call checked nothing on pixzoo.ai, `
  + 'downloaded nothing and sent nothing. The task ids saved on this computer are listed below; '
  + 'see them in your task history at https://pixzoo.ai/activity/ai-tasks/.';
// S2: neither batch.json nor the quote file can be read, so nobody can be shown the saved records.
const OWNER_UNVERIFIED = 'The saved records for this comparison are damaged and its owner cannot be verified; '
  + 'check your task history at https://pixzoo.ai/activity/ai-tasks/.';
const DAMAGED_TASK = (taskId) => `Submitted as task ${taskId}. Not checked because the batch record is damaged; `
  + 'see your task history at https://pixzoo.ai/activity/ai-tasks/.';

// R1/S2/S3: rethrows `cause` when there is nothing to report (no markers, no results). Ownership is
// checked first against every record that is still intact (batch.json and/or the quote file); when
// none is, nothing is disclosed.
async function damagedReport(homeDir, batchId, apiKey, cause, { missing = false } = {}) {
  const records = await readSavedRecords(homeDir, batchId);
  if (records.length === 0) throw cause;
  const intact = [];
  const batch = await readBatchRecord(homeDir, batchId).catch(() => null);
  if (batch) intact.push({ fp: batch.keyFingerprint, items: batch.models });
  const quote = await loadQuote(homeDir, batchId).catch(() => null);
  if (quote) intact.push({ fp: quote.keyFingerprint, items: quote.items });
  if (intact.length === 0) throw new QuoteError(OWNER_UNVERIFIED);
  const mine = keyFingerprint(apiKey);
  if (intact.some((r) => r.fp !== mine)) throw new QuoteError(OTHER_KEY_COMPARISON);
  const byName = new Map();
  for (const r of intact) for (const i of r.items) byName.set(safeName(i.model), i.model);
  return {
    batchId,
    complete: false,
    damaged: true,
    note: BATCH_DAMAGED(batchId, missing),
    page: null,
    models: records.map((r) => {
      const model = byName.get(r.name) || r.name;
      if (r.taskId) return { model, status: 'not_checked', taskId: r.taskId, reason: DAMAGED_TASK(r.taskId) };
      if (r.state === 'not_sent') return { model, status: 'not_sent', reason: 'Not submitted.' };
      return { model, status: 'unknown', reason: UNKNOWN_OUTCOME };
    }),
  };
}

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PAGE_LOCK = '.page.lock';
const PAGE_STATE = '.page-state.json';
const PAGE_LOCK_STALE_MS = 60 * 1000;
const PAGE_LOCK_TRIES = 100;
const PAGE_LOCK_WAIT_MS = 50;

// R2: exclusive lock file per batch page (open 'wx'), brief retries, stale locks are taken over.
// S4: every attempt counts against PAGE_LOCK_TRIES and every retry waits, including after a stale
// lock that could not be removed; after the cap the page is skipped (EBUSY), the reply is kept.
async function withPageLock(dir, { sleep, unlink = fs.unlink }, work) {
  await fs.mkdir(dir, { recursive: true, mode: DIR_MODE });
  const lock = path.join(dir, PAGE_LOCK);
  for (let i = 0; ; i += 1) {
    try {
      const h = await fs.open(lock, 'wx', FILE_MODE);
      await h.close();
      break;
    } catch (e) {
      if (!e || e.code !== 'EEXIST') throw e;
      const st = await fs.stat(lock).catch(() => null);
      if (st && Date.now() - st.mtimeMs > PAGE_LOCK_STALE_MS) await unlink(lock).catch(() => {});
      if (i + 1 >= PAGE_LOCK_TRIES) throw Object.assign(new Error('page busy'), { code: 'EBUSY' });
      await sleep(PAGE_LOCK_WAIT_MS);
    }
  }
  try {
    return await work();
  } finally {
    await fs.unlink(lock).catch(() => {});
  }
}

const PAGE_BUSY = 'The local page was not updated because another call is updating it (or an old lock file could not be removed); call get_comparison again to refresh it.';

const finality = (c) => (FINAL_STATUSES.has(c.status) ? 1 : 0);

// R2: per model, a final status beats a non-final one; otherwise the call that started later wins.
async function mergePageState(dir, view, seenAt, apiKey) {
  const file = path.join(dir, PAGE_STATE);
  let saved = [];
  try {
    const data = JSON.parse(await fs.readFile(file, 'utf8'));
    if (data && Array.isArray(data.cells)) saved = data.cells.filter((c) => c && typeof c.model === 'string');
  } catch {
    saved = [];
  }
  const old = new Map(saved.map((c) => [c.model, c]));
  const cells = view.cells.map((c) => {
    const mine = { ...c, seenAt };
    const prev = old.get(c.model);
    if (!prev) return mine;
    const a = finality(mine);
    const b = finality(prev);
    if (a !== b) return a > b ? mine : prev;
    return (typeof prev.seenAt === 'number' && prev.seenAt > seenAt) ? prev : mine;
  });
  await writeTextAtomic(file, JSON.stringify({ cells }), { apiKey });
  return {
    ...view,
    complete: cells.every((c) => FINAL_STATUSES.has(c.status)),
    cells: cells.map(({ seenAt: _s, ...c }) => c),
  };
}

// Never sends a generation request. The only thing it may write to the batch is a seal (marker +
// not_sent result) for a model of an expired quote that it is about to report as not submitted (C3).
export async function getComparison(args, deps) {
  const { apiKey, homeDir, outDir } = deps;
  if (typeof apiKey !== 'string' || apiKey === '') throw new QuoteError(MISSING_KEY_MESSAGE);
  const batchId = args && args.batchId;
  if (!isValidId(batchId)) throw new QuoteError(COMPARISON_NOT_FOUND);
  const seenAt = deps.now(); // R2: when this call started looking
  const hooks = deps.hooks || {};

  let damaged;
  const { batch, states } = await guarded(async () => {
    let found;
    try {
      found = await readBatch(homeDir, batchId);
    } catch (e) {
      // R1: batch.json is damaged. Saved task ids must still be reported (read-only, nothing sent).
      damaged = await damagedReport(homeDir, batchId, apiKey, e);
      return {};
    }
    if (found === null) {
      // S3: batch.json is gone but saved records exist: report them if the quote proves ownership.
      damaged = await damagedReport(homeDir, batchId, apiKey, new QuoteError(COMPARISON_NOT_FOUND), { missing: true });
      return {};
    }
    // N3: another key may not query, read results, download or write anything for this batch.
    if (found.keyFingerprint !== keyFingerprint(apiKey)) throw new QuoteError(OTHER_KEY_COMPARISON);
    // Reads states, judges expiry, re-reads when expired; still-not-started then becomes not_sent.
    return readStatesJudgeExpiry(homeDir, found, deps);
  }, apiKey);
  if (damaged) return redactDeep(damaged, apiKey);

  const api = createApi({ fetch: deps.fetch, postOnce: deps.postOnce, apiKey, baseUrl: deps.baseUrl });
  const destDir = path.join(outDir, batchId);
  const items = new Map(batch.models.map((m) => [m.model, m]));
  const cells = await Promise.all(states.map((s) => buildCell(s, items.get(s.model), { api, destDir, deps })));
  const complete = cells.every((c) => FINAL_STATUSES.has(c.status));

  const result = {
    batchId,
    complete,
    page: null,
    models: cells.map((c) => replyCell(c, destDir, apiKey)),
  };

  // P4: write whenever a cell has result URLs; keep refreshing a page that already exists.
  const pageFile = path.join(destDir, 'index.html');
  const pageExists = await fs.access(pageFile).then(() => true, () => false);
  if (cells.some((c) => HAS_URLS.has(c.status)) || pageExists) {
    const view = {
      batchId,
      prompt: batch.prompt,
      mediaType: batch.mediaType,
      createdAt: batch.createdAt,
      complete,
      // P13: the page shows local file names only, never remote URLs.
      cells: cells.map(({ urls, ...c }) => c),
    };
    await hooks.beforePageWrite?.(); // test-only
    try {
      // R2: one writer at a time per batch, and the page is rebuilt from the latest saved page state,
      // so an older call finishing late can never move a model (or the page) backwards.
      await withPageLock(destDir, {
        sleep: deps.sleep || defaultSleep,
        ...(deps.pageLockUnlink ? { unlink: deps.pageLockUnlink } : {}), // test-only
      }, async () => {
        const merged = await mergePageState(destDir, view, seenAt, apiKey);
        await writeTextAtomic(pageFile, renderReport(merged, { apiKey }), { apiKey });
      });
      result.page = pageFile;
    } catch (e) {
      result.pageError = e && e.code === 'EBUSY' ? PAGE_BUSY : `Could not write the local page (${errorWord(e)}).`;
    }
  }
  return redactDeep(result, apiKey);
}
