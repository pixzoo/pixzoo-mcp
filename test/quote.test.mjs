import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { listModels, quoteComparison, DEFAULT_MODELS } from '../src/compare.js';
import { QuoteError } from '../src/catalog.js';
import { ESTIMATE_NOTE, estimateCredits } from '../src/pricing.js';
import { contentHash, QUOTE_TTL_MS, loadQuote, keyFingerprint } from '../src/quotes.js';
import { AUTH_PROBE_TASK_ID } from '../src/api.js';
import { MISSING_KEY_MESSAGE, KEY_REJECTED_MESSAGE } from '../src/report.js';
import { tmpDirs, fakeFetch, makeDeps, loadFixtureCatalog, fixedClock, listFilesRecursive, CANARY_KEY } from './helpers.mjs';

async function setup(over = {}) {
  const catalog = await loadFixtureCatalog();
  const dirs = await tmpDirs();
  const clock = fixedClock(1_800_000_000_000);
  const fetch = fakeFetch((url) => {
    if (url.endsWith('/openapi/models.json')) {
      return new Response(JSON.stringify(catalog), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('nope', { status: 500 });
  });
  const deps = makeDeps({ fetch, now: clock.now, ...dirs, ...over });
  return { deps, fetch, dirs, clock };
}

// R3: the only query allowed is the free auth probe (fixed probe task id).
const noGenerate = (fetch) => assert.equal(
  fetch.calls.some((c) => c.url.includes('/api/ai/generate/')
    || (c.url.includes('/api/ai/query/') && !String(c.init && c.init.body).includes(AUTH_PROBE_TASK_ID))), false);

test('报价不调用提交接口', async () => {
  const { deps, fetch } = await setup();
  await quoteComparison({ prompt: 'a cat' }, deps);
  noGenerate(fetch);
});

test('图片默认组合 1K 预计 6 积分', async () => {
  const { deps, dirs } = await setup();
  const q = await quoteComparison({ prompt: 'a cat' }, deps);
  assert.equal(q.items.length, 4);
  assert.deepEqual(q.items.map((i) => i.model), DEFAULT_MODELS.image);
  assert.equal(q.totalEstimatedCredits, 6);
  assert.equal(q.note, ESTIMATE_NOTE);
  const files = await listFilesRecursive(path.join(dirs.homeDir, 'quotes'));
  assert.equal(files.length, 1);
  assert.ok(files[0].endsWith(`${q.quoteId}.json`));
});

test('视频默认约 36，两模型 23', async () => {
  const { deps } = await setup();
  const q = await quoteComparison({ prompt: 'a cat', mediaType: 'video' }, deps);
  assert.equal(q.items.length, 3);
  assert.equal(q.totalEstimatedCredits, 36);
  for (const i of q.items) assert.deepEqual(i.options, { resolution: '480p', duration: 5 });
  const q2 = await quoteComparison({ prompt: 'a cat', mediaType: 'video', models: ['seedance-2.0-mini', 'grok-imagine-video'] }, deps);
  assert.equal(q2.totalEstimatedCredits, 23);
});

test('不传 mediaType 当图片', async () => {
  const { deps } = await setup();
  const q = await quoteComparison({ prompt: 'a cat' }, deps);
  assert.equal(q.mediaType, 'image');
});

test('模型数不在 2～4 报错', async () => {
  const { deps, dirs } = await setup();
  await assert.rejects(quoteComparison({ prompt: 'a', models: ['gpt-image-2'] }, deps), QuoteError);
  await assert.rejects(quoteComparison({ prompt: 'a', models: ['gpt-image-2', 'nano-banana-2', 'seedream-5.0', 'z-image-turbo', 'grok-imagine-image'] }, deps), QuoteError);
  assert.deepEqual(await listFilesRecursive(dirs.homeDir), []);
});

test('重复模型名报错', async () => {
  const { deps } = await setup();
  await assert.rejects(
    quoteComparison({ prompt: 'a', models: ['gpt-image-2', 'gpt-image-2'] }, deps),
    (e) => e instanceof QuoteError && /duplicate/i.test(e.message));
});

test('不支持的参数在报价阶段报错且不写文件', async () => {
  const { deps, dirs } = await setup();
  await assert.rejects(quoteComparison({ prompt: 'a', resolution: '8K' }, deps), QuoteError);
  assert.deepEqual(await listFilesRecursive(dirs.homeDir), []);
});

test('提示词含钥匙拒绝报价', async () => {
  const { deps, dirs } = await setup();
  await assert.rejects(
    quoteComparison({ prompt: `draw ${CANARY_KEY}` }, deps),
    (e) => e instanceof QuoteError && !e.message.includes(CANARY_KEY));
  assert.deepEqual(await listFilesRecursive(dirs.homeDir), []);
});

test('空提示词报错，长提示词不限长度', async () => {
  const { deps } = await setup();
  await assert.rejects(quoteComparison({ prompt: '   ' }, deps), QuoteError);
  await assert.rejects(quoteComparison({ prompt: 42 }, deps), QuoteError);
  const q = await quoteComparison({ prompt: 'x'.repeat(5000) }, deps);
  assert.equal(q.prompt.length, 5000);
});

test('报价号绑定内容', async () => {
  const { deps, dirs } = await setup();
  const q = await quoteComparison({ prompt: '  a cat  ' }, deps);
  const saved = JSON.parse(await fs.readFile(path.join(dirs.homeDir, 'quotes', `${q.quoteId}.json`), 'utf8'));
  assert.equal(saved.prompt, 'a cat');
  assert.equal(saved.prompt, q.prompt);
  assert.deepEqual(saved.items.map((i) => [i.model, i.options]), q.items.map((i) => [i.model, i.options]));
  assert.equal(saved.totalEstimatedCredits, q.totalEstimatedCredits);
  assert.equal(saved.expiresAt, saved.createdAt + QUOTE_TTL_MS);
  assert.equal(saved.contentHash, contentHash(saved));
});

test('listModels：列出全部可用文生模型，默认的标记，无文生场景的排除', async () => {
  const catalog = await loadFixtureCatalog();
  const extra = { id: 'edit-only-x', label: 'Edit Only', mediaType: 'image', scenes: ['image-to-image'], pricing: { type: 'fixed', credits: 1 } };
  const dirs = await tmpDirs();
  const fetch = fakeFetch((url) => url.endsWith('/openapi/models.json')
    ? new Response(JSON.stringify({ ...catalog, models: [...catalog.models, extra] }), { status: 200 })
    : new Response('nope', { status: 500 }));
  const deps = makeDeps({ fetch, ...dirs });
  const r = await listModels(deps);
  assert.equal(r.note, ESTIMATE_NOTE);
  const ids = r.models.map((m) => m.id);
  assert.ok(!ids.includes('edit-only-x'));
  const usable = catalog.models.filter((m) => m.scenes.includes(m.mediaType === 'image' ? 'text-to-image' : 'text-to-video')).map((m) => m.id);
  assert.deepEqual([...ids].sort(), [...usable].sort());
  const defaults = [...DEFAULT_MODELS.image, ...DEFAULT_MODELS.video];
  for (const id of defaults) assert.equal(r.models.find((m) => m.id === id).default, true, id);
  assert.deepEqual(r.models.filter((m) => m.default).map((m) => m.id).sort(), [...defaults].sort());
  const m = r.models.find((x) => x.id === 'gpt-image-2');
  assert.deepEqual(Object.keys(m).sort(), ['aspectRatios', 'default', 'durations', 'id', 'label', 'mediaType', 'pricing', 'resolutions', 'textScene'].sort());
  assert.equal(m.textScene, 'text-to-image');
  assert.ok(m.resolutions.includes('1K'));
  assert.deepEqual(await listFilesRecursive(dirs.homeDir), []);
  noGenerate(fetch);
});

test('报价存盘后能用 loadQuote 读回，createdAt 等于时钟', async () => {
  const { deps, dirs, clock } = await setup();
  const q = await quoteComparison({ prompt: 'a cat' }, deps);
  const loaded = await loadQuote(dirs.homeDir, q.quoteId);
  assert.ok(loaded);
  assert.equal(loaded.createdAt, clock.now());
  assert.equal(loaded.contentHash, q.contentHash);
});

// ---------- pre-push review: K1 ----------

test('K1: a resolution the user passes reaches a fixed-price model and is priced at its fixed price', async () => {
  const { deps } = await setup();
  const q = await quoteComparison({ prompt: 'a', models: ['z-image-turbo', 'gpt-image-2'], resolution: '2K' }, deps);
  const z = q.items.find((i) => i.model === 'z-image-turbo');
  assert.deepEqual(z.options, { resolution: '2K' });
  assert.equal(z.estimatedCredits, estimateCredits((await loadFixtureCatalog()).models.find((m) => m.id === 'z-image-turbo'), {}));
  await assert.rejects(quoteComparison({ prompt: 'a', models: ['seedream-5.0', 'gpt-image-2'], resolution: '1K' }, deps),
    (e) => e instanceof QuoteError && /seedream-5\.0/.test(e.message) && /2K, 3K/.test(e.message));
});

// ---------- second pre-push review: L4 ----------

test('L4: every quote item shows the resolution it will use, the model default when none is sent', async () => {
  const { deps } = await setup();
  const q = await quoteComparison({ prompt: 'a' }, deps); // default image set
  const res = Object.fromEntries(q.items.map((i) => [i.model, i.effectiveResolution]));
  assert.deepEqual(res, {
    'nano-banana-2': '1K', 'gpt-image-2': '1K', 'seedream-5.0': '2K (model default)', 'z-image-turbo': '1K (model default)',
  });
  // Display only: what is sent and saved is unchanged.
  assert.deepEqual(q.items.find((i) => i.model === 'seedream-5.0').options, {});
  assert.equal('effectiveResolution' in (await loadQuote(deps.homeDir, q.quoteId)).items[0], false);
  const v = await quoteComparison({ prompt: 'a', mediaType: 'video' }, deps);
  for (const i of v.items) assert.equal(i.effectiveResolution, i.options.resolution);
});

test('L4: the tool description and README do not claim one resolution for the default set', async () => {
  const readme = await fs.readFile(new URL('../README.md', import.meta.url), 'utf8');
  const reg = await fs.readFile(new URL('../src/register.js', import.meta.url), 'utf8');
  for (const text of [readme, reg]) {
    assert.ok(!/z-image-turbo at 1K/.test(text));
    assert.ok(/each model's lowest or default resolution/.test(text));
  }
});

// ---------- third pre-push review: M1 ----------

test('M1: the quote stores a short fingerprint of the key (never the key), covered by contentHash', async () => {
  const { deps, dirs } = await setup();
  const q = await quoteComparison({ prompt: 'a' }, deps);
  assert.match(q.keyFingerprint, /^[0-9a-f]{16}$/);
  assert.equal(q.keyFingerprint, keyFingerprint(`  ${CANARY_KEY} `)); // trimmed key
  assert.notEqual(keyFingerprint('another-key'), q.keyFingerprint);
  const file = path.join(dirs.homeDir, 'quotes', `${q.quoteId}.json`);
  const text = await fs.readFile(file, 'utf8');
  assert.ok(!text.includes(CANARY_KEY));
  // Changing the fingerprint on disk makes the quote invalid.
  await fs.writeFile(file, text.replace(q.keyFingerprint, '0123456789abcdef'));
  await assert.rejects(loadQuote(dirs.homeDir, q.quoteId), QuoteError);
});

test('R1: the quote file is fsynced; a failing fsync saves no quote', async () => {
  const { deps } = await setup();
  const seen = [];
  deps.syncFile = async (h, file) => { seen.push(file); return h.sync(); };
  const q = await quoteComparison({ prompt: 'a cat' }, deps);
  assert.ok(seen.some((f) => f && path.basename(f).startsWith(`${q.quoteId}.json`)), seen.join(','));
  deps.syncFile = async () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); };
  await assert.rejects(quoteComparison({ prompt: 'a dog' }, deps));
  const left = (await fs.readdir(path.join(deps.homeDir, 'quotes'))).filter((f) => f !== `${q.quoteId}.json`);
  assert.deepEqual(left, []);
});

// ---------- seventh review: R3 (quote_comparison checks the key) ----------

const quoteFiles = async (homeDir) => fs.readdir(path.join(homeDir, 'quotes')).catch(() => []);

test('R3: without a key quote_comparison says how to set it and saves nothing', async () => {
  const { deps, fetch } = await setup({ apiKey: undefined });
  await assert.rejects(quoteComparison({ prompt: 'a cat' }, deps), (e) => e instanceof QuoteError && e.message === MISSING_KEY_MESSAGE);
  assert.deepEqual(await quoteFiles(deps.homeDir), []);
  assert.equal(fetch.calls.some((c) => c.url.includes('/api/ai/')), false);
});

test('R3: a rejected key fails the quote and saves nothing', async () => {
  const { deps } = await setup();
  const base = deps.fetch;
  deps.fetch = async (url, init) => (String(url).includes('/api/ai/query/')
    ? new Response(JSON.stringify({ code: -1, message: 'unauthorized' }), { status: 401 })
    : base(url, init));
  await assert.rejects(quoteComparison({ prompt: 'a cat' }, deps), (e) => e instanceof QuoteError && e.message === KEY_REJECTED_MESSAGE);
  assert.deepEqual(await quoteFiles(deps.homeDir), []);
});

test('R3: a valid key is probed once with the free probe, then the quote is saved', async () => {
  const { deps, fetch } = await setup();
  const q = await quoteComparison({ prompt: 'a cat' }, deps);
  const probes = fetch.calls.filter((c) => c.url.includes('/api/ai/query/'));
  assert.equal(probes.length, 1);
  assert.equal(JSON.parse(probes[0].init.body).taskId, AUTH_PROBE_TASK_ID);
  assert.deepEqual(await quoteFiles(deps.homeDir), [`${q.quoteId}.json`]);
  noGenerate(fetch);
});

test('R3: a network error on the probe does not block the quote', async () => {
  const { deps } = await setup();
  const base = deps.fetch;
  deps.fetch = async (url, init) => {
    if (String(url).includes('/api/ai/query/')) throw new TypeError('fetch failed');
    return base(url, init);
  };
  const q = await quoteComparison({ prompt: 'a cat' }, deps);
  assert.deepEqual(await quoteFiles(deps.homeDir), [`${q.quoteId}.json`]);
});
