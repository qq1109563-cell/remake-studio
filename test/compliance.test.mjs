import assert from 'node:assert/strict';
import { test } from 'node:test';
import { brandsOf } from '../server/lib/pipeline/analyze.mjs';
import { remakeWarnings } from '../server/lib/pipeline/generate.mjs';
import { composeVideoPrompt } from '../server/lib/prompts.mjs';

const shots = [
  { id: 'a', index: 0, castIds: ['c1'], analysis: { brands: ['星巴克', '无'] } },
  { id: 'b', index: 1, castIds: ['c1', 'c2'], analysis: { brands: ['星巴克', 'Nike'] } },
  { id: 'c', index: 2, castIds: [], analysis: { brands: [] } },
];

test('品牌：各镜头合并去重，记下出现在哪些镜头', () => {
  assert.deepEqual(brandsOf(shots), [
    { name: '星巴克', shots: [1, 2] },
    { name: 'Nike', shots: [2] },
  ]);
});

test('复刻提醒：没换的原片人物、选中镜头里的品牌', () => {
  const p = {
    mode: 'remake',
    shots,
    report: { brands: brandsOf(shots) },
    cast: [
      { id: 'c1', label: '年轻女生', name: '', look: '长发', originalLook: '长发', image: null },
      { id: 'c2', label: '中年女性', name: '王阿姨', look: '短发', originalLook: '短发', image: null },
    ],
  };
  const w = remakeWarnings(p, ['a', 'b']);
  assert.equal(w.length, 2);
  assert.match(w[0], /「年轻女生」没写要换，会照原片的样子拍/);
  assert.doesNotMatch(w[0], /王阿姨|中年女性/, '起了名字的算换过');
  assert.match(w[1], /星巴克、Nike/);
  assert.deepEqual(remakeWarnings(p, ['c']), [], '镜头 3 没人物也没品牌');
  p.cast[0].image = 'refs/x.png';
  assert.equal(remakeWarnings(p, ['a']).filter((x) => x.includes('年轻女生')).length, 0, '传了照片就算换过');
  assert.deepEqual(remakeWarnings({ ...p, mode: 'original' }, ['a']), [], '原创不提醒');
  // 人多的视频：合成一句，最多点名 4 个
  const many = { ...p, report: {}, cast: Array.from({ length: 8 }, (_, i) => ({ id: 'm' + i, label: '路人' + i, name: '', look: 'x', originalLook: 'x', image: null })), shots: [{ id: 'z', index: 0, castIds: Array.from({ length: 8 }, (_, i) => 'm' + i) }] };
  const w2 = remakeWarnings(many, ['z']);
  assert.equal(w2.length, 1);
  assert.match(w2[0], /「路人3」等 8 人没写要换/);
});

test('视频提示词要求不出现品牌标志', () => {
  const out = composeVideoPrompt({ output: {}, cast: [], scenes: [] }, { castIds: [] }, { video: false, images: [] });
  assert.match(out, /品牌标志/);
});
