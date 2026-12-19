import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const read = (rel) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');

test('费用承诺文案不再宣称只有出图出视频花钱或助手免费，并明确文字/视觉/语音未纳入预算', () => {
  const readme = read('README.md');
  const guide = read('docs/使用说明.md');
  const assistant = read('web/src/components/Assistant.tsx');
  const settings = read('web/src/pages/Settings.tsx');
  const simple = read('web/src/pages/workspace/SimpleView.tsx');
  const home = read('web/src/pages/Home.tsx');
  const quick = read('web/src/components/QuickConnect.tsx');

  // 禁止的误导承诺
  assert.ok(!readme.includes('只有出图、出视频会花钱'), 'README 不应宣称只有出图出视频会花钱');
  assert.ok(!readme.includes('助手只改内容，不会花钱'), 'README 不应宣称助手不会花钱');
  assert.ok(!guide.includes('每次花钱前都会先报价'), '使用说明不应宣称每次花钱前都会先报价');
  assert.ok(!guide.includes('不会自己去生成、不会花钱'), '使用说明不应宣称助手不会花钱');
  assert.ok(!assistant.includes('不会自己花钱'), 'Assistant 不应宣称不会自己花钱');

  // 必须包含的保守费用披露
  assert.match(readme, /图片和视频生成.*报价/);
  assert.match(readme, /未纳入.*预算|无法精算/);
  assert.match(guide, /图片和视频生成.*报价/);
  assert.match(guide, /未纳入.*预算|无法精算/);
  assert.match(assistant, /文字模型.*计费|按厂商计费/);
  assert.match(settings, /未纳入此预算|未纳入.*预算/);
  assert.match(simple, /改写.*计费|联网.*改写/);
  assert.match(home, /拆解.*联网.*按厂商计费.*未纳入.*预算/);
  assert.match(home, /写剧本.*联网.*按厂商计费.*未纳入.*预算/);
  assert.match(quick, /对话测试.*按厂商计费.*未纳入.*预算/);
});
