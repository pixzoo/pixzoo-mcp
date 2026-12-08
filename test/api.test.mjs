import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as apiMod from '../src/api.js';
import { createApi, UNKNOWN_OUTCOME, SUBMIT_TIMEOUT_MS } from '../src/api.js';
import { fakeFetch, postOnceVia, startFakeSite, CANARY_KEY } from './helpers.mjs';

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const BODY = { schemaVersion: 1, mediaType: 'image', model: 'gpt-image-2', prompt: 'a cat', scene: 'text-to-image', options: { resolution: '1K' } };
const mk = (handler) => {
  const f = fakeFetch(handler);
  return { f, api: createApi({ fetch: f, postOnce: postOnceVia(f), apiKey: CANARY_KEY, baseUrl: 'https://pixzoo.ai' }) };
};

test('constants', () => {
  assert.equal(SUBMIT_TIMEOUT_MS, 240000);
  assert.equal(UNKNOWN_OUTCOME, 'Submission outcome unknown. Do not resubmit; check your task history at https://pixzoo.ai/activity/ai-tasks/.');
});

test('submit: submitted', async () => {
  const { api } = mk(() => json(200, { code: 0, data: { id: 't1', status: 'queuing' } }));
  assert.deepEqual(await api.generate(BODY), { state: 'submitted', taskId: 't1', taskStatus: 'queuing' });
});

test('submit: code 0 with status failed is still submitted', async () => {
  const { api } = mk(() => json(200, { code: 0, data: { id: 't2', status: 'failed', errorMessage: 'x' } }));
  const r = await api.generate(BODY);
  assert.equal(r.state, 'submitted');
  assert.equal(r.taskId, 't2');
  assert.equal(r.taskStatus, 'failed');
});

test('submit: rejected on 401/402/403 with code -1, server message only', async () => {
  for (const status of [401, 402, 403]) {
    const { api } = mk(() => json(status, { code: -1, message: 'insufficient credits' }));
    const r = await api.generate(BODY);
    assert.equal(r.state, 'rejected');
    assert.equal(r.message, 'insufficient credits');
  }
});

test('submit: server echoing the key is redacted', async () => {
  const { api } = mk(() => json(401, { code: -1, message: `bad key ${CANARY_KEY}` }));
  const r = await api.generate(BODY);
  assert.equal(r.state, 'rejected');
  assert.ok(!JSON.stringify(r).includes(CANARY_KEY));
  const { api: api2 } = mk(() => json(200, { code: -1, message: `oops ${CANARY_KEY}` }));
  const r2 = await api2.generate(BODY);
  assert.equal(r2.state, 'unknown');
  assert.ok(!JSON.stringify(r2).includes(CANARY_KEY));
  assert.match(r2.detail, /\[REDACTED\]/);
  const { api: api3 } = mk(() => { throw new TypeError(`fetch failed ${CANARY_KEY}`); });
  assert.ok(!JSON.stringify(await api3.generate(BODY)).includes(CANARY_KEY));
});

test('submit: code -1 after possible task creation is unknown', async () => {
  const { api } = mk(() => json(200, { code: -1, message: 'Generation request failed' }));
  const r = await api.generate(BODY);
  assert.equal(r.state, 'unknown');
  assert.equal(r.message, UNKNOWN_OUTCOME);
  assert.equal(r.detail, 'Generation request failed');
  assert.ok(!r.message.includes('Start a new comparison'));
  for (const [status, body] of [[400, { code: -1, message: 'Content blocked' }], [200, { code: -1, message: 'invalid params' }]]) {
    const { api: a } = mk(() => json(status, body));
    const x = await a.generate(BODY);
    assert.equal(x.state, 'unknown');
    assert.equal(x.message, UNKNOWN_OUTCOME);
  }
});

test('submit: errors, 5xx, missing id are unknown', async () => {
  const cases = [
    () => { throw new TypeError('fetch failed'); },
    () => { throw new DOMException('', 'TimeoutError'); },
    () => new Response('Gateway Timeout', { status: 504 }),
    () => json(502, { code: 0, data: { id: 'x' } }),
    () => json(200, { code: 0, data: {} }),
    () => json(200, { code: 0, data: { id: '' } }),
  ];
  for (const h of cases) {
    const { api } = mk(h);
    const r = await api.generate(BODY);
    assert.equal(r.state, 'unknown');
    assert.equal(r.message, UNKNOWN_OUTCOME);
  }
});

test('submit: request format (one postOnce call, never through fetch)', async () => {
  const f = fakeFetch(() => { throw new Error('generate must not use fetch'); });
  const p = postOnceVia(fakeFetch(() => json(200, { code: 0, data: { id: 't1', status: 'queuing' } })));
  const api = createApi({ fetch: f, postOnce: p, apiKey: CANARY_KEY, baseUrl: 'https://pixzoo.ai' });
  assert.equal((await api.generate(BODY)).state, 'submitted');
  assert.equal(f.calls.length, 0);
  assert.equal(p.calls.length, 1);
  const { url, headers, body, timeoutMs } = p.calls[0];
  assert.equal(url, 'https://pixzoo.ai/api/ai/generate/');
  assert.equal(headers.Authorization, 'Bearer ' + CANARY_KEY);
  assert.equal(headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(body), BODY);
  assert.equal(timeoutMs, SUBMIT_TIMEOUT_MS);
});

test('no key, no client', () => {
  const f = fakeFetch(() => json(200, {}));
  for (const apiKey of [undefined, '']) {
    assert.throws(() => createApi({ fetch: f, apiKey, baseUrl: 'https://pixzoo.ai' }));
  }
  assert.equal(f.calls.length, 0);
});

test('query: request format', async () => {
  const { f, api } = mk(() => json(200, { code: 0, data: { status: 'queuing' } }));
  await api.query('t1');
  const { url, init } = f.calls[0];
  assert.equal(url, 'https://pixzoo.ai/api/ai/query/');
  assert.equal(init.method, 'POST');
  assert.equal(init.redirect, 'error');
  assert.equal(init.headers.Authorization, 'Bearer ' + CANARY_KEY);
  assert.deepEqual(JSON.parse(init.body), { taskId: 't1' });
});

const q = async (data) => {
  const { api } = mk(() => json(200, { code: 0, data }));
  return api.query('t1');
};

test('query: running states', async () => {
  for (const status of ['queuing', 'pending', 'processing']) {
    assert.deepEqual(await q({ status }), { status: 'running' });
  }
});

test('query: done from outputImages / taskInfo string / object', async () => {
  assert.deepEqual(await q({ status: 'success', outputImages: ['https://a/1.png'] }), { status: 'done', urls: ['https://a/1.png'] });
  assert.deepEqual(await q({ status: 'success', outputImages: [], taskInfo: JSON.stringify({ images: [{ imageUrl: 'https://a/2.png' }, { imageUrl: 'https://a/3.png' }] }) }), { status: 'done', urls: ['https://a/2.png', 'https://a/3.png'] });
  assert.deepEqual(await q({ status: 'success', taskInfo: { images: [{ imageUrl: 'https://a/4.png' }] } }), { status: 'done', urls: ['https://a/4.png'] });
});

test('query: success without urls is no_output, not failed', async () => {
  assert.deepEqual(await q({ status: 'success', outputImages: [], taskInfo: '{bad json' }), { status: 'no_output' });
  assert.deepEqual(await q({ status: 'success' }), { status: 'no_output' });
});

test('query: failed / canceled reasons', async () => {
  assert.deepEqual(await q({ status: 'failed', taskInfo: '{"errorMessage":"Content blocked: prompt"}' }), { status: 'failed', reason: 'Content blocked: prompt' });
  assert.deepEqual(await q({ status: 'canceled' }), { status: 'canceled' }); // M5: its own final status
  assert.deepEqual(await q({ status: 'failed', taskInfo: '{bad' }), { status: 'failed', reason: 'Generation failed' });
});

test('query: failure reason redacts key', async () => {
  const r = await q({ status: 'failed', taskInfo: JSON.stringify({ errorMessage: `x ${CANARY_KEY}` }) });
  assert.ok(!JSON.stringify(r).includes(CANARY_KEY));
});

test('query: unknown status and query errors', async () => {
  assert.deepEqual(await q({ status: 'weird' }), { status: 'unknown_status', raw: 'weird' });
  const { api } = mk(() => json(200, { code: -1, message: 'nope' }));
  assert.equal((await api.query('t1')).status, 'query_error');
  const { api: a2 } = mk(() => { throw new TypeError('fetch failed'); });
  const r = await a2.query('t1');
  assert.equal(r.status, 'query_error');
  assert.ok(typeof r.reason === 'string');
  const { api: a3 } = mk(() => new Response('oops', { status: 502 }));
  assert.equal((await a3.query('t1')).status, 'query_error');
});

test('redaction follow-ups: key straddling old 200-char cut, non-JSON body', async () => {
  const body = 'x'.repeat(190) + CANARY_KEY + 'y'.repeat(50);
  const { api } = mk(() => new Response(body, { status: 504 }));
  const r = await api.generate(BODY);
  assert.equal(r.state, 'unknown');
  for (let i = 0; i + 8 <= CANARY_KEY.length; i++) {
    assert.ok(!r.detail.includes(CANARY_KEY.slice(i, i + 8)));
  }
});

test('rejected message and failed reason are capped after redaction', async () => {
  const { api } = mk(() => json(402, { code: -1, message: 'm'.repeat(2000) }));
  assert.equal((await api.generate(BODY)).message.length, 500);
  const r = await q({ status: 'failed', taskInfo: JSON.stringify({ errorMessage: 'e'.repeat(2000) }) });
  assert.equal(r.reason.length, 500);
});

test('submitted has no own taskStatus when server omits it', async () => {
  const { api } = mk(() => json(200, { code: 0, data: { id: 't9' } }));
  const r = await api.generate(BODY);
  assert.equal(Object.hasOwn(r, 'taskStatus'), false);
});

test('401 with non-JSON body is unknown; redirect error is unknown', async () => {
  const { api } = mk(() => new Response('Unauthorized', { status: 401 }));
  assert.equal((await api.generate(BODY)).state, 'unknown');
  const { api: a2 } = mk(() => { throw new TypeError('fetch failed', { cause: new Error('unexpected redirect') }); });
  const r = await a2.generate(BODY);
  assert.equal(r.state, 'unknown');
  assert.equal(r.message, UNKNOWN_OUTCOME);
});

// ---------- C1: the paid POST is sent exactly once (real transport against a local fake site) ----------

async function realSite(t, generate) {
  const seen = [];
  const site = await startFakeSite({
    '/api/ai/generate/': async (req, body) => { seen.push({ auth: req.headers.authorization, body }); return generate(seen.length); },
    '/elsewhere': async () => { seen.push({ elsewhere: true }); return { status: 200, body: { code: 0, data: { id: 'moved' } } }; },
  });
  t.after(() => site.close());
  site.seen = seen;
  return site;
}
const realApi = (site, over = {}) => createApi({
  fetch: async () => { throw new Error('generate must not use fetch'); },
  postOnce: apiMod.createPostOnce ? apiMod.createPostOnce({ allowHttpOrigin: site.baseUrl }) : undefined,
  apiKey: CANARY_KEY,
  baseUrl: site.baseUrl,
  ...over,
});

test('C1: 421 Misdirected Request is sent once and filed as unknown', async (t) => {
  const site = await realSite(t, (n) => (n === 1
    ? { status: 421, body: { code: 0, data: { id: 'first' } } }
    : { status: 200, body: { code: 0, data: { id: 'second' } } }));
  const r = await realApi(site, { fetch: globalThis.fetch }).generate(BODY);
  assert.equal(site.counts['gpt-image-2'], 1);
  assert.equal(r.state, 'unknown');
  assert.equal(r.message, UNKNOWN_OUTCOME);
});

test('C1: a 3xx answer is not followed and is unknown', async (t) => {
  for (const status of [301, 302, 307, 308]) {
    const site = await realSite(t, () => ({ status, body: { code: 0, data: { id: 'x' } }, headers: { location: '/elsewhere' } }));
    const r = await realApi(site).generate(BODY);
    assert.equal(r.state, 'unknown', String(status));
    assert.equal(site.seen.filter((s) => s.elsewhere).length, 0);
    assert.equal(site.counts['gpt-image-2'], 1);
  }
});

test('C1: real transport sends the key header and reads a submitted task', async (t) => {
  const site = await realSite(t, () => ({ status: 200, body: { code: 0, data: { id: 'tz', status: 'pending' } } }));
  const r = await realApi(site).generate(BODY);
  assert.deepEqual(r, { state: 'submitted', taskId: 'tz', taskStatus: 'pending' });
  assert.equal(site.seen[0].auth, 'Bearer ' + CANARY_KEY);
  assert.deepEqual(site.seen[0].body, BODY);
});

test('C1: the default transport refuses plain http; a test transport only allows its own origin', async (t) => {
  const site = await realSite(t, () => ({ status: 200, body: { code: 0, data: { id: 'x' } } }));
  const noOverride = createApi({ fetch: async () => { throw new Error('no fetch'); }, apiKey: CANARY_KEY, baseUrl: site.baseUrl });
  assert.equal((await noOverride.generate(BODY)).state, 'unknown');
  const other = apiMod.createPostOnce({ allowHttpOrigin: 'http://127.0.0.1:1' });
  const r = await createApi({ fetch: globalThis.fetch, postOnce: other, apiKey: CANARY_KEY, baseUrl: site.baseUrl }).generate(BODY);
  assert.equal(r.state, 'unknown');
  assert.equal(site.counts['gpt-image-2'], undefined);
});
