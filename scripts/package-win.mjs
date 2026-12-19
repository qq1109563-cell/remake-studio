// 打 Windows 安装包：解压就能用，不用另装 Node 和 ffmpeg。
// 用法：node scripts/package-win.mjs [--ffmpeg-dir <含 ffmpeg.exe 和 ffprobe.exe 的目录>] [--skip-build]
// 产物：release/remake-studio-win64-<版本>.zip，里面是 remake-studio/ 目录，双击 start.bat 启动。
// 自带的 Node 从 nodejs.org 下载官方 LTS 版并核对 SHA256；ffmpeg 用本机现有的（需含 libx264）。
import crypto from 'node:crypto';
import fs from 'node:fs';
import zlib from 'node:zlib';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REL = path.join(ROOT, 'release');
const CACHE = path.join(REL, '.cache');
const APP = path.join(REL, 'remake-studio');
const NODE_LINE = 'v24'; // 交付用 LTS
const args = process.argv.slice(2);
const opt = (k) => {
  const i = args.indexOf(k);
  return i >= 0 ? args[i + 1] : undefined;
};

function sh(cmd, a, o = {}) {
  const r = spawnSync(cmd, a, { stdio: 'inherit', ...o });
  if (r.status !== 0) throw new Error(`${cmd} ${a.join(' ')} 失败（${r.status ?? r.error?.message}）`);
}
// Windows 自带的 bsdtar 能解压和打 zip；Git 带的 GNU tar 会把 C: 当成远程主机
const TAR = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';

function step(msg) {
  console.log(`\n== ${msg}`);
}

function findFfmpegDir() {
  const given = opt('--ffmpeg-dir') || process.env.FFMPEG_DIR;
  if (given) return given;
  const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['ffmpeg'], { encoding: 'utf8' });
  const first = String(r.stdout || '').split(/\r?\n/).find((l) => l.trim().toLowerCase().endsWith('.exe'));
  if (!first) throw new Error('找不到 ffmpeg.exe，用 --ffmpeg-dir 指定');
  return path.dirname(first.trim());
}

async function fetchBuf(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`下载失败 ${url}：HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

/** 官方 Node LTS（win-x64 zip），核对 SHA256，解出 node.exe 和 LICENSE */
async function nodeRuntime() {
  const index = JSON.parse((await fetchBuf('https://nodejs.org/dist/index.json')).toString('utf8'));
  const rel = index.find((x) => x.lts && x.version.startsWith(`${NODE_LINE}.`) && x.files.includes('win-x64-zip'));
  if (!rel) throw new Error(`nodejs.org 上没找到 ${NODE_LINE} 的 LTS`);
  const name = `node-${rel.version}-win-x64`;
  const zip = path.join(CACHE, `${name}.zip`);
  fs.mkdirSync(CACHE, { recursive: true });
  const sums = (await fetchBuf(`https://nodejs.org/dist/${rel.version}/SHASUMS256.txt`)).toString('utf8');
  const want = sums.split('\n').find((l) => l.trim().endsWith(`${name}.zip`))?.split(/\s+/)[0];
  if (!want) throw new Error('SHASUMS256.txt 里没有这个文件');
  const ok = () => fs.existsSync(zip) && crypto.createHash('sha256').update(fs.readFileSync(zip)).digest('hex') === want;
  if (!ok()) {
    console.log(`下载 ${name}.zip …`);
    fs.writeFileSync(zip, await fetchBuf(`https://nodejs.org/dist/${rel.version}/${name}.zip`));
    if (!ok()) throw new Error('Node 安装包校验不通过');
  }
  const out = path.join(CACHE, name);
  if (!fs.existsSync(path.join(out, 'node.exe'))) sh(TAR, ['-xf', zip, '-C', CACHE]);
  return { version: rel.version, dir: out };
}

function copy(from, to) {
  fs.cpSync(from, to, { recursive: true });
}

/** 文本文件写成 Windows 换行（.bat 用 LF 换行时 cmd 偶尔会解析错） */
function crlf(file) {
  const t = fs.readFileSync(file, 'utf8').replace(/\r?\n/g, '\r\n');
  fs.writeFileSync(file, t);
}

/** 批处理转成 GBK：cmd 读 UTF-8 批处理时会把含中文的行切坏，中文 Windows 默认就是 GBK（936） */
function toGbk(file) {
  if (process.platform !== 'win32') return;
  const ps = `$t = [IO.File]::ReadAllText('${file}', [Text.Encoding]::UTF8); [IO.File]::WriteAllText('${file}', $t, [Text.Encoding]::GetEncoding(936))`;
  sh('powershell', ['-NoProfile', '-Command', ps]);
}

// Windows tar follows the active code page for entry names. Write the ZIP
// directory ourselves with the UTF-8 flag so Explorer/.NET retain Chinese names.
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) {
    c ^= b;
    for (let i = 0; i < 8; i++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}
function zipUtf8(sourceDir, outFile) {
  const files = [];
  const walk = (dir, rel = '') => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, ent.name);
      const name = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(abs, name);
      else if (ent.isFile()) files.push({ abs, name });
    }
  };
  walk(sourceDir, 'remake-studio');
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const f of files) {
    const raw = fs.readFileSync(f.abs);
    const deflated = zlib.deflateRawSync(raw, { level: 6 });
    const data = deflated.length < raw.length ? deflated : raw;
    const method = data === raw ? 0 : 8;
    const name = Buffer.from(f.name, 'utf8');
    const crc = crc32(raw);
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(method, 8); local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26); name.copy(local, 30); chunks.push(local, data);
    const cd = Buffer.alloc(46 + name.length);
    cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(0x800, 8);
    cd.writeUInt16LE(method, 10); cd.writeUInt32LE(crc, 16); cd.writeUInt32LE(data.length, 20); cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(name.length, 28); cd.writeUInt32LE(offset, 42); name.copy(cd, 46); central.push(cd); offset += local.length + data.length;
  }
  const cdBuf = Buffer.concat(central); const body = Buffer.concat([...chunks, cdBuf]);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(cdBuf.length, 12); end.writeUInt32LE(offset, 16);
  fs.writeFileSync(outFile, Buffer.concat([body, end]));
}

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

if (!args.includes('--skip-build')) {
  step('打包网页');
  // npm 在 Windows 上是 .cmd，要经过 shell；整条命令是固定的字符串
  const r = spawnSync('npm run build', { cwd: path.join(ROOT, 'web'), stdio: 'inherit', shell: true });
  if (r.status !== 0) throw new Error('网页打包失败');
}
if (!fs.existsSync(path.join(ROOT, 'web', 'dist', 'index.html'))) throw new Error('web/dist 不存在，先打包网页');

step('准备 Node 运行时');
const node = await nodeRuntime();
console.log(`Node ${node.version}`);

step('整理文件');
fs.rmSync(APP, { recursive: true, force: true });
fs.mkdirSync(APP, { recursive: true });
copy(path.join(ROOT, 'server'), path.join(APP, 'server'));
copy(path.join(ROOT, 'web', 'dist'), path.join(APP, 'web', 'dist'));
for (const f of ['package.json', 'start.bat', 'THIRD_PARTY_NOTICES.md']) copy(path.join(ROOT, f), path.join(APP, f));
const customerGuide = String.fromCodePoint(0x4f7f, 0x7528, 0x8bf4, 0x660e);
copy(path.join(ROOT, 'docs', `${customerGuide}.md`), path.join(APP, `${customerGuide}.txt`));
crlf(path.join(APP, 'start.bat'));
toGbk(path.join(APP, 'start.bat'));
crlf(path.join(APP, '使用说明.txt'));

fs.mkdirSync(path.join(APP, 'runtime'));
copy(path.join(node.dir, 'node.exe'), path.join(APP, 'runtime', 'node.exe'));
fs.mkdirSync(path.join(APP, 'licenses'));
copy(path.join(node.dir, 'LICENSE'), path.join(APP, 'licenses', 'node-LICENSE.txt'));

const ff = findFfmpegDir();
fs.mkdirSync(path.join(APP, 'bin'));
for (const exe of ['ffmpeg.exe', 'ffprobe.exe']) copy(path.join(ff, exe), path.join(APP, 'bin', exe));
const ffLicense = [path.join(ff, 'LICENSE.txt'), path.join(ff, '..', 'LICENSE.txt')].find((f) => fs.existsSync(f));
if (ffLicense) copy(ffLicense, path.join(APP, 'licenses', 'ffmpeg-LICENSE.txt'));
else console.warn('没找到 ffmpeg 的 LICENSE.txt，记得补上（ffmpeg 含 libx264 时是 GPL）');
const ffv = spawnSync(path.join(APP, 'bin', 'ffmpeg.exe'), ['-hide_banner', '-version'], { encoding: 'utf8' }).stdout.split('\n')[0].trim();
if (!/libx264|enable-gpl/.test(spawnSync(path.join(APP, 'bin', 'ffmpeg.exe'), ['-hide_banner', '-buildconf'], { encoding: 'utf8' }).stdout)) {
  throw new Error('这个 ffmpeg 不带 libx264，合成会失败，换一个 GPL 版');
}
fs.writeFileSync(
  path.join(APP, 'licenses', 'README.txt'),
  [
    '本软件自带的第三方程序：',
    `- Node.js ${node.version}（MIT 等，见 node-LICENSE.txt），来自 https://nodejs.org/`,
    `- FFmpeg（${ffv}），GPL 版，含 libx264，见 ffmpeg-LICENSE.txt。源代码可从 https://ffmpeg.org/ 和 https://github.com/BtbN/FFmpeg-Builds 获取。`,
    '- 界面组件 Liquid Glass UI（MIT），见 THIRD_PARTY_NOTICES.md。',
    '',
  ].join('\r\n'),
);

step('压缩');
const zip = path.join(REL, `remake-studio-win64-${pkg.version}.zip`);
fs.rmSync(zip, { force: true });
zipUtf8(APP, zip);
const mb = (n) => `${(n / 1024 / 1024).toFixed(0)}MB`;
console.log(`\n完成：${zip}（${mb(fs.statSync(zip).size)}）`);
