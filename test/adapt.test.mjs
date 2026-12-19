import assert from 'node:assert/strict';
import { test } from 'node:test';
import { planAdapt } from '../server/lib/pipeline/adapt.mjs';
import { composeVideoPrompt } from '../server/lib/prompts.mjs';

function remake() {
  return {
    mode: 'remake',
    output: {},
    cast: [
      { id: 'c1', label: '年轻女生', originalLook: '长卷发，卡其色风衣', name: '', look: '长卷发，卡其色风衣' },
      { id: 'c2', label: '中年女性', originalLook: '短发，红毛衣', name: '', look: '短发，红毛衣' },
    ],
    scenes: [{ id: 's1', label: '街道', originalLook: '傍晚街道', name: '', look: '傍晚街道' }],
    shots: [
      { id: 'a', index: 0, castIds: ['c1'], sceneId: 's1', action: '长发女生手插风衣口袋走路', emotion: '平静', lighting: '晚霞' },
      { id: 'b', index: 1, castIds: ['c2'], sceneId: null, action: '中年女性微笑', emotion: '温暖', lighting: '暖光' },
    ],
  };
}

test('没换人换景：什么都不改', () => {
  const { todo, restore } = planAdapt(remake());
  assert.equal(todo.length, 0);
  assert.equal(restore.length, 0);
});

test('换了人：只改这个人出现的镜头，带上原称呼和新外观', () => {
  const p = remake();
  Object.assign(p.cast[0], { name: '阿杰', look: '寸头男大学生，灰卫衣' });
  const { todo } = planAdapt(p);
  assert.deepEqual(todo.map((t) => t.id), ['a']);
  const ch = todo[0].changes[0];
  assert.deepEqual(ch.from, ['年轻女生']);
  assert.equal(ch.to, '阿杰');
  assert.equal(ch.fromLook, '长卷发，卡其色风衣');
  assert.equal(todo[0].source.action, '长发女生手插风衣口袋走路');
});

test('改写过、用户没动：再换人时从原片描述重新改；用户手动改过就在用户版本上改', () => {
  const p = remake();
  Object.assign(p.cast[0], { name: '阿杰', look: '寸头' });
  const t = planAdapt(p).todo[0];
  const shot = p.shots[0];
  shot.orig = t.setOrig;
  Object.assign(shot, { action: '阿杰手插卫衣口袋走路' });
  shot.adapted = { sig: t.sig, text: { action: shot.action, emotion: shot.emotion, lighting: shot.lighting }, names: t.names };
  assert.equal(planAdapt(p).todo.length, 0, '同样的人物不重复改');

  p.cast[0].name = '小美';
  let again = planAdapt(p).todo[0];
  assert.equal(again.source.action, '长发女生手插风衣口袋走路');
  assert.deepEqual(again.changes[0].from, ['年轻女生', '阿杰']);

  shot.action = '阿杰停下来看手机';
  again = planAdapt(p).todo[0];
  assert.equal(again.source.action, '阿杰停下来看手机');
});

test('人物改回原样：恢复原描述', () => {
  const p = remake();
  const shot = p.shots[0];
  shot.orig = { action: shot.action, emotion: shot.emotion, lighting: shot.lighting };
  shot.action = '阿杰走路';
  shot.adapted = { sig: 'x', text: { action: '阿杰走路', emotion: '平静', lighting: '晚霞' }, names: { c1: '阿杰' } };
  const { todo, restore } = planAdapt(p);
  assert.equal(todo.length, 0);
  assert.equal(restore[0].text.action, '长发女生手插风衣口袋走路');
});

test('用户自己写了整段提示词的镜头不动', () => {
  const p = remake();
  p.cast[0].name = '阿杰';
  p.shots[0].promptOverride = '自己写的';
  assert.equal(planAdapt(p).todo.length, 0);
});

test('原创项目：按写分镜时的设定判断有没有改', () => {
  const p = remake();
  p.mode = 'original';
  for (const c of [...p.cast, ...p.scenes]) c.base = { name: c.label, look: c.look };
  assert.equal(planAdapt(p).todo.length, 0);
  p.cast[1].name = '王阿姨';
  assert.deepEqual(planAdapt(p).todo.map((t) => t.id), ['b']);
});

test('视频提示词：不出现“。。”，有人物参考图时写明以图为准', () => {
  const p = remake();
  Object.assign(p.cast[0], { name: '阿杰', look: '寸头。' });
  const shot = { ...p.shots[0], action: '阿杰走路。', emotion: '平静。', lighting: '晚霞。' };
  const out = composeVideoPrompt(p, shot, { video: false, images: [{ label: '阿杰的样子', kind: 'cast' }] });
  assert.doesNotMatch(out, /。。/);
  assert.match(out, /以参考图为准/);
  assert.match(out, /人物：阿杰（寸头）。/);
});
