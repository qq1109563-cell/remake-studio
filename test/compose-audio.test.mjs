import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'remake-audio-test-'));
process.env.REMAKE_DATA = tmpDir;

const { createProject, getProject, projectDir, projectPath, relPath, updateProject } = await import('../server/lib/store.mjs');
const { composeFinal } = await import('../server/lib/pipeline/compose.mjs');

test.after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function meanVolumeDb(file, start, dur) {
  const out = execFileSync(
    'ffmpeg',
    ['-hide_banner', '-ss', String(start), '-t', String(dur), '-i', file, '-af', 'volumedetect', '-f', 'null', '-'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
  return out;
}

function getMeanVolume(file, start, dur) {
  try {
    const res = execFileSync(
      'ffmpeg',
      ['-hide_banner', '-ss', String(start), '-t', String(dur), '-i', file, '-af', 'volumedetect', '-f', 'null', '-'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    // volumedetect writes to stderr; execFileSync only returns stdout unless we capture stderr
    return res;
  } catch (e) {
    return e.stderr || '';
  }
}

async function measureDb(file, start, dur) {
  const { run } = await import('../server/lib/util.mjs');
  const r = await run('ffmpeg', ['-hide_banner', '-nostdin', '-ss', String(start), '-t', String(dur), '-i', file, '-af', 'volumedetect', '-f', 'null', '-']);
  const m = r.stderr.match(/mean_volume:\s*([-\d.]+)\s*dB/);
  return m ? Number(m[1]) : -91;
}

async function makeFixtureProject({ silentGen = false, changeDialogue = false } = {}) {
  const p = await createProject({ mode: 'remake', title: '音轨测试' });
  const dir = projectDir(p.id);
  const src = path.join(dir, 'source.mp4');
  // 原片 6 秒：0-3s 静音，3-6s 为 1000Hz 声音
  execFileSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'color=c=black:s=320x180:d=6:r=24',
    '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo:d=3',
    '-f', 'lavfi', '-i', 'sine=frequency=1000:sample_rate=44100:duration=3',
    '-filter_complex', '[1:a][2:a]concat=n=2:v=0:a=1[a]',
    '-map', '0:v', '-map', '[a]',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', src,
  ]);

  const s1File = path.join(dir, 'shots', 's1', 'v1.mp4');
  const s2File = path.join(dir, 'shots', 's2', 'v1.mp4');
  fs.mkdirSync(path.dirname(s1File), { recursive: true });
  fs.mkdirSync(path.dirname(s2File), { recursive: true });

  // 生成镜头1：只有 1.5 秒（比原片 3 秒短！）
  if (silentGen) {
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=320x180:d=1.5:r=24', '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', s1File]);
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=green:s=320x180:d=3:r=24', '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', s2File]);
  } else {
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=320x180:d=1.5:r=24', '-f', 'lavfi', '-i', 'sine=frequency=500:sample_rate=44100:duration=1.5', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', s1File]);
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=green:s=320x180:d=3:r=24', '-f', 'lavfi', '-i', 'sine=frequency=500:sample_rate=44100:duration=3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', s2File]);
  }

  await updateProject(p.id, (pp) => {
    pp.source = { file: relPath(p.id, src), name: 'source.mp4', duration: 6, hasAudio: true };
    pp.output.genMode = 'shots';
    pp.output.ratio = '16:9';
    pp.output.resolution = '480p';
    pp.shots = [
      { id: 's1', index: 0, start: 0, end: 3, duration: 3, transcript: '原台词1', dialogue: changeDialogue ? '改后的新台词1' : '原台词1', versions: [{ id: 'v1', file: relPath(p.id, s1File) }], selectedVersion: 'v1', gen: { status: 'idle' } },
      { id: 's2', index: 1, start: 3, end: 6, duration: 3, transcript: '原台词2', dialogue: '原台词2', versions: [{ id: 'v1', file: relPath(p.id, s2File) }], selectedVersion: 'v1', gen: { status: 'idle' } },
    ];
  });
  return p.id;
}

test('默认合成保留生成视频自带声音，不再无条件用原片整轨覆盖', async () => {
  const pid = await makeFixtureProject({ silentGen: false });
  await composeFinal(pid, { subtitles: false, aiLabel: false });
  const p = await getProject(pid);
  assert.equal(p.job?.status, 'done', p.job?.error);
  assert.equal(p.final.originalAudio, false, '默认不应使用原片声音覆盖');
  assert.equal(p.final.aiLabel, undefined, '成片不再写入本程序的 AI 标识状态');

  // 0-1.5s 应是生成视频自带的 500Hz 声音（响亮），而非原片 0-3s 的静音
  const db0 = await measureDb(projectPath(pid, p.final.file), 0.1, 1.2);
  assert.ok(db0 > -25, `默认应保留生成视频自带声音，但 0-1.3s 音量过低: ${db0} dB`);
});

test('生成视频无声时默认保持无声并记录告知，不擅自覆盖原片声音', async () => {
  const pid = await makeFixtureProject({ silentGen: true });
  await composeFinal(pid, { subtitles: false, aiLabel: false });
  const p = await getProject(pid);
  assert.equal(p.job?.status, 'done', p.job?.error);
  assert.equal(p.final.originalAudio, false);
  assert.equal(p.final.generatedHasAudio, false);
  assert.ok(p.final.audioNote, '无声时应告知用户');
});

test('改过台词时选原片声音未二次确认会被拦截；明确确认后按分段真实时长对齐原声不错位', async () => {
  const pid = await makeFixtureProject({ silentGen: false, changeDialogue: true });
  // 未传 forceOriginalAudio 应失败拦截
  await composeFinal(pid, { subtitles: false, aiLabel: false, originalAudio: true });
  let p = await getProject(pid);
  assert.equal(p.job?.status, 'failed');
  assert.match(p.job?.error || '', /台词/);

  // 明确确认 forceOriginalAudio: true 后合成，检查第 2 段声音对齐
  await composeFinal(pid, { subtitles: false, aiLabel: false, originalAudio: true, forceOriginalAudio: true });
  p = await getProject(pid);
  assert.equal(p.job?.status, 'done', p.job?.error);
  assert.equal(p.final.originalAudio, true);

  const outFile = projectPath(pid, p.final.file);
  // 第 1 段（输出 0..1.5s）对应原片 0..1.5s（静音）
  const dbSeg1 = await measureDb(outFile, 0.1, 1.2);
  assert.ok(dbSeg1 < -50, `第 1 段应对应原片静音段，实际 ${dbSeg1} dB`);

  // 第 2 段（输出 1.5..4.5s）对应原片 3..6s（1000Hz 响亮）；若未分段对齐，1.6..2.8s 会错位落入原片 0..3s 静音区！
  const dbSeg2Early = await measureDb(outFile, 1.7, 1.0);
  assert.ok(dbSeg2Early > -25, `第 2 段开头（1.7..2.7s）应与原片 3..6s 声音对齐，实际 ${dbSeg2Early} dB（错位了）`);
});
