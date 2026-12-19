import assert from 'node:assert/strict';
import { test } from 'node:test';
import { partIdOf, partsOf, partSeconds, pickParts, planGroups } from '../server/lib/pipeline/whole.mjs';
import { composeWholePrompt } from '../server/lib/prompts.mjs';
import { klingSeconds, jwt } from '../server/lib/providers/kling.mjs';
import { h3Seconds } from '../server/lib/providers/minimax.mjs';

const shots = (ds) => ds.map((d, i) => ({ id: `s${i}`, index: i, duration: d, start: ds.slice(0, i).reduce((a, b) => a + b, 0), castIds: [], versions: [] }));

test('分段：15 秒以内的短视频就是一段', () => {
  assert.deepEqual(planGroups(shots([3, 2.5, 4, 3, 2]), 15), [['s0', 's1', 's2', 's3', 's4']]);
  assert.equal(planGroups(shots([3, 2.5, 4, 3, 2.9]), 15).length, 1, '超 0.5 秒以内也算一段');
});

test('分段：超过模型最长时长按顺序分，尽量平均，每段不超长', () => {
  const g = planGroups(shots([4, 4, 4, 4, 4, 4, 4]), 15); // 28 秒 → 2 段
  assert.equal(g.length, 2);
  assert.deepEqual(g.flat(), ['s0', 's1', 's2', 's3', 's4', 's5', 's6']);
  assert.ok(Math.abs(g[0].length - g[1].length) <= 1);
  const g2 = planGroups(shots([12, 12, 12]), 10); // 单个镜头比上限还长：自己一段
  assert.equal(g2.length, 3);
});

test('分段：段 id 由镜头决定，生成过的段换模型后还能接上', () => {
  const p = { shots: shots([4, 4, 4, 4]), parts: [] };
  const caps15 = { minDuration: 4, maxDuration: 15 };
  const caps5 = { minDuration: 5, maxDuration: 5 };
  const [whole] = partsOf(p, caps15);
  assert.equal(whole.id, partIdOf(['s0', 's1', 's2', 's3']));
  assert.equal(partSeconds(p, whole, caps15), 15, '16 秒夹到 15');
  assert.deepEqual(pickParts(p, caps15).missing, [1]);
  p.parts.push({ ...whole, versions: [{ id: 'v1', file: 'x.mp4' }], selectedVersion: 'v1' });
  assert.deepEqual(pickParts(p, caps15).missing, []);
  // 换成只能出 5 秒的模型：分成 4 段都没生成，但以前整条的版本接得上，不算缺
  assert.equal(partsOf(p, caps5).length, 4);
  const r = pickParts(p, caps5);
  assert.deepEqual(r.missing, []);
  assert.equal(r.parts[0].id, whole.id);
});

test('一体化提示词：人物只说一次，镜头按顺序带时长，台词标明是谁说的', () => {
  const p = {
    mode: 'remake',
    output: { ratio: '9:16', style: '' },
    cast: [{ id: 'c1', label: '女生', name: '阿杰', look: '寸头，灰卫衣。' }],
    scenes: [{ id: 'x1', label: '街道', name: '雨中校园', look: '下雨的校园小路' }],
  };
  const ss = [
    { id: 'a', duration: 3, castIds: ['c1'], sceneId: 'x1', shotSize: '中景', camera: '跟拍', action: '阿杰撑伞走来', lighting: '阴天' },
    { id: 'b', duration: 2, castIds: ['c1'], sceneId: 'x1', shotSize: '特写', action: '阿杰笑了', dialogue: '我回来了', lighting: '阴天' },
  ];
  const out = composeWholePrompt(p, ss, { video: true, images: [{ label: '阿杰的样子', kind: 'cast' }] }, 5);
  assert.match(out, /一条 5 秒左右的竖屏短视频，按顺序连着拍 2 个镜头/);
  assert.match(out, /照参考视频1重拍/);
  assert.match(out, /把参考视频1里的女生换成下面写的人/);
  assert.match(out, /图片1是阿杰的样子/);
  assert.equal(out.match(/寸头，灰卫衣/g).length, 1, '人物外观只写一次');
  assert.match(out, /镜头1（约3秒）：中景，跟拍。阿杰撑伞走来。光线：阴天。/);
  assert.match(out, /镜头2（约2秒）：特写。阿杰笑了。阿杰说：“我回来了”/);
  assert.doesNotMatch(out, /镜头2[^\n]*光线/, '光线没变就不重复');
  assert.doesNotMatch(out, /。。/);
});

test('可灵：只有 5 秒和 10 秒；JWT 三段、签名可验', async () => {
  assert.equal(klingSeconds(4), '5');
  assert.equal(klingSeconds(7), '10');
  const t = jwt('ak', 'sk', 1000);
  const [h, b, sig] = t.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(b, 'base64url')), { iss: 'ak', exp: 2800, nbf: 995 });
  const crypto = await import('node:crypto');
  assert.equal(sig, crypto.createHmac('sha256', 'sk').update(`${h}.${b}`).digest('base64url'));
});

test('MiniMax H3：时长 4–15 秒，Max 最少 5 秒', () => {
  assert.equal(h3Seconds('MiniMax-H3', 2), 4);
  assert.equal(h3Seconds('MiniMax-H3', 20), 15);
  assert.equal(h3Seconds('MiniMax-H3-Max', 4), 5);
});

test('定妆照/场景图：没写字不让生成；复刻时还是原片的描述也不让生成', async () => {
  const { imageBlocker } = await import('../server/lib/pipeline/generate.mjs');
  const remake = { mode: 'remake' };
  assert.match(imageBlocker(remake, { label: '新场景', look: '' }, 'scene'), /先写场景“新场景”的样子/);
  assert.match(imageBlocker(remake, { label: '街道', originalLook: '傍晚街道', look: '傍晚街道' }, 'scene'), /还是原片的样子/);
  assert.match(imageBlocker(remake, { label: '长发女生', originalLook: '长发', look: '长发' }, 'cast'), /还是原片里的样子/);
  assert.equal(imageBlocker(remake, { label: '街道', originalLook: '傍晚街道', look: '雨夜校园' }, 'scene'), null);
  assert.equal(imageBlocker({ mode: 'original' }, { label: '阿杰', look: '寸头' }, 'cast'), null);
});

test('复刻只写了新样子：自动取称呼', async () => {
  const { autoName } = await import('../server/lib/util.mjs');
  assert.equal(autoName('十九岁男大学生，寸头，灰卫衣', 'cast'), '十九岁男大学生');
  assert.equal(autoName('十九岁，寸头，穿西装的中年大叔', 'cast'), '穿西装的中年大叔');
  assert.equal(autoName('寸头，灰卫衣', 'cast'), '新人物');
  assert.equal(autoName('下雨的大学校园，晚上', 'scene'), '下雨的大学校园');
});

test('分段：从首帧开始动的模型不能切镜头，每个镜头单独一段', () => {
  const p = { shots: shots([2.7, 2.2, 2.8]), parts: [] };
  const ff = { minDuration: 2, maxDuration: 5, refMode: 'firstFrame' };
  assert.deepEqual(partsOf(p, ff).map((x) => x.shotIds), [['s0'], ['s1'], ['s2']]);
  const refs = { minDuration: 4, maxDuration: 15, refMode: 'refs' };
  assert.equal(partsOf(p, refs).length, 1, '能切镜头的模型还是整条一起');
});

test('一体化提示词：复刻带参考视频时，没换的人和场景照参考视频，不再描述', () => {
  const p = {
    mode: 'remake',
    output: { ratio: '9:16', style: '' },
    cast: [
      { id: 'c1', label: '浅衣女子', originalLook: '盘发，浅绿古装', name: '新人物', look: '麻花辫，浅绿襦裙', image: 'refs/a.png' },
      { id: 'c2', label: '白发老人', originalLook: '白发长须，深色长袍', name: '', look: '白发长须，深色长袍', image: null },
    ],
    scenes: [{ id: 'x1', label: '营地', originalLook: '树林营地', name: '', look: '树林营地', image: null }],
  };
  const ss = [
    { id: 'a', duration: 2, castIds: ['c1', 'c2'], sceneId: 'x1', shotSize: '中景', action: '她低头看锅' },
    { id: 'b', duration: 2, castIds: ['c1'], sceneId: 'x1', shotSize: '近景', action: '她对镜头说话' },
  ];
  const out = composeWholePrompt(p, ss, { video: true, images: [{ label: '新人物的样子', kind: 'cast', id: 'c1' }] }, 4);
  assert.match(out, /把参考视频1里的浅衣女子（原片里是盘发，浅绿古装）换成图片1里的人，下面镜头里说的“新人物”指的就是这个人。每个镜头里都要换，全景、远景里人很小的时候也一样/);
  assert.match(out, /白发老人照参考视频1的样子，不用换/);
  assert.match(out, /场景、道具和光线照参考视频1/);
  assert.match(out, /人物：新人物（麻花辫，浅绿襦裙）/);
  assert.doesNotMatch(out, /白发长须|树林营地/, '没换的不再描述，免得模型照描述重画');
  // 没有参考视频（比如只认首帧的模型）：照旧把人物、场景都写出来
  const out2 = composeWholePrompt(p, ss, { video: false, images: [] }, 4);
  assert.match(out2, /白发老人（白发长须/);
  assert.match(out2, /场景：树林营地/);
});

test('一体化提示词：复刻的原片没台词，写明不说话，动作里的“说话”改成做表情', () => {
  const p = { mode: 'remake', output: { ratio: '9:16', style: '' }, cast: [{ id: 'c1', label: '女子', name: '', look: 'x', originalLook: 'x' }], scenes: [], dialogueChecked: true };
  const ss = [{ id: 'a', duration: 1, castIds: ['c1'], action: '女子面向镜头说话，嘴型从张口变为抿嘴，随后露出笑容' }];
  const out = composeWholePrompt(p, ss, { video: true, images: [] }, 4);
  assert.match(out, /人物都不开口说话/);
  assert.match(out, /女子面向镜头做表情，嘴型从张口变为抿嘴/);
  assert.doesNotMatch(out.split('\n').find((l) => l.includes('女子面向镜头')), /说话/);
  // 有台词就不加
  const out2 = composeWholePrompt(p, [{ ...ss[0], dialogue: '开饭啦' }], { video: true, images: [] }, 4);
  assert.doesNotMatch(out2, /不开口说话/);
  assert.match(out2, /说话/);
  // 没接“听台词”：台词是空的，但不知道原片里有没有人说话，不能让人物闭嘴
  const out3 = composeWholePrompt({ ...p, dialogueChecked: false }, ss, { video: true, images: [] }, 4);
  assert.doesNotMatch(out3, /不开口说话/);
  assert.match(out3, /女子面向镜头说话/);
});
