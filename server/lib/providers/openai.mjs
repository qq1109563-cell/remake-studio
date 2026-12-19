// OpenAI 兼容接口：对话、看图、出图、语音转文字。火山方舟的对话和出图也走这里。
import fsp from 'node:fs/promises';
import path from 'node:path';
import { download, ensureDir, fileToDataUrl, mimeOf, sleep } from '../util.mjs';

function base(cfg) {
  const u = String(cfg.baseUrl || '').replace(/\/+$/, '');
  if (!u) throw new Error('还没填接口地址');
  return u;
}

function headers(cfg, json = true) {
  if (!cfg.apiKey) throw new Error('还没填 API Key');
  return { Authorization: `Bearer ${cfg.apiKey}`, ...(json ? { 'Content-Type': 'application/json' } : {}) };
}

export async function httpError(res) {
  let msg = `HTTP ${res.status}`;
  try {
    const t = await res.text();
    try {
      const j = JSON.parse(t);
      msg += `：${j.error?.message || j.message || j.msg || t.slice(0, 300)}`;
    } catch {
      msg += `：${t.slice(0, 300)}`;
    }
  } catch {}
  if (res.status === 401 || res.status === 403) msg += '（Key 不对或没有这个模型的权限）';
  if (res.status === 404) msg += '（接口地址或模型 ID 不对）';
  if (res.status === 429) msg += '（请求太频繁或额度用完）';
  const e = new Error(msg);
  e.status = res.status;
  return e;
}

/**
 * messages 里的 content 可以带图片：{ type:'image', file:'本地路径' }，这里转成 image_url。
 */
async function toOpenAIMessages(messages) {
  const out = [];
  for (const m of messages) {
    if (typeof m.content === 'string') {
      out.push({ role: m.role, content: m.content });
      continue;
    }
    const parts = [];
    for (const c of m.content) {
      if (c.type === 'text') parts.push({ type: 'text', text: c.text });
      else if (c.type === 'image') parts.push({ type: 'image_url', image_url: { url: c.url || (await fileToDataUrl(c.file)) } });
    }
    out.push({ role: m.role, content: parts });
  }
  return out;
}

/**
 * 对话。不同厂商对参数的要求不一样（新模型不认 max_tokens、不让改 temperature、
 * 有的不支持 response_format），遇到这类 400 错误就按提示去掉或换掉参数再试。
 */
/** 过载重试的基础等待（毫秒），测试时可以调小 */
export let RETRY_WAIT = 4000;
export const setRetryWait = (ms) => (RETRY_WAIT = ms);

export async function chat(cfg, { model, messages, json = false, temperature = 0.4, maxTokens = 4096 }) {
  const body = { model, messages: await toOpenAIMessages(messages), temperature, max_tokens: maxTokens };
  if (json) body.response_format = { type: 'json_object' };
  let lastErr;
  let busy = 0;
  for (let attempt = 0; attempt < 4; attempt++) {
    let res;
    try {
      res = await fetch(`${base(cfg)}/chat/completions`, { method: 'POST', headers: headers(cfg), body: JSON.stringify(body) });
    } catch (e) {
      // 网络抖一下：等一会儿再试，最多 3 次
      if (busy++ < 3) {
        attempt--;
        await sleep(RETRY_WAIT * busy);
        continue;
      }
      throw e;
    }
    if (res.ok) {
      const j = await res.json();
      const text = j.choices?.[0]?.message?.content;
      if (typeof text !== 'string') throw new Error('模型没有返回文字');
      return { text, usage: j.usage };
    }
    lastErr = await httpError(res);
    // 中转站、厂商偶尔过载或限流（429/5xx）：等一会儿再试，最多 3 次，不算在参数调整的次数里
    if ((res.status === 429 || res.status >= 500) && busy++ < 3) {
      attempt--;
      await sleep(RETRY_WAIT * busy);
      continue;
    }
    if (res.status !== 400 && res.status !== 422) throw lastErr;
    const m = lastErr.message;
    if (/max_tokens/.test(m) && 'max_tokens' in body) {
      body.max_completion_tokens = body.max_tokens;
      delete body.max_tokens;
    } else if (/temperature/.test(m) && 'temperature' in body) delete body.temperature;
    else if (/response_format|json_object/.test(m) && 'response_format' in body) delete body.response_format;
    else if ('response_format' in body) delete body.response_format;
    else throw lastErr;
  }
  throw lastErr;
}

const isGptImage = (model) => /^(gpt-image|chatgpt-image|dall-e)/i.test(model);

/** GPT 出图只支持这几种尺寸；Seedream 这类支持 2K 以上 */
function sizeFor(model, ratio) {
  if (isGptImage(model)) {
    if (!ratio || ratio === '1:1') return '1024x1024';
    const [a, b] = ratio.split(':').map(Number);
    return a > b ? '1536x1024' : '1024x1536';
  }
  return { '9:16': '1440x2560', '16:9': '2560x1440', '1:1': '2048x2048', '3:4': '1728x2304', '4:3': '2304x1728', '21:9': '3024x1296' }[ratio] || '2048x2048';
}

async function saveImage(item, outDir, name) {
  await ensureDir(outDir);
  const out = path.join(outDir, `${name}-${Date.now()}.png`);
  if (item?.b64_json) await fsp.writeFile(out, Buffer.from(item.b64_json, 'base64'));
  else if (item?.url) await download(item.url, out);
  else throw new Error('出图接口没有返回图片');
  return out;
}

/**
 * 出图。GPT 出图：没有参考图走 /images/generations，有参考图走 /images/edits（上传文件）；
 * 其他（如 Seedream）：参考图以 data URL 放在 image 字段里。
 */
export async function image(cfg, { model, prompt, refs = [], ratio, outDir, name = 'img', billing }) {
  const send = async (url, options) => { await billing?.onSubmitting(); return fetch(url, options); };
  const size = sizeFor(model, ratio);
  let res;
  if (isGptImage(model) && refs.length) {
    const form = new FormData();
    form.append('model', model);
    form.append('prompt', prompt);
    form.append('size', size);
    form.append('n', '1');
    for (const r of refs) form.append('image[]', new Blob([await fsp.readFile(r)], { type: mimeOf(r) }), path.basename(r));
    res = await send(`${base(cfg)}/images/edits`, { method: 'POST', headers: headers(cfg, false), body: form });
  } else {
    const body = { model, prompt, n: 1, size };
    if (!isGptImage(model)) {
      body.response_format = 'url';
      if (refs.length) {
        const urls = [];
        for (const r of refs) urls.push(await fileToDataUrl(r));
        body.image = urls.length === 1 ? urls[0] : urls;
      }
    }
    res = await send(`${base(cfg)}/images/generations`, { method: 'POST', headers: headers(cfg), body: JSON.stringify(body) });
  }
  if (!res.ok) throw await httpError(res);
  const j = await res.json();
  if (j.data?.[0]?.url || j.data?.[0]?.b64_json) await billing?.onSpent();
  return [await saveImage(j.data?.[0], outDir, name)];
}

/** 语音转文字：/audio/transcriptions，要求返回带时间戳的分段 */
export async function asr(cfg, { model, file }) {
  const form = new FormData();
  form.append('model', model || 'whisper-1');
  form.append('response_format', 'verbose_json');
  form.append('timestamp_granularities[]', 'segment');
  form.append('file', new Blob([await fsp.readFile(file)]), path.basename(file));
  const res = await fetch(`${base(cfg)}/audio/transcriptions`, { method: 'POST', headers: headers(cfg, false), body: form });
  if (!res.ok) throw await httpError(res);
  const j = await res.json();
  if (Array.isArray(j.segments)) return j.segments.map((s) => ({ start: s.start, end: s.end, text: String(s.text || '').trim() }));
  return j.text ? [{ start: 0, end: 1e9, text: j.text }] : [];
}

export async function test(cfg, { model, kind }) {
  if (kind === 'image' || kind === 'asr') {
    // 出图会花钱，只检查地址和 Key 能不能用
    const res = await fetch(`${base(cfg)}/models`, { headers: headers(cfg) });
    if (!res.ok) throw await httpError(res);
    const j = await res.json().catch(() => ({}));
    const ids = (j.data || []).map((m) => m.id);
    if (ids.length && model && !ids.includes(model)) return `地址和 Key 可以用，但列表里没有“${model}”，检查模型 ID`;
    return '地址和 Key 可以用（出图没有实际测试，避免花钱）';
  }
  const r = await chat(cfg, { model, messages: [{ role: 'user', content: '只回复“好”这一个字' }], maxTokens: 20 });
  return `连接成功，模型回复：${r.text.trim().slice(0, 20)}`;
}

/** 读接口上的模型列表（设置页“读取模型”用） */
export async function listModels(cfg) {
  const res = await fetch(`${base(cfg)}/models`, { headers: headers(cfg) });
  if (!res.ok) throw await httpError(res);
  const j = await res.json();
  return (j.data || []).map((m) => ({ id: m.id, label: m.id }));
}
