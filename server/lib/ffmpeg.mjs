// 所有本地视频处理：探测、切镜头、抽帧、合成。不花钱，不联网。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { ROOT, ensureDir, run } from './util.mjs';

function bin(name) {
  const env = process.env[`${name.toUpperCase()}_PATH`];
  if (env) return env;
  const local = path.join(ROOT, 'bin', process.platform === 'win32' ? `${name}.exe` : name);
  return fs.existsSync(local) ? local : name;
}

const FFMPEG = () => bin('ffmpeg');
const FFPROBE = () => bin('ffprobe');

const FONT_CANDIDATES = [
  'C:/Windows/Fonts/msyh.ttc',
  'C:/Windows/Fonts/simhei.ttf',
  '/System/Library/Fonts/PingFang.ttc',
  '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
];
const FONT = FONT_CANDIDATES.find((f) => fs.existsSync(f));

/** 滤镜参数里的路径要转义冒号和反斜杠 */
function fpath(p) {
  return p.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");
}

async function ff(args, { timeoutMs = 10 * 60 * 1000 } = {}) {
  const r = await run(FFMPEG(), ['-hide_banner', '-nostdin', '-y', ...args], { timeoutMs });
  if (r.code !== 0) {
    const tail = r.stderr.trim().split('\n').slice(-6).join('\n');
    throw new Error(`视频处理失败：${tail}`);
  }
  return r;
}

export async function checkTools() {
  const out = {};
  for (const [k, fn] of [['ffmpeg', FFMPEG], ['ffprobe', FFPROBE]]) {
    try {
      const r = await run(fn(), ['-version'], { timeoutMs: 15000 });
      out[k] = r.code === 0 ? r.stdout.split('\n')[0] : null;
    } catch {
      out[k] = null;
    }
  }
  out.font = FONT || null;
  return out;
}

export async function probe(file) {
  const r = await run(FFPROBE(), ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file], { timeoutMs: 60000 });
  if (r.code !== 0) throw new Error('读不出这个视频文件，可能已损坏或格式不支持');
  const j = JSON.parse(r.stdout);
  const v = j.streams.find((s) => s.codec_type === 'video');
  const a = j.streams.find((s) => s.codec_type === 'audio');
  if (!v) throw new Error('文件里没有画面');
  const [num, den] = String(v.avg_frame_rate || v.r_frame_rate || '30/1').split('/').map(Number);
  let width = v.width;
  let height = v.height;
  const rot = Number(v.tags?.rotate || v.side_data_list?.find((d) => d.rotation !== undefined)?.rotation || 0);
  if (Math.abs(rot) === 90 || Math.abs(rot) === 270) [width, height] = [height, width];
  return {
    duration: Number(j.format.duration || v.duration || 0),
    width,
    height,
    fps: den ? Math.round((num / den) * 100) / 100 : 30,
    hasAudio: !!a,
  };
}

/** 找出镜头切换的时间点 */
export async function detectCuts(file, threshold = 0.3) {
  const r = await run(
    FFMPEG(),
    ['-hide_banner', '-nostdin', '-i', file, '-an', '-vf', `scale=320:-2,select='gt(scene,${threshold})',showinfo`, '-f', 'null', '-'],
    { timeoutMs: 10 * 60 * 1000 },
  );
  if (r.code !== 0) throw new Error('切镜头失败');
  const times = [];
  for (const m of r.stderr.matchAll(/pts_time:([\d.]+)/g)) times.push(Number(m[1]));
  return times;
}

/** 把切点整理成镜头：太短的并到前一个，太长的拆开 */
export function planShots(cuts, duration, { minLen = 1.0, maxLen = 10 } = {}) {
  const pts = [0];
  for (const t of [...cuts].sort((a, b) => a - b)) {
    if (t - pts[pts.length - 1] >= minLen && duration - t >= minLen * 0.5) pts.push(t);
  }
  pts.push(duration);
  const segs = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const start = pts[i];
    const end = pts[i + 1];
    const len = end - start;
    if (len <= 0.05) continue;
    if (len > maxLen) {
      const n = Math.ceil(len / maxLen);
      for (let k = 0; k < n; k++) segs.push({ start: start + (len * k) / n, end: start + (len * (k + 1)) / n });
    } else segs.push({ start, end });
  }
  // 最后一段太短就并入前一段
  if (segs.length > 1 && segs[segs.length - 1].end - segs[segs.length - 1].start < minLen) {
    const last = segs.pop();
    segs[segs.length - 1].end = last.end;
  }
  return segs.map((s) => ({ start: round(s.start), end: round(s.end) }));
}

const round = (n) => Math.round(n * 1000) / 1000;
const even = (n) => Math.max(2, Math.round(n / 2) * 2);

/** 按比例和清晰度算输出尺寸 */
export function frameSize(ratio = '9:16', resolution = '720p') {
  const short = { '480p': 480, '720p': 720, '1080p': 1080, '4k': 2160 }[resolution] || 720;
  const [a, b] = String(ratio).split(':').map(Number);
  if (!a || !b) return { w: 720, h: 1280 };
  return a >= b ? { w: even((short * a) / b), h: short } : { w: short, h: even((short * b) / a) };
}

/** 从视频推一个最接近的标准比例 */
export function nearestRatio(w, h) {
  const r = w / h;
  const opts = ['9:16', '3:4', '1:1', '4:3', '16:9', '21:9'];
  return opts.reduce((best, o) => {
    const [a, b] = o.split(':').map(Number);
    return Math.abs(a / b - r) < Math.abs(best.v - r) ? { o, v: a / b } : best;
  }, { o: '9:16', v: 9 / 16 }).o;
}

/** 截出一个镜头的片段（重新编码，保证切点准确），长边压到 720 以内 */
export async function extractClip(src, start, end, out) {
  await ensureDir(path.dirname(out));
  await ff([
    '-ss', String(start), '-i', src, '-t', String(Math.max(0.1, end - start)),
    '-vf', "scale='if(gt(iw,ih),min(iw,1280),-2)':'if(gt(iw,ih),-2,min(ih,1280))'",
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', out,
  ]);
  return out;
}

export async function extractFrame(src, t, out, width = 480) {
  await ensureDir(path.dirname(out));
  await ff(['-ss', String(Math.max(0, t)), '-i', src, '-frames:v', '1', '-vf', `scale=${width}:-2`, '-q:v', '3', out]);
  return out;
}

/** 三帧横向拼成一张，给看图模型用（一次请求看懂一个镜头的起、中、尾） */
export async function makeStrip(frames, out) {
  await ensureDir(path.dirname(out));
  const inputs = frames.flatMap((f) => ['-i', f]);
  const labels = frames.map((_, i) => `[${i}:v]`).join('');
  await ff([...inputs, '-filter_complex', `${labels}hstack=inputs=${frames.length}`, '-q:v', '3', out]);
  return out;
}

export async function extractAudio(src, out) {
  await ensureDir(path.dirname(out));
  await ff(['-i', src, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '64k', out]);
  return out;
}

async function textFile(dir, text) {
  const f = path.join(dir, `.txt-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.txt`);
  await fsp.writeFile(f, text, 'utf8');
  return f;
}

function drawText(txtFile, { size = 36, y = 'h*0.08', box = true } = {}) {
  if (!FONT) return null;
  return [
    `drawtext=fontfile='${fpath(FONT)}'`,
    `textfile='${fpath(txtFile)}'`,
    `fontsize=${size}`,
    'fontcolor=white',
    'x=(w-text_w)/2',
    `y=${y}`,
    box ? 'box=1:boxcolor=black@0.55:boxborderw=14' : '',
    'line_spacing=8',
  ]
    .filter(Boolean)
    .join(':');
}

/** 文字折行（drawtext 不会自动换行） */
function wrap(text, perLine = 14, maxLines = 4) {
  const chars = [...String(text).replace(/\s+/g, ' ').trim()];
  const lines = [];
  for (let i = 0; i < chars.length && lines.length < maxLines; i += perLine) lines.push(chars.slice(i, i + perLine).join(''));
  if (chars.length > perLine * maxLines) lines[lines.length - 1] = lines[lines.length - 1].slice(0, -1) + '…';
  return lines.join('\n');
}

const PALETTE = ['0x3B5B7A', '0x6A4C7D', '0x2F6B5E', '0x7A5A3B', '0x4A5568', '0x7D3C4E'];

/** 模拟出图：纯色底加文字 */
export async function placeholderImage({ out, text, w = 720, h = 1280, seed = 0 }) {
  await ensureDir(path.dirname(out));
  const tf = await textFile(path.dirname(out), wrap(text, Math.max(8, Math.floor(w / 52))));
  const dt = drawText(tf, { size: Math.round(w / 18), y: '(h-text_h)/2' });
  try {
    await ff([
      '-f', 'lavfi', '-i', `color=c=${PALETTE[seed % PALETTE.length]}:s=${w}x${h}:d=1`,
      '-frames:v', '1', ...(dt ? ['-vf', dt] : []), out,
    ]);
  } finally {
    fsp.rm(tf, { force: true });
  }
  return out;
}

/**
 * 模拟出视频：有参考视频就改色加字（看得出“照着原片拍”），
 * 有参考图就做缓慢推镜，都没有就纯色加字。
 */
export async function mockVideo({ out, duration = 4, w = 720, h = 1280, refVideo, refImage, text, seed = 0 }) {
  await ensureDir(path.dirname(out));
  const tf = await textFile(path.dirname(out), wrap(`模拟出片\n${text || ''}`, Math.max(8, Math.floor(w / 46)), 5));
  const fit = `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},setsar=1`;
  const dt = drawText(tf, { size: Math.round(w / 22) });
  const dur = String(duration);
  let args;
  if (refVideo) {
    args = ['-stream_loop', '-1', '-i', refVideo, '-t', dur, '-vf', [fit, `hue=h=${60 + (seed % 5) * 40}:s=1.15`, dt].filter(Boolean).join(','), '-an'];
  } else if (refImage) {
    const frames = Math.round(duration * 30);
    args = [
      '-loop', '1', '-i', refImage, '-t', dur,
      '-vf', [fit, `zoompan=z='min(zoom+0.0012,1.25)':d=1:s=${w}x${h}:fps=30`, dt].filter(Boolean).join(','),
      '-frames:v', String(frames), '-an',
    ];
  } else {
    args = ['-f', 'lavfi', '-i', `color=c=${PALETTE[seed % PALETTE.length]}:s=${w}x${h}:d=${dur}:r=30`, ...(dt ? ['-vf', dt] : []), '-an'];
  }
  try {
    await ff([...args, '-r', '30', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', out]);
  } finally {
    fsp.rm(tf, { force: true });
  }
  return out;
}

/**
 * 合成成片：每段裁到目标时长、统一尺寸和帧率，没声音的段补静音，
 * 再按顺序拼接；有字幕文件时烧进画面。
 */
/**
 * 拼成片。audio = { file, start }：整条改用这个文件的声音（复刻时用原片的声音），从 start 秒开始，和画面一样长。
 */
export async function compose({ items, out, w, h, srt, audio = null, fontName = 'Microsoft YaHei' }) {
  await ensureDir(path.dirname(out));
  const inputs = [];
  const parts = [];
  const infos = [];
  for (const it of items) infos.push(await probe(it.file));
  const durs = items.map((it, i) => Math.max(0.2, Math.min(it.duration || infos[i].duration, infos[i].duration || it.duration)));
  const total = durs.reduce((a, b) => a + b, 0);
  const useSegAudio = !!(audio && Array.isArray(audio.segments) && audio.segments.length === items.length);
  items.forEach((it, i) => {
    const d = durs[i];
    inputs.push('-i', it.file);
    parts.push(
      `[${i}:v]trim=0:${d.toFixed(3)},setpts=PTS-STARTPTS,scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,fps=30,format=yuv420p[v${i}]`,
    );
    if (audio) {
      // 原片声音在后面统一处理（按分段映射或整轨）
    } else if (infos[i].hasAudio) {
      parts.push(`[${i}:a]aresample=44100,aformat=channel_layouts=stereo,apad,atrim=0:${d.toFixed(3)},asetpts=PTS-STARTPTS[a${i}]`);
    } else {
      parts.push(`aevalsrc=0:c=stereo:s=44100:d=${d.toFixed(3)}[a${i}]`);
    }
  });
  if (useSegAudio) {
    const audioIdx = items.length;
    inputs.push('-i', audio.file);
    if (items.length === 1) {
      parts.push(`[${audioIdx}:a]acopy[asrc0]`);
    } else {
      parts.push(`[${audioIdx}:a]asplit=${items.length}${items.map((_, i) => `[asrc${i}]`).join('')}`);
    }
    items.forEach((_, i) => {
      const d = durs[i];
      const s0 = Math.max(0, Number(audio.segments[i]?.start) || 0);
      parts.push(`[asrc${i}]atrim=${s0.toFixed(3)}:${(s0 + d).toFixed(3)},asetpts=PTS-STARTPTS,aresample=44100,aformat=channel_layouts=stereo,apad,atrim=0:${d.toFixed(3)}[a${i}]`);
    });
    const concatIn = items.map((_, i) => `[v${i}][a${i}]`).join('');
    parts.push(`${concatIn}concat=n=${items.length}:v=1:a=1[vc][ac]`);
  } else if (audio) {
    const s0 = Number(audio.start) || 0;
    inputs.push('-i', audio.file);
    parts.push(items.map((_, i) => `[v${i}]`).join('') + `concat=n=${items.length}:v=1:a=0[vc]`);
    parts.push(`[${items.length}:a]atrim=${s0.toFixed(3)}:${(s0 + total).toFixed(3)},asetpts=PTS-STARTPTS,aresample=44100,aformat=channel_layouts=stereo,apad,atrim=0:${total.toFixed(3)}[ac]`);
  } else {
    const concatIn = items.map((_, i) => `[v${i}][a${i}]`).join('');
    parts.push(`${concatIn}concat=n=${items.length}:v=1:a=1[vc][ac]`);
  }
  let vOut = '[vc]';
  if (srt) {
    // libass 按 288 行高换算：字号约为画面高度的 4%，离底边约 10%
    const style = `FontName=${fontName},FontSize=${w < h ? 11 : 13},PrimaryColour=&H00FFFFFF,OutlineColour=&H90000000,BorderStyle=1,Outline=1.2,Shadow=0,MarginV=${w < h ? 30 : 18}`;
    parts.push(`[vc]subtitles=filename='${fpath(srt)}':force_style='${style}'[vs]`);
    vOut = '[vs]';
  }
  await ff([
    ...inputs,
    '-filter_complex', parts.join(';'),
    '-map', vOut, '-map', '[ac]',
    '-c:v', 'libx264', '-preset', 'medium', '-crf', '20', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart',
    out,
  ], { timeoutMs: 30 * 60 * 1000 });
  return out;
}
