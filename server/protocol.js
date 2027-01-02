/* 上游原生协议：把 OpenAI 兼容的请求/响应，翻译成上游自己的那套。
   目前只有一家：阿里云百炼（DashScope）的 Qwen-Image。

   为什么要单独一层：百炼的文生图不在 OpenAI 兼容层里，
   compatible-mode/v1/images/generations 对它直接 404（body 还是空的），
   必须打原生多模态端点。网关代理和调试台都必须走同一条翻译逻辑，
   否则会出现「客户端调用能出图、调试台一点就 404」这种自相矛盾的现象。 */

/* 通道协议取值：openai = OpenAI 兼容（默认），dashscope-image = 百炼原生图像 */
export const PROTOCOLS = new Set(['openai', 'dashscope-image']);

export function dashscopeImageUrl(baseUrl) {
  try {
    return `${new URL(baseUrl).origin}/api/v1/services/aigc/multimodal-generation/generation`;
  } catch {
    return '';
  }
}

/* 这个请求要不要走原生协议：协议对得上、且调的是图像生成端点 */
export function isNativeImage(protocol, suffix) {
  return protocol === 'dashscope-image' && /(^|\/)images\/generations$/.test(String(suffix || ''));
}

export function dashscopeImageBody(payload, upstreamName) {
  const text = String(payload.prompt ?? payload.input?.prompt ?? '').trim();
  const content = [{ text }];
  /* 参考图：OpenAI 用 image / image2 / image3 数组，百炼是 content 里并列的 image 项 */
  const refs = [payload.image, payload.image2, payload.image3]
    .flatMap((v) => (Array.isArray(v) ? v : [v]))
    .filter((v) => typeof v === 'string' && v.trim());
  for (const ref of refs) content.push({ image: ref });

  const params = {};
  if (payload.size) params.size = String(payload.size).replace(/[x×]/g, '*');
  if (payload.n) params.n = Number(payload.n) || 1;
  if (payload.negative_prompt) params.negative_prompt = String(payload.negative_prompt);
  if (payload.seed !== undefined) params.seed = Number(payload.seed);
  if (payload.prompt_extend !== undefined) params.prompt_extend = Boolean(payload.prompt_extend);
  if (payload.watermark !== undefined) params.watermark = Boolean(payload.watermark);

  return {
    model: upstreamName,
    input: { messages: [{ role: 'user', content }] },
    parameters: params,
  };
}

/* 把百炼的返回翻成 OpenAI 图像格式；异步任务（task_id）原样交代清楚，别假装有图 */
export function dashscopeImageToOpenAI(json) {
  const output = json?.output || {};
  if (output.task_id) {
    return {
      created: Math.floor(Date.now() / 1000),
      object: 'image.generation.task',
      task_id: output.task_id,
      status: output.task_status || 'PENDING',
      data: [],
      note: '这是百炼的异步任务模型：结果为 task_id，需要到上游 /api/v1/tasks/{task_id} 轮询取图',
    };
  }
  const items = [];
  for (const choice of output.choices || []) {
    for (const part of choice?.message?.content || []) {
      if (part && part.type === 'image' && part.image) items.push({ url: part.image });
    }
  }
  if (!items.length) return null;
  return { created: Math.floor(Date.now() / 1000), data: items };
}

/* 上游报错时，body 经常是空的（百炼的 404 就是空 body）。
   只拼一句「上游返回 404：」会让人以为是网关自己出错，这里补上可读的说明 */
export function upstreamErrorText(status, text) {
  const body = String(text || '').trim();
  if (body) return body;
  if (status === 404) {
    return '（上游没有返回内容）常见原因是这个端点或模型在上游不存在：检查通道的上游协议（百炼图像要选「阿里百炼原生图像」）与模型的上游模型名';
  }
  return '（上游没有返回内容）';
}
