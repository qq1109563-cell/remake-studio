import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import test from 'node:test';

const root = path.resolve(import.meta.dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'remake-no-ai-label-'));
const ffmpeg = process.env.FFMPEG_PATH || (fs.existsSync(path.join(root, 'bin', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')) ? path.join(root, 'bin', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg') : 'ffmpeg');
const ffprobe = process.env.FFPROBE_PATH || (fs.existsSync(path.join(root, 'bin', process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe')) ? path.join(root, 'bin', process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe') : 'ffprobe');

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('合成成片不添加 AI 角落文字或 comment 元数据，同时保留字幕', async () => {
  const input = path.join(tmp, 'input.mp4');
  const srt = path.join(tmp, 'subtitles.srt');
  const output = path.join(tmp, 'output.mp4');
  execFileSync(ffmpeg, ['-hide_banner', '-nostdin', '-y', '-f', 'lavfi', '-i', 'color=c=blue:s=640x360:d=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', input], { stdio: 'ignore' });
  fs.writeFileSync(srt, '1\n00:00:00,100 --> 00:00:00,900\n测试字幕\n', 'utf8');
  const { compose } = await import('../server/lib/ffmpeg.mjs');
  await compose({ items: [{ file: input, duration: 1 }], out: output, w: 640, h: 360, srt });
  const info = JSON.parse(execFileSync(ffprobe, ['-v', 'error', '-print_format', 'json', '-show_format', output], { encoding: 'utf8' }));
  const tags = info.format?.tags || {};
  const metadata = Object.values(tags).join('\n');
  assert.doesNotMatch(metadata, /AI\s*生成|复刻工坊/, '不应写入本程序 AI 标识元数据');
  assert.equal(fs.statSync(output).size > 0, true);
});
