import assert from 'node:assert/strict';
import { test } from 'node:test';
import { frameSize, nearestRatio, planShots } from '../server/lib/ffmpeg.mjs';
import { composeVideoPrompt } from '../server/lib/prompts.mjs';
import { getPath, parseJSONLoose, srtTime } from '../server/lib/util.mjs';

test('切镜头：太短的并进前一个，太长的拆开', () => {
  const shots = planShots([0.4, 3, 3.5, 20], 22, { minLen: 1, maxLen: 10 });
  assert.deepEqual(shots[0], { start: 0, end: 3 });
  // 3.5 离 3 不到 1 秒，被并掉；3–20 有 17 秒，拆成两段
  assert.equal(shots[1].start, 3);
  assert.ok(shots.every((s) => s.end - s.start <= 10 + 1e-9));
  assert.equal(shots.at(-1).end, 22);
});

test('最后一段太短会并入前一段', () => {
  const shots = planShots([5], 5.3, { minLen: 1 });
  assert.equal(shots.length, 1);
  assert.equal(shots[0].end, 5.3);
});

test('输出尺寸按比例和清晰度算，都是偶数', () => {
  assert.deepEqual(frameSize('9:16', '720p'), { w: 720, h: 1280 });
  assert.deepEqual(frameSize('16:9', '1080p'), { w: 1920, h: 1080 });
  const { w, h } = frameSize('21:9', '480p');
  assert.equal(w % 2, 0);
  assert.equal(h, 480);
  assert.equal(nearestRatio(540, 960), '9:16');
  assert.equal(nearestRatio(1920, 1080), '16:9');
});

test('模型回复里的 JSON 能取出来', () => {
  assert.deepEqual(parseJSONLoose('好的：\n```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(parseJSONLoose('结果是 {"b":[1,2]} 以上'), { b: [1, 2] });
  assert.throws(() => parseJSONLoose('没有 json'));
});

test('自定义接口按路径取字段', () => {
  assert.equal(getPath({ data: { list: [{ url: 'x' }] } }, 'data.list[0].url'), 'x');
  assert.equal(getPath({}, 'a.b'), undefined);
});

test('字幕时间格式', () => {
  assert.equal(srtTime(3661.5), '01:01:01,500');
});

test('视频提示词带上参考说明、人物、台词', () => {
  const project = {
    output: { style: '写实' },
    cast: [{ id: 'c1', label: '女主', name: '阿杰', look: '十九岁，寸头' }],
    scenes: [{ id: 's1', label: '客厅', name: '宿舍', look: '男生宿舍，晚上' }],
  };
  const shot = { castIds: ['c1'], sceneId: 's1', shotSize: '近景', camera: '推近', action: '推门', emotion: '惊讶', lighting: '台灯', dialogue: '谁放的？' };
  const p = composeVideoPrompt(project, shot, { video: true, images: [{ label: '阿杰的样子' }] });
  assert.match(p, /参考视频1/);
  assert.match(p, /图片1是阿杰的样子/);
  assert.match(p, /阿杰（十九岁，寸头）/);
  assert.match(p, /场景：男生宿舍，晚上/);
  assert.match(p, /阿杰说：“谁放的？”/);
  assert.doesNotMatch(p, /”。/);
});
