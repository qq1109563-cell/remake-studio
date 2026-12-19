// 模型接入设置：客户在“模型设置”页自己填，不改代码。
import path from 'node:path';
import { DATA_DIR, newId, readJSON, writeJSON } from './util.mjs';
import { decrypt, encrypt, isMasked, mask } from './secrets.mjs';

const FILE = path.join(DATA_DIR, 'settings.json');

/** 每一步用哪个模型。界面上按这个顺序展示 */
export const SLOTS = [
  { key: 'vision', label: '看懂画面', hint: '拆解原片时看画面，写出拍法和动作。要能看图的模型。' },
  { key: 'chat', label: '写和改', hint: '总结为什么火、写剧本、按你换的人改描述。普通对话模型就行。' },
  { key: 'image', label: '出图', hint: '画人物照、场景图；有的视频模型要先画好第一帧。' },
  { key: 'video', label: '出视频', hint: '出最终的视频。能拿原片当参考的模型复刻得最像。' },
  { key: 'asr', label: '听台词', hint: '把原片里的台词转成文字。可以不接，台词自己填。' },
];

/** 可接入的厂商类型。fields 决定设置页要填什么；kinds 是这类厂商能承担的步骤 */
export const PROVIDER_TYPES = {
  mock: {
    label: '模拟模型（演示用）',
    desc: '不联网、不花钱，用占位图和占位视频把流程跑通。正式使用前换成真模型。',
    kinds: ['vision', 'chat', 'image', 'video', 'asr'],
    fields: [],
  },
  ark: {
    label: '火山方舟（豆包 / Seedream / Seedance）',
    desc: '一个 Key 同时能看图、写字、出图、出视频。模型 ID 在方舟控制台“模型推理”里查，也可以填 ep- 开头的接入点。',
    kinds: ['vision', 'chat', 'image', 'video'],
    fields: [
      { key: 'baseUrl', label: '接口地址', default: 'https://ark.cn-beijing.volces.com/api/v3' },
      { key: 'apiKey', label: 'API Key', secret: true },
      {
        key: 'publicBaseUrl',
        label: '素材公网地址（可选）',
        hint: 'Seedance 用视频做参考时，参考视频要能从公网访问。本机部署一般留空，复刻时会改用截图参考。',
      },
    ],
  },
  openai: {
    label: 'OpenAI 兼容接口',
    desc: 'DeepSeek、Kimi、智谱、硅基流动、OpenRouter 和各类中转站基本都兼容这个格式。点下面的常用厂商会自动填好地址和模型。',
    kinds: ['vision', 'chat', 'image', 'asr'],
    fields: [
      { key: 'baseUrl', label: '接口地址', placeholder: '例如 https://api.deepseek.com/v1' },
      { key: 'apiKey', label: 'API Key', secret: true },
    ],
    // 常用厂商：选一下填好接口地址和模型（模型 ID 会换代，可以点“从接口读取”更新）
    presets: [
      { name: 'DeepSeek', config: { baseUrl: 'https://api.deepseek.com/v1' }, models: [{ id: 'deepseek-chat', label: 'DeepSeek 对话', kinds: ['chat'] }] },
      { name: 'Kimi（月之暗面）', config: { baseUrl: 'https://api.moonshot.cn/v1' }, models: [{ id: 'kimi-latest', label: 'Kimi', kinds: ['chat', 'vision'] }] },
      { name: '智谱 GLM', config: { baseUrl: 'https://open.bigmodel.cn/api/paas/v4' }, models: [{ id: 'glm-4.6', label: 'GLM 对话', kinds: ['chat'] }, { id: 'glm-4.5v', label: 'GLM 看图', kinds: ['vision'] }] },
      { name: '硅基流动', config: { baseUrl: 'https://api.siliconflow.cn/v1' }, models: [{ id: 'Qwen/Qwen3-VL-32B-Instruct', label: 'Qwen3 VL', kinds: ['vision', 'chat'] }] },
      { name: 'OpenRouter', config: { baseUrl: 'https://openrouter.ai/api/v1' }, models: [{ id: '', label: '', kinds: ['chat', 'vision'] }] },
    ],
  },
  kling: {
    label: '可灵（开放平台）',
    desc: '用可灵开放平台的 Access Key 和 Secret Key，按量付费，和可灵 App 的会员不是一套账。Key 在 klingai.com 开发者中心申请；模型 ID 以开放平台文档为准。',
    kinds: ['image', 'video'],
    fields: [
      { key: 'baseUrl', label: '接口地址', default: 'https://api-beijing.klingai.com' },
      { key: 'accessKey', label: 'Access Key' },
      { key: 'secretKey', label: 'Secret Key', secret: true },
      { key: 'mode', label: '生成模式', default: 'std', options: [{ value: 'std', label: '标准（便宜）' }, { value: 'pro', label: '高品质（贵）' }] },
    ],
    starter: [
      { id: 'kling-v2-5-turbo', label: '可灵 2.5 Turbo', kinds: ['video'], priceUnit: 'second', caps: { minDuration: 5, maxDuration: 10, maxImageRefs: 1, maxVideoRefs: 0, firstFrame: true, refMode: 'firstFrame' } },
      { id: 'kling-v2-1', label: '可灵 2.1', kinds: ['video'], priceUnit: 'second', caps: { minDuration: 5, maxDuration: 10, maxImageRefs: 1, maxVideoRefs: 0, firstFrame: true, refMode: 'firstFrame' } },
      { id: 'kling-v2', label: '可灵图片 2.0', kinds: ['image'], priceUnit: 'image' },
    ],
  },
  dashscope: {
    label: '阿里云百炼（通义 / 万相）',
    desc: '一个百炼 API Key 同时能看图、写字（通义千问）、出图（通义万相 / Qwen-Image）、出视频（万相图生视频）。Key 在百炼控制台申请。',
    kinds: ['vision', 'chat', 'image', 'video'],
    fields: [
      { key: 'baseUrl', label: '接口地址', default: 'https://dashscope.aliyuncs.com', hint: '新加坡地域填 https://dashscope-intl.aliyuncs.com。' },
      { key: 'apiKey', label: 'API Key', secret: true },
    ],
    starter: [
      { id: 'qwen3-vl-plus', label: '通义千问看图', kinds: ['vision', 'chat'] },
      { id: 'qwen-plus', label: '通义千问', kinds: ['chat'] },
      // 单价按阿里云百炼官方定价页（2026-12，北京地域）：万相 2.6 按 720P 有声 0.6 元/秒，2.2 极速按 720P 0.2 元/秒
      { id: 'qwen-image-2.0', label: 'Qwen-Image 2.0', kinds: ['image'], priceUnit: 'image', price: 0.2 },
      { id: 'wan2.6-i2v', label: '万相 2.6 图生视频', kinds: ['video'], priceUnit: 'second', price: 0.6, caps: { minDuration: 2, maxDuration: 15, maxImageRefs: 1, maxVideoRefs: 0, firstFrame: true, refMode: 'firstFrame' } },
      { id: 'wan2.2-i2v-flash', label: '万相 2.2 图生视频（快、便宜，固定 5 秒）', kinds: ['video'], priceUnit: 'second', price: 0.2, caps: { minDuration: 5, maxDuration: 5, maxImageRefs: 1, maxVideoRefs: 0, firstFrame: true, refMode: 'firstFrame' } },
    ],
  },
  minimax: {
    label: 'MiniMax（海螺）',
    desc: '一个 MiniMax API Key 同时能看图、写字、出图、出视频。H3 视频模型能直接拿原片当参考视频，复刻最像，不用公网地址。Key 在 MiniMax 开放平台申请。',
    kinds: ['vision', 'chat', 'image', 'video'],
    fields: [
      { key: 'baseUrl', label: '接口地址', default: 'https://api.minimax.cn' },
      { key: 'apiKey', label: 'API Key', secret: true },
      { key: 'audio', label: '视频带声音', default: '1', options: [{ value: '1', label: '带声音（按台词配音、配音效）' }, { value: '0', label: '无声' }], hint: '只对 H3 视频模型有效。' },
    ],
    starter: [
      { id: 'MiniMax-M4', label: 'MiniMax M4', kinds: ['vision', 'chat'] },
      // 单价按 MiniMax 官方定价页（2026-12，768P）：H3 输出和输入的参考视频都按秒收费；出图按 2K、1 张参考图约 0.17 元，取 0.2
      { id: 'MiniMax-H3-Image', label: 'MiniMax H3 出图', kinds: ['image'], priceUnit: 'image', price: 0.2 },
      { id: 'MiniMax-H3', label: 'MiniMax H3 视频', kinds: ['video'], priceUnit: 'second', price: 0.5, refPrice: 0.5, caps: { minDuration: 4, maxDuration: 15, maxImageRefs: 9, maxVideoRefs: 3, firstFrame: true, refMode: 'refs' } },
      { id: 'MiniMax-H3-Highspeed', label: 'MiniMax H3 极速版视频（快、便宜一点）', kinds: ['video'], priceUnit: 'second', price: 0.4, refPrice: 0.4, caps: { minDuration: 4, maxDuration: 15, maxImageRefs: 9, maxVideoRefs: 3, firstFrame: true, refMode: 'refs' } },
      { id: 'MiniMax-H3-Lite', label: 'MiniMax H3 Lite 视频（便宜）', kinds: ['video'], priceUnit: 'second', price: 0.26, refPrice: 0.26, caps: { minDuration: 4, maxDuration: 15, maxImageRefs: 9, maxVideoRefs: 3, firstFrame: true, refMode: 'refs' } },
      { id: 'MiniMax-Hailuo-2.3', label: '海螺 2.3（只认首帧）', kinds: ['video'], priceUnit: 'second', price: 0.4, caps: { minDuration: 6, maxDuration: 10, maxImageRefs: 1, maxVideoRefs: 0, firstFrame: true, refMode: 'firstFrame' } },
    ],
  },
  jimeng: {
    label: '即梦（本机登录）',
    desc: '调用本机装好的即梦 CLI，用即梦账号的积分出图出视频。只能在装了 CLI、登录了即梦的这台电脑上用。',
    kinds: ['image', 'video', 'asr'],
    fields: [
      { key: 'cliPath', label: 'CLI 程序', default: 'jimeng-novel' },
      { key: 'teamId', label: '空间', default: '0', hint: '0 是个人空间；团队空间填团队 ID。' },
      {
        key: 'configDir',
        label: '单独的登录目录（实验）',
        hint: '填一个文件夹，面板的即梦登录就和这台电脑原有的登录分开保存。留空则共用电脑上已有的登录。',
      },
    ],
  },
  'custom-video': {
    label: '自定义视频接口',
    desc: '给不在列表里的视频厂商或中转站用：填提交地址、查询地址和返回字段的位置。',
    kinds: ['video'],
    fields: [
      { key: 'apiKey', label: 'API Key', secret: true, hint: '在下面的模板里用 {{apiKey}} 引用。' },
      { key: 'submitUrl', label: '提交地址', placeholder: 'https://example.com/v1/video/generations' },
      {
        key: 'submitHeaders',
        label: '提交请求头（JSON）',
        multiline: true,
        default: '{"Authorization":"Bearer {{apiKey}}","Content-Type":"application/json"}',
      },
      {
        key: 'submitBody',
        label: '提交请求体（JSON）',
        multiline: true,
        default:
          '{"model":"{{model}}","prompt":"{{prompt}}","duration":{{duration}},"aspect_ratio":"{{ratio}}","image_url":"{{image1}}"}',
        hint: '可用：{{model}} {{prompt}} {{duration}} {{ratio}} {{resolution}} {{image1}} {{image2}} {{video1}}（图片和视频是 data URL 或公网地址）',
      },
      { key: 'taskIdPath', label: '任务 ID 字段', default: 'id' },
      { key: 'pollUrl', label: '查询地址', placeholder: 'https://example.com/v1/video/generations/{{taskId}}' },
      { key: 'statusPath', label: '状态字段', default: 'status' },
      { key: 'successValues', label: '成功状态值', default: 'succeeded,success,completed' },
      { key: 'failValues', label: '失败状态值', default: 'failed,error,cancelled' },
      { key: 'videoUrlPath', label: '视频地址字段', default: 'video_url' },
      { key: 'errorPath', label: '错误信息字段', default: 'error.message' },
    ],
  },
  'custom-image': {
    label: '自定义出图接口',
    desc: '给不兼容 OpenAI 格式的出图厂商用，比如通义万相原生接口。同步接口只填提交地址和图片字段；异步接口再填任务 ID、查询地址和状态字段。',
    kinds: ['image'],
    fields: [
      { key: 'apiKey', label: 'API Key', secret: true, hint: '在下面的模板里用 {{apiKey}} 引用。' },
      { key: 'submitUrl', label: '提交地址', placeholder: 'https://example.com/v1/images/generations' },
      { key: 'submitHeaders', label: '提交请求头（JSON）', multiline: true, default: '{"Authorization":"Bearer {{apiKey}}","Content-Type":"application/json"}' },
      {
        key: 'submitBody',
        label: '提交请求体（JSON）',
        multiline: true,
        default: '{"model":"{{model}}","prompt":"{{prompt}}","size":"{{size}}"}',
        hint: '可用：{{model}} {{prompt}} {{size}}（如 1080x1920） {{width}} {{height}} {{ratio}} {{image1}} {{image2}}（参考图，data URL）',
      },
      { key: 'imageUrlPath', label: '图片地址字段', default: 'data[0].url' },
      { key: 'imageB64Path', label: '图片 base64 字段（可选）', default: 'data[0].b64_json' },
      { key: 'taskIdPath', label: '任务 ID 字段（异步接口才填）', default: '' },
      { key: 'pollUrl', label: '查询地址（异步接口才填）', placeholder: 'https://example.com/v1/tasks/{{taskId}}' },
      { key: 'statusPath', label: '状态字段', default: 'status' },
      { key: 'successValues', label: '成功状态值', default: 'succeeded,success,completed' },
      { key: 'failValues', label: '失败状态值', default: 'failed,error,cancelled' },
      { key: 'errorPath', label: '错误信息字段', default: 'error.message' },
    ],
  },
};

// 自部署 MiniMax H3（deploy/h3-worker）：按官方 V2 接口收发，不花钱，要一台大显存的卡；接口地址是那台服务的地址
const H3_SELF_CAPS = { minDuration: 4, maxDuration: 15, maxImageRefs: 9, maxVideoRefs: 3, firstFrame: false, refMode: 'refs' };
PROVIDER_TYPES.minimax.presets = [
  {
    name: '自部署 MiniMax H3',
    config: { baseUrl: 'http://127.0.0.1:5192' },
    models: [
      { id: 'MiniMax-H3-Turbo', label: 'MiniMax H3 快速版（自部署）', kinds: ['video'], priceUnit: 'second', price: 0, caps: H3_SELF_CAPS },
      { id: 'MiniMax-H3', label: 'MiniMax H3 完整版（自部署，人物更像，慢 3 倍）', kinds: ['video'], priceUnit: 'second', price: 0, caps: H3_SELF_CAPS },
    ],
  },
];

PROVIDER_TYPES['custom-video'].presets = [
  {
    name: '智谱 CogVideoX',
    config: {
      submitUrl: 'https://open.bigmodel.cn/api/paas/v4/videos/generations',
      submitHeaders: '{"Authorization":"Bearer {{apiKey}}","Content-Type":"application/json"}',
      submitBody: '{"model":"{{model}}","prompt":"{{prompt}}","image_url":"{{image1}}","duration":{{duration}},"quality":"speed"}',
      taskIdPath: 'id',
      pollUrl: 'https://open.bigmodel.cn/api/paas/v4/async-result/{{taskId}}',
      statusPath: 'task_status',
      successValues: 'SUCCESS',
      failValues: 'FAIL',
      videoUrlPath: 'video_result[0].url',
      errorPath: 'error.message',
    },
    models: [{ id: 'cogvideox-3', label: 'CogVideoX-3', kinds: ['video'], priceUnit: 'second', caps: { minDuration: 5, maxDuration: 10, maxImageRefs: 1, maxVideoRefs: 0, firstFrame: true, refMode: 'firstFrame' } }],
  },
];

export const PRICE_UNITS = { second: '每秒', image: '每张', call: '每次', minute: '每分钟' };

const DEFAULT = {
  version: 1,
  providers: [
    {
      id: 'mock',
      type: 'mock',
      name: '模拟模型',
      config: {},
      models: [
        { id: 'mock-vision', label: '模拟看图', kinds: ['vision', 'chat'], price: 0, priceUnit: 'call' },
        { id: 'mock-image', label: '模拟出图', kinds: ['image'], price: 0, priceUnit: 'image' },
        {
          id: 'mock-video',
          label: '模拟出视频',
          kinds: ['video'],
          price: 0,
          priceUnit: 'second',
          caps: { minDuration: 2, maxDuration: 15, maxImageRefs: 9, maxVideoRefs: 3, firstFrame: true },
        },
        { id: 'mock-asr', label: '模拟听台词', kinds: ['asr'], price: 0, priceUnit: 'minute' },
      ],
    },
  ],
  slots: {
    vision: { provider: 'mock', model: 'mock-vision' },
    chat: { provider: 'mock', model: 'mock-vision' },
    image: { provider: 'mock', model: 'mock-image' },
    video: { provider: 'mock', model: 'mock-video' },
    asr: { provider: '', model: '' },
  },
  budget: { dailyLimit: 0, unit: '元' },
  defaults: { ratio: '9:16', resolution: '720p', useOriginalMotion: true, sceneThreshold: 0.3 },
  concurrency: { video: 2, vision: 3 },
};

let cache;

export async function loadSettings() {
  if (cache) return cache;
  const s = await readJSON(FILE, DEFAULT);
  // 合并新版本加的默认项
  s.slots = { ...DEFAULT.slots, ...s.slots };
  s.budget = { ...DEFAULT.budget, ...s.budget };
  s.defaults = { ...DEFAULT.defaults, ...s.defaults };
  s.concurrency = { ...DEFAULT.concurrency, ...s.concurrency };
  if (!s.providers.some((p) => p.id === 'mock')) s.providers.unshift(structuredClone(DEFAULT.providers[0]));
  cache = s;
  return s;
}

async function save(s) {
  cache = s;
  await writeJSON(FILE, s);
}

function secretKeys(type) {
  return (PROVIDER_TYPES[type]?.fields || []).filter((f) => f.secret).map((f) => f.key);
}

/** 给界面看的版本：key 打码 */
export async function publicSettings() {
  const s = structuredClone(await loadSettings());
  for (const p of s.providers) {
    for (const k of secretKeys(p.type)) if (p.config?.[k]) p.config[k] = mask(p.config[k]);
  }
  return { ...s, slotDefs: SLOTS, providerTypes: PROVIDER_TYPES, priceUnits: PRICE_UNITS, quick: QUICK, mockSlots: mockSlots(s) };
}

/** 取一个厂商（key 已解密），只给服务端内部用 */
export async function getProvider(id) {
  const s = await loadSettings();
  const p = s.providers.find((x) => x.id === id);
  if (!p) return null;
  const out = structuredClone(p);
  for (const k of secretKeys(p.type)) if (out.config?.[k]) out.config[k] = decrypt(out.config[k]);
  return out;
}

export async function upsertProvider(input) {
  const s = await loadSettings();
  if (!PROVIDER_TYPES[input.type]) throw new Error('不认识的厂商类型');
  if (input.type === 'mock' && input.id !== 'mock') throw new Error('模拟模型只能有一个');
  let p = s.providers.find((x) => x.id === input.id);
  if (!p) {
    p = { id: newId('p_'), type: input.type, name: '', config: {}, models: [] };
    s.providers.push(p);
  }
  p.name = String(input.name || PROVIDER_TYPES[input.type].label).slice(0, 60);
  const secrets = secretKeys(p.type);
  const cfg = {};
  for (const f of PROVIDER_TYPES[p.type].fields) {
    let v = input.config?.[f.key];
    if (v === undefined) v = p.config[f.key];
    if (secrets.includes(f.key)) {
      if (isMasked(v)) v = p.config[f.key]; // 界面没改，保留原值
      else v = v ? encrypt(String(v).trim()) : '';
    } else if (typeof v === 'string') v = v.trim();
    cfg[f.key] = v ?? '';
  }
  p.config = cfg;
  if (Array.isArray(input.models)) {
    p.models = input.models
      .filter((m) => m && String(m.id || '').trim())
      .map((m) => ({
        id: String(m.id).trim(),
        label: String(m.label || m.id).trim(),
        kinds: (m.kinds || []).filter((k) => PROVIDER_TYPES[p.type].kinds.includes(k)),
        price: Number(m.price) || 0,
        refPrice: Number(m.refPrice) || 0,
        priceUnit: PRICE_UNITS[m.priceUnit] ? m.priceUnit : 'call',
        caps: m.caps && typeof m.caps === 'object' ? normalizeCaps(m.caps) : undefined,
      }));
  }
  await save(s);
  return p.id;
}

function normalizeCaps(c) {
  const n = (v, d) => (Number.isFinite(Number(v)) && v !== '' && v !== null ? Number(v) : d);
  return {
    minDuration: n(c.minDuration, 4),
    maxDuration: n(c.maxDuration, 10),
    maxImageRefs: n(c.maxImageRefs, 4),
    maxVideoRefs: n(c.maxVideoRefs, 0),
    firstFrame: !!c.firstFrame,
    // refs：把定妆照、场景图当参考图直接交给视频模型；firstFrame：先用出图模型画好首帧，再让视频模型动起来（图生视频模型用）
    refMode: c.refMode === 'firstFrame' ? 'firstFrame' : 'refs',
  };
}

export async function deleteProvider(id) {
  if (id === 'mock') throw new Error('模拟模型不能删除');
  const s = await loadSettings();
  s.providers = s.providers.filter((p) => p.id !== id);
  for (const k of Object.keys(s.slots)) if (s.slots[k].provider === id) s.slots[k] = { provider: '', model: '' };
  await save(s);
}

export async function updateGeneral(input) {
  const s = await loadSettings();
  if (input.slots) {
    for (const { key } of SLOTS) {
      const v = input.slots[key];
      if (!v) continue;
      s.slots[key] = { provider: String(v.provider || ''), model: String(v.model || '') };
    }
  }
  if (input.budget) s.budget = { ...s.budget, dailyLimit: Math.max(0, Number(input.budget.dailyLimit) || 0), unit: String(input.budget.unit || s.budget.unit).slice(0, 8) };
  if (input.defaults) s.defaults = { ...s.defaults, ...pick(input.defaults, ['ratio', 'resolution', 'useOriginalMotion', 'sceneThreshold']) };
  if (input.concurrency) s.concurrency = { ...s.concurrency, ...pick(input.concurrency, ['video', 'vision']) };
  await save(s);
}

function pick(o, keys) {
  const r = {};
  for (const k of keys) if (o[k] !== undefined) r[k] = o[k];
  return r;
}

/** 解析某一步当前用的厂商和模型 */
/** 快速接入支持的厂商：一个 Key 就能配好；help 是去哪申请 Key */
export const QUICK = {
  minimax: { help: '在 MiniMax 开放平台（platform.minimaxi.com）→ 账户管理 → 接口密钥 里创建。', url: 'https://platform.minimaxi.com' },
  dashscope: { help: '在阿里云百炼控制台（bailian.console.aliyun.com）→ API Key 里创建。', url: 'https://bailian.console.aliyun.com' },
  kling: { help: '在可灵开放平台（klingai.com 开发者中心）→ API Key 管理 里创建，要同时复制 Access Key 和 Secret Key。', url: 'https://app.klingai.com/cn/dev' },
};

/**
 * 快速接入：建好厂商（带现成模型），把勾选的步骤都切到它上面。
 * use 是要交给它的步骤（vision/chat/image/video），不传就是它能做的全部。返回 { id, assigned }
 */
export async function quickConnect({ type, config = {}, use }) {
  if (!QUICK[type]) throw new Error('这个厂商不能快速接入，请用“接入新模型”');
  const def = PROVIDER_TYPES[type];
  for (const f of def.fields) if (/key/i.test(f.key) && !String(config[f.key] || '').trim()) throw new Error(`还没填 ${f.label}`);
  const cfg = {};
  for (const f of def.fields) cfg[f.key] = config[f.key] ?? f.default ?? '';
  const s0 = await loadSettings();
  const old = s0.providers.find((p) => p.type === type);
  const id = await upsertProvider({ id: old?.id, type, name: def.label.replace(/（.*）$/, ''), config: cfg, models: old?.models?.length ? old.models : def.starter });
  const s = await loadSettings();
  const p = s.providers.find((x) => x.id === id);
  const want = (use?.length ? use : ['vision', 'chat', 'image', 'video']).filter((k) => def.kinds.includes(k));
  const prev = structuredClone(s.slots);
  const assigned = [];
  for (const k of want) {
    const m = p.models.find((x) => x.kinds.includes(k));
    if (!m) continue;
    s.slots[k] = { provider: id, model: m.id };
    assigned.push({ slot: k, model: m.label || m.id });
  }
  await save(s);
  return { id, assigned, prev };
}

/** 把出错的步骤换回原来的模型（快速接入测试没通过时用） */
export async function restoreSlots(prev, keys) {
  if (!keys.length) return;
  const s = await loadSettings();
  for (const k of keys) s.slots[k] = prev[k] || { provider: '', model: '' };
  await save(s);
}

/** 把接口报错翻成新手看得懂的话 */
export function friendlyError(msg) {
  const m = String(msg || '');
  if (/HTTP 40[13]\b|invalid.*(api.?key|token)|incorrect api key|unauthori[sz]ed|authorized_error/i.test(m)) return 'Key 不对，或者这个 Key 没有权限。检查一下有没有复制全。';
  if (/HTTP 402|insufficient|余额|balance|quota|arrears/i.test(m)) return '账户余额不足，或者额度用完了，充值后再试。';
  if (/HTTP 404|model.*not.*(found|exist)|没有.*模型|does not exist/i.test(m)) return '账户里没有这个模型，去厂商控制台开通一下。';
  if (/HTTP 429|rate.?limit/i.test(m)) return '请求太频繁，等一会儿再试。';
  if (/fetch failed|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|network|getaddrinfo/i.test(m)) return '连不上厂商的服务器，检查一下网络。';
  return m.length > 120 ? `${m.slice(0, 120)}…` : m;
}

/** 哪些步骤还在用模拟模型（界面上提示“演示模式”） */
export function mockSlots(s) {
  return ['vision', 'chat', 'image', 'video'].filter((k) => s.slots[k]?.provider === 'mock');
}

export async function resolveSlot(slot) {
  const s = await loadSettings();
  const ref = s.slots[slot];
  if (!ref?.provider) return null;
  const provider = await getProvider(ref.provider);
  if (!provider) return null;
  const model = provider.models.find((m) => m.id === ref.model) || { id: ref.model, label: ref.model, kinds: [slot], price: 0, priceUnit: 'call' };
  return { provider, model };
}
