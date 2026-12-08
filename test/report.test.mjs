import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderReport, REFUND_NOTE, DOWNLOAD_FAILED, rejectedHint, taskFailedHint, notSentHint, cellText } from '../src/report.js';
import { ESTIMATE_NOTE } from '../src/pricing.js';
import { UNKNOWN_OUTCOME } from '../src/api.js';
import { CANARY_KEY } from './helpers.mjs';

const A = 'gpt-image-2';
const B = 'nano-banana-2';

const cell = (model, over = {}) => ({
  model, label: `Label ${model}`, estimatedCredits: 2, status: 'done', files: [], ...over,
});
const view = (cells, over = {}) => ({
  batchId: 'q_0123456789abcdef', prompt: 'a red fox', mediaType: 'image', createdAt: 1700000000000, complete: false, cells, ...over,
});
const NEW_CMP = 'Start a new comparison';

test('失败格子不写已退回', () => {
  const html = renderReport(view([cell(A, { status: 'failed', taskId: 't1', reason: 'Content blocked' }), cell(B)]));
  assert.ok(html.includes('Content blocked'));
  assert.ok(html.includes(REFUND_NOTE));
  assert.ok(html.includes(taskFailedHint(A)));
  assert.ok(!/已退回|\brefunded\b/i.test(html));
  assert.ok(!html.includes(NEW_CMP));
});

test('一项成功、一项余额不足：generate_media 只出现在 B 的格子且只提 B', () => {
  const reason = `insufficient credits ${rejectedHint(B)}`;
  const html = renderReport(view([
    cell(A, { files: ['gpt-image-2-1.png'] }),
    cell(B, { status: 'rejected', reason }),
  ]));
  assert.ok(!html.includes(NEW_CMP));
  assert.ok(html.includes('insufficient credits'));
  assert.equal(html.split('generate_media').length - 1, 1);
  assert.ok(html.includes(rejectedHint(B)));
  assert.ok(!html.includes(rejectedHint(A)));
  assert.ok(!html.includes(REFUND_NOTE));
});

test('rejected 格的提示只出现一次（消息已拼好时不再追加）', () => {
  const composed = `insufficient credits ${rejectedHint(B)}`;
  const html = renderReport(view([cell(B, { status: 'rejected', reason: composed })]));
  assert.equal(html.split(rejectedHint(B)).length - 1, 1);
  const bare = renderReport(view([cell(B, { status: 'rejected', reason: 'insufficient credits' })]));
  assert.equal(bare.split(rejectedHint(B)).length - 1, 1);
});

test('成功但无地址：no_output 只给稍后再查', () => {
  const html = renderReport(view([cell(A, { status: 'no_output', taskId: 't9' })]));
  assert.ok(html.includes('t9'));
  assert.ok(html.includes('Query again later'));
  assert.ok(!html.includes('generate_media'));
  assert.ok(!html.includes(REFUND_NOTE));
  assert.ok(!html.includes(NEW_CMP));
});

test('not_sent 格用 notSentHint 且算完成；not_submitted 显示 Not submitted', () => {
  const html = renderReport(view([cell(A, { status: 'not_sent', reason: notSentHint(A) })], { complete: true }));
  assert.equal(html.split(notSentHint(A)).length - 1, 1);
  assert.ok(html.includes('Completed'));
  const bare = renderReport(view([cell(A, { status: 'not_sent' })]));
  assert.ok(bare.includes(notSentHint(A)));
  const ns = renderReport(view([cell(A, { status: 'not_submitted' })]));
  assert.ok(ns.includes('Not submitted'));
  assert.ok(!ns.includes('Completed'));
  assert.ok(!ns.includes('generate_media'));
});

test('各状态文案', () => {
  const one = (status, over) => renderReport(view([cell(A, { status, ...over })]));
  assert.ok(one('running').includes('Generating, check again later'));
  assert.ok(one('submitting').includes('Submitting, check again later'));
  assert.ok(one('unknown').includes('Do not resubmit'));
  const dl = one('download_failed', { taskId: 't1' });
  assert.ok(dl.includes(DOWNLOAD_FAILED));
  assert.ok(!dl.includes(REFUND_NOTE));
  assert.ok(one('query_error').includes('query again'));
  assert.ok(one('unknown_status').includes('query again'));
});

test('unknown 格不建议重提', () => {
  const html = renderReport(view([cell(A, { status: 'unknown', detail: 'Generation request failed, retry with generate_media' })]));
  // C6: server-provided detail is never shown, only the fixed text.
  assert.ok(!html.includes('Generation request failed'));
  assert.ok(html.includes(UNKNOWN_OUTCOME));
  assert.ok(!html.includes(NEW_CMP));
  assert.ok(!html.includes(REFUND_NOTE));
  assert.ok(!html.includes('generate_media'));
});

test('complete 才显示 Completed', () => {
  assert.ok(renderReport(view([cell(A)], { complete: true })).includes('Completed'));
  assert.ok(!renderReport(view([cell(A)], { complete: false })).includes('Completed'));
});

test('单文件：带 charset、内联 CSS、无外部资源', () => {
  const html = renderReport(view([cell(A, { files: ['a.png'] })]));
  assert.ok(html.includes('<meta charset="utf-8">'));
  assert.ok(html.includes('<style>'));
  assert.ok(!/<link\b|<script\b|https?:\/\/[^"' <]*\.(png|jpg|css|js)/i.test(html));
});

test('转义：prompt、label、reason 里的脚本不生效，文件名先编码', () => {
  const evil = '<script>alert(1)</script>';
  const html = renderReport(view([
    { ...cell(A, { status: 'failed', reason: evil, files: [] }), label: evil },
    cell(B, { files: ['a b#.png'] }),
  ], { prompt: evil }));
  assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(html.includes('src="a%20b%23.png"'));
  assert.ok(renderReport(view([cell(A)], { prompt: `a & b "q" 'x'` })).includes('a &amp; b &quot;q&quot; &#39;x&#39;'));
});

test('视频用 video 标签，图片用 img', () => {
  const html = renderReport(view([cell(A, { files: ['x-1.mp4'] }), cell(B, { files: ['y-1.webm'] }), cell('m3', { files: ['z-1.png'] })], { mediaType: 'video' }));
  assert.equal(html.split('<video controls muted loop playsinline').length - 1, 2);
  assert.ok(html.includes('<img'));
});

test('每格有估价数字，页脚含 ESTIMATE_NOTE，不显示远端地址', () => {
  const html = renderReport(view([cell(A, { estimatedCredits: 7, files: ['a.png'] })]));
  assert.ok(html.includes('7'));
  assert.ok(html.includes(ESTIMATE_NOTE));
  assert.ok(!html.includes('https://pixzoo.ai/task/output'));
});

test('给了钥匙时页面里不出现钥匙', () => {
  const html = renderReport(view([cell(A, { status: 'failed', reason: `boom ${CANARY_KEY}` })], { prompt: `p ${CANARY_KEY}` }), { apiKey: CANARY_KEY });
  assert.ok(!html.includes(CANARY_KEY));
});

test('钥匙含 HTML 特殊字符：先打码再转义，页面里不出现钥匙的任何形式', () => {
  const key = `k&y"<Zq81>'secret`;
  const escaped = 'k&amp;y&quot;&lt;Zq81&gt;&#39;secret';
  const html = renderReport(view([
    cell(A, { status: 'failed', reason: `boom ${key}` }),
    { ...cell(B, { files: [`${key}.png`] }), label: `L ${key}` },
  ], { prompt: `p ${key}` }), { apiKey: key });
  assert.ok(!html.includes(key));
  assert.ok(!html.includes(escaped));
  assert.ok(!html.includes(encodeURIComponent(key)));
  assert.ok(html.includes('[REDACTED]'));
});

test('文件名和标签里的引号、../、javascript: 不会变成可执行或越界的地址', () => {
  const html = renderReport(view([
    { ...cell(A, { files: ['a"onerror="alert(1).png', '../../etc/x.png', 'javascript:alert(1).png'] }), label: '"><img src=x onerror=alert(1)>' },
  ]));
  assert.ok(!html.includes('onerror="alert'));
  assert.ok(!html.includes('<img src=x'));
  assert.ok(!/src="javascript:/i.test(html));
  assert.ok(!html.includes('src="../'));
  assert.ok(html.includes('src="a%22onerror%3D%22alert(1).png"'));
  assert.ok(html.includes('src="..%2F..%2Fetc%2Fx.png"'));
  assert.ok(html.includes('src="javascript%3Aalert(1).png"'));
});

test('G3: the failed-task hint says a separate try is a new generation that spends credits again', () => {
  const h = taskFailedHint('m-x');
  assert.ok(h.startsWith('pixzoo.ai reports this task failed.'), h);
  assert.ok(h.includes('generate_media'));
  assert.ok(h.includes('m-x'));
  assert.ok(h.includes('this is a new generation and spends credits again'), h);
});

// ---------- live-run wording: J1, J2 ----------

test('J1: one credit is singular on the page, other amounts plural', () => {
  const one = renderReport(view([cell(A, { estimatedCredits: 1 })]));
  assert.ok(one.includes('estimated 1 credit '), one);
  assert.ok(!one.includes('1 credits'));
  const two = renderReport(view([cell(A, { estimatedCredits: 2 })]));
  assert.ok(two.includes('estimated 2 credits '));
});

test('J2: failed cell text joins its parts as sentences, each ending with a period', () => {
  const c = cell(A, { status: 'failed', taskId: 't1', reason: 'Content blocked' });
  assert.equal(cellText(c),
    `Content blocked. Refund status: see your task history on pixzoo.ai. ${taskFailedHint(A)}`);
  // A reason already ending in Chinese full stop gets no extra period.
  const zh = cellText(cell(A, { status: 'failed', taskId: 't1', reason: '生成失败，请联系客服。' }));
  assert.ok(zh.startsWith('生成失败，请联系客服。 Refund status: see your task history on pixzoo.ai. pixzoo.ai reports'), zh);
  // The page shows the same sentences.
  const html = renderReport(view([c]));
  assert.ok(html.includes('Refund status: see your task history on pixzoo.ai.'), html);
  // Rejected and not_sent reasons without a period get one before the hint.
  assert.equal(cellText(cell(B, { status: 'rejected', reason: 'insufficient credits' })),
    `insufficient credits. ${rejectedHint(B)}`);
  assert.equal(cellText(cell(A, { status: 'not_sent', reason: 'quote expired' })),
    `quote expired. ${notSentHint(A)}`);
});

// ---------- third pre-push review: M5 ----------

test('M5: a canceled task says so with the refund note and no regenerate hint', () => {
  const c = cell(A, { status: 'canceled', taskId: 't1' });
  assert.equal(cellText(c), `pixzoo.ai reports this task was canceled. ${REFUND_NOTE}`);
  const html = renderReport(view([c]));
  assert.ok(html.includes('pixzoo.ai reports this task was canceled.'));
  assert.ok(!html.includes('generate_media') && !html.includes('spends credits again'));
});
