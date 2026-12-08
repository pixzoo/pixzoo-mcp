import test from 'node:test';
import assert from 'node:assert/strict';
import { redactKey, urlContainsKey, redactUrl, redactDeep } from '../src/redact.js';
import { CANARY_KEY } from './helpers.mjs';

test('抹掉所有出现的钥匙', () => assert.equal(redactKey(`a ${CANARY_KEY} b ${CANARY_KEY}`, CANARY_KEY), 'a [REDACTED] b [REDACTED]'));
test('没有钥匙原样返回', () => assert.equal(redactKey('abc', undefined), 'abc'));

const PARTIAL = 'c%61nary-Zq81-t%65st-key-7f3e'; // 一层部分编码
const DOUBLE = 'c%2561nary-Zq81-t%2565st-key-7f3e'; // 两层编码

// Sample-premise checks (ruling P11): these only verify Node built-in decoding / URL normalisation
// behaviour that the samples below rely on; they do not test our code.
test('样例解码后等于钥匙（样例前提检查）', () => {
  assert.equal(decodeURIComponent(PARTIAL), CANARY_KEY);
  assert.equal(decodeURIComponent(decodeURIComponent(DOUBLE)), CANARY_KEY);
});
test('规范化确实会消掉 .. 前的路径段（样例前提检查）', () => {
  assert.equal(new URL(`https://cdn.example/x/${PARTIAL}/%2e%2e/a.png`).pathname, '/x/a.png');
});

test('地址各段含钥匙都能认出', () => {
  for (const u of [
    `https://cdn.example/a.png?t=${CANARY_KEY}`,
    `https://cdn.example/a.png?t=${PARTIAL}`,
    `https://cdn.example/${DOUBLE}/a.png`,
    `https://${CANARY_KEY.toUpperCase()}.evil.example/a.png`,
    `https://u:${PARTIAL}@cdn.example/a.png`,
    `https://${PARTIAL}@cdn.example/a.png`,
    `https://cdn.example/a.png#${PARTIAL}`,
    'https://cdn.example/x%25252525252541.png', // 要解 7 轮才稳定，5 轮后仍在变
    `https://cdn.example/x/${PARTIAL}/%2e%2e/a.png`, // 规范化后这段被 .. 消掉
  ]) assert.equal(urlContainsKey(u, CANARY_KEY), true, u);
  assert.equal(urlContainsKey('https://cdn.example/a%20b.png', CANARY_KEY), false);
});
test('钥匙为空时不含钥匙', () => assert.equal(urlContainsKey(`https://cdn.example/${CANARY_KEY}`, undefined), false));
test('含钥匙的地址整条隐藏', () => {
  assert.equal(redactUrl(`https://cdn.example/a.png?t=${CANARY_KEY}`, CANARY_KEY), '[REDACTED URL]');
  assert.equal(redactUrl(`https://cdn.example/a.png?t=${PARTIAL}`, CANARY_KEY), '[REDACTED URL]');
  assert.equal(redactUrl(`https://cdn.example/x/${PARTIAL}/%2e%2e/a.png`, CANARY_KEY), '[REDACTED URL]');
  assert.equal(redactUrl('https://cdn.example/a.png', CANARY_KEY), 'https://cdn.example/a.png');
});

test('K2: redactDeep also redacts property names', () => {
  const out = redactDeep({ ['x' + CANARY_KEY]: { inner: CANARY_KEY } }, CANARY_KEY);
  assert.ok(!JSON.stringify(out).includes(CANARY_KEY));
  assert.deepEqual(out, { 'x[REDACTED]': { inner: '[REDACTED]' } });
});

// ---------- third pre-push review: M3 ----------

test('M3: a literal encoded percent or a malformed escape is not mistaken for the key', () => {
  for (const u of [
    'https://cdn.example/100%25.png', // decodes once to 100%.png; a second decode would throw
    'https://cdn.example/a.png?t=%E0%A4%A', // malformed escape
    'https://cdn.example/50%25-off/%2541.png',
  ]) assert.equal(urlContainsKey(u, CANARY_KEY), false, u);
});

test('M3: the key is still found next to a stray or malformed percent sign', () => {
  for (const u of [
    `https://cdn.example/a.png?t=${CANARY_KEY}%`,
    `https://cdn.example/a.png?t=${PARTIAL}%`,
    `https://cdn.example/100%25/${DOUBLE}/a.png`,
    `https://cdn.example/${PARTIAL}%E0%A4%A.png`,
    `https://cdn.example/x%ZZ${DOUBLE}.png`,
  ]) assert.equal(urlContainsKey(u, CANARY_KEY), true, u);
});
