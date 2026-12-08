import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchCatalog, findModels, resolveModelParams, QuoteError } from '../src/catalog.js';
import { fakeFetch, makeDeps, loadFixtureCatalog } from './helpers.mjs';

const fixture = await loadFixtureCatalog();
const byId = (id) => fixture.models.find((m) => m.id === id);

test('1k 和 1K 同档，发出去用模型自己的写法', () => {
  const r = resolveModelParams(byId('gpt-image-2.5-flare'), 'image', { resolution: '1K' });
  assert.equal(r.options.resolution, '1k');
  assert.equal(r.model, 'gpt-image-2.5-flare');
  assert.equal(r.scene, 'text-to-image');
  const r2 = resolveModelParams(byId('gpt-image-2'), 'image', { resolution: '2k' });
  assert.equal(r2.options.resolution, '2K');
});

test('K1: a fixed-price model gets the resolution the user asked for when it lists it, otherwise the quote fails', () => {
  // Listed value: passed through (case as listed); the price stays fixed.
  const z = resolveModelParams(byId('z-image-turbo'), 'image', { resolution: '2k' });
  assert.equal(z.options.resolution, '2K');
  const s3 = resolveModelParams(byId('seedream-5.0'), 'image', { resolution: '3K' });
  assert.equal(s3.options.resolution, '3K');
  // Not listed: rejected, naming the model and what it supports (never silently dropped).
  assert.throws(() => resolveModelParams(byId('seedream-5.0'), 'image', { resolution: '1K' }),
    (e) => e instanceof QuoteError && /seedream-5\.0/.test(e.message) && /2K, 3K/.test(e.message));
  const hand = { id: 'x', mediaType: 'image', scenes: ['text-to-image'], pricing: { type: 'fixed', credits: 1 } };
  assert.throws(() => resolveModelParams(hand, 'image', { resolution: '2K' }),
    (e) => e instanceof QuoteError && /Model x/.test(e.message) && /supports: none/.test(e.message));
  // Nothing asked: the default may be omitted for a fixed-price model.
  assert.equal('resolution' in resolveModelParams(byId('z-image-turbo'), 'image', {}).options, false);
});

test('不支持的分辨率整个报错，写明模型和它支持什么', () => {
  assert.throws(
    () => resolveModelParams(byId('gpt-image-2'), 'image', { resolution: '8K' }),
    (e) => e instanceof QuoteError && /gpt-image-2/.test(e.message) && /1K, 2K, 4K/.test(e.message),
  );
});

test('图片传时长报错', () => {
  assert.throws(() => resolveModelParams(byId('gpt-image-2'), 'image', { duration: 5 }), QuoteError);
});

test('视频时长不支持报错', () => {
  for (const d of [3, -1, 0]) {
    assert.throws(
      () => resolveModelParams(byId('seedance-2.0-mini'), 'video', { duration: d }),
      (e) => e instanceof QuoteError && /4/.test(e.message) && /15/.test(e.message),
    );
  }
});

test('没给分辨率：图片 1K、视频 480p、时长 5', () => {
  const a = resolveModelParams(byId('seedance-2.0-mini'), 'video', {});
  assert.equal(a.options.resolution, '480p');
  assert.equal(a.options.duration, 5);
  assert.equal(a.scene, 'text-to-video');
  assert.equal(resolveModelParams(byId('wan3.0-video'), 'video', {}).options.resolution, '480p');
  assert.equal(resolveModelParams(byId('gpt-image-2'), 'image', {}).options.resolution, '1K');
  // 1K not supported -> defaultResolution
  // seedream-5.0 has a fixed price, so no resolution option is sent at all
  assert.equal(resolveModelParams(byId('seedream-5.0'), 'image', {}).options.resolution, undefined);
});

test('gemini-omni-flash 不给参数：没有 resolution，时长 5', () => {
  const r = resolveModelParams(byId('gemini-omni-flash'), 'video', {});
  assert.equal('resolution' in r.options, false);
  assert.equal(r.options.duration, 5);
});

test('没有宽高比列表时报错写 none', () => {
  const m = { id: 'z', mediaType: 'image', scenes: ['text-to-image'], pricing: { type: 'fixed', credits: 1 } };
  assert.throws(() => resolveModelParams(m, 'image', { aspectRatio: '1:1' }), (e) => e instanceof QuoteError && /supports: none/.test(e.message));
});

test('findModels：目录里有空项不崩', () => {
  assert.throws(() => findModels([null, ...fixture.models], 'image', ['nope']), QuoteError);
});

test('fetchCatalog：超时被取消、非 JSON、models 不是数组，都抛 QuoteError', async () => {
  const aborted = fakeFetch(async () => { throw Object.assign(new Error('aborted'), { name: 'AbortError' }); });
  await assert.rejects(fetchCatalog(makeDeps({ fetch: aborted })), QuoteError);
  const html = fakeFetch(async () => new Response('<html>', { status: 200 }));
  await assert.rejects(fetchCatalog(makeDeps({ fetch: html })), QuoteError);
  const notArray = fakeFetch(async () => new Response(JSON.stringify({ models: {} }), { status: 200 }));
  await assert.rejects(fetchCatalog(makeDeps({ fetch: notArray })), QuoteError);
});

test('4K 只许部分宽高比；宽高比不在列表也报错', () => {
  const m = byId('gpt-image-2');
  assert.throws(() => resolveModelParams(m, 'image', { resolution: '4K', aspectRatio: '1:1' }), QuoteError);
  assert.equal(resolveModelParams(m, 'image', { resolution: '4K', aspectRatio: '16:9' }).options.aspectRatio, '16:9');
  assert.throws(() => resolveModelParams(m, 'image', { aspectRatio: '7:3' }), QuoteError);
  assert.equal('aspectRatio' in resolveModelParams(m, 'image', {}).options, false);
});

test('类型不符或没有文生场景报错', () => {
  assert.throws(() => resolveModelParams(byId('seedance-2.0-mini'), 'image', {}), QuoteError);
  const noScene = { id: 'y', mediaType: 'image', scenes: ['image-to-image'], pricing: { type: 'fixed', credits: 1 } };
  assert.throws(() => resolveModelParams(noScene, 'image', {}), QuoteError);
});

test('findModels：按 id 取；不存在、类型不符、重复、撞名都报错并列出可用 id', () => {
  const found = findModels(fixture.models, 'image', ['gpt-image-2', 'nano-banana-2']);
  assert.deepEqual(found.map((m) => m.id), ['gpt-image-2', 'nano-banana-2']);
  assert.throws(
    () => findModels(fixture.models, 'image', ['nope', 'gpt-image-2']),
    (e) => e instanceof QuoteError && /nope/.test(e.message) && /nano-banana-2/.test(e.message),
  );
  assert.throws(
    () => findModels(fixture.models, 'image', ['seedance-2.0-mini', 'gpt-image-2']),
    (e) => e instanceof QuoteError && /gpt-image-2/.test(e.message),
  );
  assert.throws(() => findModels(fixture.models, 'image', ['gpt-image-2', 'gpt-image-2']), QuoteError);
  const a = { id: 'a/b', mediaType: 'image', scenes: ['text-to-image'], pricing: { type: 'fixed', credits: 1 } };
  const b = { id: 'a_b', mediaType: 'image', scenes: ['text-to-image'], pricing: { type: 'fixed', credits: 1 } };
  assert.throws(() => findModels([a, b], 'image', ['a/b', 'a_b']), QuoteError);
});

test('fetchCatalog：500 抛 QuoteError；成功返回 models 且地址正确', async () => {
  const bad = fakeFetch(async () => new Response('boom', { status: 500 }));
  await assert.rejects(fetchCatalog(makeDeps({ fetch: bad })), QuoteError);
  const net = fakeFetch(async () => { throw new Error('down'); });
  await assert.rejects(fetchCatalog(makeDeps({ fetch: net })), QuoteError);
  const ok = fakeFetch(async () => new Response(JSON.stringify(fixture), { status: 200 }));
  const models = await fetchCatalog(makeDeps({ fetch: ok }));
  assert.equal(models.length, fixture.models.length);
  assert.equal(ok.calls[0].url, 'https://pixzoo.ai/openapi/models.json');
});

// ---------- fourth pre-push review: N5 ----------

test('N5: the effective aspect ratio (default included) is checked against the chosen resolution', () => {
  // gpt-image-2 at 4K allows only wide/tall ratios; its default 1:1 is not one of them.
  assert.throws(() => resolveModelParams(byId('gpt-image-2'), 'image', { resolution: '4K' }),
    (e) => e instanceof QuoteError && /gpt-image-2/.test(e.message) && /16:9, 9:16, 2:1, 1:2, 21:9, 9:21/.test(e.message) && /1:1/.test(e.message));
  // An allowed ratio at 4K passes; the default ratio at 1K passes.
  assert.equal(resolveModelParams(byId('gpt-image-2'), 'image', { resolution: '4K', aspectRatio: '16:9' }).options.aspectRatio, '16:9');
  assert.equal(resolveModelParams(byId('gpt-image-2'), 'image', { resolution: '1K' }).options.resolution, '1K');
  // A user ratio not allowed at 4K still fails.
  assert.throws(() => resolveModelParams(byId('gpt-image-2'), 'image', { resolution: '4K', aspectRatio: '1:1' }), QuoteError);
});
