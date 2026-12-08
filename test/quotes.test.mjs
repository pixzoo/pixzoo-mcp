import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  QUOTE_TTL_MS, ID_PATTERN, newQuoteId, isValidId, withRetry, writeTextAtomic, writeJsonAtomic,
  readJsonWithRetry, contentHash, validateRecord, saveQuote, loadQuote, isExpired,
} from '../src/quotes.js';
import { QuoteError } from '../src/catalog.js';
import { tmpDirs, writeFixtureQuote, listFilesRecursive, CANARY_KEY } from './helpers.mjs';

const noSleep = async () => {};
const err = (code) => Object.assign(new Error(code), { code });

function mkQuote(over = {}) {
  const items = [
    { model: 'gpt-image-2', label: 'GPT Image 2', scene: 'text-to-image', options: { resolution: '1K', aspectRatio: '1:1' }, estimatedCredits: 4 },
    { model: 'nano-banana-2', label: 'Nano Banana 2', scene: 'text-to-image', options: { resolution: '1K' }, estimatedCredits: 3 },
  ];
  const q = { quoteId: 'q_0123456789abcdef', prompt: 'a cat', mediaType: 'image', createdAt: 1000, expiresAt: 1000 + QUOTE_TTL_MS, items, ...over };
  if (!('contentHash' in over)) q.contentHash = contentHash(q);
  return q;
}

test('id：newQuoteId 合格且不重复', () => {
  const a = newQuoteId(); const b = newQuoteId();
  assert.match(a, ID_PATTERN);
  assert.notEqual(a, b);
  assert.equal(isValidId(a), true);
  for (const bad of ['../../etc/passwd', 'q_XYZ', 'q_0123', 42, null]) assert.equal(isValidId(bad), false);
});

test('存了能读回；文件在 <homeDir>/quotes/<id>.json', async () => {
  const { homeDir } = await tmpDirs();
  const q = mkQuote();
  await saveQuote(homeDir, q, { apiKey: CANARY_KEY });
  const back = await loadQuote(homeDir, q.quoteId);
  assert.deepEqual(back, q);
  assert.deepEqual((await listFilesRecursive(homeDir)).map((p) => path.relative(homeDir, p)), [path.join('quotes', `${q.quoteId}.json`)]);
});

test('saveQuote 补上 contentHash', async () => {
  const { homeDir } = await tmpDirs();
  const q = mkQuote(); delete q.contentHash;
  await saveQuote(homeDir, q, {});
  assert.match((await loadQuote(homeDir, q.quoteId)).contentHash, /^[0-9a-f]{64}$/);
});

test('saveQuote：prompt 里带钥匙也能存、能读回，且文件里没有钥匙', async () => {
  const { homeDir } = await tmpDirs();
  const q = mkQuote({ prompt: `cat ${CANARY_KEY}` });
  await saveQuote(homeDir, q, { apiKey: CANARY_KEY });
  const text = await fs.readFile(path.join(homeDir, 'quotes', `${q.quoteId}.json`), 'utf8');
  assert.equal(text.includes(CANARY_KEY), false);
  assert.equal((await loadQuote(homeDir, q.quoteId)).prompt, 'cat [REDACTED]');
});

test('isExpired 边界', () => {
  const q = { createdAt: 5000, expiresAt: 5000 + QUOTE_TTL_MS };
  assert.equal(isExpired(q, 5000 + 599999), false);
  assert.equal(isExpired(q, 5000 + 600000), true);
});

test('loadQuote：不合格 id 或不存在返回 null', async () => {
  const { homeDir } = await tmpDirs();
  for (const id of ['../../etc/passwd', 'q_XYZ', 'q_0123', 'q_ffffffffffffffff']) assert.equal(await loadQuote(homeDir, id), null);
});

test('loadQuote：坏 JSON / 空 / null / [] / 42 抛 unreadable', async () => {
  const { homeDir } = await tmpDirs();
  await fs.mkdir(path.join(homeDir, 'quotes'), { recursive: true });
  for (const body of ['{oops', '', 'null', '[]', '42', '"s"', 'true']) {
    await fs.writeFile(path.join(homeDir, 'quotes', 'q_0123456789abcdef.json'), body);
    await assert.rejects(loadQuote(homeDir, 'q_0123456789abcdef'), (e) => e instanceof QuoteError && /unreadable/.test(e.message), body);
  }
});

async function loadWith(homeDir, mutate) {
  const q = mkQuote();
  const m = mutate(structuredClone(q));
  await writeFixtureQuote(homeDir, { ...m, quoteId: q.quoteId });
  if (m.quoteId !== q.quoteId) {
    await fs.writeFile(path.join(homeDir, 'quotes', `${q.quoteId}.json`), JSON.stringify(m));
  }
  return loadQuote(homeDir, q.quoteId);
}

test('结构校验：各种不合格都抛 invalid', async () => {
  const { homeDir } = await tmpDirs();
  const rehash = (q) => { q.contentHash = contentHash(q); return q; };
  const cases = {
    '缺 expiresAt': (q) => { delete q.expiresAt; return q; },
    'expiresAt-createdAt 不是 600000': (q) => { q.expiresAt += 1; return q; },
    'createdAt 非数': (q) => { q.createdAt = 'x'; return q; },
    '文件里 quoteId 不同': (q) => { q.quoteId = 'q_ffffffffffffffff'; return q; },
    'items 为空': (q) => rehash({ ...q, items: [] }),
    '只有 1 项': (q) => rehash({ ...q, items: q.items.slice(0, 1) }),
    '5 个不同模型': (q) => rehash({ ...q, items: ['a', 'b', 'c', 'd', 'e'].map((m) => ({ ...q.items[0], model: m })) }),
    '两项模型 ID 相同': (q) => rehash({ ...q, items: [q.items[0], { ...q.items[0] }] }),
    'safeName 相同': (q) => rehash({ ...q, items: [{ ...q.items[0], model: 'A-b' }, { ...q.items[1], model: 'a_b' }] }),
    '缺 options': (q) => { delete q.items[0].options; return rehash(q); },
    'options 是数组': (q) => { q.items[0].options = []; return rehash(q); },
    'mediaType audio': (q) => rehash({ ...q, mediaType: 'audio' }),
    'scene 不是文生图': (q) => { q.items[0].scene = 'image-to-image'; return rehash(q); },
    'prompt 为空': (q) => rehash({ ...q, prompt: '' }),
    'estimatedCredits 非数': (q) => { q.items[0].estimatedCredits = 'x'; return rehash(q); },
    '缺 contentHash': (q) => { delete q.contentHash; return q; },
    'contentHash 非十六进制': (q) => { q.contentHash = 'zz'; return q; },
    '手改成三项 hash 没变': (q) => { q.items.push({ ...q.items[0], model: 'extra' }); return q; },
    '改了 options 的值': (q) => { q.items[0].options.resolution = '4K'; return q; },
    'totalEstimatedCredits 对不上': (q) => { q.totalEstimatedCredits = 99; return rehash(q); },
  };
  for (const [name, mut] of Object.entries(cases)) {
    await assert.rejects(loadWith(homeDir, mut), (e) => e instanceof QuoteError && /invalid/.test(e.message), name);
  }
});

test('结构校验：total 对得上时通过；批次形态也能过', () => {
  const q = mkQuote({ totalEstimatedCredits: 7 });
  assert.doesNotThrow(() => validateRecord(q, { id: q.quoteId, idField: 'quoteId', listField: 'items' }));
  const b = { ...q, batchId: q.quoteId, models: q.items };
  delete b.quoteId; delete b.items;
  assert.doesNotThrow(() => validateRecord(b, { id: q.quoteId, idField: 'batchId', listField: 'models' }));
});

test('contentHash：options 键顺序无关，模型顺序有关', () => {
  const a = mkQuote();
  const items2 = a.items.map((i) => ({ ...i, options: Object.fromEntries(Object.entries(i.options).reverse()) }));
  assert.equal(contentHash({ ...a, items: items2 }), contentHash(a));
  assert.notEqual(contentHash({ ...a, items: [...a.items].reverse() }), contentHash(a));
});

test('readJsonWithRetry：只有 ENOENT 返回 null；EBUSY 重试后读到', async () => {
  assert.equal(await readJsonWithRetry('/x', { readFile: async () => { throw err('ENOENT'); }, sleep: noSleep }), null);
  let n = 0;
  const r = await readJsonWithRetry('/x', {
    readFile: async () => { if (n++ < 2) throw err('EBUSY'); return '{"a":1}'; },
    sleep: noSleep,
  });
  assert.deepEqual(r, { a: 1 });
  await assert.rejects(readJsonWithRetry('/x', { readFile: async () => { throw err('EIO'); }, sleep: noSleep }), (e) => e.code === 'EIO');
});

test('withRetry：退避 50/100/200；用尽后抛；其他错误不重试', async () => {
  const waits = [];
  let n = 0;
  const v = await withRetry(async () => { if (n++ < 3) throw err('EPERM'); return 'ok'; }, { sleep: async (ms) => { waits.push(ms); } });
  assert.equal(v, 'ok');
  assert.deepEqual(waits, [50, 100, 200]);
  let m = 0;
  await assert.rejects(withRetry(async () => { m++; throw err('EACCES'); }, { sleep: noSleep }), (e) => e.code === 'EACCES');
  assert.equal(m, 6);
  let k = 0;
  await assert.rejects(withRetry(async () => { k++; throw err('ENOSPC'); }, { sleep: noSleep }));
  assert.equal(k, 1);
});

test('writeJsonAtomic：前两次 EPERM 后成功，没有 .tmp- 残留；钥匙被替换', async () => {
  const { homeDir } = await tmpDirs();
  const target = path.join(homeDir, 'sub', 'a.json');
  let n = 0;
  const rename = async (a, b) => { if (n++ < 2) throw err('EPERM'); return fs.rename(a, b); };
  await writeJsonAtomic(target, { k: `x${CANARY_KEY}y` }, { apiKey: CANARY_KEY, rename, sleep: noSleep });
  const text = await fs.readFile(target, 'utf8');
  assert.equal(text.includes(CANARY_KEY), false);
  assert.equal(JSON.parse(text).k, 'x[REDACTED]y');
  assert.deepEqual((await listFilesRecursive(homeDir)).map((p) => path.basename(p)), ['a.json']);
});

test('writeJsonAtomic：一直失败时抛错且没有残留', async () => {
  const { homeDir } = await tmpDirs();
  const target = path.join(homeDir, 'a.json');
  await assert.rejects(writeJsonAtomic(target, { a: 1 }, { rename: async () => { throw err('EPERM'); }, sleep: noSleep }), (e) => e.code === 'EPERM');
  assert.deepEqual(await listFilesRecursive(homeDir), []);
});

test('writeTextAtomic：同样替换钥匙、重试、无残留', async () => {
  const { homeDir } = await tmpDirs();
  const target = path.join(homeDir, 'index.html');
  let n = 0;
  const rename = async (a, b) => { if (n++ < 1) throw err('EBUSY'); return fs.rename(a, b); };
  await writeTextAtomic(target, `<p>${CANARY_KEY}</p>`, { apiKey: CANARY_KEY, rename, sleep: noSleep });
  assert.equal(await fs.readFile(target, 'utf8'), '<p>[REDACTED]</p>');
  assert.deepEqual((await listFilesRecursive(homeDir)).map((p) => path.basename(p)), ['index.html']);
});

test('writeJsonAtomic：写临时文件本身失败时清掉 .tmp- 残留再抛错', async () => {
  const { homeDir } = await tmpDirs();
  const target = path.join(homeDir, 'x', 'a.json');
  const writeFile = async (p, body) => {
    await fs.writeFile(p, body.slice(0, 1)); // leaves a partial tmp file behind
    throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  };
  await assert.rejects(writeJsonAtomic(target, { a: 1 }, { writeFile }), (e) => e.code === 'ENOSPC');
  const files = await listFilesRecursive(homeDir);
  assert.deepEqual(files.filter((f) => f.includes('.tmp-')), []);
  assert.deepEqual(files, []);
});

// ---------- fifth pre-push review: P3 ----------

test('P3: a durable write fsyncs the temp file before the rename and the folder after it', async () => {
  const { homeDir } = await tmpDirs();
  const target = path.join(homeDir, 'r', 'a.json');
  const events = [];
  const rename = async (a, b) => { events.push('rename'); return fs.rename(a, b); };
  const syncFile = async (h) => { events.push('file'); return h.sync(); };
  const syncDir = async (d) => { events.push(`dir ${path.basename(d)}`); };
  await writeJsonAtomic(target, { taskId: 't1' }, { durable: true, rename, syncFile, syncDir });
  if (process.platform === 'win32') assert.deepEqual(events, ['file', 'rename']);
  else assert.deepEqual(events, ['file', 'rename', 'dir r']);
  assert.deepEqual(JSON.parse(await fs.readFile(target, 'utf8')), { taskId: 't1' });
});

test('P3: a failed file fsync fails the durable write and leaves no target and no temp file', async () => {
  const { homeDir } = await tmpDirs();
  const target = path.join(homeDir, 'a.json');
  await assert.rejects(writeJsonAtomic(target, { a: 1 }, { durable: true, syncFile: async () => { throw err('EIO'); } }), (e) => e.code === 'EIO');
  assert.deepEqual(await listFilesRecursive(homeDir), []);
});

test('P3: an unsupported folder fsync is tolerated, any other folder fsync error fails the write', { skip: process.platform === 'win32' }, async () => {
  const { homeDir } = await tmpDirs();
  await writeJsonAtomic(path.join(homeDir, 'a.json'), { a: 1 }, { durable: true, syncDir: async () => { throw err('EINVAL'); } });
  await assert.rejects(writeJsonAtomic(path.join(homeDir, 'b.json'), { a: 1 }, { durable: true, syncDir: async () => { throw err('EIO'); } }), (e) => e.code === 'EIO');
});
