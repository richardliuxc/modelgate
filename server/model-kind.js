/**
 * 模型类型推断。
 *
 * 上游 /v1/models 只给 id，不给模态，所以「拉取模型」时如果一律按通道类型落成
 * 「对话」，图像 / 视频 / 向量 / 语音模型就会被标错：对外 /v1/models 里类型是错的，
 * 拿它打 /v1/chat/completions 只会收到上游一句 400，很难排查。
 *
 * 这里按模型名做一次保守推断：命中强特征才改类型，认不出来的一律留 chat。
 * 推断只影响「导入时预选哪个类型」和「界面上的建议」，用户可以随时改。
 */

const RULES = [
  {
    kind: 'image',
    confidence: 'high',
    /* 只有单独的 image / img / t2i 这种词才算，避免把 "imagegen-chat" 之类误伤以外的复合词漏掉 */
    re: /(^|[/_.\-])(image|img|t2i|text2image|txt2img|draw|paint)($|[/_.\-\d])/i,
  },
  {
    kind: 'video',
    confidence: 'high',
    re: /(^|[/_.\-])(video|t2v|i2v|text2video|img2video|animate)($|[/_.\-\d])/i,
  },
  {
    kind: 'image',
    confidence: 'high',
    // 出图模型：扩散/图像专用家族与厂商前缀
    re: /(^|[/_.-])(z[-_]?image|sd[-_]?3|sd[-_]?xl|sdxl|sd[-_]?1|stable[-_]?diffusion|flux|kolors|seedream|seededit|dall[-_]?e|gpt[-_]?image|imagen|qwen[-_]?image|hidream|janus|cogview|ideogram|recraft|midjourney|mj[-_]v|nano[-_]?banana|kandinsky|wuerstchen|playground[-_]?v\d|doubao[-_]?seedream|glm[-_]?image|hunyuan[-_]?image|ernie[-_]?(image|vil)|emergent|imagenet[-_]?style)/i,
  },
  {
    kind: 'video',
    confidence: 'high',
    re: /(seedance|kling|runway|veo([-_]?\d)?|sora([-_]?\d)?|hunyuan[-_]?video|wan[-_]?(2|-)?|wanx|(^|[/_.-])video($|[-_.\d])|pixverse|minimax[-_]?video|hailuo|cogvideo|luma[-_]?(dream|ray)|pika|vidu|doubao[-_]?seedance|glm[-_]?video|vidar|kandinsky[-_]?video)/i,
  },
  {
    kind: 'rerank',
    confidence: 'high',
    re: /(rerank|re[-_]?ranker)/i,
  },
  {
    kind: 'embedding',
    confidence: 'high',
    re: /(embedding|(^|[/_.-])(bge|gte|m3e|e5|jina[-_]?embed|bce|conan)[-_]|text[-_]?embedding|jina[-_]?emb|sentence[-_]?transformers|all[-_]?minilm)/i,
  },
  {
    kind: 'audio',
    confidence: 'high',
    re: /(tts|text[-_]?to[-_]?speech|cosyvoice|fish[-_]?speech|gpt[-_]?sovits|whisper|paraformer|sensevoice|asr|speech[-_]|audio[-_]?speech|voice[-_]?clone|musicgen|suno)/i,
  },
  {
    /* 认得出的对话/底座家族：名字里带这些前缀就不算「待确认」，避免聚合平台上几十个 Qwen 全被标黄 */
    kind: 'chat',
    confidence: 'high',
    re: /(^|[/_.-])(qwen|deepseek|glm|chatglm|internlm|internvl|kimi|moonshot|llama|mistral|mixtral|claude|gemini|gemma|gpt[-_]?[345]|gpt[-_]?o\d?|o[134][-_]?(mini|preview)?|doubao|hunyuan|ernie|baichuan|yi[-_]?\d|minimax|abab|spark|sensechat|step[-_]?\d|command[-_]?r|phi[-_]?\d|gemma|molmo|pangu|nova[-_]?(pro|lite)|moss|glm[-_]?\d)/i,
  },
];

export const MODEL_KINDS = ['chat', 'image', 'video', 'embedding', 'audio', 'rerank'];

const KIND_TEXT = {
  chat: '对话',
  image: '图像',
  video: '视频',
  embedding: '向量',
  audio: '语音',
  rerank: '重排',
};

export function kindLabel(kind) {
  return KIND_TEXT[kind] || kind || '';
}

/**
 * @param {string} name 上游模型名
 * @param {string} [fallback] 认不出来时用的类型（默认 chat）
 * @returns {{ kind: string, confidence: 'high'|'none', reason: string }}
 */
export function suggestKind(name, fallback = 'chat') {
  const id = String(name || '');
  for (const rule of RULES) {
    if (rule.re.test(id)) {
      return {
        kind: rule.kind,
        confidence: rule.confidence,
        reason: `名字像${KIND_TEXT[rule.kind] || rule.kind}模型`,
      };
    }
  }
  return { kind: fallback, confidence: 'none', reason: '没认出模态，先按对话处理（导入后可改）' };
}

/**
 * 批量推断 + 统计，给「拉取模型」弹窗直接渲染。
 * @param {string[]} names
 * @param {string} [fallback]
 */
export function suggestKinds(names, fallback = 'chat') {
  const list = names.map((name) => {
    const suggestion = suggestKind(name, fallback);
    return {
      name,
      kind: suggestion.kind,
      kind_confidence: suggestion.confidence,
      kind_reason: suggestion.reason,
    };
  });
  const counts = {};
  for (const item of list) counts[item.kind] = (counts[item.kind] || 0) + 1;
  return { models: list, counts };
}
