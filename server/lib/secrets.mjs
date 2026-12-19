// API Key 加密保存：AES-256-GCM，密钥是本机随机生成的文件（data/.secret.key）。
// 作用是让 settings.json 里不出现明文 key；拿到整个 data 目录的人仍可解密。
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './util.mjs';

const KEY_FILE = path.join(DATA_DIR, '.secret.key');
let key;

function getKey() {
  if (key) return key;
  if (fs.existsSync(KEY_FILE)) {
    key = Buffer.from(fs.readFileSync(KEY_FILE, 'utf8').trim(), 'base64');
  } else {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    key = randomBytes(32);
    fs.writeFileSync(KEY_FILE, key.toString('base64'), { mode: 0o600 });
  }
  return key;
}

const PREFIX = 'enc:v1:';

export function encrypt(plain) {
  if (!plain) return '';
  if (String(plain).startsWith(PREFIX)) return plain;
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', getKey(), iv);
  const ct = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return PREFIX + Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
}

export function decrypt(enc) {
  if (!enc) return '';
  if (!String(enc).startsWith(PREFIX)) return enc;
  const buf = Buffer.from(enc.slice(PREFIX.length), 'base64');
  const d = createDecipheriv('aes-256-gcm', getKey(), buf.subarray(0, 12));
  d.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8');
}

/** 界面上只显示后 4 位 */
export function mask(enc) {
  if (!enc) return '';
  const plain = decrypt(enc);
  return plain.length <= 4 ? '••••' : `••••${plain.slice(-4)}`;
}

export const isMasked = (v) => typeof v === 'string' && v.startsWith('••••');
