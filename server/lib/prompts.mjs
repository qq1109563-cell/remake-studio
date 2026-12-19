// 给对话/看图模型的提示词，以及拼出视频提示词的模板。

export const SHOT_ANALYSIS_SYSTEM = `你是短视频拉片师。用户给你一个镜头的三张截图（从左到右：开头、中间、结尾）和这段时间里的台词。
只描述画面里看得到的东西，不要编造剧情，不要猜人物的真实身份或名字。
写的是视频里发生的事，不要提“三张截图”“画面中姿态不变”这类说截图本身的话。
全部用中文写，不要夹英文单词。
只输出一个 JSON 对象，字段如下：
{
  "shotSize": "景别：远景/全景/中景/近景/特写 之一",
  "camera": "运镜：固定、推、拉、摇、移、跟、手持晃动、俯拍、仰拍等，可组合",
  "action": "这个镜头里发生了什么，人物做了什么动作，一两句话；提到人物用 people 里的称呼，不要重复写发型和穿着",
  "emotion": "人物情绪或画面氛围",
  "setting": "场景：在哪里、什么时间、有什么关键道具",
  "lighting": "光线和色调",
  "people": [{"label": "按外观给的简短称呼，如 长发女生", "look": "年龄段、发型、穿着等外观"}],
  "onScreenText": "画面上的大字、花字或标题，没有就空字符串",
  "brands": ["画面里能认出的品牌名、商标、logo、店铺招牌，没有就空数组"],
  "purpose": "这个镜头在整条视频里起什么作用，如 开头钩子、交代背景、反转、情绪高点、结尾引导"
}`;

export function shotAnalysisUser(shot, total) {
  return `第 ${shot.index + 1} 个镜头（共 ${total} 个），时间 ${shot.start.toFixed(1)}–${shot.end.toFixed(1)} 秒，时长 ${(shot.end - shot.start).toFixed(1)} 秒。
台词：${shot.transcript || '（无）'}`;
}

export const REPORT_SYSTEM = `你是短视频爆款分析师。用户给你一条视频逐个镜头的拉片记录。
请：1）总结这条视频为什么能火；2）把各镜头里出现的人物合并成角色表（同一个人在不同镜头的称呼可能不同，按外观判断）；3）合并出场景表。
角色表只列有戏份的人物：路人、背景里的人不要列；只露出手、背影的，能判断是谁就算进那个人的镜头里，不要单独列。手机屏幕、电视画面里出现的人算人物，但不算场景。
只输出一个 JSON 对象：
{
  "title": "给这条视频起个 10 字以内的名字",
  "summary": "一句话说清这条视频讲了什么",
  "hook": "开头几秒靠什么抓住人",
  "structure": ["按时间写出节奏结构，每条如 0–3 秒：……"],
  "whyViral": ["火的原因，3–5 条，每条一句话"],
  "remakeTips": ["复刻时一定要保留的东西，2–4 条"],
  "cast": [{"key": "c1", "label": "角色称呼，如 女主", "look": "合并后的外观描述", "shots": [1, 2]}],
  "scenes": [{"key": "s1", "label": "场景名", "look": "场景描述", "shots": [1, 3]}]
}
shots 里的数字是镜头序号（从 1 开始）。`;

export function reportUser(project) {
  const lines = project.shots.map((s) => {
    const a = s.analysis || {};
    const people = (a.people || []).map((p) => `${p.label}（${p.look}）`).join('；');
    return `镜头${s.index + 1} [${s.start.toFixed(1)}–${s.end.toFixed(1)}秒] ${a.shotSize || ''}，${a.camera || ''}。场景：${a.setting || ''}。人物：${people || '无'}。动作：${a.action || ''}。情绪：${a.emotion || ''}。画面文字：${a.onScreenText || '无'}。台词：${s.transcript || '无'}。作用：${a.purpose || ''}`;
  });
  return `视频总长 ${project.source?.duration?.toFixed(1) || '?'} 秒，共 ${project.shots.length} 个镜头。\n\n${lines.join('\n')}`;
}

export const ADAPT_SYSTEM = `你是复刻视频的分镜改写师。用户在复刻一条爆款视频，把原片里的人物或场景换掉了。你把每个镜头的描述改成新的人物和场景，之后交给视频模型去拍。
规则：
- 动作、走位、视线、表情变化、节奏保持原样，这是复刻要保留的部分。
- 提到被换掉的人物，一律用新名字；删掉原片人物的长相、发型、服装描写（新人物的外观会另外交给视频模型，这里不要再写）。
- 和原片人物外观绑在一起的细节，改成适合新人物的，比如“手插在风衣口袋里”改成“手插在卫衣口袋里”，“长发向身侧散开”直接删掉。
- 场景换了，描述里提到的地点、道具和光线改成新场景里合理的样子。
- 删掉“三张截图”“三张画面中”这类说截图本身的话。
- 没换的人物和场景照旧。不要加新剧情，不要写台词，每项一两句话。
只输出一个 JSON 对象：{"shots": [{"id": "镜头 id，原样抄", "action": "画面里发生什么", "emotion": "情绪或氛围", "lighting": "光线和色调"}]}`;

export function adaptUser(items) {
  return items
    .map((t) => {
      const lines = [`镜头 id：${t.id}（第 ${t.no} 个镜头）`];
      for (const c of t.changes) {
        const kind = c.kind === "cast" ? "换人" : "换景";
        const from = c.from.map((x) => `「${x}」`).join("/");
        lines.push(c.fromLook ? `${kind}：${from}（原来：${c.fromLook}）→「${c.to}」（现在：${c.toLook || "没写"}）` : `${kind}：新加入「${c.to}」（${c.toLook || "没写"}）`);
      }
      lines.push(`原 action：${t.source.action || "（空）"}`, `原 emotion：${t.source.emotion || "（空）"}`, `原 lighting：${t.source.lighting || "（空）"}`);
      return lines.join("\n");
    })
    .join("\n\n");
}

export function originalSystem({ minDur, maxDur }) {
  return `你是短剧和短视频编剧兼分镜师。根据用户的想法或剧本，写出可以直接拿去生成视频的分镜。
要求：
- 开头 3 秒内要有钩子；情绪有起伏；结尾有反转或引导。
- 每个镜头时长 ${minDur}–${maxDur} 秒之间，总时长接近用户要求。
- 人物外观写具体（年龄段、发型、穿着），同一角色在所有镜头保持一致。
- 台词口语化、短，每个镜头最多一两句；写成“角色名：台词”，两个人说话就分两行。
只输出一个 JSON 对象：
{
  "title": "10 字以内的名字",
  "summary": "一句话梗概",
  "hook": "开头怎么抓人",
  "cast": [{"key": "c1", "label": "角色名", "look": "外观"}],
  "scenes": [{"key": "s1", "label": "场景名", "look": "场景描述"}],
  "shots": [{"duration": 4, "shotSize": "近景", "camera": "运镜", "action": "画面里发生什么", "emotion": "情绪", "lighting": "光线色调", "scene": "s1", "cast": ["c1"], "dialogue": "台词，没有就空", "onScreenText": "画面大字，没有就空"}]
}`;
}

export function originalUser(project) {
  const o = project.output;
  return `想法或剧本：
${project.idea}

总时长约 ${o.targetSeconds} 秒，画面比例 ${o.ratio}。${o.style ? `风格：${o.style}。` : ''}`;
}

export function assistantSystem(project) {
  const state = {
    mode: project.mode === 'remake' ? '复刻' : '原创',
    title: project.title,
    style: project.output.style || '',
    cast: project.cast.map((c) => ({ id: c.id, label: c.label, name: c.name, look: c.look })),
    scenes: project.scenes.map((s) => ({ id: s.id, label: s.label, name: s.name, look: s.look })),
    shots: project.shots.map((s) => ({
      id: s.id,
      no: s.index + 1,
      shotSize: s.shotSize,
      camera: s.camera,
      action: s.action,
      emotion: s.emotion,
      lighting: s.lighting,
      sceneId: s.sceneId,
      castIds: s.castIds,
      dialogue: s.dialogue,
      onScreenText: s.onScreenText,
    })),
  };
  return `你是“复刻工坊”里的修改助手。用户会用一句话提出修改要求，你把它落实成对项目字段的具体修改。
你只能改这些字段：
- 镜头 shot：shotSize, camera, action, emotion, lighting, dialogue, onScreenText, sceneId, castIds
- 角色 cast：name, look
- 场景 scene：name, look
- 项目 project：style（整体风格）
不能生成视频、不能花钱。用户要生成时，告诉他点“生成”按钮。
只输出一个 JSON 对象：
{"reply": "用一两句中文说明你改了什么，或回答问题", "edits": [{"target": "shot|cast|scene|project", "id": "对象 id（project 不用填）", "field": "字段名", "value": "新值"}]}
不需要修改时 edits 为空数组。castIds 的 value 是 id 数组。

当前项目：
${JSON.stringify(state)}`;
}

/**
 * 拼出给视频模型的提示词。refs 描述这次会传哪些参考，提示词里按顺序说明。
 */
export function composeVideoPrompt(project, shot, refs = { video: false, images: [] }) {
  const cast = (shot.castIds || []).map((id) => project.cast.find((c) => c.id === id)).filter(Boolean);
  const scene = project.scenes.find((s) => s.id === shot.sceneId);
  const parts = [];
  if (refs.firstFrame) parts.push('从给的首帧画面开始，人物和场景保持首帧的样子，按下面的描述动起来。');
  if (refs.video) {
    parts.push('参考视频1的镜头运动、构图、节奏和人物动作重新拍这个镜头；人物长相、服装和场景按下面的描述换掉，不要沿用参考视频里的人和场景。');
  }
  refs.images.forEach((r, i) => parts.push(`图片${i + 1}是${r.label}。`));
  if (refs.images.some((r) => r.kind === 'cast')) {
    parts.push(project.mode === 'remake' ? '人物的长相、发型和穿着以参考图为准，不要拍成原片里的人。' : '人物的长相、发型和穿着以参考图为准。');
  }
  const head = [shot.shotSize, shot.camera].filter(Boolean).join('，');
  if (head) parts.push(clause(head));
  if (scene) parts.push(clause(`场景：${scene.look || scene.label}`));
  if (cast.length) parts.push(clause(`人物：${cast.map((c) => `${c.name || c.label}（${clip(c.look)}）`).join('；')}`));
  if (shot.action) parts.push(clause(`画面：${shot.action}`));
  if (shot.emotion) parts.push(clause(`情绪：${shot.emotion}`));
  if (shot.lighting) parts.push(clause(`光线：${shot.lighting}`));
  if (shot.dialogue?.trim()) {
    const d = shot.dialogue.trim();
    // 已经写成“名字：台词”的（多人对话），原样交给模型；只有一个人时写明是谁说的
    if (SPEAKER.test(d) || cast.length !== 1) parts.push(`台词：${d}`);
    else parts.push(`${cast[0].name || cast[0].label}说：“${d}”`);
  }
  if (project.output.style) parts.push(clause(`整体风格：${project.output.style}`));
  parts.push('画面里不要出现字幕、水印、文字和品牌标志。');
  return parts.join('\n');
}

/**
 * 一体化：一段视频里连着拍好几个镜头，写成一段提示词。
 * shots 是这一段的镜头（按顺序），refs 同 composeVideoPrompt，seconds 是这一段要生成的总秒数。
 */
export function composeWholePrompt(project, shots, refs = { video: false, images: [] }, seconds) {
  const ids = [...new Set(shots.flatMap((s) => s.castIds || []))];
  const cast = ids.map((id) => project.cast.find((c) => c.id === id)).filter(Boolean);
  const sceneIds = [...new Set(shots.map((s) => s.sceneId).filter(Boolean))];
  const scenes = sceneIds.map((id) => project.scenes.find((x) => x.id === id)).filter(Boolean);
  const total = shots.reduce((n, s) => n + (Number(s.duration) || 3), 0) || 1;
  const scale = seconds ? seconds / total : 1;
  const parts = [];
  if (shots.length > 1) parts.push(`一条 ${seconds || Math.round(total)} 秒左右的${(project.output.ratio || '9:16') === '9:16' ? '竖屏' : ''}短视频，按顺序连着拍 ${shots.length} 个镜头，镜头之间直接切换，同一个人在每个镜头里长相和穿着保持一致。`);
  if (refs.firstFrame) parts.push('第一个镜头从给的首帧画面开始，人物和场景保持首帧的样子。');
  // 复刻且带参考视频：没换的人和场景直接照参考视频，只描述换了的（不写照拍）
  const keepRef = !!refs.video && project.mode === 'remake';
  const shownCast = keepRef ? cast.filter(swappedItem) : cast;
  const shownScenes = keepRef ? scenes.filter(swappedItem) : scenes;
  if (keepRef) {
    parts.push('照参考视频1重拍：镜头顺序、每个镜头的景别、运镜、节奏和人物动作都跟参考视频1一样。');
    const keepCast = cast.filter((c) => !swappedItem(c));
    // 逐个写清楚：换原片里的哪一个（全景里人小，光写新名字模型认不出要换谁）、换成哪张图里的人、镜头里用什么名字称呼
    for (const c of shownCast) {
      const k = refs.images.findIndex((r) => r.kind === 'cast' && r.id === c.id) + 1;
      const who = `参考视频1里的${c.label}${c.originalLook ? `（原片里是${clip(c.originalLook)}）` : ''}`;
      const call = c.name?.trim() && c.name.trim() !== c.label ? `，下面镜头里说的“${c.name.trim()}”指的就是这个人` : '';
      parts.push(`把${who}换成${k ? `图片${k}里的人` : '下面写的人'}${call}。每个镜头里都要换，全景、远景里人很小的时候也一样，不能留原片的发型、发饰、首饰和衣服。`);
    }
    if (keepCast.length) parts.push(`${keepCast.map((c) => c.label).join('、')}照参考视频1的样子，不用换。`);
    if (!scenes.length || !shownScenes.length) parts.push('场景、道具和光线照参考视频1。');
    else if (shownScenes.length === scenes.length) parts.push('场景按下面的描述换掉，不要沿用参考视频1的场景。');
    else parts.push(`场景“${scenes.filter((s) => !swappedItem(s)).map((s) => s.label).join('、')}”照参考视频1，其余场景按下面的描述换。`);
  } else if (refs.video) {
    parts.push('照参考视频1的分镜节奏、每个镜头的景别和运镜、人物动作重新拍；人物长相、服装和场景按下面的描述换掉，不要沿用参考视频里的人和场景。');
  }
  refs.images.forEach((r, i) => parts.push(`图片${i + 1}是${r.label}。`));
  if (refs.images.some((r) => r.kind === 'cast')) {
    parts.push(project.mode === 'remake' ? '人物的长相、发型和穿着以参考图为准，不要拍成原片里的人。' : '人物的长相、发型和穿着以参考图为准。');
  }
  if (shownCast.length) parts.push(clause(`人物：${shownCast.map((c) => `${c.name || c.label}（${clip(c.look)}）`).join('；')}`));
  if (shownScenes.length === 1) parts.push(clause(`场景：${clip(shownScenes[0].look || shownScenes[0].label)}`));
  // 复刻的原片整段没台词（只有配乐）：写明不开口说话。拉片描述里的“对镜头说话”会让模型做出说话口型，配上原片音乐就对不上
  // 只在确实知道没台词时这么做：没接“听台词”时台词是空的，但原片里的人可能在说话
  const silent = project.mode === 'remake' && !!project.dialogueChecked && !shots.some((s) => s.dialogue?.trim() || s.transcript?.trim());
  if (silent) parts.push('这条没有台词，人物都不开口说话：嘴部只有微笑、惊讶、抿嘴这类自然表情，不要做说话的口型。');
  let prevScene = shownScenes.length === 1 ? shownScenes[0].id : null;
  shots.forEach((s, i) => {
    const sec = Math.max(1, Math.round((Number(s.duration) || 3) * scale * 2) / 2);
    const bits = [];
    const head = [s.shotSize, s.camera].filter(Boolean).join('，');
    if (head) bits.push(clause(head));
    if (s.sceneId && s.sceneId !== prevScene) {
      const sc = project.scenes.find((x) => x.id === s.sceneId);
      if (sc && (!keepRef || swappedItem(sc))) bits.push(clause(`场景：${clip(sc.look || sc.label)}`));
      prevScene = s.sceneId;
    }
    if (s.action) bits.push(clause(silent ? unspoken(s.action) : s.action));
    if (s.emotion) bits.push(clause(`情绪：${s.emotion}`));
    if (s.lighting && (i === 0 || s.lighting !== shots[i - 1].lighting)) bits.push(clause(`光线：${s.lighting}`));
    if (s.dialogue?.trim()) {
      const d = s.dialogue.trim();
      const sc = (s.castIds || []).map((id) => project.cast.find((c) => c.id === id)).filter(Boolean);
      if (SPEAKER.test(d) || sc.length !== 1) bits.push(`台词：${d.replace(/\n+/g, ' ')}`);
      else bits.push(`${sc[0].name || sc[0].label}说：“${d}”`);
    }
    parts.push(shots.length > 1 ? `镜头${i + 1}（约${sec}秒）：${bits.join('')}` : bits.join(''));
  });
  if (project.output.style) parts.push(clause(`整体风格：${project.output.style}`));
  parts.push('画面里不要出现字幕、水印、文字和品牌标志。');
  return parts.join('\n');
}

/** 句末统一成一个句号（模型输出常自带句号，拼起来会变成“。。”） */
function clause(t) {
  const s = String(t || '').trim().replace(/[。．.，,；;、\s]+$/, '');
  return /[！!？?…]$/.test(s) ? s : `${s}。`;
}
const clip = (t) => String(t || '').trim().replace(/[。．.，,；;、\s]+$/, '');

const SPEAKER = /^[一-龥A-Za-z]{1,6}[：:]/m;

/** 没台词时把动作描述里“说话”的说法换成看镜头、做表情 */
const unspoken = (t) =>
  String(t)
    .replace(/(对着|面向|朝着|朝|看着)镜头(说话|讲话|说着什么)/g, '$1镜头做表情')
    .replace(/(开口|张嘴)?(说话|讲话)/g, '做表情');

/** 复刻里这个人物/场景换了没有：起了名字、改了样子或有自己的图 */
export const swappedItem = (it) => !!it.name?.trim() || (it.look || '') !== (it.originalLook || '') || !!it.image;

/** 字幕里去掉“名字：”前缀 */
export function stripSpeakers(text) {
  return String(text || '')
    .split(/\n+/)
    .map((l) => l.replace(/^\s*[一-龥A-Za-z]{1,6}[：:]\s*/, '').trim())
    .filter(Boolean)
    .join('\n');
}

/**
 * 首帧图的提示词（首帧模式）。refs 依次是：原片这一帧（复刻）、人物定妆照、场景图。
 */
export function composeFramePrompt(project, shot, refs = []) {
  const cast = (shot.castIds || []).map((id) => project.cast.find((c) => c.id === id)).filter(Boolean);
  const scene = project.scenes.find((s) => s.id === shot.sceneId);
  const no = (pred) => refs.findIndex(pred) + 1;
  const parts = refs.map((r, i) => `图${i + 1}是${r.label}。`);
  const kf = no((r) => r.kind === 'keyframe');
  if (kf) parts.push(`照着图${kf}重画这一帧：构图、景别、机位、人物位置和姿势、光线方向都和图${kf}一样；人物和场景按下面的描述换掉，不要保留图${kf}里原来的人。`);
  else parts.push('画出这个镜头的第一帧画面。');
  const head = [shot.shotSize, shot.camera].filter(Boolean).join('，');
  if (head) parts.push(clause(head));
  for (const c of cast) {
    const k = no((r) => r.kind === 'cast' && r.id === c.id);
    parts.push(clause(`人物：${c.name || c.label}（${clip(c.look)}）${k ? `，长相和穿着照图${k}` : ''}`));
  }
  if (scene) {
    const k = no((r) => r.kind === 'scene');
    parts.push(clause(`场景：${clip(scene.look || scene.label)}${k ? `，照图${k}` : ''}`));
  }
  if (shot.action) parts.push(clause(`画面：${shot.action}`));
  if (shot.lighting) parts.push(clause(`光线：${shot.lighting}`));
  if (project.output.style) parts.push(clause(`整体风格：${project.output.style}`));
  parts.push(`画面比例 ${project.output.ratio || '9:16'}，像电影里的一帧。不要文字、字幕、水印和品牌标志。`);
  return parts.join('\n');
}

export function composeImagePrompt(project, item, kind) {
  const style = project.output.style ? `，${project.output.style}` : '';
  if (kind === 'cast') {
    return `角色定妆照：${item.name || item.label}，${item.look}。单人，全身，正面站立，干净的浅色背景，光线均匀，写实${style}。不要文字和水印。`;
  }
  const name = item.name?.trim() && !String(item.look || '').includes(item.name.trim()) ? `${item.name.trim()}，` : '';
  return `场景图：${name}${clip(item.look || item.label)}。空镜，没有人物，光线自然${style}。不要文字和水印。`;
}
