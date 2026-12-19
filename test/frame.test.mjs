import assert from 'node:assert/strict';
import { test } from 'node:test';
import { framePlan, frameReusable, frameState } from '../server/lib/pipeline/generate.mjs';
import { composeVideoPrompt } from '../server/lib/prompts.mjs';

function project() {
  return {
    id: 'pj_test',
    mode: 'remake',
    output: { ratio: '9:16' },
    cast: [{ id: 'c1', label: '年轻女生', name: '阿杰', look: '寸头，灰卫衣', image: 'refs/c1.png' }],
    scenes: [{ id: 's1', label: '街道', name: '', look: '傍晚街道', image: null }],
    shots: [{ id: 'a', index: 0, keyframe: 'shots/a/key.jpg', castIds: ['c1'], sceneId: 's1', shotSize: '中景', camera: '跟拍', action: '阿杰走路' }],
  };
}

test('首帧：原片这一帧排第一当构图参考，后面是定妆照', () => {
  const p = project();
  const plan = framePlan(p, p.shots[0]);
  assert.deepEqual(plan.refs.map((r) => r.kind), ['keyframe', 'cast']);
  assert.match(plan.prompt, /照着图1重画这一帧/);
  assert.match(plan.prompt, /阿杰（寸头，灰卫衣），长相和穿着照图2/);
  assert.match(plan.prompt, /画面比例 9:16/);
});

test('首帧：原创项目没有原片画面，直接画第一帧', () => {
  const p = project();
  p.mode = 'original';
  const plan = framePlan(p, p.shots[0]);
  assert.deepEqual(plan.refs.map((r) => r.kind), ['cast']);
  assert.match(plan.prompt, /画出这个镜头的第一帧画面/);
});

test('首帧：人物或描述变了就不能复用，文件不在也不能复用', () => {
  const p = project();
  const shot = p.shots[0];
  const sig = framePlan(p, shot).sig;
  shot.frame = { file: 'shots/a/not-exist.png', sig };
  assert.equal(frameReusable(p, shot), false, '文件不在');
  p.cast[0].look = '长发';
  assert.notEqual(framePlan(p, shot).sig, sig, '换了外观，签名要变');
});

test('首帧模式的视频提示词：说明从首帧开始，不再列参考图', () => {
  const p = project();
  const out = composeVideoPrompt(p, p.shots[0], { video: false, images: [], firstFrame: true });
  assert.match(out, /^从给的首帧画面开始/);
  assert.doesNotMatch(out, /图片1/);
});

test('首帧：自己上传的一直能用，描述改了也不重画', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { projectDir, projectPath } = await import('../server/lib/store.mjs');
  const p = project();
  const shot = p.shots[0];
  const f = projectPath(p.id, 'shots/a/frame-upload.png');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, 'x');
  try {
    shot.frame = { file: 'shots/a/frame-upload.png', manual: true };
    p.cast[0].look = '长发';
    assert.equal(frameReusable(p, shot), true);
    assert.equal(frameState(p, shot), 'ready');
    shot.frame = { file: 'shots/a/frame-upload.png', sig: 'old' };
    assert.equal(frameState(p, shot), 'stale', '画的首帧：描述改了就过时');
    shot.frame = null;
    assert.equal(frameState(p, shot), 'none');
  } finally {
    fs.rmSync(projectDir(p.id), { recursive: true, force: true });
    void os;
  }
});
