import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateCredits, ESTIMATE_NOTE } from '../src/pricing.js';
import { loadFixtureCatalog } from './helpers.mjs';

const catalog = await loadFixtureCatalog();
const m = (id) => {
  const found = catalog.models.find((x) => x.id === id);
  assert.ok(found, `fixture missing ${id}`);
  return found;
};

test('估价说明文案固定', () => assert.equal(ESTIMATE_NOTE, 'Estimated; the final charge follows your pixzoo.ai records.'));
test('固定价不看分辨率', () => assert.equal(estimateCredits(m('seedream-5.0'), { resolution: '1K' }), 2));
test('按分辨率不分大小写', () => {
  assert.equal(estimateCredits(m('gpt-image-2'), { resolution: '1K' }), 1);
  assert.equal(estimateCredits(m('gpt-image-2'), { resolution: '1k' }), 1);
});
test('质量+分辨率：支持 auto 按 max，否则按 low', () => {
  assert.equal(estimateCredits(m('gpt-image-2.5-flare'), { resolution: '1k' }), 30);
  assert.equal(estimateCredits(m('grok-imagine-image'), { resolution: '1k' }), 4);
});
test('按秒计价乘时长后每个模型各自向上取整', () => {
  assert.equal(estimateCredits(m('seedance-2.0-mini'), { resolution: '480p', duration: 5 }), 10);
  assert.equal(estimateCredits(m('grok-imagine-video'), { resolution: '480p', duration: 5 }), 13);
  assert.equal(estimateCredits(m('wan3.0-video'), { resolution: '480p', duration: 5 }), 13);
});
test('没有分辨率表的视频用 default', () => assert.equal(estimateCredits(m('gemini-omni-flash'), { duration: 5 }), 80));
test('图片默认组合 1K 预计 6 积分', () => {
  const sum = ['nano-banana-2', 'gpt-image-2', 'seedream-5.0', 'z-image-turbo']
    .reduce((s, id) => s + estimateCredits(m(id), { resolution: '1K' }), 0);
  assert.equal(sum, 6);
});
test('查不到价格就抛错', () => assert.throws(() => estimateCredits(m('gpt-image-2'), { resolution: '8K' }), /pricing/));
