import { test } from 'node:test';
import assert from 'node:assert/strict';
import { safeName } from '../src/names.js';

test('safeName 基本规则', () => {
  assert.equal(safeName('../Foo Bar'), 'foo-bar');
  assert.equal(safeName('...'), 'model');
  assert.equal(safeName('gpt-image-2.5-flare'), 'gpt-image-2.5-flare');
  assert.equal(safeName('a'.repeat(80)).length, 60);
  assert.equal(safeName('A-b'), safeName('a_b'));
  assert.equal(safeName('a..b'), 'a.b');
});

test('safeName 截断后再去尾部点和横线', () => {
  const s = safeName('a'.repeat(59) + '-' + 'b'.repeat(10));
  assert.equal(s, 'a'.repeat(59));
});
