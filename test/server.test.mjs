import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { MISSING_KEY_MESSAGE } from '../src/report.js';
import { tmpDirs, startFakeSite, listFilesRecursive, CANARY_KEY } from './helpers.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const ENTRY = path.join(here, 'fixtures', 'fake-entry.mjs');
const SRC = path.join(here, '..', 'src');
const A = 'nano-banana-2';
const B = 'gpt-image-2';
const C = 'seedream-5.0';
const NEW_CMP = 'Start a new comparison';
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('fake-image-body')]);
const MODELS_JSON = path.join(here, 'fixtures', 'models.json');

const ok = (data) => ({ status: 200, body: { code: 0, data } });

// Fake pixzoo.ai: catalog from the fixture, generate/query answered by `opts`.
// generate(model) -> {status, body} ; tasks[taskId] -> task record fields.
async function fakeSite(t, { generate, tasks = {}, files = {} } = {}) {
  const catalog = await fs.readFile(MODELS_JSON, 'utf8');
  const requests = [];
  const site = await startFakeSite({
    '/openapi/models.json': async () => ({ status: 200, body: catalog, headers: { 'content-type': 'application/json' } }),
    '/api/ai/generate/': async (req, body) => {
      requests.push({ path: '/api/ai/generate/', auth: req.headers.authorization });
      if (generate) return generate(body.model);
      return ok({ id: `task-${body.model}`, status: 'pending' });
    },
    '/api/ai/query/': async (req, body) => {
      requests.push({ path: '/api/ai/query/', auth: req.headers.authorization });
      const task = tasks[body.taskId];
      return task ? ok({ id: body.taskId, ...task }) : { status: 200, body: { code: -1, message: 'task not found' } };
    },
    '*': async (req) => {
      requests.push({ path: req.url, auth: req.headers.authorization });
      const f = files[new URL(req.url, 'http://x').pathname];
      return f ? f() : { status: 404, body: 'missing' };
    },
  });
  t.after(() => site.close());
  site.requests = requests;
  site.tasks = tasks;
  return site;
}

// Starts the fixture entry as a real child process and connects an MCP client over stdio.
async function startServer(t, { baseUrl, home, out, key = CANARY_KEY, offset = 0, elicit, elicitation }) {
  const env = { TEST_BASE_URL: baseUrl, TEST_HOME: home, TEST_OUT: out, TEST_NOW_OFFSET_MS: String(offset) };
  if (key) env.TEST_KEY = key;
  const transport = new StdioClientTransport({ command: process.execPath, args: [ENTRY], env, stderr: 'pipe' });
  let stderr = '';
  transport.stderr?.on('data', (d) => { stderr += d.toString(); });
  // U1: `elicit` makes this a client that declares the elicitation capability and answers with it.
  // V2: `elicitation` overrides the declared elicitation capability (e.g. {url: {}} or {form: {}}).
  const declared = elicitation || (elicit ? {} : undefined);
  const client = new Client({ name: 'test', version: '0.0.0' }, declared ? { capabilities: { elicitation: declared } } : {});
  if (elicit) client.setRequestHandler(ElicitRequestSchema, (req) => elicit(req.params));
  await client.connect(transport);
  const pid = transport.pid;
  t.after(async () => {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    await client.close().catch(() => {});
  });
  const call = (name, args) => client.callTool({ name, arguments: args });
  const text = (r) => r.content.map((c) => c.text).join('\n');
  return { client, transport, pid, call, text, stderr: () => stderr };
}

const parse = (s, r) => JSON.parse(s.text(r));
const countOf = (site, m) => site.counts[m] || 0;

test('恰好 4 个工具', async (t) => {
  const site = await fakeSite(t);
  const d = await tmpDirs();
  const s = await startServer(t, { baseUrl: site.baseUrl, home: d.homeDir, out: d.outDir });
  const { tools } = await s.client.listTools();
  assert.deepEqual(tools.map((x) => x.name).sort(), ['get_comparison', 'list_models', 'quote_comparison', 'submit_comparison']);
  for (const tool of tools) assert.ok(tool.description.length > 30, tool.name);
  const submit = tools.find((x) => x.name === 'submit_comparison');
  assert.match(submit.description, /Spends/);
  assert.match(submit.description, /approved the quote/);
  assert.equal(submit.annotations.destructiveHint, true);
  // Q2: quote_comparison saves the quote (with the prompt) to disk, so it is not read-only.
  assert.equal(tools.find((x) => x.name === 'quote_comparison').annotations.readOnlyHint, false);
  assert.equal(tools.find((x) => x.name === 'quote_comparison').annotations.destructiveHint, false);
  // G7: get_comparison writes local files (downloads, seals), so it is not read-only; never destructive.
  const getAnn = tools.find((x) => x.name === 'get_comparison').annotations;
  assert.equal(getAnn.readOnlyHint, false);
  assert.equal(getAnn.destructiveHint, false);
  assert.equal(getAnn.openWorldHint, true);
  const lm = await s.call('list_models', {});
  assert.ok(!lm.isError);
  assert.ok(parse(s, lm).models.length > 4);
  assert.equal(site.requests.filter((r) => r.path === '/api/ai/generate/').length, 0);
});

test('多余字段在协议层被拒', async (t) => {
  const site = await fakeSite(t);
  const d = await tmpDirs();
  const s = await startServer(t, { baseUrl: site.baseUrl, home: d.homeDir, out: d.outDir });
  const q = parse(s, await s.call('quote_comparison', { prompt: 'a red fox', models: [A, B] }));
  let rejected = false;
  try {
    const r = await s.call('submit_comparison', { quoteId: q.quoteId, models: ['x'] });
    rejected = r.isError === true;
  } catch {
    rejected = true;
  }
  assert.ok(rejected);
  assert.equal(countOf(site, A) + countOf(site, B) + countOf(site, 'x'), 0);
});

test('默认报价 6 积分且不提交；提交后再调不增加', async (t) => {
  const site = await fakeSite(t);
  const d = await tmpDirs();
  const s = await startServer(t, { baseUrl: site.baseUrl, home: d.homeDir, out: d.outDir });
  const q = parse(s, await s.call('quote_comparison', { prompt: 'a red fox in snow' }));
  assert.equal(q.totalEstimatedCredits, 6);
  assert.equal(Object.keys(site.counts).length, 0);
  const first = await s.call('submit_comparison', { quoteId: q.quoteId });
  assert.ok(!first.isError);
  const second = await s.call('submit_comparison', { quoteId: q.quoteId });
  assert.ok(!second.isError);
  for (const item of q.items) assert.equal(countOf(site, item.model), 1, item.model);
});

test('不传 mediaType 时当图片', async (t) => {
  const site = await fakeSite(t);
  const d = await tmpDirs();
  const s = await startServer(t, { baseUrl: site.baseUrl, home: d.homeDir, out: d.outDir });
  const q = parse(s, await s.call('quote_comparison', { prompt: 'a cat' }));
  assert.deepEqual(q.items.map((i) => i.model).sort(), [B, A, C, 'z-image-turbo'].sort());
  assert.ok(q.items.every((i) => i.scene === 'text-to-image'));
});

test('服务进程被杀后 0 次重发', { timeout: 60000 }, async (t) => {
  let seen = 0;
  let allSeen;
  const gotAll = new Promise((resolve) => { allSeen = resolve; });
  const site = await fakeSite(t, {
    generate: () => new Promise(() => { seen += 1; if (seen === 2) allSeen(); }), // never answers
  });
  const d = await tmpDirs();
  const one = await startServer(t, { baseUrl: site.baseUrl, home: d.homeDir, out: d.outDir });
  const q = parse(one, await one.call('quote_comparison', { prompt: 'a red fox', models: [A, B] }));
  const hung = one.call('submit_comparison', { quoteId: q.quoteId }).catch(() => {});
  await gotAll;
  process.kill(one.pid, 'SIGKILL');
  await hung;

  const two = await startServer(t, { baseUrl: site.baseUrl, home: d.homeDir, out: d.outDir });
  const sub = await two.call('submit_comparison', { quoteId: q.quoteId });
  const subBody = parse(two, sub);
  assert.deepEqual(subBody.models.map((m) => m.state), ['submitting', 'submitting']);
  assert.equal(countOf(site, A), 1);
  assert.equal(countOf(site, B), 1);
  const get = parse(two, await two.call('get_comparison', { batchId: q.quoteId }));
  assert.equal(get.complete, false);
  assert.ok(get.models.every((m) => m.status === 'submitting'));

  const three = await startServer(t, { baseUrl: site.baseUrl, home: d.homeDir, out: d.outDir, offset: 251000 });
  const later = await three.call('get_comparison', { batchId: q.quoteId });
  assert.ok(!later.isError);
  const laterBody = parse(three, later);
  assert.ok(laterBody.models.every((m) => m.status === 'unknown'));
  assert.ok(three.text(later).includes('Do not resubmit'));
  assert.ok(!three.text(later).includes(NEW_CMP));
  assert.equal(countOf(site, A), 1);
  assert.equal(countOf(site, B), 1);
});

test('钥匙不外泄', { timeout: 60000 }, async (t) => {
  let foreignHits = 0;
  const foreignSite = await startFakeSite({
    '*': async () => { foreignHits += 1; return { status: 200, body: PNG, headers: { 'content-type': 'image/png' } }; },
  });
  t.after(() => foreignSite.close());
  const partial = CANARY_KEY.replace('s', '%73');
  assert.notEqual(partial, CANARY_KEY);
  const site = await fakeSite(t, {
    generate: (model) => (model === A
      ? { status: 200, body: { code: -1, message: `bad key ${CANARY_KEY}` } }
      : ok({ id: `task-${model}`, status: 'pending' })),
    tasks: {
      [`task-${B}`]: { status: 'failed', taskInfo: JSON.stringify({ errorMessage: `upstream said ${CANARY_KEY}` }) },
      [`task-${C}`]: { status: 'success', outputImages: [`${foreignSite.baseUrl}/img.png?k=${partial}`] },
    },
  });
  const d = await tmpDirs();
  const s = await startServer(t, { baseUrl: site.baseUrl, home: d.homeDir, out: d.outDir });
  const outputs = [];
  const q = await s.call('quote_comparison', { prompt: 'a red fox', models: [A, B, C] });
  outputs.push(s.text(q));
  const id = JSON.parse(s.text(q)).quoteId;
  outputs.push(s.text(await s.call('submit_comparison', { quoteId: id })));
  outputs.push(s.text(await s.call('get_comparison', { batchId: id })));
  assert.equal(foreignHits, 0);
  const files = [...await listFilesRecursive(d.homeDir), ...await listFilesRecursive(d.outDir)];
  for (const f of files) outputs.push(await fs.readFile(f, 'utf8'));
  outputs.push(s.stderr());
  for (const o of outputs) {
    assert.ok(!o.includes(CANARY_KEY));
    assert.ok(!o.includes(partial));
  }
});

test('建单后可能返回的拒绝不建议重提', { timeout: 60000 }, async (t) => {
  const site = await fakeSite(t, {
    generate: (model) => (model === A
      ? { status: 200, body: { code: -1, message: 'Generation request failed' } }
      : ok({ id: `task-${model}`, status: 'pending' })),
    files: { '/task/output/b.png': () => ({ status: 200, body: PNG, headers: { 'content-type': 'image/png' } }) },
  });
  // The task result needs the site's own address, so register it after the site is listening.
  site.tasks[`task-${B}`] = { status: 'success', outputImages: [`${site.baseUrl}/task/output/b.png`] };
  const d = await tmpDirs();
  const s = await startServer(t, { baseUrl: site.baseUrl, home: d.homeDir, out: d.outDir });
  const q = parse(s, await s.call('quote_comparison', { prompt: 'a red fox', models: [A, B] }));
  const sub = await s.call('submit_comparison', { quoteId: q.quoteId });
  const subText = s.text(sub);
  assert.ok(subText.includes('Do not resubmit'));
  assert.ok(!subText.includes(NEW_CMP));
  const got = await s.call('get_comparison', { batchId: q.quoteId });
  const getText = s.text(got);
  assert.ok(getText.includes('Do not resubmit'));
  assert.ok(!getText.includes(NEW_CMP));
  const page = parse(s, got).page;
  assert.ok(page, 'a page should exist once one model has a result');
  const html = await fs.readFile(page, 'utf8');
  assert.ok(!html.includes(NEW_CMP));
  assert.ok(html.includes('Do not resubmit'));
});

test('没钥匙', async (t) => {
  const site = await fakeSite(t);
  const d = await tmpDirs();
  const s = await startServer(t, { baseUrl: site.baseUrl, home: d.homeDir, out: d.outDir, key: '' });
  const id = 'q_0123456789abcdef';
  for (const [name, args] of [['submit_comparison', { quoteId: id }], ['get_comparison', { batchId: id }]]) {
    const r = await s.call(name, args);
    assert.equal(r.isError, true, name);
    const text = s.text(r);
    assert.ok(text.includes('PIXZOO_API_KEY'));
    assert.ok(text.includes('https://pixzoo.ai/openapi/#apikey'));
    assert.equal(text, MISSING_KEY_MESSAGE);
  }
  assert.equal(site.requests.filter((r) => r.auth).length, 0);
});

test('有钥匙但批次不存在', async (t) => {
  const site = await fakeSite(t);
  const d = await tmpDirs();
  const s = await startServer(t, { baseUrl: site.baseUrl, home: d.homeDir, out: d.outDir });
  const r = await s.call('get_comparison', { batchId: 'q_0123456789abcdef' });
  assert.equal(r.isError, true);
  assert.ok(s.text(r).includes('Comparison not found'));
  assert.ok(!s.text(r).includes('PIXZOO_API_KEY'));
  assert.equal(site.requests.length, 0);
});

test('正式入口写死站点', async () => {
  const names = (await fs.readdir(SRC)).filter((n) => n.endsWith('.js'));
  for (const n of names) {
    const body = await fs.readFile(path.join(SRC, n), 'utf8');
    assert.ok(!body.includes('PIXZOO_BASE_URL'), n);
    assert.ok(!body.includes('TEST_BASE_URL'), n);
    assert.ok(!body.includes('TEST_'), n);
  }
  const server = await fs.readFile(path.join(SRC, 'server.js'), 'utf8');
  assert.ok(server.includes("'https://pixzoo.ai'"));
  assert.ok(server.includes('os.homedir()'));
  assert.ok(server.startsWith('#!/usr/bin/env node'));
});

// ---------- final review: K1 / K2 ----------

test('K1: a key with surrounding whitespace is trimmed everywhere', { timeout: 60000 }, async (t) => {
  const site = await fakeSite(t, {
    generate: () => ({ status: 402, body: { code: -1, message: `no credits for ${CANARY_KEY}` } }),
  });
  const d = await tmpDirs();
  const s = await startServer(t, { baseUrl: site.baseUrl, home: d.homeDir, out: d.outDir, key: ` ${CANARY_KEY} \n` });
  // The prompt check uses the trimmed key.
  const bad = await s.call('quote_comparison', { prompt: `draw ${CANARY_KEY}`, models: [A, B] });
  assert.equal(bad.isError, true);
  assert.match(s.text(bad), /API key/);
  assert.ok(!s.text(bad).includes(CANARY_KEY));
  // The auth header carries the trimmed key; the echoed key is redacted.
  const q = parse(s, await s.call('quote_comparison', { prompt: 'a red fox', models: [A, B] }));
  const sub = await s.call('submit_comparison', { quoteId: q.quoteId });
  assert.ok(!s.text(sub).includes(CANARY_KEY));
  const auths = site.requests.filter((r) => r.path === '/api/ai/generate/').map((r) => r.auth);
  assert.deepEqual(auths, [`Bearer ${CANARY_KEY}`, `Bearer ${CANARY_KEY}`]);
});

test('K1: the production entry trims the key too', async () => {
  const server = await fs.readFile(path.join(SRC, 'server.js'), 'utf8');
  assert.match(server, /PIXZOO_API_KEY[^\n]*\.trim\(\)/);
});

test('K2: protocol-level validation errors never echo the key', { timeout: 60000 }, async (t) => {
  const site = await fakeSite(t);
  const d = await tmpDirs();
  const s = await startServer(t, { baseUrl: site.baseUrl, home: d.homeDir, out: d.outDir });
  const texts = [];
  for (const [name, args] of [
    ['submit_comparison', { quoteId: 'q_0123456789abcdef', [CANARY_KEY]: 1 }],
    ['submit_comparison', { quoteId: CANARY_KEY }],
    ['get_comparison', { batchId: 42, note: CANARY_KEY }],
    ['quote_comparison', { prompt: 'a fox', mediaType: CANARY_KEY }],
    [`tool_${CANARY_KEY}`, {}],
  ]) {
    try {
      const r = await s.call(name, args);
      texts.push(JSON.stringify(r));
    } catch (e) {
      texts.push(String(e && e.message), JSON.stringify(e && e.data));
    }
  }
  assert.ok(texts.length >= 5);
  for (const x of texts) assert.ok(!x.includes(CANARY_KEY), x);
  assert.equal(site.requests.filter((r) => r.path === '/api/ai/generate/').length, 0);
});

// ---------- final review: R1 ----------

const SERVER_JS = path.join(SRC, 'server.js');
const INIT = JSON.stringify({
  jsonrpc: '2.0', id: 1, method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } },
}) + '\n';

// Spawns the real entry with a throwaway home (no tool is called, so nothing touches the network).
async function spawnEntry(t) {
  const { homeDir } = await tmpDirs();
  const child = spawn(process.execPath, [SERVER_JS], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir, PIXZOO_API_KEY: CANARY_KEY },
  });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
  const within = (ms) => Promise.race([exited, new Promise((resolve) => setTimeout(() => resolve('timeout'), ms).unref())]);
  return { child, within, stderr: () => stderr };
}

test('R1: the server exits when its stdin closes', { timeout: 30000 }, async (t) => {
  const e = await spawnEntry(t);
  e.child.stdin.write(INIT);
  await new Promise((resolve) => e.child.stdout.once('data', resolve));
  e.child.stdin.end();
  const r = await e.within(5000);
  assert.notEqual(r, 'timeout', 'server kept running after stdin closed');
  assert.ok(!e.stderr().includes(CANARY_KEY));
});

test('R1: a closed stdout (EPIPE) makes the server exit instead of spinning', { timeout: 30000 }, async (t) => {
  const e = await spawnEntry(t);
  e.child.stdout.destroy();
  e.child.stdin.write(INIT);
  e.child.stdin.write(INIT.replace('"id":1', '"id":2'));
  const r = await e.within(5000);
  assert.notEqual(r, 'timeout', 'server kept running after stdout closed');
  assert.ok(!e.stderr().includes(CANARY_KEY));
  assert.ok(!/EPIPE/.test(e.stderr()), e.stderr());
});

// ---------- final review: W2 ----------

test('W2: instructions and submit description explain resend safety and the time-out path', async (t) => {
  const site = await fakeSite(t);
  const d = await tmpDirs();
  const s = await startServer(t, { baseUrl: site.baseUrl, home: d.homeDir, out: d.outDir });
  const instructions = s.client.getInstructions();
  const { tools } = await s.client.listTools();
  const submit = tools.find((x) => x.name === 'submit_comparison').description;
  for (const text of [instructions, submit]) {
    assert.ok(text.includes('Calling it again with the same quoteId never resends a model; it only sends models that were not started yet.'), text);
    assert.ok(text.includes('If submit_comparison times out, call get_comparison with the same id.'), text);
  }
  const q = parse(s, await s.call('quote_comparison', { prompt: 'a red fox', models: [A, B] }));
  const sub = parse(s, await s.call('submit_comparison', { quoteId: q.quoteId }));
  assert.ok(sub.next.includes(`call get_comparison with batchId ${q.quoteId}`), sub.next);
});

// ---------- re-review: G6 (graceful shutdown) ----------

// Spawns the test entry speaking raw JSON-RPC over stdio, against a local fake site.
async function rawEntry(t, site, extraEnv = {}) {
  const d = await tmpDirs();
  const child = spawn(process.execPath, [ENTRY], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, TEST_BASE_URL: site.baseUrl, TEST_HOME: d.homeDir, TEST_OUT: d.outDir, TEST_NOW_OFFSET_MS: '0', TEST_KEY: CANARY_KEY, ...extraEnv },
  });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  const messages = [];
  const waiters = [];
  let buf = '';
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      messages.push(msg);
      for (const w of [...waiters]) if (w.id === msg.id) { waiters.splice(waiters.indexOf(w), 1); w.resolve(msg); }
    }
  });
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
  const send = (m) => child.stdin.write(JSON.stringify(m) + '\n');
  const reply = (id) => {
    const found = messages.find((m) => m.id === id);
    return found ? Promise.resolve(found) : new Promise((resolve) => waiters.push({ id, resolve }));
  };
  const init = () => {
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  };
  const call = (id, name, args) => send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
  return { child, d, messages, exited, send, reply, init, call };
}

test('G6: a one-shot pipe client (request, then stdin ends) still receives its reply', { timeout: 30000 }, async (t) => {
  const catalog = await fs.readFile(MODELS_JSON, 'utf8');
  const site = await startFakeSite({
    // answer slowly, so stdin has long ended before the tool call can finish
    '/openapi/models.json': () => new Promise((resolve) => setTimeout(() => resolve({ status: 200, body: catalog, headers: { 'content-type': 'application/json' } }), 600)),
  });
  t.after(() => site.close());
  const e = await rawEntry(t, site);
  e.init();
  e.call(2, 'list_models', {});
  e.child.stdin.end();
  const r = await e.exited;
  assert.equal(r.code, 0);
  const got = e.messages.find((m) => m.id === 2);
  assert.ok(got && got.result && !got.result.isError, JSON.stringify(e.messages));
  assert.ok(JSON.parse(got.result.content[0].text).models.length > 4);
});

test('G6: a submit in flight when stdin closes still writes its results', { timeout: 30000 }, async (t) => {
  const catalog = await fs.readFile(MODELS_JSON, 'utf8');
  const held = [];
  let notify;
  const gotTwo = new Promise((resolve) => { notify = () => { if (held.length === 2) resolve(); }; });
  const site = await startFakeSite({
    '/openapi/models.json': async () => ({ status: 200, body: catalog, headers: { 'content-type': 'application/json' } }),
    '/api/ai/query/': async () => ({ status: 200, body: { code: -1, message: 'Task not found' } }),
    '/api/ai/generate/': (req, body) => new Promise((resolve) => {
      held.push(() => resolve({ status: 200, body: { code: 0, data: { id: `task-${body.model}`, status: 'pending' } } }));
      notify();
    }),
  });
  t.after(() => site.close());
  const e = await rawEntry(t, site);
  e.init();
  e.call(2, 'quote_comparison', { prompt: 'a red fox', models: [A, B] });
  const quote = JSON.parse((await e.reply(2)).result.content[0].text);
  e.call(3, 'submit_comparison', { quoteId: quote.quoteId });
  await gotTwo;
  e.child.stdin.end();
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(e.child.exitCode, null, 'the server must wait for the submit in flight');
  for (const release of held) release();
  const r = await e.exited;
  assert.equal(r.code, 0);
  for (const m of [A, B]) {
    const file = path.join(e.d.homeDir, 'batches', quote.quoteId, `${m}.result.json`);
    const result = JSON.parse(await fs.readFile(file, 'utf8'));
    assert.equal(result.state, 'submitted', m);
    assert.equal(result.taskId, `task-${m}`);
  }
  assert.deepEqual(site.counts, { [A]: 1, [B]: 1 });
});

// ---------- third re-check: H2 ----------

test('H2: a call whose only pending work is an unref\'d timer still gets its reply after stdin ends', { timeout: 30000 }, async (t) => {
  const catalog = await fs.readFile(MODELS_JSON, 'utf8');
  const site = await startFakeSite({
    '/openapi/models.json': async () => ({ status: 200, body: catalog, headers: { 'content-type': 'application/json' } }),
    '/api/ai/query/': async () => ({ status: 200, body: { code: -1, message: 'Task not found' } }),
    '/api/ai/generate/': async (req, body) => ({ status: 200, body: { code: 0, data: { id: `task-${body.model}`, status: 'pending' } } }),
  });
  t.after(() => site.close());
  const e = await rawEntry(t, site, { TEST_FETCH_DELAY_UNREF_MS: '400' });
  e.init();
  e.call(2, 'quote_comparison', { prompt: 'a red fox', models: [A, B] });
  const quote = JSON.parse((await e.reply(2)).result.content[0].text);
  // submit starts with the free key check, a fetch that first waits on the unref'd timer:
  // right after stdin ends, nothing else holds the process open.
  e.call(3, 'submit_comparison', { quoteId: quote.quoteId });
  e.child.stdin.end();
  const r = await e.exited;
  assert.equal(r.code, 0);
  const got = e.messages.find((m) => m.id === 3);
  assert.ok(got && got.result && !got.result.isError, JSON.stringify(e.messages.map((m) => m.id)));
  assert.deepEqual(site.counts, { [A]: 1, [B]: 1 });
});

// ---------- last item: H4 ----------

// The client keeps stdout open but never reads it: the final flush never calls back, so only the
// cap can end the process. It must still exit shortly after the cap (200 ms here).
async function unreadStdoutExit(t, mode) {
  const child = spawn(process.execPath, [path.join(here, 'fixtures', 'lifecycle-child.mjs')], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, TEST_STDOUT_MODE: mode, TEST_MAX_WAIT_MS: '200' },
  });
  child.stdout.pause(); // open, never read
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
  await new Promise((resolve) => child.stderr.once('data', resolve)); // ready (pipe filled)
  const start = Date.now();
  child.stdin.end();
  const r = await Promise.race([exited, new Promise((resolve) => setTimeout(() => resolve('still running'), 3000))]);
  assert.notEqual(r, 'still running', 'process kept alive by a stdout nobody reads');
  assert.equal(r.code, 0);
  assert.ok(Date.now() - start < 1500, `exit took ${Date.now() - start} ms`);
}

test('H4: stdout open but not read (flush never calls back) -> exits at the cap', { timeout: 20000 }, async (t) => {
  await unreadStdoutExit(t, 'stuck');
});

// Real full pipe: on Linux and Windows a write to a pipe blocks the whole process, so the
// fill step itself would hang; the "stuck" test above covers those platforms.
test('H4: real full stdout pipe the client does not read -> exits at the cap', { timeout: 20000, skip: process.platform !== 'darwin' }, async (t) => {
  await unreadStdoutExit(t, 'fill');
});

// ---------- second pre-push review: L1 ----------

test('L1: the MCP cancellation of submit_comparison reaches the send loop: cancelled during the key check -> 0 POSTs', { timeout: 30000 }, async (t) => {
  const catalog = await fs.readFile(MODELS_JSON, 'utf8');
  const ac = new AbortController();
  const site = await startFakeSite({
    '/openapi/models.json': async () => ({ status: 200, body: catalog, headers: { 'content-type': 'application/json' } }),
    '/api/ai/query/': async () => {
      ac.abort(); // the client cancels while the free key check is in flight
      await new Promise((r) => setTimeout(r, 300));
      return { status: 200, body: { code: -1, message: 'Task not found' } };
    },
    '/api/ai/generate/': async (req, body) => ({ status: 200, body: { code: 0, data: { id: `task-${body.model}`, status: 'pending' } } }),
  });
  t.after(() => site.close());
  const d = await tmpDirs();
  const s = await startServer(t, { baseUrl: site.baseUrl, home: d.homeDir, out: d.outDir });
  const q = parse(s, await s.call('quote_comparison', { prompt: 'a red fox', models: [A, B] }));
  await assert.rejects(s.client.callTool({ name: 'submit_comparison', arguments: { quoteId: q.quoteId } }, undefined, { signal: ac.signal }));
  await new Promise((r) => setTimeout(r, 1500)); // the server finishes the call in the background
  assert.deepEqual(site.counts, {});
});

// ---------- tenth review: U1 (user confirmation through MCP elicitation) ----------

const NOT_CONFIRMED = /^Not confirmed; nothing was sent\. The quote stays valid until .+\.$/;

test('U1: a client with elicitation that accepts is asked once, with prompt, credits and total, then sends', { timeout: 30000 }, async (t) => {
  const site = await fakeSite(t);
  const d = await tmpDirs();
  const asked = [];
  const s = await startServer(t, {
    baseUrl: site.baseUrl, home: d.homeDir, out: d.outDir,
    elicit: async (params) => { asked.push(params); return { action: 'accept', content: { confirm: true } }; },
  });
  const q = parse(s, await s.call('quote_comparison', { prompt: 'a red fox', models: [A, B] }));
  const r = await s.call('submit_comparison', { quoteId: q.quoteId });
  assert.ok(!r.isError, s.text(r));
  assert.equal(countOf(site, A), 1);
  assert.equal(countOf(site, B), 1);
  assert.equal(asked.length, 1);
  const msg = asked[0].message;
  assert.ok(msg.includes('a red fox'), msg);
  for (const item of q.items) assert.ok(msg.includes(item.model) && msg.includes(String(item.estimatedCredits)), msg);
  assert.ok(msg.includes(String(q.totalEstimatedCredits)), msg);
  assert.equal(asked[0].requestedSchema.properties.confirm.type, 'boolean');
  // Nothing left to send: not asked again.
  await s.call('submit_comparison', { quoteId: q.quoteId });
  assert.equal(asked.length, 1);
});

test('U1: declining, cancelling or a broken answer sends nothing; the quote can still be confirmed later', { timeout: 30000 }, async (t) => {
  for (const answer of [
    { action: 'decline' },
    { action: 'cancel' },
    { action: 'accept', content: { confirm: false } },
    // An accept without `confirm` fails the SDK's schema check: a protocol error, see V2.
  ]) {
    const site = await fakeSite(t);
    const d = await tmpDirs();
    let next = answer;
    const s = await startServer(t, {
      baseUrl: site.baseUrl, home: d.homeDir, out: d.outDir,
      elicit: async () => { if (next === 'throw') throw new Error('client broke'); return next; },
    });
    const q = parse(s, await s.call('quote_comparison', { prompt: 'a red fox', models: [A, B] }));
    const r = await s.call('submit_comparison', { quoteId: q.quoteId });
    assert.equal(r.isError, true, JSON.stringify(answer));
    assert.match(s.text(r), NOT_CONFIRMED);
    assert.equal(countOf(site, A) + countOf(site, B), 0, JSON.stringify(answer));
    next = { action: 'accept', content: { confirm: true } };
    const again = await s.call('submit_comparison', { quoteId: q.quoteId });
    assert.ok(!again.isError, s.text(again));
    assert.equal(countOf(site, A) + countOf(site, B), 2);
  }
});

test('U1: a client without elicitation is not asked and the submit sends as before', { timeout: 30000 }, async (t) => {
  const site = await fakeSite(t);
  const d = await tmpDirs();
  const s = await startServer(t, { baseUrl: site.baseUrl, home: d.homeDir, out: d.outDir });
  const q = parse(s, await s.call('quote_comparison', { prompt: 'a red fox', models: [A, B] }));
  const r = await s.call('submit_comparison', { quoteId: q.quoteId });
  assert.ok(!r.isError, s.text(r));
  assert.equal(countOf(site, A) + countOf(site, B), 2);
  const { tools } = await s.client.listTools();
  const submit = tools.find((x) => x.name === 'submit_comparison');
  assert.ok(submit.description.includes('Spends credits. Only call it after the user has seen and approved the quote.'), submit.description);
  assert.deepEqual(submit.annotations, { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true });
});

test('U1: the confirmation shows at most 200 characters of the prompt', { timeout: 30000 }, async (t) => {
  const site = await fakeSite(t);
  const d = await tmpDirs();
  const asked = [];
  const s = await startServer(t, {
    baseUrl: site.baseUrl, home: d.homeDir, out: d.outDir,
    elicit: async (params) => { asked.push(params); return { action: 'decline' }; },
  });
  const prompt = 'y'.repeat(300);
  const q = parse(s, await s.call('quote_comparison', { prompt, models: [A, B] }));
  await s.call('submit_comparison', { quoteId: q.quoteId });
  assert.ok(asked[0].message.includes('y'.repeat(200)));
  assert.ok(!asked[0].message.includes('y'.repeat(201)));
});

// ---------- eleventh review: V2 (form elicitation only; asking failed is not a decline) ----------

test('V2: a client whose elicitation is URL-only gets no form request and sends through its own tool approval', { timeout: 30000 }, async (t) => {
  const site = await fakeSite(t);
  const d = await tmpDirs();
  const asked = [];
  const s = await startServer(t, {
    baseUrl: site.baseUrl, home: d.homeDir, out: d.outDir, elicitation: { url: {} },
    elicit: async (params) => { asked.push(params); return { action: 'accept', content: { confirm: true } }; },
  });
  const q = parse(s, await s.call('quote_comparison', { prompt: 'a red fox', models: [A, B] }));
  const r = await s.call('submit_comparison', { quoteId: q.quoteId });
  assert.ok(!r.isError, s.text(r));
  assert.equal(asked.length, 0);
  assert.equal(countOf(site, A) + countOf(site, B), 2);
});

test('V2: elicitation {} (legacy) and {form: {}} both get the form request', { timeout: 30000 }, async (t) => {
  for (const elicitation of [{}, { form: {} }, { form: {}, url: {} }]) {
    const site = await fakeSite(t);
    const d = await tmpDirs();
    const asked = [];
    const s = await startServer(t, {
      baseUrl: site.baseUrl, home: d.homeDir, out: d.outDir, elicitation,
      elicit: async (params) => { asked.push(params); return { action: 'accept', content: { confirm: true } }; },
    });
    const q = parse(s, await s.call('quote_comparison', { prompt: 'a red fox', models: [A, B] }));
    const r = await s.call('submit_comparison', { quoteId: q.quoteId });
    assert.ok(!r.isError, s.text(r));
    assert.equal(asked.length, 1, JSON.stringify(elicitation));
    assert.equal(countOf(site, A) + countOf(site, B), 2);
  }
});

test('V2: when asking fails (protocol error) nothing is sent and the reply says it could not ask', { timeout: 30000 }, async (t) => {
  for (const elicit of [
    async () => { throw new Error('client broke'); },
    async () => ({ action: 'accept', content: {} }), // fails the requested schema
  ]) {
    const site = await fakeSite(t);
    const d = await tmpDirs();
    const s = await startServer(t, { baseUrl: site.baseUrl, home: d.homeDir, out: d.outDir, elicit });
    const q = parse(s, await s.call('quote_comparison', { prompt: 'a red fox', models: [A, B] }));
    const r = await s.call('submit_comparison', { quoteId: q.quoteId });
    assert.equal(r.isError, true);
    assert.match(s.text(r), /^Could not ask for confirmation \(.+\); nothing was sent\.$/);
    assert.ok(!/Not confirmed/.test(s.text(r)));
    assert.ok(!s.text(r).includes(CANARY_KEY));
    assert.equal(countOf(site, A) + countOf(site, B), 0);
  }
});

// ---------- twelfth review: W1 (nothing sent is an error at the tool level) ----------

test('W1: when no marker can be made, submit_comparison is an error with retry advice and no get_comparison step', {
  timeout: 30000, skip: process.platform === 'win32' || (process.getuid && process.getuid() === 0),
}, async (t) => {
  const site = await fakeSite(t);
  const d = await tmpDirs();
  const s = await startServer(t, { baseUrl: site.baseUrl, home: d.homeDir, out: d.outDir });
  const q = parse(s, await s.call('quote_comparison', { prompt: 'a red fox', models: [A, B] }));
  const { loadQuote } = await import(path.join(SRC, 'quotes.js'));
  const { ensureBatch } = await import(path.join(SRC, 'batch.js'));
  await ensureBatch(d.homeDir, await loadQuote(d.homeDir, q.quoteId));
  const bdir = path.join(d.homeDir, 'batches', q.quoteId);
  await fs.chmod(bdir, 0o500); // markers cannot be created
  t.after(() => fs.chmod(bdir, 0o700).catch(() => {}));
  const r = await s.call('submit_comparison', { quoteId: q.quoteId });
  assert.equal(r.isError, true, s.text(r));
  const body = parse(s, r);
  assert.equal(body.status, 'not_sent');
  assert.match(body.message, /^Nothing was sent\. Try submit_comparison again with the same quoteId before /);
  assert.ok(!s.text(r).includes('get_comparison'));
  assert.equal(countOf(site, A) + countOf(site, B), 0);
});
