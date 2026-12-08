import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getComparison, submitComparison } from '../src/compare.js';
import { QuoteError } from '../src/catalog.js';
import { UNKNOWN_OUTCOME, AUTH_PROBE_TASK_ID } from '../src/api.js';
import { saveQuote, QUOTE_TTL_MS, keyFingerprint } from '../src/quotes.js';
import { ensureBatch, writeResult } from '../src/batch.js';
import { safeName } from '../src/names.js';
import { modesUnder, assertOwnerOnly, fakeRequest } from './helpers.mjs';
import { createPinnedFetch } from '../src/download.js';
import {
  MISSING_KEY_MESSAGE, REFUND_NOTE, DOWNLOAD_FAILED, URL_REJECTED, rejectedHint, taskFailedHint, notSentHint, noOutputHint,
} from '../src/report.js';
import {
  tmpDirs, fakeFetch, makeDeps, fixedClock, startFakeSite, writeFixtureBatch, writeClaim,
  listFilesRecursive, CANARY_KEY, postOnceVia,
} from './helpers.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const CHILD = path.join(here, 'fixtures', 'submit-child.mjs');
const ID = 'q_0123456789abcdef';
const BASE = 'https://pixzoo.test';
// Claim age uses min(createdAt, file mtime) (ruling T5c / T7b): clocks stay near real time and
// hand-written claims get mtime = createdAt.
const T0 = Math.floor(Date.now() / 1000) * 1000;
const EXP = T0 + QUOTE_TTL_MS;
const NEW_CMP = 'Start a new comparison';

const ITEMS = {
  'gpt-image-2': { model: 'gpt-image-2', label: 'GPT Image 2', scene: 'text-to-image', options: { resolution: '1K' }, estimatedCredits: 1 },
  'nano-banana-2': { model: 'nano-banana-2', label: 'Nano Banana 2', scene: 'text-to-image', options: { resolution: '1K', aspectRatio: '1:1' }, estimatedCredits: 2 },
  'seedream-5.0': { model: 'seedream-5.0', label: 'Seedream 5.0', scene: 'text-to-image', options: { resolution: '1K' }, estimatedCredits: 2 },
  'z-image-turbo': { model: 'z-image-turbo', label: 'Z Image Turbo', scene: 'text-to-image', options: {}, estimatedCredits: 1 },
};
const A = 'nano-banana-2';
const B = 'gpt-image-2';
const C = 'seedream-5.0';
const D = 'z-image-turbo';

function quoteObj(models, base = T0) {
  const items = models.map((m) => ITEMS[m]);
  return {
    quoteId: ID, prompt: 'a red fox in snow', mediaType: 'image', createdAt: base, expiresAt: base + QUOTE_TTL_MS,
    items, totalEstimatedCredits: items.reduce((s, i) => s + i.estimatedCredits, 0),
    keyFingerprint: keyFingerprint(CANARY_KEY), // M1: quotes are bound to the key that submits them
  };
}
function batchFrom(q) {
  const { quoteId, items, totalEstimatedCredits, ...rest } = q;
  return { ...rest, batchId: quoteId, models: items };
}

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
// U2: a real PNG signature plus a few bytes (saved bytes must match their type).
const PNG_BYTES = [137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3];
const png = () => new Response(new Uint8Array(PNG_BYTES), { status: 200, headers: { 'content-type': 'image/png' } });
const htmlPage = () => new Response('<html>login</html>', { status: 200, headers: { 'content-type': 'text/html' } });

const success = (...urls) => ({ status: 'success', outputImages: urls });
const processing = () => ({ status: 'processing' });
const failed = (msg) => ({ status: 'failed', taskInfo: JSON.stringify({ errorMessage: msg }) });

// Fake pixzoo.ai: query answers come from `tasks[taskId]` (mutable between calls), downloads from `files[url]`.
// Any generate request is counted (getComparison must never send one).
function site(tasks = {}, files = {}) {
  const queries = [];
  const gets = {};
  let generates = 0;
  const f = fakeFetch(async (url, init) => {
    if (url === `${BASE}/api/ai/generate/`) {
      generates += 1;
      return json(500, { code: -1 });
    }
    if (url === `${BASE}/api/ai/query/`) {
      const { taskId } = JSON.parse(init.body);
      queries.push(taskId);
      const t = tasks[taskId];
      if (!t) return json(200, { code: -1, message: 'task not found' });
      return json(200, { code: 0, data: { id: taskId, ...t } });
    }
    gets[url] = (gets[url] || 0) + 1;
    const h = files[url];
    return h ? h() : new Response('missing', { status: 404 });
  });
  f.queries = queries;
  f.gets = gets;
  f.generates = () => generates;
  return f;
}

async function claimAt(homeDir, model, createdAt) {
  const file = await writeClaim(homeDir, ID, safeName(model), createdAt);
  await fs.utimes(file, createdAt / 1000, createdAt / 1000);
  return file;
}
async function submitted(homeDir, model, taskId) {
  await claimAt(homeDir, model, T0 + 500);
  await writeResult(homeDir, ID, model, { state: 'submitted', taskId });
}
async function withResult(homeDir, model, result) {
  await claimAt(homeDir, model, T0 + 500);
  await writeResult(homeDir, ID, model, result);
}

async function setup({ models = [A, B], clockAt = T0 + 1000, tasks = {}, files = {}, over = {} } = {}) {
  const dirs = await tmpDirs();
  const saved = await saveQuote(dirs.homeDir, quoteObj(models));
  await ensureBatch(dirs.homeDir, saved);
  const clock = fixedClock(clockAt);
  const fetch = site(tasks, files);
  const deps = makeDeps({ fetch, downloadFetch: fetch, now: clock.now, ...dirs, baseUrl: BASE, ...over });
  return { dirs, clock, fetch, deps, tasks, files };
}

const cellOf = (r, m) => r.models.find((x) => x.model === m);
const outPath = (dirs, ...p) => path.join(dirs.outDir, ID, ...p);
const exists = (p) => fs.access(p).then(() => true, () => false);
const count = (text, needle) => text.split(needle).length - 1;
const readPage = (dirs) => fs.readFile(outPath(dirs, 'index.html'), 'utf8');

async function snapshot(dir) {
  const out = {};
  for (const f of await listFilesRecursive(dir)) out[path.relative(dir, f)] = await fs.readFile(f, 'utf8');
  return out;
}

// ---------- queries ----------

test('每个任务每次只查一次', async () => {
  const { dirs, deps, fetch } = await setup({
    models: [A, B, C],
    tasks: { tA: processing(), tB: processing(), tC: processing() },
  });
  await submitted(dirs.homeDir, A, 'tA');
  await submitted(dirs.homeDir, B, 'tB');
  await submitted(dirs.homeDir, C, 'tC');
  const r = await getComparison({ batchId: ID }, deps);
  assert.equal(fetch.queries.length, 3);
  assert.deepEqual([...fetch.queries].sort(), ['tA', 'tB', 'tC']);
  for (const [m, t] of [[A, 'tA'], [B, 'tB'], [C, 'tC']]) {
    assert.equal(cellOf(r, m).status, 'running');
    assert.equal(cellOf(r, m).taskId, t);
  }
  assert.equal(r.complete, false);
  assert.equal(fetch.generates(), 0);
});

test('出完的下载并生成网页', async () => {
  const urlA = `${BASE}/task/output/a.png`;
  const { dirs, deps, fetch } = await setup({
    models: [A, B, C],
    tasks: { tA: success(urlA), tB: processing(), tC: failed('Content blocked') },
    files: { [urlA]: png },
  });
  await submitted(dirs.homeDir, A, 'tA');
  await submitted(dirs.homeDir, B, 'tB');
  await submitted(dirs.homeDir, C, 'tC');
  const r = await getComparison({ batchId: ID }, deps);
  assert.ok(await exists(outPath(dirs, 'nano-banana-2-1.png')));
  assert.equal(r.page, outPath(dirs, 'index.html'));
  const html = await readPage(dirs);
  assert.ok(html.includes('Generating, check again later'));
  assert.ok(html.includes('Content blocked'));
  assert.ok(html.includes('src="nano-banana-2-1.png"'));
  assert.ok(!/已退回|\brefunded\b/i.test(html));
  assert.equal(count(html, taskFailedHint(C)), 1);
  assert.equal(r.complete, false);
  assert.equal(cellOf(r, A).status, 'done');
  assert.deepEqual(cellOf(r, A).urls, [urlA]);
  assert.equal(cellOf(r, B).status, 'running');
  assert.equal(cellOf(r, C).status, 'failed');
  const reply = JSON.stringify(r);
  assert.ok(reply.includes('Content blocked'));
  assert.equal(count(reply, taskFailedHint(C)), 1);
  assert.ok(!/已退回|\brefunded\b/i.test(reply));
  assert.ok(!reply.includes(NEW_CMP) && !html.includes(NEW_CMP));
  // The page shows local file names only, never remote URLs (ruling P13).
  assert.ok(!html.includes(urlA));
  assert.equal(fetch.generates(), 0);
});

test('已下载的不重下', async () => {
  const urlA = `${BASE}/task/output/a.png`;
  const urlB = `${BASE}/task/output/b.png`;
  const { dirs, deps, fetch, tasks } = await setup({
    tasks: { tA: success(urlA), tB: processing() },
    files: { [urlA]: png, [urlB]: png },
  });
  await submitted(dirs.homeDir, A, 'tA');
  await submitted(dirs.homeDir, B, 'tB');
  const r1 = await getComparison({ batchId: ID }, deps);
  assert.equal(r1.complete, false);
  assert.equal(fetch.gets[urlA], 1);
  assert.ok(!(await readPage(dirs)).includes('Completed'));
  tasks.tB = success(urlB);
  const r2 = await getComparison({ batchId: ID }, deps);
  assert.equal(fetch.gets[urlA], 1, 'A must not be downloaded again');
  assert.equal(fetch.gets[urlB], 1);
  assert.ok(await exists(outPath(dirs, `${safeName(B)}-1.png`)));
  assert.equal(r2.complete, true);
  assert.equal(cellOf(r2, A).status, 'done');
  assert.equal(cellOf(r2, B).status, 'done');
  assert.ok((await readPage(dirs)).includes('Completed'));
  assert.equal(fetch.generates(), 0);
});

test('下载失败不算任务失败', async () => {
  const urlA = `${BASE}/task/output/a.png`;
  const { dirs, deps, fetch } = await setup({
    tasks: { tA: success(urlA), tB: processing() },
    files: { [urlA]: htmlPage },
  });
  await submitted(dirs.homeDir, A, 'tA');
  await submitted(dirs.homeDir, B, 'tB');
  const r = await getComparison({ batchId: ID }, deps);
  assert.equal(cellOf(r, A).status, 'download_failed');
  assert.equal(cellOf(r, A).reason, DOWNLOAD_FAILED);
  assert.deepEqual(cellOf(r, A).urls, [urlA]);
  assert.equal(r.complete, false);
  // P4: the page is written whenever a cell has result URLs, even when no download succeeded.
  assert.ok(r.page);
  const html = await readPage(dirs);
  assert.ok(html.includes(DOWNLOAD_FAILED));
  assert.ok(!html.includes(REFUND_NOTE));
  assert.ok(!JSON.stringify(r).includes(REFUND_NOTE));
  assert.ok(!(await listFilesRecursive(path.join(dirs.outDir, ID))).some((f) => f.endsWith('.png')));
  assert.equal(fetch.generates(), 0);
});

test('提交途中另一个客户端查结果显示提交中', async () => {
  const dirs = await tmpDirs();
  await saveQuote(dirs.homeDir, quoteObj([A, B]));
  let received;
  const gotOne = new Promise((resolve) => { received = resolve; });
  const releases = [];
  let generates = 0;
  let queries = 0;
  const fetch = fakeFetch((url, init) => {
    if (url.endsWith('/api/ai/generate/')) {
      generates += 1;
      const { model } = JSON.parse(init.body);
      return new Promise((resolve) => {
        releases.push(() => resolve(json(200, { code: 0, data: { id: `task-${model}`, status: 'pending' } })));
        if (releases.length === 2) received();
      });
    }
    // submit's free key check (F3) is not a result query
    if (url.endsWith('/api/ai/query/') && JSON.parse(init.body).taskId === AUTH_PROBE_TASK_ID) {
      return json(200, { code: -1, message: 'task not found' });
    }
    if (url.endsWith('/api/ai/query/')) queries += 1;
    return json(404, { code: -1 });
  });
  const deps = makeDeps({ fetch, postOnce: postOnceVia(fetch), now: () => T0 + 1000, ...dirs, baseUrl: BASE });
  const pending = submitComparison({ quoteId: ID }, deps);
  let r;
  try {
    await gotOne;
    r = await getComparison({ batchId: ID }, deps);
    assert.equal(cellOf(r, A).status, 'submitting');
    assert.equal(cellOf(r, B).status, 'submitting');
    assert.equal(r.complete, false);
    assert.equal(r.page, null);
    assert.ok(!JSON.stringify(r).includes('generate_media'));
    assert.equal(queries, 0);
    assert.equal(generates, 2);
  } finally {
    // Always release the held requests so a failing assertion fails fast instead of hanging.
    for (const release of releases) release();
  }
  const s = await pending;
  assert.equal(s.status, 'ok');
  assert.equal(generates, 2);
});

test('rejected、unknown、submitting、not_sent 不查接口', async () => {
  const { dirs, deps, fetch } = await setup({ models: [A, B, C, D] });
  await withResult(dirs.homeDir, A, { state: 'rejected', message: `insufficient credits ${rejectedHint(A)}` });
  await withResult(dirs.homeDir, B, { state: 'unknown', message: UNKNOWN_OUTCOME, detail: 'HTTP 200: Generation request failed' });
  await claimAt(dirs.homeDir, C, T0 + 500); // submitting: marker, no result, young
  await withResult(dirs.homeDir, D, { state: 'not_sent', message: notSentHint(D) });
  const r = await getComparison({ batchId: ID }, deps);
  assert.equal(fetch.calls.length, 0);
  assert.equal(cellOf(r, A).status, 'rejected');
  assert.equal(cellOf(r, B).status, 'unknown');
  assert.equal(cellOf(r, C).status, 'submitting');
  assert.equal(cellOf(r, D).status, 'not_sent');
  assert.equal(r.complete, false); // only because C is still submitting
  assert.equal(r.page, null);
  const reply = JSON.stringify(r);
  // P3: stored, already-composed messages are used verbatim; each hint exactly once.
  assert.equal(count(reply, rejectedHint(A)), 1);
  assert.equal(count(reply, notSentHint(D)), 1);
  // C6: the server's detail stays in the result file only; the user sees the fixed text.
  assert.ok(!reply.includes('Generation request failed'));
  assert.ok(reply.includes(UNKNOWN_OUTCOME));
  // generate_media only in A's and D's own hints, never for the unknown or submitting cells.
  assert.ok(!JSON.stringify(cellOf(r, B)).includes('generate_media'));
  assert.ok(!JSON.stringify(cellOf(r, C)).includes('generate_media'));
  assert.ok(!reply.includes(NEW_CMP));

  // Without the submitting model, rejected + unknown + not_sent all count as complete.
  const e = await setup({ models: [A, B, D] });
  await withResult(e.dirs.homeDir, A, { state: 'rejected', message: `insufficient credits ${rejectedHint(A)}` });
  await withResult(e.dirs.homeDir, B, { state: 'unknown', message: UNKNOWN_OUTCOME });
  await withResult(e.dirs.homeDir, D, { state: 'not_sent', message: notSentHint(D) });
  const r2 = await getComparison({ batchId: ID }, e.deps);
  assert.equal(e.fetch.calls.length, 0);
  assert.equal(r2.complete, true);
});

test('成功但无地址', async () => {
  const urlB = `${BASE}/task/output/b.png`;
  const { dirs, deps } = await setup({
    tasks: { tA: success(), tB: success(urlB) },
    files: { [urlB]: png },
  });
  await submitted(dirs.homeDir, A, 'tA');
  await submitted(dirs.homeDir, B, 'tB');
  const r = await getComparison({ batchId: ID }, deps);
  const a = cellOf(r, A);
  assert.equal(a.status, 'no_output');
  assert.equal(a.taskId, 'tA');
  assert.equal(a.reason, noOutputHint('tA'));
  assert.equal(a.urls, undefined);
  assert.equal(r.complete, false);
  assert.ok(!JSON.stringify(a).includes('generate_media'));
  const html = await readPage(dirs);
  assert.ok(html.includes(noOutputHint('tA')));
  assert.ok(!JSON.stringify(r).includes(NEW_CMP));
  assert.ok(!html.includes(NEW_CMP));
  assert.ok(!html.includes('generate_media'));
});

test('一项成功、一项余额不足', async () => {
  const urlA = `${BASE}/task/output/a.png`;
  const { dirs, deps } = await setup({ tasks: { tA: success(urlA) }, files: { [urlA]: png } });
  await submitted(dirs.homeDir, A, 'tA');
  // The result file already holds the composed message (as submitComparison writes it).
  await withResult(dirs.homeDir, B, { state: 'rejected', message: `Insufficient credits ${rejectedHint(B)}` });
  const r = await getComparison({ batchId: ID }, deps);
  assert.equal(cellOf(r, A).status, 'done');
  assert.equal(cellOf(r, B).status, 'rejected');
  assert.equal(r.complete, true);
  const reply = JSON.stringify(r);
  const html = await readPage(dirs);
  for (const text of [reply, html]) {
    assert.ok(!text.includes(NEW_CMP));
    assert.equal(count(text, 'generate_media'), 1);
    assert.equal(count(text, rejectedHint(B)), 1);
    assert.ok(!text.includes(rejectedHint(A)));
  }
  assert.ok(JSON.stringify(cellOf(r, B)).includes('generate_media'));
  assert.ok(!JSON.stringify(cellOf(r, A)).includes('generate_media'));
  assert.ok(html.includes('Completed'));
});

test('报价没过期时未开始不算完成，过期后算', async () => {
  const urlA = `${BASE}/task/output/a.png`;
  const { dirs, deps, clock, fetch } = await setup({ tasks: { tA: success(urlA) }, files: { [urlA]: png } });
  await submitted(dirs.homeDir, A, 'tA');
  const r1 = await getComparison({ batchId: ID }, deps);
  assert.equal(cellOf(r1, B).status, 'not_submitted');
  assert.equal(cellOf(r1, B).reason, 'Not submitted');
  assert.ok(!JSON.stringify(cellOf(r1, B)).includes('generate_media'));
  assert.equal(r1.complete, false);
  clock.advance(QUOTE_TTL_MS);
  const r2 = await getComparison({ batchId: ID }, deps);
  assert.equal(cellOf(r2, B).status, 'not_sent');
  assert.equal(cellOf(r2, B).reason, notSentHint(B));
  assert.equal(r2.complete, true);
  const html = await readPage(dirs);
  assert.equal(count(html, notSentHint(B)), 1);
  assert.ok(html.includes('Completed'));
  assert.equal(fetch.generates(), 0);
  // C3: naming B as not sent seals it: a marker plus a permanent not_sent result.
  assert.ok(await exists(path.join(dirs.homeDir, 'batches', ID, `${safeName(B)}.claim`)));
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dirs.homeDir, 'batches', ID, `${safeName(B)}.result.json`), 'utf8')),
    { state: 'not_sent', message: notSentHint(B) });
});

test('C3: get seals an expired, unclaimed model; rolling the clock back never sends it', async () => {
  const { dirs, deps } = await setup({ clockAt: EXP + 1 });
  await submitted(dirs.homeDir, A, 'tA');
  const r = await getComparison({ batchId: ID }, deps);
  assert.equal(cellOf(r, B).status, 'not_sent');
  // Clock rolled back into the quote's validity: submit must not send the sealed model.
  const posts = postOnceVia(fakeFetch(() => json(200, { code: 0, data: { id: 'should-not-happen' } })));
  const r2 = await submitComparison({ quoteId: ID }, { ...deps, now: () => T0 + 1000, postOnce: posts });
  assert.equal(posts.calls.length, 0);
  assert.equal(r2.models.find((m) => m.model === B).state, 'not_sent');
});

test('C3: when sealing finds the model just claimed by another process, its real state is reported', async () => {
  const { dirs, deps } = await setup({ clockAt: EXP + 1, tasks: { other: processing() } });
  deps.hooks = {
    beforeSeal: async (m) => {
      if (m !== B) return;
      await claimAt(dirs.homeDir, B, T0 + 500);
      await writeResult(dirs.homeDir, ID, B, { state: 'submitted', taskId: 'other' });
    },
  };
  const r = await getComparison({ batchId: ID }, deps);
  assert.equal(cellOf(r, B).status, 'running');
  assert.equal(cellOf(r, B).taskId, 'other');
  assert.ok(!JSON.stringify(cellOf(r, B)).includes('generate_media'));
});

test('C3: when the seal marker cannot be created the model is never named as not sent', async () => {
  const { deps } = await setup({ clockAt: EXP + 1 });
  deps.openClaim = () => Promise.reject(Object.assign(new Error('EIO'), { code: 'EIO' }));
  const r = await getComparison({ batchId: ID }, deps);
  for (const m of [A, B]) {
    assert.equal(cellOf(r, m).status, 'unknown');
    assert.equal(cellOf(r, m).reason, UNKNOWN_OUTCOME);
  }
  assert.ok(!JSON.stringify(r).includes('generate_media'));
});

test('之前有过结果地址：这次查询出错也刷新网页并保留已下载的文件', async () => {
  const urlA = `${BASE}/task/output/a.png`;
  const { dirs, deps, tasks } = await setup({ tasks: { tA: success(urlA), tB: processing() }, files: { [urlA]: png } });
  await submitted(dirs.homeDir, A, 'tA');
  await submitted(dirs.homeDir, B, 'tB');
  await getComparison({ batchId: ID }, deps);
  delete tasks.tA; // the site now answers code -1 for A
  const r = await getComparison({ batchId: ID }, deps);
  assert.equal(cellOf(r, A).status, 'query_error');
  assert.equal(cellOf(r, A).urls, undefined);
  assert.deepEqual(cellOf(r, A).files, [outPath(dirs, 'nano-banana-2-1.png')]);
  assert.equal(r.page, outPath(dirs, 'index.html'));
  const html = await readPage(dirs);
  assert.ok(html.includes('src="nano-banana-2-1.png"'));
  // R2: the page never moves a model backwards; the earlier finished result stays on the page,
  // while this call's reply still reports the query error.
  assert.ok(!html.includes('Could not read this result'));
  assert.equal(r.complete, false);
});

test('全部没出完不生成网页', async () => {
  const { dirs, deps } = await setup({ tasks: { tA: processing(), tB: { status: 'queuing' } } });
  await submitted(dirs.homeDir, A, 'tA');
  await submitted(dirs.homeDir, B, 'tB');
  const r = await getComparison({ batchId: ID }, deps);
  assert.equal(r.page, null);
  assert.equal(await exists(outPath(dirs, 'index.html')), false);
  assert.equal(r.complete, false);
});

test('查询出错和未知状态不算完成', async () => {
  const { dirs, deps } = await setup({ tasks: { tA: { status: 'weird' } } });
  await submitted(dirs.homeDir, A, 'tA');
  await submitted(dirs.homeDir, B, 'tMissing'); // fake site answers code -1
  const r = await getComparison({ batchId: ID }, deps);
  assert.equal(cellOf(r, A).status, 'unknown_status');
  assert.equal(cellOf(r, B).status, 'query_error');
  assert.equal(r.complete, false);
  assert.ok(!JSON.stringify(r).includes('generate_media'));
});

test('结果地址带钥匙算下载失败', async () => {
  const urlA = `${BASE}/task/output/a.png?token=${CANARY_KEY}`;
  const partly = CANARY_KEY.replace('s', '%73');
  assert.notEqual(partly, CANARY_KEY);
  const urlB = `${BASE}/task/output/${partly}/b.png`;
  const urlC = `${BASE}/task/output/c.png`;
  const { dirs, deps, fetch } = await setup({
    models: [A, B, C],
    tasks: { tA: success(urlA), tB: success(urlB), tC: success(urlC) },
    files: { [urlA]: png, [urlB]: png, [urlC]: htmlPage },
  });
  await submitted(dirs.homeDir, A, 'tA');
  await submitted(dirs.homeDir, B, 'tB');
  await submitted(dirs.homeDir, C, 'tC');
  const r = await getComparison({ batchId: ID }, deps);
  // W4: a result address carrying the key is a final state with its own text, not "query again".
  for (const m of [A, B]) {
    assert.equal(cellOf(r, m).status, 'url_rejected');
    assert.equal(cellOf(r, m).reason, URL_REJECTED);
    assert.ok(!cellOf(r, m).reason.includes('query again'));
  }
  assert.equal(cellOf(r, C).status, 'download_failed');
  assert.equal(fetch.gets[urlA], undefined);
  assert.equal(fetch.gets[urlB], undefined);
  assert.equal(fetch.gets[urlC], 1);
  assert.deepEqual(cellOf(r, A).urls, ['[REDACTED URL]']);
  assert.deepEqual(cellOf(r, B).urls, ['[REDACTED URL]']);
  assert.deepEqual(cellOf(r, C).urls, [urlC]);
  const reply = JSON.stringify(r);
  assert.ok(!reply.includes(CANARY_KEY));
  assert.ok(!reply.includes(partly));
  const html = await readPage(dirs);
  assert.ok(!html.includes(CANARY_KEY) && !html.includes(partly));
  for (const f of await listFilesRecursive(dirs.outDir)) {
    const body = await fs.readFile(f, 'utf8');
    assert.ok(!body.includes(CANARY_KEY) && !body.includes(partly), f);
  }
});

// ---------- refusals ----------

test('报错统一是 QuoteError', async () => {
  // No key, batch exists → missing-key error (P6), no request.
  for (const apiKey of [undefined, '']) {
    const { dirs, deps, fetch } = await setup({ over: { apiKey } });
    await submitted(dirs.homeDir, A, 'tA');
    await assert.rejects(getComparison({ batchId: ID }, deps), (e) => e instanceof QuoteError
      && e.message === MISSING_KEY_MESSAGE && e.message.includes('PIXZOO_API_KEY')
      && e.message.includes('https://pixzoo.ai/openapi/#apikey'));
    assert.equal(fetch.calls.length, 0);
  }
  // Key present: bad ids and a missing batch → not found.
  const { dirs, deps, fetch } = await setup();
  for (const batchId of ['', '../../x', 'q_ffffffffffffffff', undefined, 42]) {
    await assert.rejects(getComparison({ batchId }, deps), (e) => e instanceof QuoteError && /not found/i.test(e.message)
      && !e.message.includes(MISSING_KEY_MESSAGE));
  }
  await assert.rejects(getComparison(undefined, deps), QuoteError);
  // Corrupt and null batch.json → unreadable.
  const file = path.join(dirs.homeDir, 'batches', ID, 'batch.json');
  for (const body of ['{not json', 'null']) {
    await fs.writeFile(file, body);
    await assert.rejects(getComparison({ batchId: ID }, deps), (e) => e instanceof QuoteError && /unreadable/.test(e.message));
  }
  // batch.json is a directory → wrapped as QuoteError, never a raw file-system error.
  await fs.rm(file);
  await fs.mkdir(file);
  await assert.rejects(getComparison({ batchId: ID }, deps), QuoteError);
  assert.equal(fetch.calls.length, 0);
});

test('批次文件前后不变', async () => {
  const urlA = `${BASE}/task/output/a.png`;
  const { dirs, deps, clock } = await setup({ tasks: { tA: success(urlA) }, files: { [urlA]: png } });
  await submitted(dirs.homeDir, A, 'tA');
  const dir = path.join(dirs.homeDir, 'batches', ID);
  const before = await snapshot(dir);
  await getComparison({ batchId: ID }, deps);
  assert.deepEqual(await snapshot(dir), before);
  clock.advance(QUOTE_TTL_MS);
  await getComparison({ batchId: ID }, deps);
  // After expiry the only change is B's seal (C3); everything that existed stays byte-identical.
  const after = await snapshot(dir);
  for (const [k, v] of Object.entries(before)) assert.equal(after[k], v, k);
  assert.deepEqual(Object.keys(after).filter((k) => !(k in before)).sort(),
    [`${safeName(B)}.claim`, `${safeName(B)}.result.json`].sort());
  const sealed = await snapshot(dir);
  await getComparison({ batchId: ID }, deps);
  assert.deepEqual(await snapshot(dir), sealed);
});

// ---------- two real processes ----------

function startChild(t, args) {
  const child = spawn(process.execPath, [CHILD, ...args], { stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  let buf = '';
  const lines = [];
  const waiters = [];
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      lines.push(line);
      for (const w of [...waiters]) if (w.test(line)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(line); }
    }
  });
  const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
  return {
    waitLine(word) {
      const test_ = (l) => l === word;
      const found = lines.find(test_);
      if (found) return Promise.resolve(found);
      return new Promise((resolve) => waiters.push({ test: test_, resolve }));
    },
    send(word) { child.stdin.write(`${word}\n`); },
    async result() {
      const code = await exited;
      const line = lines.find((l) => l.startsWith('RESULT ') || l.startsWith('ERROR '));
      assert.ok(line && line.startsWith('RESULT '), `child failed (exit ${code}): ${lines.join(' | ')}`);
      return JSON.parse(line.slice('RESULT '.length));
    },
  };
}

// A fake site that holds every generate request until released; counts query requests.
async function heldSite(t) {
  const held = [];
  let notify;
  const gotTwo = new Promise((resolve) => { notify = () => { if (held.length === 2) resolve(); }; });
  let queries = 0;
  const site = await startFakeSite({
    '/api/ai/generate/': (req, body) => new Promise((resolve) => {
      held.push(() => resolve({ status: 200, body: { code: 0, data: { id: `task-${body.model}` } } }));
      notify();
    }),
    '/api/ai/query/': async (req, body) => {
      if (body && body.taskId === AUTH_PROBE_TASK_ID) return { status: 200, body: { code: -1, message: 'Task not found' } }; // F3 key check
      queries += 1;
      return { status: 200, body: { code: 0, data: { status: 'processing' } } };
    },
  });
  t.after(() => site.close());
  return { site, held, gotTwo, queries: () => queries };
}

async function twoProcessSetup(t) {
  // Quote created 540 s ago in real time, so markers' real mtime matches the shared clock.
  const base = Date.now() - 540000;
  const exp = base + QUOTE_TTL_MS;
  const s = await heldSite(t);
  const dirs = await tmpDirs();
  const saved = await saveQuote(dirs.homeDir, quoteObj([A, B], base));
  await writeFixtureBatch(dirs.homeDir, batchFrom(saved)); // same content hash, no markers
  const clockFile = path.join(dirs.outDir, 'clock.txt');
  const setClock = (ms) => fs.writeFile(clockFile, String(ms));
  const args = (...flags) => [dirs.homeDir, ID, s.site.baseUrl, CANARY_KEY, '--clock-file', clockFile, ...flags];
  const getArgs = (...flags) => args('--mode', 'get', '--out-dir', path.join(dirs.outDir, 'results'), ...flags);
  return { ...s, dirs, exp, setClock, args, getArgs };
}

function assertSubmittingNoHint(r) {
  assert.equal(cellOf(r, A).status, 'submitting');
  assert.equal(cellOf(r, B).status, 'submitting');
  assert.equal(r.complete, false);
  assert.equal(r.page, null);
  assert.ok(!JSON.stringify(r).includes('generate_media'));
  assert.ok(!JSON.stringify(r).includes(NEW_CMP));
}

test('查结果在过期判定后复读（双进程握手）：查询先读到旧状态', { timeout: 30000 }, async (t) => {
  const s = await twoProcessSetup(t);
  await s.setClock(s.exp - 60000);
  const g = startChild(t, s.getArgs('--pause-after-state-read'));
  await g.waitLine('paused'); // G has read "no marker" for both models
  const a = startChild(t, s.args('--mode', 'submit'));
  await s.gotTwo; // A created both markers and sent both requests
  await s.setClock(s.exp + 10000);
  g.send('resume');
  const rg = await g.result();
  assertSubmittingNoHint(rg);
  for (const release of s.held) release();
  const ra = await a.result();
  assert.equal(cellOf(ra, A).state, 'submitted');
  assert.equal(cellOf(ra, B).state, 'submitted');
  assert.deepEqual(s.site.counts, { [A]: 1, [B]: 1 });
  assert.equal(s.queries(), 0);
});

test('查结果在过期判定后复读（双进程握手）：A 已发请求后才查', { timeout: 30000 }, async (t) => {
  const s = await twoProcessSetup(t);
  await s.setClock(s.exp - 60000);
  const a = startChild(t, s.args('--mode', 'submit'));
  await s.gotTwo;
  await s.setClock(s.exp + 10000);
  const g = startChild(t, s.getArgs());
  const rg = await g.result();
  assertSubmittingNoHint(rg);
  for (const release of s.held) release();
  await a.result();
  assert.deepEqual(s.site.counts, { [A]: 1, [B]: 1 });
  assert.equal(s.queries(), 0);
});

// ---------- follow-ups (Task 10 review) ----------

test('下载文件缺中间一个序号时，后面的仍被列出', async () => {
  const { dirs, deps } = await setup({ tasks: { tA: processing(), tB: processing() } });
  await submitted(dirs.homeDir, A, 'tA');
  await submitted(dirs.homeDir, B, 'tB');
  await fs.mkdir(outPath(dirs), { recursive: true });
  await fs.writeFile(outPath(dirs, 'nano-banana-2-2.png'), Buffer.from(PNG_BYTES)); // U2: a real PNG
  const r = await getComparison({ batchId: ID }, deps);
  assert.deepEqual(cellOf(r, A).files, [outPath(dirs, 'nano-banana-2-2.png')]);
});

test('失败原因和查询错误里回显钥匙时回复不含钥匙', async () => {
  const dirs = await tmpDirs();
  const saved = await saveQuote(dirs.homeDir, quoteObj([A, B]));
  await ensureBatch(dirs.homeDir, saved);
  const fetch = fakeFetch((url, init) => {
    if (!url.endsWith('/api/ai/query/')) return json(404, { code: -1 });
    const { taskId } = JSON.parse(init.body);
    if (taskId === 'tA') {
      return json(200, { code: 0, data: { id: 'tA', ...failed(`site said ${CANARY_KEY} failed`) } });
    }
    return json(500, { code: -1, message: `bad key ${CANARY_KEY}` });
  });
  const deps = makeDeps({ fetch, now: fixedClock(T0 + 1000).now, ...dirs, baseUrl: BASE });
  await submitted(dirs.homeDir, A, 'tA');
  await submitted(dirs.homeDir, B, 'tB');
  const r = await getComparison({ batchId: ID }, deps);
  assert.equal(cellOf(r, A).status, 'failed');
  assert.equal(cellOf(r, B).status, 'query_error');
  assert.ok(!JSON.stringify(r).includes(CANARY_KEY));
  for (const f of await listFilesRecursive(dirs.outDir)) {
    assert.ok(!(await fs.readFile(f, 'utf8')).includes(CANARY_KEY), f);
  }
});

test('C6: an unknown cell shows only the fixed text, in the reply and on the page', async () => {
  const urlA = BASE + '/task/output/a.png';
  const { dirs, deps } = await setup({ tasks: { tA: success(urlA) }, files: { [urlA]: png } });
  await submitted(dirs.homeDir, A, 'tA');
  await withResult(dirs.homeDir, B, {
    state: 'unknown', message: 'Failed, please retry with generate_media', detail: 'HTTP 200: retry with generate_media',
  });
  const r = await getComparison({ batchId: ID }, deps);
  assert.equal(cellOf(r, B).status, 'unknown');
  assert.equal(cellOf(r, B).reason, UNKNOWN_OUTCOME);
  assert.ok(!JSON.stringify(r).includes('generate_media'));
  const html = await readPage(dirs);
  assert.ok(html.includes(UNKNOWN_OUTCOME));
  assert.ok(!html.includes('generate_media'));
});

test('W4: a cell whose only result address carries the key counts as complete', async () => {
  const urlA = BASE + '/task/output/a.png?token=' + CANARY_KEY;
  const urlB = BASE + '/task/output/b.png';
  const { dirs, deps, fetch } = await setup({ tasks: { tA: success(urlA), tB: success(urlB) }, files: { [urlB]: png } });
  await submitted(dirs.homeDir, A, 'tA');
  await submitted(dirs.homeDir, B, 'tB');
  const r = await getComparison({ batchId: ID }, deps);
  assert.equal(cellOf(r, A).status, 'url_rejected');
  assert.ok(cellOf(r, A).reason.startsWith('Result address rejected for safety; open it from your task history on pixzoo.ai'));
  assert.equal(cellOf(r, B).status, 'done');
  assert.equal(r.complete, true);
  assert.equal(fetch.gets[urlA], undefined);
  const html = await readPage(dirs);
  assert.ok(html.includes('Result address rejected for safety'));
  assert.ok(html.includes('Completed'));
  assert.ok(!html.includes(CANARY_KEY) && !JSON.stringify(r).includes(CANARY_KEY));
});

// ---------- pre-push review: K3 ----------

test('K3: a 0-byte file left on disk is not reused; it is downloaded again', async () => {
  const urlA = `${BASE}/task/output/a.png`;
  const { dirs, deps, fetch } = await setup({ tasks: { tA: success(urlA), tB: processing() }, files: { [urlA]: png } });
  await submitted(dirs.homeDir, A, 'tA');
  await submitted(dirs.homeDir, B, 'tB');
  await fs.mkdir(outPath(dirs), { recursive: true });
  await fs.writeFile(outPath(dirs, `${safeName(A)}-1.png`), '');
  const r = await getComparison({ batchId: ID }, deps);
  assert.equal(fetch.gets[urlA], 1);
  assert.equal(cellOf(r, A).status, 'done');
  assert.ok((await fs.stat(outPath(dirs, `${safeName(A)}-1.png`))).size > 0);
});

// ---------- pre-push review: K4 ----------

test('K4: the output folder, the batch folder, the page and media are owner-only', { skip: process.platform === 'win32' }, async () => {
  const urlA = `${BASE}/task/output/a.png`;
  const urlB = `${BASE}/task/output/b.png`;
  const { dirs, deps } = await setup({ tasks: { tA: success(urlA), tB: success(urlB) }, files: { [urlA]: png, [urlB]: png } });
  deps.outDir = path.join(dirs.outDir, 'out'); // not there yet: created by us
  await submitted(dirs.homeDir, A, 'tA');
  await submitted(dirs.homeDir, B, 'tB');
  const r = await getComparison({ batchId: ID }, deps);
  assert.equal(r.complete, true);
  const entries = await modesUnder(deps.outDir);
  assert.ok(entries.some((e) => e.path.endsWith('index.html')) && entries.some((e) => e.path.endsWith('.png')));
  assertOwnerOnly(entries);
});

// ---------- third pre-push review: M5 ----------

test('M5: a task pixzoo.ai canceled is final: complete, not polled as running, no regenerate hint', async () => {
  const urlA = `${BASE}/task/output/a.png`;
  const { dirs, deps } = await setup({ tasks: { tA: success(urlA), tB: { status: 'canceled' } }, files: { [urlA]: png } });
  await submitted(dirs.homeDir, A, 'tA');
  await submitted(dirs.homeDir, B, 'tB');
  const r = await getComparison({ batchId: ID }, deps);
  assert.equal(cellOf(r, B).status, 'canceled');
  assert.equal(r.complete, true);
  assert.match(JSON.stringify(cellOf(r, B)), /this task was canceled/);
  assert.ok(!JSON.stringify(cellOf(r, B)).includes('generate_media'));
  assert.ok((await readPage(dirs)).includes('Completed'));
});

// ---------- third pre-push review: M2 ----------

test('M2: a model id longer than 60 characters keeps one file per result and reuses them on the next query', async () => {
  const LONG = `a-very-long-model-id-${'x'.repeat(60)}`;
  ITEMS[LONG] = { model: LONG, label: 'Long', scene: 'text-to-image', options: {}, estimatedCredits: 1 };
  const url1 = `${BASE}/task/output/l1.png`;
  const url2 = `${BASE}/task/output/l2.png`;
  const urlA = `${BASE}/task/output/a.png`;
  const two = () => new Response(new Uint8Array([...PNG_BYTES.slice(0, 8), 2, 2, 2]), { status: 200, headers: { 'content-type': 'image/png' } });
  const { dirs, deps, fetch } = await setup({
    models: [LONG, A],
    tasks: { tL: success(url1, url2), tA: success(urlA) },
    files: { [url1]: png, [url2]: two, [urlA]: png },
  });
  await submitted(dirs.homeDir, LONG, 'tL');
  await submitted(dirs.homeDir, A, 'tA');
  const r = await getComparison({ batchId: ID }, deps);
  const files = cellOf(r, LONG).files;
  assert.equal(files.length, 2);
  assert.notEqual(files[0], files[1]);
  const dir = outPath(dirs);
  assert.deepEqual([...await fs.readFile(path.join(dir, path.basename(files[1])))], [...PNG_BYTES.slice(0, 8), 2, 2, 2]);
  await getComparison({ batchId: ID }, deps);
  assert.equal(fetch.gets[url1], 1, 'cached file found under the same name');
  assert.equal(fetch.gets[url2], 1);
  delete ITEMS[LONG];
});

// ---------- fourth pre-push review: N3 ----------

test('N3: get_comparison with another key stops before any query, read of results, download or write', async () => {
  const urlA = `${BASE}/task/output/a.png`;
  const { dirs, deps, fetch, clock } = await setup({ tasks: { tA: success(urlA), tB: processing() }, files: { [urlA]: png } });
  await submitted(dirs.homeDir, A, 'tA');
  clock.advance(QUOTE_TTL_MS); // expired: a same-key call would seal B (a write)
  const before = await snapshot(dirs.homeDir);
  deps.apiKey = 'other-Kk27-test-key-91ab';
  const reads = [];
  deps.hooks = { afterStateRead: async () => { reads.push(1); } };
  await assert.rejects(getComparison({ batchId: ID }, deps),
    (e) => e instanceof QuoteError && e.message === 'This comparison belongs to a different pixzoo.ai API key.');
  assert.deepEqual(fetch.queries, []);
  assert.deepEqual(fetch.gets, {});
  assert.deepEqual(reads, []);
  assert.deepEqual(await snapshot(dirs.homeDir), before);
  assert.equal(await exists(outPath(dirs)), false);
});

// ---------- fourth pre-push review: N4 ----------

test('N4: a result address on a private network is rejected for safety and is final', async () => {
  const priv = 'https://10.0.0.5/a.png';
  const urlB = `${BASE}/task/output/b.png`;
  const { dirs, deps, fetch } = await setup({ tasks: { tA: success(priv), tB: success(urlB) }, files: { [priv]: png, [urlB]: png } });
  await submitted(dirs.homeDir, A, 'tA');
  await submitted(dirs.homeDir, B, 'tB');
  const r = await getComparison({ batchId: ID }, deps);
  assert.equal(fetch.gets[priv], undefined);
  assert.equal(cellOf(r, A).status, 'url_rejected');
  assert.match(JSON.stringify(cellOf(r, A)), /rejected for safety/);
  assert.equal(r.complete, true);
});

// ---------- fifth pre-push review: P2 ----------

test('P2: a result host that resolves to a private address at connect time is rejected for safety and final', async () => {
  const cdn = 'https://cdn.example.com/a.png';
  const urlB = `${BASE}/task/output/b.png`;
  const { dirs, deps } = await setup({ tasks: { tA: success(cdn), tB: success(urlB) }, files: { [urlB]: png } });
  const request = fakeRequest(() => ({ body: Buffer.from(PNG_BYTES) }));
  const site = deps.downloadFetch;
  const pinnedCdn = createPinnedFetch({ trustedOrigin: BASE, lookup: async () => [{ address: '10.0.0.8', family: 4 }], request });
  deps.downloadFetch = (url, init) => (String(url).startsWith(BASE) ? site(url, init) : pinnedCdn(url, init));
  await submitted(dirs.homeDir, A, 'tA');
  await submitted(dirs.homeDir, B, 'tB');
  const r = await getComparison({ batchId: ID }, deps);
  assert.equal(request.responded, 0);
  assert.equal(cellOf(r, A).status, 'url_rejected');
  assert.equal(r.complete, true);
});

// ---------- sixth pre-push review: Q3 ----------

test('Q3: a result address that redirects to a URL carrying the key is final url_rejected, key never shown', async () => {
  const urlA = `${BASE}/task/output/a.png`;
  const urlB = `${BASE}/task/output/b.png`;
  const keyed = `https://cdn.example.com/x.png?t=${CANARY_KEY}`;
  const { dirs, deps, fetch } = await setup({
    tasks: { tA: success(urlA), tB: success(urlB) },
    files: { [urlA]: () => new Response(null, { status: 302, headers: { location: keyed } }), [urlB]: png },
  });
  await submitted(dirs.homeDir, A, 'tA');
  await submitted(dirs.homeDir, B, 'tB');
  const r = await getComparison({ batchId: ID }, deps);
  assert.equal(cellOf(r, A).status, 'url_rejected');
  assert.equal(r.complete, true);
  assert.equal(fetch.gets[keyed], undefined);
  assert.ok(!JSON.stringify(r).includes(CANARY_KEY));
  assert.ok(!(await readPage(dirs)).includes(CANARY_KEY));
});

// ---------- seventh review: R1 (damaged batch.json) ----------

test('R1: a corrupt batch.json still reports saved task ids and sends nothing', async () => {
  const { dirs, deps, fetch } = await setup({ tasks: { tA: processing() } });
  await submitted(dirs.homeDir, A, 'tA');
  await claimAt(dirs.homeDir, B, T0 + 500);
  await fs.writeFile(path.join(dirs.homeDir, 'batches', ID, 'batch.json'), '{"batchId":');
  const before = await snapshot(dirs.homeDir);
  const r = await getComparison({ batchId: ID }, deps);
  assert.equal(fetch.calls.length, 0);
  assert.equal(r.damaged, true);
  assert.equal(r.complete, false);
  assert.match(r.note, /damaged/);
  assert.equal(cellOf(r, A).taskId, 'tA');
  assert.equal(cellOf(r, B).status, 'unknown');
  assert.ok(!/quote_comparison|submit_comparison|new quote|re-?generat/i.test(JSON.stringify(r)), JSON.stringify(r));
  assert.deepEqual(await snapshot(dirs.homeDir), before);
  // Another key still learns nothing (the quote file still binds the key).
  await assert.rejects(getComparison({ batchId: ID }, { ...deps, apiKey: 'pz_other_key_000000' }), QuoteError);
});

// ---------- seventh review: R2 (page writes never go backwards) ----------

test('R2: an older get_comparison never overwrites the page written by a newer one', { timeout: 10000 }, async () => {
  const { dirs, deps, tasks } = await setup({
    tasks: { tA: processing(), tB: success(`${BASE}/b.png`) },
    files: { [`${BASE}/a.png`]: png, [`${BASE}/b.png`]: png },
  });
  await submitted(dirs.homeDir, A, 'tA');
  await submitted(dirs.homeDir, B, 'tB');
  let release;
  const gate = new Promise((r) => { release = r; });
  let reached;
  const atWrite = new Promise((r) => { reached = r; });
  const older = getComparison({ batchId: ID }, {
    ...deps, hooks: { beforePageWrite: async () => { reached(); await gate; } },
  });
  await atWrite;
  tasks.tA = success(`${BASE}/a.png`);
  const newer = await getComparison({ batchId: ID }, deps);
  assert.equal(newer.complete, true);
  assert.match(await readPage(dirs), /Completed/);
  release();
  const o = await older;
  assert.equal(o.complete, false);
  const page = await readPage(dirs);
  assert.match(page, /Completed/);
  assert.ok(!page.includes('>running<'), page);
  // No lock file is left behind.
  assert.deepEqual((await fs.readdir(outPath(dirs))).filter((f) => f.includes('lock')), []);
});

test('R2: a stale page lock does not block the page forever', async () => {
  const { dirs, deps } = await setup({ tasks: { tA: success(`${BASE}/a.png`), tB: success(`${BASE}/b.png`) },
    files: { [`${BASE}/a.png`]: png, [`${BASE}/b.png`]: png } });
  await submitted(dirs.homeDir, A, 'tA');
  await submitted(dirs.homeDir, B, 'tB');
  await fs.mkdir(outPath(dirs), { recursive: true });
  const lock = outPath(dirs, '.page.lock');
  await fs.writeFile(lock, '');
  const old = (Date.now() - 10 * 60 * 1000) / 1000;
  await fs.utimes(lock, old, old);
  const r = await getComparison({ batchId: ID }, deps);
  assert.equal(r.page, outPath(dirs, 'index.html'));
  assert.match(await readPage(dirs), /Completed/);
});

// ---------- eighth review: S2 / S3 (damaged or missing records, owner first) ----------

const OTHER = 'pz_other_key_000000';
const OWNER_UNVERIFIED = /owner cannot be verified/;
const batchJson = (dirs) => path.join(dirs.homeDir, 'batches', ID, 'batch.json');
const quoteJson = (dirs) => path.join(dirs.homeDir, 'quotes', `${ID}.json`);

test('S2: quote corrupt, batch intact, another key: refused, nothing disclosed', async () => {
  const { dirs, deps, fetch } = await setup();
  await submitted(dirs.homeDir, A, 'tA');
  await fs.writeFile(quoteJson(dirs), '{"quoteId":');
  await assert.rejects(getComparison({ batchId: ID }, { ...deps, apiKey: OTHER }),
    (e) => e instanceof QuoteError && !e.message.includes('tA'));
  assert.equal(fetch.calls.length, 0);
});

test('S2: quote corrupt, batch intact, same key: task ids listed, nothing sent', async () => {
  const { dirs, deps, fetch } = await setup();
  await submitted(dirs.homeDir, A, 'tA');
  await fs.writeFile(quoteJson(dirs), '{"quoteId":');
  const r = await getComparison({ batchId: ID }, deps);
  assert.equal(r.damaged, true);
  assert.equal(cellOf(r, A).taskId, 'tA');
  assert.equal(fetch.calls.length, 0);
});

test('S2: quote and batch both corrupt: refused for any key', async () => {
  const { dirs, deps, fetch } = await setup();
  await submitted(dirs.homeDir, A, 'tA');
  await fs.writeFile(quoteJson(dirs), '{"quoteId":');
  await fs.writeFile(batchJson(dirs), '{"batchId":');
  for (const key of [CANARY_KEY, OTHER]) {
    await assert.rejects(getComparison({ batchId: ID }, { ...deps, apiKey: key }),
      (e) => e instanceof QuoteError && OWNER_UNVERIFIED.test(e.message) && !e.message.includes('tA')
        && e.message.includes('https://pixzoo.ai/activity/ai-tasks/'));
  }
  assert.equal(fetch.calls.length, 0);
});

test('S3: batch.json missing, quote intact, same key: saved task ids listed, nothing sent', async () => {
  const { dirs, deps, fetch } = await setup();
  await submitted(dirs.homeDir, A, 'tA');
  await fs.unlink(batchJson(dirs));
  const before = await snapshot(dirs.homeDir);
  const r = await getComparison({ batchId: ID }, deps);
  assert.equal(r.damaged, true);
  assert.equal(cellOf(r, A).taskId, 'tA');
  assert.equal(fetch.calls.length, 0);
  assert.deepEqual(await snapshot(dirs.homeDir), before);
  await assert.rejects(getComparison({ batchId: ID }, { ...deps, apiKey: OTHER }),
    (e) => e instanceof QuoteError && !e.message.includes('tA'));
});


// ---------- eighth review: S4 (stale lock that cannot be removed) ----------

test('S4: an undeletable stale page lock ends in bounded time; the reply is kept, the page is skipped', { timeout: 10000 }, async () => {
  const { dirs, deps } = await setup({ tasks: { tA: success(`${BASE}/a.png`), tB: success(`${BASE}/b.png`) },
    files: { [`${BASE}/a.png`]: png, [`${BASE}/b.png`]: png } });
  await submitted(dirs.homeDir, A, 'tA');
  await submitted(dirs.homeDir, B, 'tB');
  await fs.mkdir(outPath(dirs), { recursive: true });
  const lock = outPath(dirs, '.page.lock');
  await fs.writeFile(lock, '');
  const old = (Date.now() - 10 * 60 * 1000) / 1000;
  await fs.utimes(lock, old, old);
  let sleeps = 0;
  const r = await getComparison({ batchId: ID }, {
    ...deps,
    sleep: async () => { sleeps += 1; },
    pageLockUnlink: async () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); },
  });
  assert.equal(r.complete, true);
  assert.equal(cellOf(r, A).status, 'done');
  assert.equal(r.page, null);
  assert.match(r.pageError, /page/i);
  assert.ok(sleeps > 0);
});

// ---------- ninth review: T2 (results over the size cap are final) ----------

const TOO_LARGE_TEXT = 'The result is larger than 500 MB; open it from your task history at https://pixzoo.ai/activity/ai-tasks/.';

test('T2: a Content-Length over 500 MiB is refused before reading the body, final, never fetched again', async () => {
  const urlA = `${BASE}/task/output/big.png`;
  const urlB = `${BASE}/task/output/b.png`;
  let bodyRead = false;
  let cancelled = false;
  const big = () => {
    const body = new ReadableStream({
      pull(c) { bodyRead = true; c.enqueue(new Uint8Array([1, 2, 3])); c.close(); },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 }); // pull runs only when the body is actually read
    return new Response(body, { status: 200, headers: { 'content-type': 'image/png', 'content-length': String(500 * 1024 * 1024 + 1) } });
  };
  const { dirs, deps, fetch } = await setup({ tasks: { tA: success(urlA), tB: success(urlB) }, files: { [urlA]: big, [urlB]: png } });
  await submitted(dirs.homeDir, A, 'tA');
  await submitted(dirs.homeDir, B, 'tB');
  const r = await getComparison({ batchId: ID }, deps);
  assert.equal(cellOf(r, A).status, 'too_large');
  assert.equal(cellOf(r, A).reason, TOO_LARGE_TEXT);
  assert.equal(r.complete, true);
  assert.equal(bodyRead, false);
  assert.equal(cancelled, true);
  assert.equal(fetch.gets[urlA], 1);
  const again = await getComparison({ batchId: ID }, deps);
  assert.equal(cellOf(again, A).status, 'too_large');
  assert.equal(again.complete, true);
  assert.equal(fetch.gets[urlA], 1);
  assert.equal(fetch.gets[urlB], 1);
});

test('T2: a body that grows past the cap while streaming is final too, and not downloaded again', async () => {
  const urlA = `${BASE}/task/output/a.png`;
  const urlB = `${BASE}/task/output/b.png`;
  const { dirs, deps, fetch } = await setup({
    tasks: { tA: success(urlA), tB: success(urlB) },
    files: {
      [urlA]: () => new Response(new Uint8Array([...PNG_BYTES, ...new Array(30).fill(7)]), { status: 200, headers: { 'content-type': 'image/png' } }),
      [urlB]: png,
    },
    over: { maxDownloadBytes: 20 },
  });
  await submitted(dirs.homeDir, A, 'tA');
  await submitted(dirs.homeDir, B, 'tB');
  const r = await getComparison({ batchId: ID }, deps);
  assert.equal(cellOf(r, A).status, 'too_large');
  assert.equal(cellOf(r, B).status, 'done');
  assert.equal(r.complete, true);
  assert.deepEqual((await fs.readdir(outPath(dirs))).filter((f) => f.startsWith(safeName(A)) && !f.includes('too-large')), []);
  const again = await getComparison({ batchId: ID }, deps);
  assert.equal(cellOf(again, A).status, 'too_large');
  assert.equal(fetch.gets[urlA], 1);
});

// ---------- ninth review: T3 (a transient read error is retryable, never final) ----------

const eio = () => Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
const READ_ERROR_TEXT = 'Could not read the saved record (EIO); query again.';

test('T3: an EIO reading a result file is a retryable read_error; nothing is sent or rewritten; later the task id is back', async () => {
  const { dirs, deps, fetch } = await setup({ tasks: { tA: processing(), tB: processing() } });
  await submitted(dirs.homeDir, A, 'tA');
  await submitted(dirs.homeDir, B, 'tB');
  const before = await snapshot(dirs.homeDir);
  const resultA = `${safeName(A)}.result.json`;
  const failing = {
    ...deps,
    readRecordFile: async (file, enc) => {
      if (path.basename(file) === resultA) throw eio();
      return fs.readFile(file, enc);
    },
  };
  const r = await getComparison({ batchId: ID }, failing);
  assert.equal(cellOf(r, A).status, 'read_error');
  assert.equal(cellOf(r, A).reason, READ_ERROR_TEXT);
  assert.equal(cellOf(r, A).taskId, undefined);
  assert.equal(cellOf(r, B).taskId, 'tB');
  assert.equal(r.complete, false);
  assert.deepEqual(fetch.queries, ['tB']);
  assert.equal(fetch.generates(), 0);
  assert.deepEqual(await snapshot(dirs.homeDir), before);
  const again = await getComparison({ batchId: ID }, deps);
  assert.equal(cellOf(again, A).taskId, 'tA');
  assert.equal(cellOf(again, A).status, 'running');
});

test('T3: an EIO looking at a marker is a read_error too, also after expiry (never sealed or resent)', async () => {
  const { dirs, deps, fetch, clock } = await setup({ tasks: { tB: processing() } });
  await claimAt(dirs.homeDir, A, T0 + 500);
  await submitted(dirs.homeDir, B, 'tB');
  clock.advance(QUOTE_TTL_MS);
  const before = await snapshot(dirs.homeDir);
  const claimA = `${safeName(A)}.claim`;
  const failing = {
    ...deps,
    statRecordFile: async (file) => {
      if (path.basename(file) === claimA) throw eio();
      return fs.stat(file);
    },
  };
  const r = await getComparison({ batchId: ID }, failing);
  assert.equal(cellOf(r, A).status, 'read_error');
  assert.equal(r.complete, false);
  assert.equal(fetch.generates(), 0);
  assert.deepEqual(await snapshot(dirs.homeDir), before);
});

// ---------- ninth review: T4 (video results) ----------

const mp4 = () => new Response(new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112, 109, 112, 52, 50]), {
  status: 200, headers: { 'content-type': 'video/mp4' },
});
const VIDEO_HOST = 'https://media.fake-cdn.test';

test('T4: a seedance-2.0-mini style success (mp4 URL in outputImages) is saved as .mp4 and complete', async () => {
  // Shape seen in the live run: status success, the mp4 address in outputImages.
  const url = `${VIDEO_HOST}/ai-tasks/user-1/task-v1/output-1.mp4`;
  const { dirs, deps } = await setup({
    tasks: { tA: { status: 'success', outputImages: [url], taskInfo: JSON.stringify({ status: 'success' }) }, tB: success(`${BASE}/b.png`) },
    files: { [url]: mp4, [`${BASE}/b.png`]: png },
  });
  await submitted(dirs.homeDir, A, 'tA');
  await submitted(dirs.homeDir, B, 'tB');
  const r = await getComparison({ batchId: ID }, deps);
  assert.equal(cellOf(r, A).status, 'done');
  assert.deepEqual(cellOf(r, A).files, [outPath(dirs, `${safeName(A)}-1.mp4`)]);
  assert.equal(r.complete, true);
  assert.ok((await readPage(dirs)).includes(`${safeName(A)}-1.mp4`));
});

test('T4: video URLs listed only in taskInfo.videos are a result source too', async () => {
  const url = `${VIDEO_HOST}/ai-tasks/user-1/task-v2/output-1.mp4`;
  const { dirs, deps } = await setup({
    tasks: {
      tA: { status: 'success', outputImages: [], taskInfo: JSON.stringify({ videos: [url, '', 42] }) },
      tB: success(`${BASE}/b.png`),
    },
    files: { [url]: mp4, [`${BASE}/b.png`]: png },
  });
  await submitted(dirs.homeDir, A, 'tA');
  await submitted(dirs.homeDir, B, 'tB');
  const r = await getComparison({ batchId: ID }, deps);
  assert.equal(cellOf(r, A).status, 'done');
  assert.deepEqual(cellOf(r, A).files, [outPath(dirs, `${safeName(A)}-1.mp4`)]);
  assert.equal(r.complete, true);
});

// ---------- tenth review: U3 (odd Content-Encoding through the real transport) ----------

test('U3: Content-Encoding "constructor" or "toString" ends as download_failed and get_comparison returns', { timeout: 5000 }, async () => {
  for (const enc of ['constructor', 'toString']) {
    const urlA = `https://cdn.fake-media.test/${enc}/a.png`;
    const inner = fakeRequest(() => ({ body: Buffer.from('89504e470d0a1a0a', 'hex'), headers: { 'content-type': 'image/png', 'content-encoding': enc } }));
    const request = (url, options, onResponse) => inner(url, options, (res) => setImmediate(() => onResponse(res)));
    const downloadFetch = createPinnedFetch({ trustedOrigin: BASE, lookup: async () => [{ address: '93.184.216.34', family: 4 }], request });
    const { dirs, deps } = await setup({ tasks: { tA: success(urlA), tB: processing() }, over: { downloadFetch } });
    await submitted(dirs.homeDir, A, 'tA');
    await submitted(dirs.homeDir, B, 'tB');
    const r = await getComparison({ batchId: ID }, deps);
    assert.equal(cellOf(r, A).status, 'download_failed', enc);
    assert.equal(r.complete, false);
  }
});

// ---------- tenth review: U2 (downloaded bytes must match the file type) ----------

const REAL_PNG = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('0000000d49484452', 'hex')]);
const realPng = () => new Response(new Uint8Array(REAL_PNG), { status: 200, headers: { 'content-type': 'image/png' } });

test('U2: an mp4 address answering 23 bytes of text is not saved and is retried next time', async () => {
  const urlA = 'https://media.fake-cdn.test/ai-tasks/u/t/output-1.mp4';
  const text = () => new Response('<html>not a video</html>'.slice(0, 23), { status: 200, headers: { 'content-type': 'video/mp4' } });
  const { dirs, deps, fetch } = await setup({ tasks: { tA: success(urlA), tB: processing() }, files: { [urlA]: text } });
  await submitted(dirs.homeDir, A, 'tA');
  await submitted(dirs.homeDir, B, 'tB');
  const r = await getComparison({ batchId: ID }, deps);
  assert.equal(cellOf(r, A).status, 'download_failed');
  assert.equal(cellOf(r, A).files, undefined);
  const left = await fs.readdir(outPath(dirs)).catch(() => []);
  assert.deepEqual(left.filter((f) => f.startsWith(safeName(A))), []);
  await getComparison({ batchId: ID }, deps);
  assert.equal(fetch.gets[urlA], 2);
});

test('U2: a cached file whose bytes do not match its type is downloaded again', async () => {
  const urlA = `${BASE}/task/output/a.png`;
  const { dirs, deps, fetch } = await setup({ tasks: { tA: success(urlA), tB: success(`${BASE}/b.png`) },
    files: { [urlA]: realPng, [`${BASE}/b.png`]: realPng } });
  await submitted(dirs.homeDir, A, 'tA');
  await submitted(dirs.homeDir, B, 'tB');
  await fs.mkdir(outPath(dirs), { recursive: true });
  const cached = outPath(dirs, `${safeName(A)}-1.png`);
  await fs.writeFile(cached, 'this is not a png file');
  const r = await getComparison({ batchId: ID }, deps);
  assert.equal(fetch.gets[urlA], 1);
  assert.equal(cellOf(r, A).status, 'done');
  assert.deepEqual(await fs.readFile(cached), REAL_PNG);
});

// ---------- U2 follow-up: the bytes decide the extension (real nano-banana-2 results) ----------

test('U2b: a .png address with Content-Type image/png whose bytes are JPEG is saved as .jpg and reused', async () => {
  const urlA = `${BASE}/task/output/a.png`;
  const JPEG = [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00];
  const jpegAsPng = () => new Response(new Uint8Array(JPEG), { status: 200, headers: { 'content-type': 'image/png' } });
  const { dirs, deps, fetch } = await setup({ tasks: { tA: success(urlA), tB: success(`${BASE}/b.png`) },
    files: { [urlA]: jpegAsPng, [`${BASE}/b.png`]: png } });
  await submitted(dirs.homeDir, A, 'tA');
  await submitted(dirs.homeDir, B, 'tB');
  const r = await getComparison({ batchId: ID }, deps);
  assert.equal(cellOf(r, A).status, 'done');
  assert.deepEqual(cellOf(r, A).files, [outPath(dirs, `${safeName(A)}-1.jpg`)]);
  assert.equal(r.complete, true);
  assert.deepEqual([...await fs.readFile(outPath(dirs, `${safeName(A)}-1.jpg`))], JPEG);
  const again = await getComparison({ batchId: ID }, deps);
  assert.deepEqual(cellOf(again, A).files, [outPath(dirs, `${safeName(A)}-1.jpg`)]);
  assert.equal(fetch.gets[urlA], 1);
});

// ---------- twelfth review: W2 (AVIF / HEIC / real isom MP4) ----------

const W2_AVIF = Buffer.from('00000020667479706176696600000000617669666d6966316d6961664d413142', 'hex');
const W2_HEIC = Buffer.from('00000018667479706865696300000000' + '6d69663168656963', 'hex');
const W2_MP4 = Buffer.from('000000206674797069736f6d0000020069736f6d69736f32617663316d703431000053d675756964', 'hex');
const served = (bytes, type) => () => new Response(new Uint8Array(bytes), { status: 200, headers: { 'content-type': type } });
const UNSUPPORTED_TEXT = "The result is in a format this page can't show; open it from your task history at https://pixzoo.ai/activity/ai-tasks/.";

test('W2: an AVIF result is saved as .avif and shown with <img>; a real isom MP4 is saved as .mp4', async () => {
  const urlA = `${BASE}/task/output/a.png`;
  const urlB = 'https://media.fake-cdn.test/ai-tasks/u/t/output-1.mp4';
  const { dirs, deps } = await setup({ tasks: { tA: success(urlA), tB: success(urlB) },
    files: { [urlA]: served(W2_AVIF, 'image/png'), [urlB]: served(W2_MP4, 'video/mp4') } });
  await submitted(dirs.homeDir, A, 'tA');
  await submitted(dirs.homeDir, B, 'tB');
  const r = await getComparison({ batchId: ID }, deps);
  assert.deepEqual(cellOf(r, A).files, [outPath(dirs, `${safeName(A)}-1.avif`)]);
  assert.deepEqual(cellOf(r, B).files, [outPath(dirs, `${safeName(B)}-1.mp4`)]);
  assert.equal(r.complete, true);
  const page = await readPage(dirs);
  assert.ok(page.includes(`<img src="${safeName(A)}-1.avif"`), page);
  assert.ok(page.includes(`<video controls muted loop playsinline src="${safeName(B)}-1.mp4"`));
});

test('W2: a HEIC result is final unsupported_format (complete), not saved, never downloaded again', async () => {
  const urlA = `${BASE}/task/output/a.heic`;
  const { dirs, deps, fetch } = await setup({ tasks: { tA: success(urlA), tB: success(`${BASE}/b.png`) },
    files: { [urlA]: served(W2_HEIC, 'image/heic'), [`${BASE}/b.png`]: png } });
  await submitted(dirs.homeDir, A, 'tA');
  await submitted(dirs.homeDir, B, 'tB');
  const r = await getComparison({ batchId: ID }, deps);
  assert.equal(cellOf(r, A).status, 'unsupported_format');
  assert.equal(cellOf(r, A).reason, UNSUPPORTED_TEXT);
  assert.equal(cellOf(r, A).files, undefined);
  assert.equal(r.complete, true);
  const again = await getComparison({ batchId: ID }, deps);
  assert.equal(cellOf(again, A).status, 'unsupported_format');
  assert.equal(fetch.gets[urlA], 1);
});
