import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { submitComparison } from '../src/compare.js';
import { QuoteError } from '../src/catalog.js';
import { UNKNOWN_OUTCOME } from '../src/api.js';
import { saveQuote, contentHash, QUOTE_TTL_MS, keyFingerprint } from '../src/quotes.js';
import { ensureBatch, tryClaim, writeResult } from '../src/batch.js';
import { safeName } from '../src/names.js';
import { modesUnder, assertOwnerOnly } from './helpers.mjs';
import {
  MISSING_KEY_MESSAGE, rejectedHint, notSentHint, expiredHint, SUBMITTING_MESSAGE, markerLeftNote, CANNOT_CONFIRM,
} from '../src/report.js';
import {
  tmpDirs, fakeFetch, makeDeps, fixedClock, startFakeSite, writeFixtureBatch, writeClaim,
  listFilesRecursive, CANARY_KEY, postOnceVia,
} from './helpers.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const CHILD = path.join(here, 'fixtures', 'submit-child.mjs');
const ID = 'q_0123456789abcdef';
// Claim age uses min(createdAt, file mtime) (ruling T5c), so test clocks stay near real time
// and hand-written claims get their mtime set to their createdAt.
const T0 = Math.floor(Date.now() / 1000) * 1000;
const EXP = T0 + QUOTE_TTL_MS;

async function claimAt(homeDir, model, createdAt) {
  const file = await writeClaim(homeDir, ID, safeName(model), createdAt);
  await fs.utimes(file, createdAt / 1000, createdAt / 1000);
  return file;
}

const ITEMS = {
  'gpt-image-2': { model: 'gpt-image-2', label: 'GPT Image 2', scene: 'text-to-image', options: { resolution: '1K' }, estimatedCredits: 1 },
  'nano-banana-2': { model: 'nano-banana-2', label: 'Nano Banana 2', scene: 'text-to-image', options: { resolution: '1K', aspectRatio: '1:1' }, estimatedCredits: 2 },
  'seedream-5.0': { model: 'seedream-5.0', label: 'Seedream 5.0', scene: 'text-to-image', options: { resolution: '1K' }, estimatedCredits: 2 },
  'z-image-turbo': { model: 'z-image-turbo', label: 'Z Image Turbo', scene: 'text-to-image', options: {}, estimatedCredits: 1 },
  'grok-imagine-image': { model: 'grok-imagine-image', label: 'Grok Imagine', scene: 'text-to-image', options: {}, estimatedCredits: 1 },
};
const A = 'gpt-image-2';
const B = 'nano-banana-2';

function quoteObj(models = [A, B], over = {}, base = T0) {
  const items = models.map((m) => ITEMS[m]);
  return {
    quoteId: ID, prompt: 'a red fox in snow', mediaType: 'image', createdAt: base, expiresAt: base + QUOTE_TTL_MS,
    items, totalEstimatedCredits: items.reduce((s, i) => s + i.estimatedCredits, 0),
    keyFingerprint: keyFingerprint(CANARY_KEY), ...over,
  };
}
function batchFrom(q) {
  const { quoteId, items, totalEstimatedCredits, ...rest } = q;
  return { ...rest, batchId: quoteId, models: items };
}
const bdir = (homeDir) => path.join(homeDir, 'batches', ID);
const resultPath = (homeDir, m) => path.join(bdir(homeDir), `${safeName(m)}.result.json`);
const readResult = async (homeDir, m) => JSON.parse(await fs.readFile(resultPath(homeDir, m), 'utf8'));
const exists = (p) => fs.access(p).then(() => true, () => false);

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

// Fake fetch counting generate requests per body.model. perModel[model] -> (n) => Response | throws.
// .calls / .counts record generate requests only; the free auth probe (F3) is recorded in .probes.
function countingFetch(perModel = {}, probe = undefined) {
  const counts = {};
  const bodies = [];
  const inner = fakeFetch(async (url, init) => {
    if (!url.endsWith('/api/ai/generate/')) return json(404, { code: -1 });
    const body = JSON.parse(init.body);
    bodies.push(body);
    counts[body.model] = (counts[body.model] || 0) + 1;
    const h = perModel[body.model];
    if (h) return h(counts[body.model]);
    return json(200, { code: 0, data: { id: `task-${body.model}-${counts[body.model]}`, status: 'pending' } });
  });
  const probes = [];
  const f = async (url, init) => {
    if (String(url).endsWith('/api/ai/query/')) {
      probes.push({ url: String(url), init });
      return probe ? probe(init) : json(200, { code: -1, message: 'Task not found' });
    }
    return inner(url, init);
  };
  f.calls = inner.calls;
  f.counts = counts;
  f.bodies = bodies;
  f.probes = probes;
  return f;
}
const total = (counts) => Object.values(counts).reduce((s, n) => s + n, 0);

async function setup({ models = [A, B], perModel, probe, quote = true, clockAt = T0 + 1000, ...over } = {}) {
  const dirs = await tmpDirs();
  const clock = fixedClock(clockAt);
  const fetch = countingFetch(perModel, probe);
  const deps = makeDeps({ fetch, postOnce: postOnceVia(fetch), now: clock.now, ...dirs, baseUrl: 'https://pixzoo.test', ...over });
  let saved;
  if (quote) saved = await saveQuote(dirs.homeDir, quoteObj(models));
  return { dirs, clock, fetch, deps, saved };
}
const byModel = (r, m) => r.models.find((x) => x.model === m);
const claimFiles = async (homeDir) => (await listFilesRecursive(homeDir)).filter((f) => f.endsWith('.claim'));

// ---------- refusals ----------

test('没有报价号、报价号不存在、报价过期都不能提交', async () => {
  const { deps, fetch, clock } = await setup();
  await assert.rejects(submitComparison({ quoteId: '' }, deps), QuoteError);
  await assert.rejects(submitComparison({}, deps), QuoteError);
  await assert.rejects(submitComparison({ quoteId: '../../x' }, deps), QuoteError);
  await assert.rejects(submitComparison({ quoteId: 'q_ffffffffffffffff' }, deps), QuoteError);
  clock.advance(QUOTE_TTL_MS);
  await assert.rejects(submitComparison({ quoteId: ID }, deps), QuoteError);
  assert.equal(fetch.calls.length, 0);
  // N1: the expiry is recorded (batch + every model sealed as not sent), never a send.
  for (const m of [A, B]) assert.equal((await readResult(deps.homeDir, m)).state, 'not_sent');
});

test('没钥匙不能提交，报错里有拿钥匙的网址', async () => {
  for (const apiKey of [undefined, '']) {
    const { deps, fetch } = await setup({ apiKey });
    await assert.rejects(submitComparison({ quoteId: ID }, deps), (e) => e instanceof QuoteError
      && e.message === MISSING_KEY_MESSAGE && e.message.includes('https://pixzoo.ai/openapi/#apikey')
      && e.message.includes('PIXZOO_API_KEY'));
    assert.equal(fetch.calls.length, 0);
    assert.deepEqual(await claimFiles(deps.homeDir), []);
  }
});

// ---------- normal flow ----------

test('报价号绑定：请求体等于报价文件内容', async () => {
  const { deps, fetch, dirs } = await setup();
  const r = await submitComparison({ quoteId: ID }, deps);
  assert.equal(r.batchId, ID);
  assert.equal(r.status, 'ok');
  const saved = JSON.parse(await fs.readFile(path.join(dirs.homeDir, 'quotes', `${ID}.json`), 'utf8'));
  assert.equal(fetch.bodies.length, 2);
  for (const item of saved.items) {
    const body = fetch.bodies.find((b) => b.model === item.model);
    assert.deepEqual(body, {
      schemaVersion: 1, mediaType: saved.mediaType, model: item.model, prompt: saved.prompt,
      scene: item.scene, options: item.options,
    });
  }
  for (const c of fetch.calls) {
    assert.equal(c.url, 'https://pixzoo.test/api/ai/generate/');
    assert.equal(c.init.headers.Authorization, `Bearer ${CANARY_KEY}`);
  }
});

test('先后两次只提交一次，返回同样任务号', async () => {
  const { deps, fetch } = await setup();
  const r1 = await submitComparison({ quoteId: ID }, deps);
  const r2 = await submitComparison({ quoteId: ID }, deps);
  assert.deepEqual(fetch.counts, { [A]: 1, [B]: 1 });
  for (const m of [A, B]) {
    assert.equal(byModel(r1, m).state, 'submitted');
    assert.equal(byModel(r1, m).taskId, `task-${m}-1`);
    assert.deepEqual(byModel(r2, m), byModel(r1, m));
  }
});

test('报价过期后再调已有批次返回原任务号', async () => {
  const { deps, fetch, clock } = await setup();
  await submitComparison({ quoteId: ID }, deps);
  clock.advance(11 * 60 * 1000);
  const r = await submitComparison({ quoteId: ID }, deps);
  assert.equal(r.status, 'ok');
  assert.equal(r.message, undefined);
  assert.deepEqual(fetch.counts, { [A]: 1, [B]: 1 });
  assert.equal(byModel(r, A).taskId, `task-${A}-1`);
  assert.equal(byModel(r, B).taskId, `task-${B}-1`);
});

test('三种提交状态写进结果文件，明确失败和结果未知都不重发', async () => {
  const models = [A, B, 'seedream-5.0', 'z-image-turbo'];
  const { deps, fetch, dirs } = await setup({
    models,
    perModel: {
      [B]: () => json(402, { code: -1, message: 'Insufficient credits' }),
      'seedream-5.0': () => { throw new Error('socket hang up'); },
      'z-image-turbo': () => json(504, { code: -1, message: 'Gateway Timeout' }),
    },
  });
  const r = await submitComparison({ quoteId: ID }, deps);
  const expect = { [A]: 'submitted', [B]: 'rejected', 'seedream-5.0': 'unknown', 'z-image-turbo': 'unknown' };
  for (const m of models) {
    const file = await readResult(dirs.homeDir, m);
    assert.equal(file.state, expect[m], m);
    assert.equal(byModel(r, m).state, expect[m], m);
  }
  const rej = await readResult(dirs.homeDir, B);
  assert.ok(rej.message.includes(rejectedHint(B)));
  assert.ok(rej.message.startsWith('Insufficient credits'));
  // composed once: the hint is stored and returned exactly once (ruling P3)
  assert.equal(byModel(r, B).message.split(rejectedHint(B)).length, 2);
  for (const m of ['seedream-5.0', 'z-image-turbo']) {
    assert.equal((await readResult(dirs.homeDir, m)).message, UNKNOWN_OUTCOME);
    assert.equal(byModel(r, m).message, UNKNOWN_OUTCOME);
  }
  await submitComparison({ quoteId: ID }, deps);
  assert.deepEqual(fetch.counts, { [A]: 1, [B]: 1, 'seedream-5.0': 1, 'z-image-turbo': 1 });
});

test('一项成功、一项余额不足：只对失败的那个给单独生成提示', async () => {
  const { deps } = await setup({ perModel: { [B]: () => json(402, { code: -1, message: 'Insufficient credits' }) } });
  const r = await submitComparison({ quoteId: ID }, deps);
  const all = JSON.stringify(r);
  assert.ok(!all.includes('Start a new comparison'));
  assert.equal(r.status, 'ok');
  const a = byModel(r, A);
  const b = byModel(r, B);
  assert.ok(!JSON.stringify(a).includes('generate_media'));
  assert.ok(b.message.includes('generate_media'));
  assert.ok(!b.message.includes(A));
  assert.equal(all.split('generate_media').length - 1, b.message.split('generate_media').length - 1);
});

test('建单后可能返回的拒绝不建议重提', async () => {
  const { deps, dirs, fetch } = await setup({
    perModel: { [B]: () => json(200, { code: -1, message: 'Generation request failed' }) },
  });
  const r = await submitComparison({ quoteId: ID }, deps);
  const file = await readResult(dirs.homeDir, B);
  assert.equal(file.state, 'unknown');
  assert.equal(file.message, UNKNOWN_OUTCOME);
  assert.equal(file.detail, 'Generation request failed');
  // C6: the server's detail is kept in the file only; the reply shows the fixed text.
  assert.equal(byModel(r, B).message, UNKNOWN_OUTCOME);
  assert.equal(byModel(r, B).detail, undefined);
  const all = JSON.stringify(r);
  assert.ok(!all.includes('Start a new comparison'));
  assert.ok(!all.includes('generate_media'));
  await submitComparison({ quoteId: ID }, deps);
  assert.deepEqual(fetch.counts, { [A]: 1, [B]: 1 });
});

// ---------- markers already there ----------

test('提交中不重发', async () => {
  const { deps, fetch, saved, clock } = await setup();
  await writeFixtureBatch(deps.homeDir, batchFrom(saved));
  await claimAt(deps.homeDir, A, clock.now());
  const r = await submitComparison({ quoteId: ID }, deps);
  assert.equal(fetch.counts[A], undefined);
  assert.equal(byModel(r, A).state, 'submitting');
  assert.equal(byModel(r, A).message, SUBMITTING_MESSAGE);
  assert.equal(fetch.counts[B], 1);
});

test('进程被杀后：有标记的 0 次重发，没标记的只补 1 次', async () => {
  const { deps, fetch, saved, clock } = await setup({ clockAt: T0 + 300000 });
  await writeFixtureBatch(deps.homeDir, batchFrom(saved));
  await claimAt(deps.homeDir, A, clock.now() - 251000);
  const r = await submitComparison({ quoteId: ID }, deps);
  assert.equal(fetch.counts[A], undefined);
  assert.equal(byModel(r, A).state, 'unknown');
  assert.equal(byModel(r, A).message, UNKNOWN_OUTCOME);
  assert.equal(fetch.counts[B], 1);
  assert.equal(byModel(r, B).state, 'submitted');
});

test('未开始的过期后不补提', async () => {
  const { deps, fetch, saved } = await setup({ clockAt: EXP + 1 });
  await writeFixtureBatch(deps.homeDir, batchFrom(saved));
  await claimAt(deps.homeDir, A, T0 + 1000);
  await writeResult(deps.homeDir, ID, A, { state: 'submitted', taskId: 'tA' });
  const r = await submitComparison({ quoteId: ID }, deps);
  assert.equal(fetch.calls.length, 0);
  assert.equal(r.status, 'expired');
  assert.equal(r.message, expiredHint([B], [{ model: A, taskId: 'tA' }]));
  assert.ok(r.message.includes(B) && r.message.includes('tA') && r.message.includes('generate_media'));
  assert.ok(!r.message.includes('quote_comparison'));
  assert.ok(!JSON.stringify(r).includes('Start a new comparison'));
  assert.equal(byModel(r, B).state, 'not_sent');
  assert.equal(byModel(r, B).message, notSentHint(B));
  assert.equal(byModel(r, A).taskId, 'tA');
  // C3: B is sealed before it is named as not submitted.
  assert.equal(await exists(path.join(bdir(deps.homeDir), `${safeName(B)}.claim`)), true);
  assert.deepEqual(await readResult(deps.homeDir, B), { state: 'not_sent', message: notSentHint(B) });
});

// ---------- broken records ----------

async function assertRefusedClean(deps, fetch, before) {
  await assert.rejects(submitComparison({ quoteId: ID }, deps), QuoteError);
  assert.equal(fetch.calls.length, 0);
  assert.deepEqual(await claimFiles(deps.homeDir), before ?? []);
}

test('坏 batch.json 不提交', async () => {
  for (const text of ['', '{"batchId":"q_01', 'null', '[1,2]', '42']) {
    const { deps, fetch } = await setup();
    const file = path.join(bdir(deps.homeDir), 'batch.json');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, text);
    await assertRefusedClean(deps, fetch);
    assert.equal(await fs.readFile(file, 'utf8'), text, 'batch.json must not be rewritten');
  }
});

test('合法 JSON 缺 expiresAt 不提交', async () => {
  {
    const { deps, fetch, saved } = await setup();
    const { expiresAt, ...noExp } = batchFrom(saved);
    await writeFixtureBatch(deps.homeDir, noExp);
    await assertRefusedClean(deps, fetch);
  }
  {
    const { deps, fetch, saved } = await setup();
    const { expiresAt, ...noExp } = saved;
    await fs.writeFile(path.join(deps.homeDir, 'quotes', `${ID}.json`), JSON.stringify(noExp));
    await assertRefusedClean(deps, fetch);
    assert.equal(await exists(path.join(bdir(deps.homeDir), 'batch.json')), false);
  }
});

test('报价两项、批次被改成三项不提交', async () => {
  const third = ITEMS['seedream-5.0'];
  {
    const { deps, fetch, saved } = await setup();
    const b = batchFrom(saved);
    await writeFixtureBatch(deps.homeDir, { ...b, models: [...b.models, third] });
    await assertRefusedClean(deps, fetch);
  }
  {
    const { deps, fetch, saved } = await setup();
    const b = batchFrom(saved);
    const models = [...b.models, third];
    await writeFixtureBatch(deps.homeDir, { ...b, models, contentHash: contentHash({ ...b, items: models }) });
    await assertRefusedClean(deps, fetch);
  }
});

test('报价文件被删 + 批次被改成三项不提交；只删报价文件也拒绝', async () => {
  const third = ITEMS['seedream-5.0'];
  {
    const { deps, fetch, saved } = await setup();
    const b = batchFrom(saved);
    const models = [...b.models, third];
    await writeFixtureBatch(deps.homeDir, { ...b, models, contentHash: contentHash({ ...b, items: models }) });
    await fs.unlink(path.join(deps.homeDir, 'quotes', `${ID}.json`));
    // C4: records exist for this id, so the refusal points at get_comparison, not at a new quote.
    await assert.rejects(submitComparison({ quoteId: ID }, deps), (e) => e instanceof QuoteError && /get_comparison/.test(e.message)
      && !/quote_comparison/.test(e.message));
    assert.equal(fetch.calls.length, 0);
    assert.deepEqual(await claimFiles(deps.homeDir), []);
  }
  {
    const { deps, fetch, saved } = await setup();
    await writeFixtureBatch(deps.homeDir, batchFrom(saved));
    await fs.unlink(path.join(deps.homeDir, 'quotes', `${ID}.json`));
    await assertRefusedClean(deps, fetch);
  }
});

test('有效报价 + 内容为 null 的批次不提交', async () => {
  const { deps, fetch } = await setup();
  const file = path.join(bdir(deps.homeDir), 'batch.json');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, 'null');
  await assertRefusedClean(deps, fetch);
  assert.equal(await fs.readFile(file, 'utf8'), 'null');
});

test('五个不同模型的批次不提交', async () => {
  const { deps, fetch, saved } = await setup();
  const models = [A, B, 'seedream-5.0', 'z-image-turbo', 'grok-imagine-image'].map((m) => ITEMS[m]);
  const b = batchFrom(saved);
  await writeFixtureBatch(deps.homeDir, { ...b, models, contentHash: contentHash({ ...b, items: models }) });
  await assertRefusedClean(deps, fetch);
});

test('batch.json 是目录（读出原始文件系统错误）也包成 QuoteError', async () => {
  const { deps, fetch } = await setup();
  await fs.mkdir(path.join(bdir(deps.homeDir), 'batch.json'), { recursive: true });
  await assertRefusedClean(deps, fetch);
});

// ---------- expiry races (single process) ----------

test('没有批次时过期复读：别的进程刚建好批次就返回原任务号', async () => {
  const { deps, fetch, saved } = await setup({ clockAt: EXP + 5000 });
  deps.hooks = {
    afterBatchMissing: async () => {
      await ensureBatch(deps.homeDir, saved);
      await tryClaim(deps.homeDir, ID, A, T0 + 2000);
      await writeResult(deps.homeDir, ID, A, { state: 'submitted', taskId: 'tA' });
    },
  };
  const r = await submitComparison({ quoteId: ID }, deps);
  assert.equal(fetch.calls.length, 0);
  assert.equal(byModel(r, A).state, 'submitted');
  assert.equal(byModel(r, A).taskId, 'tA');
  assert.equal(byModel(r, B).state, 'not_sent');
});

test('抢到标记后复查过期：写 not_sent，不发请求', async () => {
  let t = T0 + 1000;
  const { deps, fetch, dirs } = await setup({ now: () => t });
  deps.hooks = { beforeClaim: async () => { t = EXP + 1; } };
  const r = await submitComparison({ quoteId: ID }, deps);
  assert.equal(fetch.calls.length, 0);
  assert.equal(r.status, 'expired');
  for (const m of [A, B]) {
    assert.deepEqual(await readResult(dirs.homeDir, m), { state: 'not_sent', message: notSentHint(m) });
    assert.equal(byModel(r, m).state, 'not_sent');
    assert.equal(byModel(r, m).message, notSentHint(m));
  }
  assert.equal(r.message, expiredHint([A, B], []));
  await submitComparison({ quoteId: ID }, deps);
  assert.equal(fetch.calls.length, 0);
});

test('复读后只剩部分未提交', async () => {
  for (const nHasNotSent of [false, true]) {
    const { deps, fetch, saved } = await setup({ clockAt: EXP + 10000 });
    await writeFixtureBatch(deps.homeDir, batchFrom(saved));
    await claimAt(deps.homeDir, A, EXP + 10000 - 70000);
    if (nHasNotSent) {
      await claimAt(deps.homeDir, B, EXP + 1);
      await writeResult(deps.homeDir, ID, B, { state: 'not_sent', message: notSentHint(B) });
    }
    const r = await submitComparison({ quoteId: ID }, deps);
    assert.equal(fetch.calls.length, 0);
    assert.equal(r.status, 'expired');
    assert.equal(r.message, expiredHint([B], []));
    const a = byModel(r, A);
    assert.equal(a.state, 'submitting');
    assert.ok(!JSON.stringify(a).includes('generate_media'));
    assert.equal(byModel(r, B).state, 'not_sent');
  }
});

test('过期分支没有未提交的模型就不报过期', async () => {
  const { deps, fetch, clock } = await setup();
  await submitComparison({ quoteId: ID }, deps);
  clock.advance(QUOTE_TTL_MS);
  const r = await submitComparison({ quoteId: ID }, deps);
  assert.equal(r.status, 'ok');
  assert.equal(r.message, undefined);
  assert.ok(!JSON.stringify(r).includes('has expired'));
  assert.equal(total(fetch.counts), 2);
});

// ---------- write / claim failures ----------

test('写结果失败不补发（L2：本次回复带上任务号和说明）', async () => {
  const { deps, fetch } = await setup();
  deps.writeResult = async (homeDir, id, model, result, opts) => {
    if (model === A) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    return writeResult(homeDir, id, model, result, opts);
  };
  const r = await submitComparison({ quoteId: ID }, deps);
  // L2: this call still knows what the site answered: state and task id from the POST, plus a note.
  assert.equal(byModel(r, A).state, 'submitted');
  assert.equal(byModel(r, A).taskId, `task-${A}-1`);
  assert.match(byModel(r, A).message, /Could not save this result locally \(ENOSPC\); keep this task id; check https:\/\/pixzoo\.ai\/activity\/ai-tasks\//);
  assert.equal(byModel(r, B).state, 'submitted');
  assert.equal(await exists(path.join(bdir(deps.homeDir), `${safeName(A)}.claim`)), true); // marker stays
  delete deps.writeResult;
  const r2 = await submitComparison({ quoteId: ID }, deps);
  assert.equal(byModel(r2, A).state, 'submitting');
  assert.deepEqual(fetch.counts, { [A]: 1, [B]: 1 });
});

test('标记建不成：这个模型 0 次请求，告诉用户什么都没发', async () => {
  const { deps, fetch, saved } = await setup();
  await ensureBatch(deps.homeDir, saved);
  // R3: an injected EACCES instead of chmod 0o555, which has no effect on Windows (or for root).
  deps.openClaim = () => Promise.reject(Object.assign(new Error('EACCES'), { code: 'EACCES' }));
  const r = await submitComparison({ quoteId: ID }, deps);
  assert.equal(fetch.calls.length, 0);
  assert.equal(r.status, 'not_sent'); // W1: nothing sent is not ok
  for (const m of [A, B]) {
    assert.equal(byModel(r, m).state, 'not_started');
    assert.match(byModel(r, m).message, /nothing was sent/);
    assert.ok(byModel(r, m).message.includes(m));
    assert.ok(!byModel(r, m).message.includes(m === A ? B : A));
  }
  assert.deepEqual(await claimFiles(deps.homeDir), []);
});

// ---------- review round 1 ----------

const fsError = (code) => Object.assign(new Error(code), { code });

test('最终过期判定在重读之前：重读之后才过期，不提示单独生成', async () => {
  const { deps, fetch } = await setup();
  // B's marker cannot be created. The clock crosses expiresAt only from the 2nd now() call after
  // A's request went out: the expiry judgement must use the time taken before the final re-read.
  let afterFetch = 0;
  deps.now = () => {
    if (fetch.calls.length >= 1) {
      afterFetch += 1;
      if (afterFetch >= 2) return EXP + 1;
    }
    return T0 + 1000;
  };
  deps.openClaim = (file, flags) => (file.includes(`${safeName(B)}.claim`) ? Promise.reject(fsError('EIO')) : fs.open(file, flags));
  const r = await submitComparison({ quoteId: ID }, deps);
  assert.deepEqual(fetch.counts, { [A]: 1 });
  assert.equal(r.status, 'ok');
  assert.equal(r.message, undefined);
  assert.ok(!JSON.stringify(r).includes('generate_media'));
  assert.equal(byModel(r, B).state, 'not_started');
  assert.match(byModel(r, B).message, /nothing was sent/);
});

test('标记建出来但写内容失败：告诉用户什么都没发，不给单独重做提示，以后也不发', async () => {
  const { deps, fetch } = await setup();
  deps.openClaim = async (file, flags) => {
    const h = await fs.open(file, flags);
    if (!file.includes(`${safeName(A)}.claim`)) return h;
    return { writeFile: async () => { throw fsError('ENOSPC'); }, close: () => h.close() };
  };
  const r = await submitComparison({ quoteId: ID }, deps);
  const a = byModel(r, A);
  assert.equal(fetch.counts[A], undefined);
  assert.match(a.message, /nothing was sent/);
  assert.ok(a.message.includes(A) && !a.message.includes(B));
  assert.ok(!a.message.includes('generate_media'));
  assert.ok(!a.message.includes(SUBMITTING_MESSAGE));
  assert.ok(!JSON.stringify(r).includes('generate_media'));
  delete deps.openClaim;
  await submitComparison({ quoteId: ID }, deps);
  assert.equal(fetch.counts[A], undefined);
  assert.equal(fetch.counts[B], 1);
});

test('远端回显钥匙：返回值和磁盘上所有文件都不含钥匙', async () => {
  const { deps, dirs } = await setup({
    perModel: {
      [A]: () => json(200, { code: 0, data: { id: `t-${CANARY_KEY}`, status: 'pending' } }),
      [B]: () => json(402, { code: -1, message: `Insufficient credits for key ${CANARY_KEY}` }),
    },
  });
  const r = await submitComparison({ quoteId: ID }, deps);
  assert.equal(byModel(r, B).state, 'rejected');
  assert.ok(!JSON.stringify(r).includes(CANARY_KEY));
  const files = await listFilesRecursive(dirs.homeDir);
  assert.ok(files.length >= 5);
  for (const f of files) assert.ok(!(await fs.readFile(f, 'utf8')).includes(CANARY_KEY), f);
});

test('发出请求后最后一次重读失败：报错说明可能已发出、不要重发', async () => {
  const { deps, fetch } = await setup();
  deps.now = () => {
    if (fetch.calls.length >= 2) throw new Error('clock broke');
    return T0 + 1000;
  };
  await assert.rejects(submitComparison({ quoteId: ID }, deps), (e) => e instanceof QuoteError
    && /may already have been sent/.test(e.message) && /Do not resubmit/.test(e.message)
    && /get_comparison/.test(e.message) && !/unreadable/.test(e.message));
  assert.deepEqual(fetch.counts, { [A]: 1, [B]: 1 });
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
    child,
    lines,
    waitLine(pred) {
      const test_ = typeof pred === 'string' ? (l) => l === pred : (l) => pred.test(l);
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

async function siteAndQuote(t, handler, base = T0) {
  const site = await startFakeSite({
    '/api/ai/generate/': handler,
    // T1: the real server's answer for an unknown task id (the free key check).
    '/api/ai/query/': async () => ({ status: 200, body: { code: -1, message: 'task not found' } }),
  });
  t.after(() => site.close());
  const dirs = await tmpDirs();
  const saved = await saveQuote(dirs.homeDir, quoteObj([A, B], {}, base));
  const clockFile = path.join(dirs.outDir, 'clock.txt');
  const setClock = (ms) => fs.writeFile(clockFile, String(ms));
  return { site, dirs, saved, clockFile, setClock };
}
const childArgs = (dirs, site, clockFile, ...flags) => [dirs.homeDir, ID, site.baseUrl, CANARY_KEY, '--clock-file', clockFile, ...flags];
const okGenerate = async (req, body) => ({ status: 200, body: { code: 0, data: { id: `task-${body.model}`, status: 'pending' } } });

test('两个真进程并发，每个模型只收 1 次', { timeout: 30000 }, async (t) => {
  const { site, dirs, clockFile, setClock } = await siteAndQuote(t, okGenerate);
  await setClock(T0 + 1000);
  const c1 = startChild(t, childArgs(dirs, site, clockFile, '--wait-go'));
  const c2 = startChild(t, childArgs(dirs, site, clockFile, '--wait-go'));
  await Promise.all([c1.waitLine('ready'), c2.waitLine('ready')]);
  c1.send('go');
  c2.send('go');
  const [r1, r2] = await Promise.all([c1.result(), c2.result()]);
  assert.deepEqual(site.counts, { [A]: 1, [B]: 1 });
  for (const m of [A, B]) {
    assert.equal((await readResult(dirs.homeDir, m)).state, 'submitted');
    const x = byModel(r1, m);
    const y = byModel(r2, m);
    const ok = (x.state === 'submitted' && y.state === 'submitted' && x.taskId === y.taskId)
      || (x.state === 'submitted' && y.state === 'submitting')
      || (x.state === 'submitting' && y.state === 'submitted');
    assert.ok(ok, `${m}: ${JSON.stringify(x)} vs ${JSON.stringify(y)}`);
  }
});

test('过期竞态（双进程握手）：抢标记前暂停，期间过期 → 两边都不发', { timeout: 30000 }, async (t) => {
  const { site, dirs, clockFile, setClock } = await siteAndQuote(t, okGenerate);
  await setClock(T0 + 60000);
  const a = startChild(t, childArgs(dirs, site, clockFile, '--pause-before-claim'));
  await a.waitLine('paused');
  await setClock(EXP + 60000);
  const b = startChild(t, childArgs(dirs, site, clockFile));
  const rb = await b.result();
  assert.equal(rb.status, 'expired');
  assert.ok(rb.message.includes(A) && rb.message.includes(B) && rb.message.includes('generate_media'));
  a.send('resume');
  const ra = await a.result();
  assert.equal(ra.status, 'expired');
  assert.deepEqual(site.counts, {});
  for (const m of [A, B]) assert.equal((await readResult(dirs.homeDir, m)).state, 'not_sent');
  const r3 = await submitComparison({ quoteId: ID }, makeDeps({
    fetch, now: () => EXP + 70000, homeDir: dirs.homeDir, outDir: dirs.outDir, baseUrl: site.baseUrl,
  }));
  assert.equal(r3.status, 'expired');
  assert.deepEqual(site.counts, {});
});

test('过期判定后复读（双进程握手）：别人已建标记就不报过期', { timeout: 30000 }, async (t) => {
  // Quote created 540 s ago in real time, so markers' real mtime matches the shared clock.
  const base = Date.now() - 540000;
  const exp = base + QUOTE_TTL_MS;
  const held = [];
  let notify;
  const gotTwo = new Promise((resolve) => { notify = () => { if (held.length === 2) resolve(); }; });
  const { site, dirs, clockFile, setClock } = await siteAndQuote(t, (req, body) => new Promise((resolve) => {
    held.push(() => resolve({ status: 200, body: { code: 0, data: { id: `task-${body.model}` } } }));
    notify();
  }), base);
  await setClock(exp - 60000);
  const b = startChild(t, childArgs(dirs, site, clockFile, '--pause-after-state-read'));
  await b.waitLine('paused');
  const a = startChild(t, childArgs(dirs, site, clockFile));
  await gotTwo;
  await setClock(exp + 10000);
  b.send('resume');
  const rb = await b.result();
  assert.equal(rb.status, 'ok');
  assert.equal(rb.message, undefined);
  assert.equal(byModel(rb, A).state, 'submitting');
  assert.equal(byModel(rb, B).state, 'submitting');
  assert.ok(!JSON.stringify(rb).includes('generate_media'));
  for (const release of held) release();
  const ra = await a.result();
  assert.equal(byModel(ra, A).state, 'submitted');
  assert.deepEqual(site.counts, { [A]: 1, [B]: 1 });
});

test('我方标记建不出来、别的进程已提交：保留 submitted 状态和任务号，不说 nothing was sent', async () => {
  const { deps } = await setup();
  deps.hooks = {
    beforeClaim: async (m) => {
      if (m !== B) return;
      await claimAt(deps.homeDir, B, T0);
      await writeResult(deps.homeDir, ID, B, { state: 'submitted', taskId: 'other-task' }, { apiKey: CANARY_KEY });
    },
  };
  deps.openClaim = (file, flags) => (file.includes(`${safeName(B)}.claim`) ? Promise.reject(fsError('EIO')) : fs.open(file, flags));
  const r = await submitComparison({ quoteId: ID }, deps);
  const b = byModel(r, B);
  assert.equal(b.state, 'submitted');
  assert.equal(b.taskId, 'other-task');
  assert.ok(!JSON.stringify(b).includes('nothing was sent'));
});

// ---------- final review: C2 / C3 ----------

test('C3: a batch whose expiry was moved later than the quote is refused, nothing sent', async () => {
  const { deps, fetch, saved } = await setup({ clockAt: EXP + 1000 });
  await writeFixtureBatch(deps.homeDir, { ...batchFrom(saved), createdAt: T0 + 60000, expiresAt: EXP + 60000 });
  await assertRefusedClean(deps, fetch);
});

test('C2: a model another process claims after our final read is never named as not submitted', async () => {
  let t = T0 + 1000;
  const { deps, fetch, saved } = await setup({ now: () => t });
  await writeFixtureBatch(deps.homeDir, batchFrom(saved));
  // B was sealed not_sent earlier (by a call whose clock ran ahead).
  await claimAt(deps.homeDir, B, T0 + 500);
  await writeResult(deps.homeDir, ID, B, { state: 'not_sent', message: notSentHint(B) });
  // Our own marker for A fails once; the clock then passes expiry.
  let failed = false;
  deps.openClaim = (file, flags) => {
    if (file.includes(`${safeName(A)}.claim`) && !failed) {
      failed = true;
      t = EXP + 1;
      return Promise.reject(fsError('EIO'));
    }
    return fs.open(file, flags);
  };
  // Right after our read, another process claims and submits A.
  deps.hooks = {
    beforeSeal: async (m) => {
      if (m !== A) return;
      await claimAt(deps.homeDir, A, T0 + 500);
      await writeResult(deps.homeDir, ID, A, { state: 'submitted', taskId: 'other' });
    },
  };
  const r = await submitComparison({ quoteId: ID }, deps);
  assert.equal(fetch.calls.length, 0);
  assert.equal(r.status, 'expired');
  assert.equal(r.message, expiredHint([B], [{ model: A, taskId: 'other' }]));
  assert.equal(byModel(r, A).state, 'submitted');
  assert.ok(!JSON.stringify(byModel(r, A)).includes('generate_media'));
});

test('C3: submit seals a model it names as not sent; a later call with the clock rolled back sends nothing', async () => {
  let t = EXP + 5000;
  const { deps, fetch, saved } = await setup({ now: () => t });
  await writeFixtureBatch(deps.homeDir, batchFrom(saved));
  const r = await submitComparison({ quoteId: ID }, deps);
  assert.equal(r.status, 'expired');
  for (const m of [A, B]) assert.deepEqual(await readResult(deps.homeDir, m), { state: 'not_sent', message: notSentHint(m) });
  t = T0 + 1000;
  const r2 = await submitComparison({ quoteId: ID }, deps);
  assert.equal(fetch.calls.length, 0);
  for (const m of [A, B]) assert.equal(byModel(r2, m).state, 'not_sent');
});

// ---------- final review: C4 ----------

const recordsExist = (e) => e instanceof QuoteError
  && e.message.includes('This call sent nothing new.') // H3: only about this call, no promise about the future
  && !/will (not )?be sent|nothing will|sent again|will not send/i.test(e.message)
  && e.message.includes('get_comparison') && e.message.includes(ID)
  && e.message.includes('https://pixzoo.ai/activity/ai-tasks/')
  && !/quote_comparison|new quote|nothing was submitted/i.test(e.message);

test('C4: quote file missing but batch records exist: refuse without saying nothing was submitted', async () => {
  // batch.json present
  {
    const { deps, fetch, saved } = await setup();
    await writeFixtureBatch(deps.homeDir, batchFrom(saved));
    await fs.unlink(path.join(deps.homeDir, 'quotes', `${ID}.json`));
    await assert.rejects(submitComparison({ quoteId: ID }, deps), recordsExist);
    assert.equal(fetch.calls.length, 0);
  }
  // only a marker / result, no batch.json
  {
    const { deps, fetch } = await setup();
    await claimAt(deps.homeDir, A, T0 + 500);
    await writeResult(deps.homeDir, ID, A, { state: 'submitted', taskId: 'tA' });
    await fs.unlink(path.join(deps.homeDir, 'quotes', `${ID}.json`));
    await assert.rejects(submitComparison({ quoteId: ID }, deps), recordsExist);
    assert.equal(fetch.calls.length, 0);
  }
});

test('C4: nothing at all for the id: quote not found', async () => {
  const { deps, fetch } = await setup({ quote: false });
  await assert.rejects(submitComparison({ quoteId: ID }, deps),
    (e) => e instanceof QuoteError && e.message === 'Quote not found. Call quote_comparison first.');
  // an empty batch directory holds no records either
  await fs.mkdir(bdir(deps.homeDir), { recursive: true });
  await assert.rejects(submitComparison({ quoteId: ID }, deps),
    (e) => e instanceof QuoteError && e.message === 'Quote not found. Call quote_comparison first.');
  assert.equal(fetch.calls.length, 0);
});

// ---------- final review: C5 ----------

test('C5: the marker content and (off Windows) its directory are synced before the POST', async () => {
  const { deps, fetch } = await setup();
  const events = [];
  deps.openClaim = async (file, flags) => {
    const h = await fs.open(file, flags);
    const model = path.basename(file);
    return {
      writeFile: (d) => h.writeFile(d),
      sync: async () => { events.push(`sync ${model}`); return h.sync(); },
      close: () => h.close(),
    };
  };
  deps.syncDir = async () => { events.push('syncDir'); };
  const post = deps.postOnce;
  deps.postOnce = async (url, opts) => { events.push(`post ${JSON.parse(opts.body).model}`); return post(url, opts); };
  await submitComparison({ quoteId: ID }, deps);
  assert.deepEqual(fetch.counts, { [A]: 1, [B]: 1 });
  for (const m of [A, B]) {
    const p = events.indexOf(`post ${m}`);
    assert.ok(events.indexOf(`sync ${safeName(m)}.claim`) >= 0 && events.indexOf(`sync ${safeName(m)}.claim`) < p, events.join(','));
    if (process.platform !== 'win32') assert.ok(events.indexOf('syncDir') >= 0 && events.indexOf('syncDir') < p, events.join(','));
  }
});

test('C5: a failing fsync of the marker sends nothing for that model and never resends', async () => {
  const { deps, fetch } = await setup();
  deps.openClaim = async (file, flags) => {
    const h = await fs.open(file, flags);
    if (!file.includes(`${safeName(A)}.claim`)) return h;
    return { writeFile: (d) => h.writeFile(d), sync: async () => { throw fsError('EIO'); }, close: () => h.close() };
  };
  const r = await submitComparison({ quoteId: ID }, deps);
  assert.equal(fetch.counts[A], undefined);
  assert.equal(fetch.counts[B], 1);
  assert.match(byModel(r, A).message, /nothing was sent/);
  assert.ok(!JSON.stringify(byModel(r, A)).includes('generate_media'));
  delete deps.openClaim;
  await submitComparison({ quoteId: ID }, deps);
  assert.equal(fetch.counts[A], undefined);
});

test('C5: a failing directory fsync sends nothing', { skip: process.platform === 'win32' }, async () => {
  const { deps, fetch } = await setup();
  // Only the batch directory's own sync fails (the parent sync on creation is G2's test).
  deps.syncDir = async (d) => { if (path.basename(d) === ID) throw fsError('EIO'); };
  // R1: the batch folder is synced right after batch.json is created, so the whole call stops there.
  await assert.rejects(submitComparison({ quoteId: ID }, deps), /nothing was sent/);
  assert.equal(total(fetch.counts), 0);
});

// ---------- final review: F3 (wrong key) ----------

const KEY_REJECTED = /rejected the API key/;

test('F3: a rejected key is detected by a free probe before anything is created or sent', async () => {
  const answers = [
    () => json(200, { code: -1, message: 'no auth, please sign in' }),
    () => json(200, { code: -1, message: 'Unauthorized' }),
    () => json(401, { code: -1, message: 'whatever' }),
    () => new Response('Forbidden', { status: 403 }),
  ];
  for (const probe of answers) {
    const { deps, fetch } = await setup({ probe });
    await assert.rejects(submitComparison({ quoteId: ID }, deps), (e) => e instanceof QuoteError && KEY_REJECTED.test(e.message)
      && e.message.includes('https://pixzoo.ai/openapi/#apikey') && !e.message.includes(CANARY_KEY)
      && /nothing was sent/.test(e.message) && !e.message.includes('get_comparison'));
    assert.equal(fetch.calls.length, 0);
    assert.equal(fetch.probes.length, 1);
    assert.equal(await exists(bdir(deps.homeDir)), false);
  }
});

test('F3: the probe is one query for a dummy task with the key; only the "task not found" answer continues', async () => {
  for (const probe of [
    undefined,
    () => json(200, { code: -1, message: 'Task not found' }),
    () => json(200, { code: -1, message: 'task not found' }),
  ]) {
    const { deps, fetch } = await setup({ probe });
    const r = await submitComparison({ quoteId: ID }, deps);
    assert.equal(r.status, 'ok');
    assert.deepEqual(fetch.counts, { [A]: 1, [B]: 1 });
    assert.equal(fetch.probes.length, 1);
    const { url, init } = fetch.probes[0];
    assert.equal(url, 'https://pixzoo.test/api/ai/query/');
    assert.equal(init.headers.Authorization, 'Bearer ' + CANARY_KEY);
    assert.equal(typeof JSON.parse(init.body).taskId, 'string');
  }
});

test('F3: with an existing batch, a rejected key creates no new markers', async () => {
  const { deps, fetch, saved } = await setup({ probe: () => json(200, { code: -1, message: 'no auth, please sign in' }) });
  await writeFixtureBatch(deps.homeDir, batchFrom(saved));
  await claimAt(deps.homeDir, A, T0 + 500);
  await writeResult(deps.homeDir, ID, A, { state: 'submitted', taskId: 'tA' });
  const before = await claimFiles(deps.homeDir);
  await assert.rejects(submitComparison({ quoteId: ID }, deps), (e) => e instanceof QuoteError && KEY_REJECTED.test(e.message));
  assert.deepEqual(await claimFiles(deps.homeDir), before);
  assert.equal(fetch.calls.length, 0);
});

test('F3: nothing left to send means no probe', async () => {
  const { deps, fetch } = await setup();
  await submitComparison({ quoteId: ID }, deps);
  assert.equal(fetch.probes.length, 1);
  await submitComparison({ quoteId: ID }, deps);
  assert.equal(fetch.probes.length, 1);
});

// ---------- final review: R2 ----------

test('R2: on a file system without hard links the batch is still created and submit works', async () => {
  const { deps, fetch } = await setup();
  deps.link = async () => { throw fsError('ENOTSUP'); };
  const r = await submitComparison({ quoteId: ID }, deps);
  assert.equal(r.status, 'ok');
  assert.deepEqual(fetch.counts, { [A]: 1, [B]: 1 });
  for (const m of [A, B]) assert.equal(byModel(r, m).state, 'submitted');
  await submitComparison({ quoteId: ID }, deps);
  assert.deepEqual(fetch.counts, { [A]: 1, [B]: 1 });
});

// ---------- re-review: G1 / G2 / G4 / G5 ----------

test('G1: expired quote, batch.json missing but records exist: point to get_comparison, never "nothing submitted"', async () => {
  const { deps, fetch } = await setup({ clockAt: EXP + 1000 });
  await claimAt(deps.homeDir, A, T0 + 500);
  await writeResult(deps.homeDir, ID, A, { state: 'submitted', taskId: 'tA' });
  await assert.rejects(submitComparison({ quoteId: ID }, deps), recordsExist);
  assert.equal(fetch.calls.length, 0);
  // with nothing at all on disk the old wording stays
  const e = await setup({ clockAt: EXP + 1000 });
  await assert.rejects(submitComparison({ quoteId: ID }, e.deps), (x) => x instanceof QuoteError && /nothing was submitted/.test(x.message));
});

test('G2: a newly created batch directory is synced in its parent too, before anything is sent', { skip: process.platform === 'win32' }, async () => {
  const { deps } = await setup();
  const events = [];
  deps.syncDir = async (d) => { events.push(`sync ${path.relative(deps.homeDir, d)}`); };
  const post = deps.postOnce;
  deps.postOnce = async (url, opts) => { events.push('post'); return post(url, opts); };
  await submitComparison({ quoteId: ID }, deps);
  const firstPost = events.indexOf('post');
  assert.ok(firstPost > 0, events.join(','));
  const before = events.slice(0, firstPost);
  assert.ok(before.includes('sync batches'), events.join(','));
  assert.ok(before.includes(`sync ${path.join('batches', ID)}`), events.join(','));
});

test('G2: directory fsync not supported (EINVAL/ENOTSUP/EISDIR/EPERM) is tolerated; the marker file sync stays strict', async () => {
  for (const code of ['EINVAL', 'ENOTSUP', 'EISDIR', 'EPERM']) {
    const { deps, fetch } = await setup();
    deps.syncDir = async () => { throw fsError(code); };
    const r = await submitComparison({ quoteId: ID }, deps);
    assert.deepEqual(fetch.counts, { [A]: 1, [B]: 1 }, code);
    assert.equal(r.status, 'ok');
  }
});

test('G2: the parent directory fsync failing for real (EIO) refuses before anything is sent', { skip: process.platform === 'win32' }, async () => {
  const { deps, fetch } = await setup();
  deps.syncDir = async (d) => { if (path.basename(d) === 'batches') throw fsError('EIO'); };
  await assert.rejects(submitComparison({ quoteId: ID }, deps), (e) => e instanceof QuoteError && /nothing was sent/i.test(e.message));
  assert.equal(fetch.calls.length, 0);
  assert.deepEqual(await claimFiles(deps.homeDir), []);
});

test('G4: our marker and the seal both fail: no promise that the comparison will not send it', async () => {
  let t = T0 + 1000;
  const { deps } = await setup({ now: () => t });
  deps.openClaim = (file, flags) => {
    if (file.includes(`${safeName(B)}.claim`)) {
      t = EXP + 1;
      return Promise.reject(fsError('EIO'));
    }
    return fs.open(file, flags);
  };
  const r = await submitComparison({ quoteId: ID }, deps);
  const b = byModel(r, B);
  assert.notEqual(b.state, 'not_sent');
  assert.ok(b.message.includes('Could not confirm whether this model can still be sent. Check your task history at https://pixzoo.ai/activity/ai-tasks/ before generating it again.'), b.message);
  assert.ok(!b.message.includes(markerLeftNote(B)), b.message);
  assert.ok(!/will not send|stays in place/.test(b.message), b.message);
  assert.ok(!b.message.includes('generate_media'));
  assert.equal(await exists(path.join(bdir(deps.homeDir), `${safeName(B)}.claim`)), false);
});

test('G5: key rejected while the batch already has records: nothing NEW sent, earlier submissions unaffected', async () => {
  const { deps, fetch, saved } = await setup({ probe: () => json(200, { code: -1, message: 'no auth, please sign in' }) });
  await writeFixtureBatch(deps.homeDir, batchFrom(saved));
  await claimAt(deps.homeDir, A, T0 + 500);
  await writeResult(deps.homeDir, ID, A, { state: 'submitted', taskId: 'tA' });
  await assert.rejects(submitComparison({ quoteId: ID }, deps), (e) => e instanceof QuoteError
    && KEY_REJECTED.test(e.message)
    && /nothing new was sent in this call/i.test(e.message)
    && /earlier submissions/i.test(e.message)
    && e.message.includes(`get_comparison ${ID}`)
    && !/so nothing was sent/.test(e.message));
  assert.equal(fetch.calls.length, 0);
});

// ---------- third re-check: H1 ----------

test('H1: a failing batches/ fsync blocks every send attempt, with no marker left; once it works the model is sent once', { skip: process.platform === 'win32' }, async () => {
  const { deps, fetch } = await setup();
  let broken = true;
  deps.syncDir = async (d) => {
    if (broken && path.basename(d) === 'batches') throw fsError('EIO');
  };
  // 1st call: the batch folder is new; syncing batches/ fails -> refused, nothing sent.
  await assert.rejects(submitComparison({ quoteId: ID }, deps), QuoteError);
  assert.equal(fetch.calls.length, 0);
  // 2nd call: the folder already exists (no "creation"), the sync still fails -> still nothing sent.
  const r2 = await submitComparison({ quoteId: ID }, deps);
  assert.equal(fetch.calls.length, 0);
  for (const m of [A, B]) assert.match(byModel(r2, m).message, /nothing was sent/);
  assert.deepEqual(await claimFiles(deps.homeDir), []);
  // 3rd call: syncs work -> each model is sent exactly once.
  broken = false;
  const r3 = await submitComparison({ quoteId: ID }, deps);
  assert.deepEqual(fetch.counts, { [A]: 1, [B]: 1 });
  for (const m of [A, B]) assert.equal(byModel(r3, m).state, 'submitted');
  await submitComparison({ quoteId: ID }, deps);
  assert.deepEqual(fetch.counts, { [A]: 1, [B]: 1 });
});

test('H1: before every send the claim file, batch dir, batches/ and the data dir are all synced', { skip: process.platform === 'win32' }, async () => {
  const { deps, saved } = await setup();
  await ensureBatch(deps.homeDir, saved); // folder already exists: nothing is "newly created"
  const events = [];
  deps.syncDir = async (d) => { events.push(`dir ${path.relative(deps.homeDir, d) || '.'}`); };
  deps.openClaim = async (file, flags) => {
    const h = await fs.open(file, flags);
    return { writeFile: (x) => h.writeFile(x), sync: async () => { events.push('file'); return h.sync(); }, close: () => h.close() };
  };
  const post = deps.postOnce;
  deps.postOnce = async (url, opts) => { events.push('post'); return post(url, opts); };
  await submitComparison({ quoteId: ID }, deps);
  const before = events.slice(0, events.indexOf('post'));
  for (const e of ['file', `dir ${path.join('batches', ID)}`, 'dir batches', 'dir .']) assert.ok(before.includes(e), `${e}: ${events.join(',')}`);
});

// ---------- pre-push review: K4 ----------

test('K4: the data folder and every quote, batch, claim and result file are owner-only', { skip: process.platform === 'win32' }, async () => {
  const dirs = await tmpDirs();
  const home = path.join(dirs.homeDir, 'data'); // not there yet: created by us
  const fetch = countingFetch();
  const deps = makeDeps({ fetch, postOnce: postOnceVia(fetch), now: fixedClock(T0 + 1000).now, homeDir: home, outDir: dirs.outDir, baseUrl: 'https://pixzoo.test' });
  await saveQuote(home, quoteObj([A, B]));
  await submitComparison({ quoteId: ID }, deps);
  const entries = await modesUnder(home);
  assert.ok(entries.some((e) => e.path.endsWith('.claim')) && entries.some((e) => e.path.endsWith('.result.json')));
  assertOwnerOnly(entries);
});

// ---------- second pre-push review: L1 ----------

test('L1: cancelled during the free key check -> nothing is claimed or sent', async () => {
  const ac = new AbortController();
  const { deps, fetch } = await setup({ probe: async () => { ac.abort(); return json(200, { code: -1, message: 'Task not found' }); } });
  await submitComparison({ quoteId: ID }, deps, { signal: ac.signal });
  assert.equal(fetch.probes.length, 1);
  assert.equal(fetch.calls.length, 0);
  assert.deepEqual(await claimFiles(deps.homeDir), []);
  // Still resubmittable within the quote's validity: each model is then sent once.
  await submitComparison({ quoteId: ID }, deps);
  assert.deepEqual(fetch.counts, { [A]: 1, [B]: 1 });
});

test('L1: cancelled while the first model is being sent -> its POST finishes and is recorded, no further POSTs', async () => {
  const ac = new AbortController();
  let aSent;
  const aDone = new Promise((resolve) => { aSent = resolve; });
  const { deps, fetch } = await setup({
    perModel: { [A]: () => { ac.abort(); return json(200, { code: 0, data: { id: 'task-A', status: 'pending' } }); } },
  });
  deps.hooks = { beforeClaim: async (m) => { if (m === B) await aDone; } };
  const wr = deps.writeResult || writeResult;
  deps.writeResult = async (...a) => { const r = await wr(...a); if (a[2] === A) aSent(); return r; };
  const r = await submitComparison({ quoteId: ID }, deps, { signal: ac.signal });
  assert.deepEqual(fetch.counts, { [A]: 1 });
  assert.equal(byModel(r, A).state, 'submitted');
  assert.equal(byModel(r, A).taskId, 'task-A');
  assert.equal((await readResult(deps.homeDir, A)).taskId, 'task-A');
  assert.equal(await exists(path.join(bdir(deps.homeDir), `${safeName(B)}.claim`)), false);
});

test('L1: cancelled after a marker was made but before its POST -> sealed as not sent, never sent later', async () => {
  const ac = new AbortController();
  const { deps, fetch } = await setup();
  deps.openClaim = async (file, flags, mode) => {
    const h = await fs.open(file, flags, mode);
    if (file.includes(`${safeName(A)}.claim`)) ac.abort();
    return h;
  };
  const r = await submitComparison({ quoteId: ID }, deps, { signal: ac.signal });
  assert.equal(fetch.counts[A], undefined);
  assert.equal(byModel(r, A).state, 'not_sent');
  assert.match((await readResult(deps.homeDir, A)).message, /cancelled before/);
  await submitComparison({ quoteId: ID }, deps);
  assert.equal(fetch.counts[A], undefined);
});

// ---------- third pre-push review: M4 ----------

test('M4: a model sealed because of a cancel does not make a still-valid quote "expired"', async () => {
  const ac = new AbortController();
  const { deps, fetch } = await setup(); // clock does not move: the quote stays valid
  deps.openClaim = async (file, flags, mode) => {
    const h = await fs.open(file, flags, mode);
    if (file.includes(`${safeName(A)}.claim`)) ac.abort();
    return h;
  };
  const r = await submitComparison({ quoteId: ID }, deps, { signal: ac.signal });
  assert.equal(byModel(r, A).state, 'not_sent');
  assert.match(byModel(r, A).message, /cancelled before/); // the cancel reason is kept
  assert.equal(r.status, 'cancelled');
  assert.ok(!/expired/i.test(r.message || ''), r.message);
  // A later call on the same valid quote: still not "expired".
  const r2 = await submitComparison({ quoteId: ID }, deps);
  assert.notEqual(r2.status, 'expired');
  assert.equal(fetch.counts[A], undefined);
});

// ---------- third pre-push review: M1 ----------

const OTHER_KEY = 'other-Kk27-test-key-91ab';
const DIFFERENT_KEY = /This quote was created with a different pixzoo\.ai API key; request a new quote with the current key\./;

test('M1: a quote made with one key cannot be submitted with another: nothing created, nothing sent', async () => {
  const { deps, fetch } = await setup();
  deps.apiKey = OTHER_KEY;
  await assert.rejects(submitComparison({ quoteId: ID }, deps), (e) => e instanceof QuoteError && DIFFERENT_KEY.test(e.message));
  assert.equal(fetch.probes.length, 0);
  assert.equal(fetch.calls.length, 0);
  assert.equal(await exists(bdir(deps.homeDir)), false);
  deps.apiKey = CANARY_KEY;
  await submitComparison({ quoteId: ID }, deps);
  assert.deepEqual(fetch.counts, { [A]: 1, [B]: 1 });
});

test('M1: resuming unsent models with another key is refused too; the original key sends them once', async () => {
  const { deps, fetch } = await setup();
  deps.openClaim = (file, flags, mode) => (file.includes(`${safeName(B)}.claim`) ? Promise.reject(fsError('EIO')) : fs.open(file, flags, mode));
  await submitComparison({ quoteId: ID }, deps);
  assert.deepEqual(fetch.counts, { [A]: 1 });
  delete deps.openClaim;
  const probes = fetch.probes.length;
  deps.apiKey = OTHER_KEY;
  // N2: records exist, so no "request a new quote" (A was already submitted); point to get_comparison.
  await assert.rejects(submitComparison({ quoteId: ID }, deps), (e) => e instanceof QuoteError
    && !/request a new quote with the current key/.test(e.message)
    && /This comparison was started with a different pixzoo\.ai API key/.test(e.message)
    && /Nothing new was sent/.test(e.message)
    && e.message.includes(`get_comparison ${ID}`) && /original key/.test(e.message)
    && e.message.includes('https://pixzoo.ai/activity/ai-tasks/')
    && /Do not request a new quote for models that were already submitted/.test(e.message));
  assert.deepEqual(fetch.counts, { [A]: 1 });
  assert.equal(fetch.probes.length, probes);
  assert.equal(await exists(path.join(bdir(deps.homeDir), `${safeName(B)}.claim`)), false);
  deps.apiKey = CANARY_KEY;
  await submitComparison({ quoteId: ID }, deps);
  assert.deepEqual(fetch.counts, { [A]: 1, [B]: 1 });
});

// ---------- fourth pre-push review: N1 ----------

test('N1: once judged expired the quote stays expired: a clock rolled back into validity never sends', async () => {
  const { deps, fetch, clock } = await setup();
  clock.advance(QUOTE_TTL_MS); // expired, no batch yet
  await assert.rejects(submitComparison({ quoteId: ID }, deps), (e) => e instanceof QuoteError && /expired/.test(e.message));
  assert.equal(fetch.calls.length, 0);
  // The expiry is persisted through the seal path: every model is a permanent not_sent.
  for (const m of [A, B]) assert.equal((await readResult(deps.homeDir, m)).state, 'not_sent');
  clock.advance(-QUOTE_TTL_MS); // back inside the quote's validity
  const r = await submitComparison({ quoteId: ID }, deps);
  assert.equal(fetch.calls.length, 0);
  for (const m of [A, B]) assert.equal(byModel(r, m).state, 'not_sent');
});

// ---------- fifth pre-push review: P1 ----------

const NEW_QUOTE_ADVICE = /quote_comparison|new quote/i;

test('P1: when a seal fails on the first expiry, no new-quote advice; that model gets the cannot-confirm wording', async () => {
  const { deps, fetch, clock } = await setup();
  deps.writeResult = async (homeDir, id, model, result, opts) => {
    if (model === B) throw fsError('EIO');
    return writeResult(homeDir, id, model, result, opts);
  };
  clock.advance(QUOTE_TTL_MS);
  const r = await submitComparison({ quoteId: ID }, deps);
  const text = JSON.stringify(r);
  assert.ok(!NEW_QUOTE_ADVICE.test(text), text);
  assert.equal(byModel(r, A).state, 'not_sent');
  assert.equal(byModel(r, B).state, 'unknown');
  assert.equal(byModel(r, B).message, CANNOT_CONFIRM);
  assert.equal(fetch.calls.length, 0);
  // Rolled back into validity: the sealed model stays sealed and nothing is sent.
  delete deps.writeResult;
  clock.advance(-QUOTE_TTL_MS);
  const r2 = await submitComparison({ quoteId: ID }, deps);
  assert.equal(fetch.calls.length, 0);
  assert.equal(byModel(r2, A).state, 'not_sent');
  assert.equal((await readResult(deps.homeDir, A)).state, 'not_sent');
});

test('P1: when the expiry cannot be recorded at all, the refusal gives no new-quote advice', async () => {
  const { deps, fetch, clock } = await setup();
  // S5: a failing FILE fsync (strict on every platform); folder syncs are skipped on win32.
  deps.syncFile = async () => { throw fsError('EIO'); };
  clock.advance(QUOTE_TTL_MS);
  await assert.rejects(submitComparison({ quoteId: ID }, deps), (e) => e instanceof QuoteError
    && /expired/.test(e.message) && !NEW_QUOTE_ADVICE.test(e.message)
    && e.message.includes('https://pixzoo.ai/activity/ai-tasks/'));
  assert.equal(fetch.calls.length, 0);
});

test('P1: only when every model is sealed does the refusal suggest a new quote', async () => {
  const { deps, clock } = await setup();
  clock.advance(QUOTE_TTL_MS);
  await assert.rejects(submitComparison({ quoteId: ID }, deps), (e) => e instanceof QuoteError && /quote_comparison/.test(e.message));
});

// ---------- fifth pre-push review: P3 ----------

test('P3: a result whose fsync fails is reported like L2: task id kept, not-saved note, marker stays', async () => {
  const { deps, fetch } = await setup();
  deps.writeResult = (homeDir, id, model, result, opts) => writeResult(homeDir, id, model, result, {
    ...opts, ...(model === A ? { syncFile: async () => { throw fsError('EIO'); } } : {}),
  });
  const r = await submitComparison({ quoteId: ID }, deps);
  assert.equal(byModel(r, A).state, 'submitted');
  assert.equal(byModel(r, A).taskId, `task-${A}-1`);
  assert.match(byModel(r, A).message, /Could not save this result locally \(EIO\); keep this task id/);
  assert.equal(byModel(r, B).state, 'submitted');
  assert.equal(await exists(path.join(bdir(deps.homeDir), `${safeName(A)}.claim`)), true);
  delete deps.writeResult;
  await submitComparison({ quoteId: ID }, deps);
  assert.deepEqual(fetch.counts, { [A]: 1, [B]: 1 });
});

// ---------- seventh review: R1 (durable batch.json) ----------

test('R1: a failing fsync of batch.json sends nothing', async () => {
  const { deps, fetch } = await setup();
  deps.syncFile = async (h, file) => {
    if (file && path.basename(file).startsWith('batch.json')) throw fsError('EIO');
    return h.sync();
  };
  await assert.rejects(submitComparison({ quoteId: ID }, deps), /nothing was sent/);
  assert.equal(total(fetch.counts), 0);
  assert.equal((await claimFiles(deps.homeDir)).length, 0);
});

test('R1: batch.json is fsynced (file and folder) before the first paid request', async () => {
  const { deps } = await setup();
  const events = [];
  deps.syncFile = async (h, file) => { if (file) events.push(`file ${path.basename(file).split('.tmp-')[0]}`); return h.sync(); };
  deps.syncDir = async (d) => { events.push(`dir ${path.basename(d)}`); };
  const post = deps.postOnce;
  deps.postOnce = async (url, opts) => { events.push('post'); return post(url, opts); };
  await submitComparison({ quoteId: ID }, deps);
  const p = events.indexOf('post');
  const f = events.lastIndexOf('file batch.json');
  assert.ok(f >= 0 && f < p, events.join(','));
  if (process.platform !== 'win32') {
    const d = events.indexOf(`dir ${ID}`, f);
    assert.ok(d > f && d < p, events.join(','));
  }
});

// ---------- ninth review: T1 (probe outage never continues) ----------

const PROBE_UNREACHABLE = /Could not reach pixzoo\.ai to check the API key; nothing was sent\. Try submit_comparison again in a moment with the same quoteId\./;

test('T1: a probe timeout, network error, 5xx or unrecognised answer sends nothing and is retryable', async () => {
  for (const probe of [
    () => json(500, { code: -1, message: 'oops' }),
    () => json(502, 'bad gateway'),
    () => { throw new TypeError('fetch failed'); },
    () => { throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }); },
    () => json(200, { code: -1, message: 'database error' }),
    () => json(200, { code: 0, data: {} }),
    () => new Response('<html>maintenance</html>', { status: 200 }),
  ]) {
    const { deps, fetch } = await setup({ probe });
    await assert.rejects(submitComparison({ quoteId: ID }, deps), (e) => e instanceof QuoteError && PROBE_UNREACHABLE.test(e.message));
    assert.equal(fetch.calls.length, 0);
    assert.equal(fetch.probes.length, 1);
    assert.equal(await exists(bdir(deps.homeDir)), false);
    assert.ok(await exists(path.join(deps.homeDir, 'quotes', `${ID}.json`)));
  }
});

test('T1: after an outage the same quote is sent once when the probe works again', async () => {
  let down = true;
  const { deps, fetch } = await setup({ probe: () => (down ? json(503, {}) : json(200, { code: -1, message: 'task not found' })) });
  await assert.rejects(submitComparison({ quoteId: ID }, deps), PROBE_UNREACHABLE);
  down = false;
  const r = await submitComparison({ quoteId: ID }, deps);
  assert.equal(r.status, 'ok');
  assert.deepEqual(fetch.counts, { [A]: 1, [B]: 1 });
});

// ---------- tenth review: U1 (confirmation only when something would be sent) ----------

test('U1: resuming a partly sent batch asks only about the models that would be sent', async () => {
  const { deps, fetch, saved } = await setup();
  await ensureBatch(deps.homeDir, saved);
  await claimAt(deps.homeDir, A, T0 + 500);
  await writeResult(deps.homeDir, ID, A, { state: 'submitted', taskId: 'tA' });
  const asked = [];
  const confirm = async (summary) => { asked.push(summary); return true; };
  await submitComparison({ quoteId: ID }, deps, { confirm });
  assert.equal(asked.length, 1);
  assert.deepEqual(asked[0].items.map((i) => i.model), [B]);
  assert.equal(asked[0].totalEstimatedCredits, ITEMS[B].estimatedCredits);
  assert.deepEqual(fetch.counts, { [B]: 1 });
  // Everything sent: nothing to confirm.
  await submitComparison({ quoteId: ID }, deps, { confirm });
  assert.equal(asked.length, 1);
});

test('U1: a declined confirmation sends nothing and leaves no marker', async () => {
  const { deps, fetch, saved } = await setup();
  const r = submitComparison({ quoteId: ID }, deps, { confirm: async () => false });
  await assert.rejects(r, (e) => e instanceof QuoteError
    && e.message === `Not confirmed; nothing was sent. The quote stays valid until ${new Date(saved.expiresAt).toISOString()}.`);
  assert.equal(total(fetch.counts), 0);
  assert.deepEqual(await claimFiles(deps.homeDir), []);
});

// ---------- eleventh review: V1 (the in-memory receipt wins over a read_error) ----------

test('V1: result write fails and the re-read gives read_error: the reply still has the task id and the note', async () => {
  const { deps, fetch } = await setup();
  let sentA = false;
  deps.writeResult = async (homeDir, id, model, result, opts) => {
    if (model === A) { sentA = true; throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); }
    return writeResult(homeDir, id, model, result, opts);
  };
  deps.statRecordFile = async (file) => {
    if (sentA && path.basename(file) === `${safeName(A)}.claim`) throw fsError('EIO');
    return fs.stat(file);
  };
  const r = await submitComparison({ quoteId: ID }, deps);
  assert.equal(byModel(r, A).state, 'submitted');
  assert.equal(byModel(r, A).taskId, `task-${A}-1`);
  assert.match(byModel(r, A).message, /Could not save this result locally \(ENOSPC\); keep this task id/);
  assert.deepEqual(fetch.counts, { [A]: 1, [B]: 1 });
});

test('V2: a confirm that throws is not a decline: nothing sent, "could not ask" with the reason', async () => {
  const { deps, fetch } = await setup();
  const confirm = async () => { throw new Error('MCP error -32601: Method not found'); };
  await assert.rejects(submitComparison({ quoteId: ID }, deps, { confirm }), (e) => e instanceof QuoteError
    && e.message === 'Could not ask for confirmation (MCP error -32601: Method not found); nothing was sent.');
  assert.equal(total(fetch.counts), 0);
  assert.deepEqual(await claimFiles(deps.homeDir), []);
});

// ---------- twelfth review: W1 (nothing sent is not "ok") ----------

test('W1: both markers fail: status not_sent, retry advice with the expiry, no get_comparison step', async () => {
  const { deps, fetch, saved } = await setup();
  deps.openClaim = async () => { throw fsError('EIO'); };
  const r = await submitComparison({ quoteId: ID }, deps);
  assert.equal(total(fetch.counts), 0);
  assert.equal(r.status, 'not_sent');
  assert.equal(r.message, `Nothing was sent. Try submit_comparison again with the same quoteId before ${new Date(saved.expiresAt).toISOString()}.`);
  assert.equal(r.next, undefined);
  assert.ok(!JSON.stringify(r).includes('get_comparison'), JSON.stringify(r));
  for (const m of [A, B]) assert.equal(byModel(r, m).state, 'not_started');
});

test('W1: when one model was sent the status stays ok with the get_comparison step', async () => {
  const { deps, fetch } = await setup();
  deps.openClaim = async (file, flags) => {
    if (file.includes(`${safeName(A)}.claim`)) throw fsError('EIO');
    return fs.open(file, flags);
  };
  const r = await submitComparison({ quoteId: ID }, deps);
  assert.deepEqual(fetch.counts, { [B]: 1 });
  assert.equal(r.status, 'ok');
  assert.match(r.next, /get_comparison/);
});
