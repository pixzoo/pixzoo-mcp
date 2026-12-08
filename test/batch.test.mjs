import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  SUBMITTING_WINDOW_MS, ensureBatch, readBatch, tryClaim, writeResult, modelState, readAllStates,
} from '../src/batch.js';
import { contentHash, writeTextAtomic } from '../src/quotes.js';
import { QuoteError } from '../src/catalog.js';
import { UNKNOWN_OUTCOME } from '../src/api.js';
import { safeName } from '../src/names.js';
import {
  tmpDirs, writeFixtureQuote, writeFixtureBatch, writeClaim, listFilesRecursive, CANARY_KEY, makeDeps,
} from './helpers.mjs';

const ID = 'q_0123456789abcdef';
const T0 = 1_800_000_000_000;

function quoteRecord(over = {}) {
  const items = over.items || [
    { model: 'gpt-image-2', label: 'GPT Image 2', scene: 'text-to-image', options: { resolution: '1K' }, estimatedCredits: 1 },
    { model: 'nano-banana-2', label: 'Nano Banana 2', scene: 'text-to-image', options: { resolution: '1K', aspectRatio: '1:1' }, estimatedCredits: 2 },
  ];
  const prompt = over.prompt || 'a cat';
  return {
    quoteId: ID, prompt, mediaType: 'image', createdAt: T0, expiresAt: T0 + 600000,
    contentHash: contentHash({ prompt, mediaType: 'image', items }), items, ...over,
  };
}
function batchOf(q) {
  const { quoteId, items, ...rest } = q;
  return { ...rest, batchId: quoteId, models: items };
}
const bdir = (homeDir) => path.join(homeDir, 'batches', ID);

test('SUBMITTING_WINDOW_MS 是 250000', () => assert.equal(SUBMITTING_WINDOW_MS, 250000));

test('标记只能建一次，内容 createdAt 等于传入的 now', async () => {
  const { homeDir } = await tmpDirs();
  assert.deepEqual(await tryClaim(homeDir, ID, 'gpt-image-2', T0), { ok: true });
  assert.deepEqual(await tryClaim(homeDir, ID, 'gpt-image-2', T0 + 5), { ok: false, reason: 'taken' });
  const body = JSON.parse(await fs.readFile(path.join(bdir(homeDir), 'gpt-image-2.claim'), 'utf8'));
  assert.deepEqual(body, { createdAt: T0 });
});

test('并发抢同一个标记只有一个成功', async () => {
  const { homeDir } = await tmpDirs();
  const rs = await Promise.all(Array.from({ length: 8 }, () => tryClaim(homeDir, ID, 'm-a', T0)));
  assert.equal(rs.filter((r) => r.ok).length, 1);
  assert.ok(rs.filter((r) => !r.ok).every((r) => r.reason === 'taken'));
});

test('标记写不进去就不算拿到', async () => {
  const { homeDir } = await tmpDirs();
  await fs.mkdir(path.join(homeDir, 'batches'), { recursive: true });
  await fs.writeFile(path.join(homeDir, 'batches', ID), 'i am a file');
  const r = await tryClaim(homeDir, ID, 'gpt-image-2', T0);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'error');
  assert.ok(r.error);
});

test('状态表：无标记 not_started', async () => {
  const { homeDir } = await tmpDirs();
  assert.deepEqual(await modelState(homeDir, ID, 'gpt-image-2', T0), { state: 'not_started' });
});

test('状态表：有标记有结果按结果', async () => {
  const { homeDir } = await tmpDirs();
  await tryClaim(homeDir, ID, 'gpt-image-2', T0);
  await writeResult(homeDir, ID, 'gpt-image-2', { state: 'submitted', taskId: 't-1' }, { apiKey: CANARY_KEY });
  assert.deepEqual(await modelState(homeDir, ID, 'gpt-image-2', T0 + 999999), { state: 'submitted', taskId: 't-1' });
  await tryClaim(homeDir, ID, 'm-b', T0);
  await writeResult(homeDir, ID, 'm-b', { state: 'not_sent', message: 'nope' }, {});
  assert.deepEqual(await modelState(homeDir, ID, 'm-b', T0), { state: 'not_sent', message: 'nope' });
  await tryClaim(homeDir, ID, 'm-c', T0);
  await writeResult(homeDir, ID, 'm-c', { state: 'rejected', message: 'x', detail: 'y' }, {});
  assert.deepEqual(await modelState(homeDir, ID, 'm-c', T0), { state: 'rejected', message: 'x', detail: 'y' });
});

test('状态表：有标记无结果，249999 submitting，250000 unknown', async () => {
  const { homeDir } = await tmpDirs();
  await tryClaim(homeDir, ID, 'gpt-image-2', T0);
  await fs.utimes(path.join(bdir(homeDir), 'gpt-image-2.claim'), T0 / 1000, T0 / 1000); // mtime = createdAt
  assert.equal((await modelState(homeDir, ID, 'gpt-image-2', T0 + 249999)).state, 'submitting');
  assert.deepEqual(await modelState(homeDir, ID, 'gpt-image-2', T0 + 250000), { state: 'unknown', message: UNKNOWN_OUTCOME });
});

test('状态表：标记内容为空时按文件 mtime 算年龄', async () => {
  const { homeDir } = await tmpDirs();
  const f = await writeClaim(homeDir, ID, 'gpt-image-2', null);
  const mtime = (await fs.stat(f)).mtimeMs;
  assert.equal((await modelState(homeDir, ID, 'gpt-image-2', mtime + 249999)).state, 'submitting');
  assert.equal((await modelState(homeDir, ID, 'gpt-image-2', mtime + 250000)).state, 'unknown');
});

test('结果文件读不出当结果未知（空、坏 JSON、null、非法 state、缺 taskId）', async () => {
  for (const content of ['', '{"state":', 'null', '[]', '{"state":"weird"}', '{"state":"submitted"}']) {
    const { homeDir } = await tmpDirs();
    await tryClaim(homeDir, ID, 'gpt-image-2', T0);
    await fs.writeFile(path.join(bdir(homeDir), 'gpt-image-2.result.json'), content);
    const s = await modelState(homeDir, ID, 'gpt-image-2', T0);
    assert.deepEqual(s, { state: 'unknown', message: UNKNOWN_OUTCOME }, content);
  }
});

test('只有结果没有标记：按结果的状态，绝不是 not_started；坏结果当 unknown', async () => {
  const { homeDir } = await tmpDirs();
  await writeResult(homeDir, ID, 'gpt-image-2', { state: 'submitted', taskId: 't' }, {});
  assert.deepEqual(await modelState(homeDir, ID, 'gpt-image-2', T0), { state: 'submitted', taskId: 't' });
  await fs.writeFile(path.join(bdir(homeDir), 'm-bad.result.json'), '{"state":');
  assert.deepEqual(await modelState(homeDir, ID, 'm-bad', T0), { state: 'unknown', message: UNKNOWN_OUTCOME });
});

test('年龄取 createdAt 和 mtime 的较小值：未来的 createdAt 不会让它一直 submitting', async () => {
  const { homeDir } = await tmpDirs();
  const f = await writeClaim(homeDir, ID, 'm-a', 9_000_000_000_000);
  const mtime = (await fs.stat(f)).mtimeMs;
  assert.equal((await modelState(homeDir, ID, 'm-a', mtime + 249999)).state, 'submitting');
  assert.equal((await modelState(homeDir, ID, 'm-a', mtime + 250000)).state, 'unknown');
});

test('标记内容写失败：标记留着，状态是 submitting/unknown，绝不是 not_started', async () => {
  const { homeDir } = await tmpDirs();
  const open = async (p, flags) => {
    const h = await fs.open(p, flags);
    return { writeFile: async () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); }, close: () => h.close() };
  };
  const r = await tryClaim(homeDir, ID, 'm-a', T0, { open });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'error');
  const f = path.join(bdir(homeDir), 'm-a.claim');
  const mtime = (await fs.stat(f)).mtimeMs;
  assert.equal((await modelState(homeDir, ID, 'm-a', mtime)).state, 'submitting');
  assert.equal((await modelState(homeDir, ID, 'm-a', mtime + 250000)).state, 'unknown');
  assert.deepEqual(await tryClaim(homeDir, ID, 'm-a', T0 + 1), { ok: false, reason: 'taken' });
});

test('看不了标记：I/O 错误（EIO）是可重试的 read_error（T3），没有错误码的才当 unknown', async () => {
  const { homeDir } = await tmpDirs();
  const stat = async () => { throw Object.assign(new Error('nope'), { code: 'EIO' }); };
  assert.deepEqual(await modelState(homeDir, ID, 'm-a', T0, { stat }),
    { state: 'read_error', code: 'EIO', message: 'Could not read the saved record (EIO); query again.' });
  const odd = async () => { throw new Error('nope'); };
  assert.deepEqual(await modelState(homeDir, ID, 'm-a', T0, { stat: odd }), { state: 'unknown', message: UNKNOWN_OUTCOME });
});

test('ensureBatch 先校验报价：摘要不对不写任何文件', async () => {
  const { homeDir } = await tmpDirs();
  await assert.rejects(ensureBatch(homeDir, quoteRecord({ contentHash: 'b'.repeat(64) }), {}), (e) => e instanceof QuoteError && /invalid/.test(e.message));
  assert.deepEqual(await listFilesRecursive(homeDir), []);
});

test('ensureBatch 并发写不同内容：后来的不覆盖，读回的是同一份完整内容', async () => {
  for (let round = 0; round < 5; round++) {
    const { homeDir } = await tmpDirs();
    const qs = ['p1', 'p2', 'p3', 'p4'].map((prompt) => quoteRecord({ prompt }));
    const rs = await Promise.allSettled(qs.map((q) => ensureBatch(homeDir, q, {})));
    const final = await readBatch(homeDir, ID);
    assert.ok(qs.some((q) => q.prompt === final.prompt));
    for (const r of rs) {
      if (r.status === 'fulfilled') assert.deepEqual(r.value, final);
      else assert.ok(r.reason instanceof QuoteError && /invalid/.test(r.reason.message));
    }
    assert.equal((await listFilesRecursive(homeDir)).filter((f) => f.includes('.tmp-')).length, 0);
  }
});

test('writeResult 钥匙被替换、无 .tmp- 残留', async () => {
  const { homeDir } = await tmpDirs();
  await tryClaim(homeDir, ID, 'm-a', T0);
  await writeResult(homeDir, ID, 'm-a', { state: 'unknown', message: UNKNOWN_OUTCOME, detail: `echo ${CANARY_KEY}` }, { apiKey: CANARY_KEY });
  const files = await listFilesRecursive(homeDir);
  assert.equal(files.filter((f) => f.includes('.tmp-')).length, 0);
  const text = await fs.readFile(path.join(bdir(homeDir), 'm-a.result.json'), 'utf8');
  assert.ok(!text.includes(CANARY_KEY));
});

test('batch.json 已存在就不再写；两次内容不同读回第一次；无 .tmp- 残留', async () => {
  const { homeDir } = await tmpDirs();
  const first = await ensureBatch(homeDir, quoteRecord(), { apiKey: CANARY_KEY });
  const second = await ensureBatch(homeDir, quoteRecord({ prompt: 'another' }), { apiKey: CANARY_KEY });
  assert.deepEqual(second, first);
  assert.equal(second.prompt, 'a cat');
  assert.equal(second.batchId, ID);
  assert.equal((await listFilesRecursive(homeDir)).filter((f) => f.includes('.tmp-')).length, 0);
});

test('ensureBatch 拷贝摘要和模型列表', async () => {
  const { homeDir } = await tmpDirs();
  const q = quoteRecord();
  const b = await ensureBatch(homeDir, q, {});
  assert.equal(b.contentHash, q.contentHash);
  assert.deepEqual(b.models, q.items);
  assert.equal(b.expiresAt, q.expiresAt);
});

test('batch.json 并发写内容完整', async () => {
  const { homeDir } = await tmpDirs();
  const q = quoteRecord();
  const rs = await Promise.all(Array.from({ length: 10 }, () => ensureBatch(homeDir, q, {})));
  for (const r of rs) assert.deepEqual(r, rs[0]);
  assert.deepEqual(await readBatch(homeDir, ID), batchOf(q));
});

test('batch.json 坏了抛错不当作没有（空、半截），ensureBatch 也不覆盖', async () => {
  for (const content of ['', '{"batchId":"q_01']) {
    const { homeDir } = await tmpDirs();
    await fs.mkdir(bdir(homeDir), { recursive: true });
    const file = path.join(bdir(homeDir), 'batch.json');
    await fs.writeFile(file, content);
    await assert.rejects(readBatch(homeDir, ID), (e) => e instanceof QuoteError && /unreadable/.test(e.message));
    await assert.rejects(ensureBatch(homeDir, quoteRecord(), {}), (e) => e instanceof QuoteError);
    assert.equal(await fs.readFile(file, 'utf8'), content);
  }
});

test('batch.json 内容是 null / 数组 / 数字 / 字符串 不当作没有', async () => {
  for (const content of ['null', '[]', '5', '"s"']) {
    const { homeDir } = await tmpDirs();
    await fs.mkdir(bdir(homeDir), { recursive: true });
    await fs.writeFile(path.join(bdir(homeDir), 'batch.json'), content);
    await assert.rejects(readBatch(homeDir, ID), (e) => e instanceof QuoteError && /unreadable/.test(e.message));
  }
});

test('batch.json 不存在返回 null；是目录（EISDIR）不当不存在', async () => {
  const { homeDir } = await tmpDirs();
  assert.equal(await readBatch(homeDir, ID), null);
  await fs.mkdir(path.join(bdir(homeDir), 'batch.json'), { recursive: true });
  // R3: reading a directory is EISDIR on POSIX and EPERM/EACCES on Windows; never "not found".
  await assert.rejects(readBatch(homeDir, ID), (e) => ['EISDIR', 'EPERM', 'EACCES'].includes(e.code));
});

test('batch.json 结构不合格抛 invalid', async () => {
  const good = batchOf(quoteRecord());
  const m = good.models;
  const five = Array.from({ length: 5 }, (_, i) => ({ ...m[0], model: `model-${i}` }));
  const noExpires = { ...good };
  delete noExpires.expiresAt;
  const cases = {
    missingExpires: noExpires,
    wrongId: { ...good, batchId: 'q_ffffffffffffffff' },
    five: { ...good, models: five },
    dupModel: { ...good, models: [m[0], m[0]] },
    threeSameHash: { ...good, models: [...m, { ...m[0], model: 'extra-model' }] },
    badHash: { ...good, contentHash: 'a'.repeat(64) },
  };
  for (const [name, rec] of Object.entries(cases)) {
    const { homeDir } = await tmpDirs();
    // written under the directory ID regardless of what the file declares
    const dir = bdir(homeDir);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'batch.json'), JSON.stringify(rec));
    await assert.rejects(readBatch(homeDir, ID), (e) => e instanceof QuoteError && /invalid/.test(e.message), name);
  }
});

test('batch.json 和报价文件摘要不一致时拒绝；报价文件不在则放行', async () => {
  const { homeDir } = await tmpDirs();
  const q = quoteRecord();
  await writeFixtureBatch(homeDir, batchOf(q));
  assert.equal((await readBatch(homeDir, ID)).batchId, ID);
  const items = [q.items[0], { ...q.items[1], estimatedCredits: 9 }];
  await writeFixtureQuote(homeDir, quoteRecord({ items }));
  await assert.rejects(readBatch(homeDir, ID), (e) => e instanceof QuoteError && /invalid/.test(e.message));
  await writeFixtureQuote(homeDir, q);
  assert.equal((await readBatch(homeDir, ID)).contentHash, q.contentHash);
});

test('非法 id 不拼路径', async () => {
  const { homeDir } = await tmpDirs();
  assert.equal(await readBatch(homeDir, '../x'), null);
  const r = await tryClaim(homeDir, '../x', 'gpt-image-2', T0);
  assert.equal(r.ok, false);
  assert.deepEqual(await listFilesRecursive(homeDir), []);
  await assert.rejects(writeResult(homeDir, '../x', 'm', { state: 'unknown' }, {}), QuoteError);
  await assert.rejects(modelState(homeDir, '../x', 'm', T0), QuoteError);
  assert.deepEqual(await listFilesRecursive(homeDir), []);
});

test('标记文件名用 safeName', async () => {
  const { homeDir } = await tmpDirs();
  await tryClaim(homeDir, ID, 'Weird/Model Name', T0);
  const files = await listFilesRecursive(bdir(homeDir));
  assert.deepEqual(files.map((f) => path.basename(f)), [`${safeName('Weird/Model Name')}.claim`]);
});

test('readAllStates 按批次顺序返回每个模型的状态', async () => {
  const { homeDir } = await tmpDirs();
  const batch = batchOf(quoteRecord());
  await tryClaim(homeDir, ID, 'gpt-image-2', T0);
  await writeResult(homeDir, ID, 'gpt-image-2', { state: 'submitted', taskId: 't-9' }, {});
  await tryClaim(homeDir, ID, 'nano-banana-2', T0);
  const states = await readAllStates(homeDir, batch, makeDeps({ homeDir, now: () => T0 + 250000 }));
  assert.deepEqual(states, [
    { model: 'gpt-image-2', state: 'submitted', taskId: 't-9' },
    { model: 'nano-banana-2', state: 'unknown', message: UNKNOWN_OUTCOME },
  ]);
  const { homeDir: empty } = await tmpDirs();
  assert.deepEqual(await readAllStates(empty, batch, makeDeps({ homeDir: empty, now: () => T0 })), [
    { model: 'gpt-image-2', state: 'not_started' },
    { model: 'nano-banana-2', state: 'not_started' },
  ]);
});

test('C3: batch.json createdAt / expiresAt must equal the quote file, not only the content hash', async () => {
  for (const shift of [{ createdAt: T0 + 60000, expiresAt: T0 + 660000 }, { createdAt: T0 - 60000, expiresAt: T0 + 540000 }]) {
    const { homeDir } = await tmpDirs();
    const q = quoteRecord();
    await writeFixtureQuote(homeDir, q);
    await writeFixtureBatch(homeDir, { ...batchOf(q), ...shift });
    await assert.rejects(readBatch(homeDir, ID), (e) => e instanceof QuoteError && /invalid/.test(e.message));
  }
});

test('R2: hard links unsupported: batch.json is created exclusively instead', async () => {
  for (const code of ['EPERM', 'ENOTSUP', 'EXDEV', 'ENOSYS']) {
    const { homeDir } = await tmpDirs();
    const q = quoteRecord();
    await writeFixtureQuote(homeDir, q);
    let links = 0;
    const link = async () => { links += 1; throw Object.assign(new Error(code), { code }); };
    const opts = { link, sleep: async () => {} };
    // two concurrent creators: exactly one write wins, both read back the same record
    const [b1, b2] = await Promise.all([ensureBatch(homeDir, q, opts), ensureBatch(homeDir, q, opts)]);
    assert.ok(links >= 1, code);
    assert.equal(b1.batchId, ID);
    assert.deepEqual(b1, b2);
    assert.deepEqual(await readBatch(homeDir, ID), b1);
    const names = (await listFilesRecursive(bdir(homeDir))).map((f) => path.basename(f));
    assert.deepEqual(names, ['batch.json'], code); // no .tmp- left behind
  }
});

// ---------- eighth review: S1 (fsync handles must be writable for Windows) ----------

test('S1: every handle opened only to fsync a file is opened writable', async () => {
  const { homeDir } = await tmpDirs();
  const flags = [];
  const open = async (file, flag, mode) => { flags.push(flag); return fs.open(file, flag, mode); };
  await ensureBatch(homeDir, quoteRecord(), { open });
  assert.ok(flags.length >= 2, flags.join(','));
  for (const f of flags) assert.match(String(f), /[+wa]/, flags.join(','));
  const more = [];
  await writeTextAtomic(path.join(homeDir, 'x.txt'), 'x', {
    durable: true, open: async (file, flag, mode) => { more.push(flag); return fs.open(file, flag, mode); },
  });
  assert.ok(more.length >= 1);
  for (const f of more) assert.match(String(f), /[+wa]/, more.join(','));
});
