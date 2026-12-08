/**
 * لایه ارتباط با سرویس هوش مصنوعی «بالشت».
 *
 * ترتیب انتخاب ارائه‌دهنده:
 *   1) OPENAI_API_KEY       -> api.openai.com
 *   2) OPENROUTER_API_KEY   -> openrouter.ai
 *   3) GROQ_API_KEY         -> api.groq.com
 *   4) بدون کلید            -> text.pollinations.ai (سازگار با OpenAI، بدون نیاز به کلید)
 *
 * همه ارائه‌دهنده‌ها با پروتکل Chat Completions سازگارند، پس یک تحلیل‌گر SSE برای همه کافی است.
 */

export const MAX_MESSAGES = 24;
export const MAX_CHARS_PER_MESSAGE = 8000;
export const PROVIDER_TIMEOUT_MS = 120_000;

export class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ValidationError';
  }
}

export class ProviderError extends Error {
  constructor(message, { status = 0, detail = '' } = {}) {
    super(message);
    this.name = 'ProviderError';
    this.status = status;
    this.detail = detail;
  }
}

export const PERSONAS = [
  { id: 'friendly', label: 'دوستانه', hint: 'خوش‌برخورد و ساده' },
  { id: 'precise', label: 'دقیق', hint: 'کوتاه و مستند' },
  { id: 'creative', label: 'خلاق', hint: 'ایده‌پرداز و پرجزئیات' },
];

const BASE_PROMPT = `تو «بالشت» هستی؛ یک دستیار هوش مصنوعی فارسی‌زبان که داخل یک وب‌اپ چت باز کار می‌کند.
قواعد:
- همیشه به زبان پیام کاربر پاسخ بده (پیش‌فرض فارسی است).
- پاسخ‌ها را خوانا و ساخت‌یافته بنویس؛ در صورت نیاز از مارک‌داون (فهرست، پررنگ، بلوک کد) استفاده کن.
- کد را همیشه داخل بلوک کد با ذکر زبان بنویس.
- صادق باش: اگر چیزی را نمی‌دانی یا به اطلاعات زنده/فایل کاربر دسترسی نداری، صریح بگو.
- ادعا نکن که مرورگر، اینترنت یا حافظه‌ی دائمی داری.
- از پاسخ‌های تکراری و مقدمه‌های طولانی پرهیز کن.`;

const PERSONA_PROMPTS = {
  friendly: 'لحن تو گرم، خودمانی و صمیمی است؛ کوتاه و کاربردی جواب می‌دهی و گاهی یک پیشنهاد مفید اضافه می‌کنی.',
  precise: 'لحن تو حرفه‌ای و فشرده است؛ مستقیم به پاسخ می‌رسی، ادعای بی‌منبع نمی‌کنی و در صورت ابهام یک پرسش روشن‌کننده می‌پرسی.',
  creative: 'لحن تو پرانرژی و خلاق است؛ ایده‌های متنوع پیشنهاد می‌دهی، مثال می‌آوری و خواننده را به فکر وامی‌داری.',
};

export function systemPrompt(persona = 'friendly') {
  const extra = PERSONA_PROMPTS[persona] || PERSONA_PROMPTS.friendly;
  return `${BASE_PROMPT}\n${extra}`;
}

export function normalizePersona(persona) {
  return PERSONAS.some((p) => p.id === persona) ? persona : 'friendly';
}

/** اعتبارسنجی و پاک‌سازی تاریخچه گفتگو که از مرورگر می‌آید. */
export function prepareMessages(raw) {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new ValidationError('پیامی برای ارسال وجود ندارد.');
  }

  const cleaned = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    if (item.role !== 'user' && item.role !== 'assistant') continue;
    const content = typeof item.content === 'string' ? item.content.trim() : '';
    if (!content) continue;
    if (content.length > MAX_CHARS_PER_MESSAGE) {
      throw new ValidationError(`طول هر پیام حداکثر ${MAX_CHARS_PER_MESSAGE} نویسه است.`);
    }
    cleaned.push({ role: item.role, content });
  }

  if (cleaned.length === 0) {
    throw new ValidationError('پیامی برای ارسال وجود ندارد.');
  }
  if (cleaned[cleaned.length - 1].role !== 'user') {
    throw new ValidationError('آخرین پیام باید از طرف کاربر باشد.');
  }

  return cleaned.slice(-MAX_MESSAGES);
}

/** ساخت آرایه پیام‌ها برای ارائه‌دهنده: پرامپت سیستم + تاریخچه. */
export function buildMessages(messages, persona = 'friendly') {
  return [{ role: 'system', content: systemPrompt(normalizePersona(persona)) }, ...messages];
}

function pickProvider() {
  const env = process.env;
  if (env.OPENAI_API_KEY) {
    return {
      name: 'openai',
      url: 'https://api.openai.com/v1/chat/completions',
      key: env.OPENAI_API_KEY,
      model: env.OPENAI_MODEL || 'gpt-4o-mini',
    };
  }
  if (env.OPENROUTER_API_KEY) {
    return {
      name: 'openrouter',
      url: 'https://openrouter.ai/api/v1/chat/completions',
      key: env.OPENROUTER_API_KEY,
      model: env.OPENROUTER_MODEL || 'openai/gpt-4o-mini',
    };
  }
  if (env.GROQ_API_KEY) {
    return {
      name: 'groq',
      url: 'https://api.groq.com/openai/v1/chat/completions',
      key: env.GROQ_API_KEY,
      model: env.GROQ_MODEL || 'llama-3.3-70b-versatile',
    };
  }
  return {
    name: 'pollinations',
    url: 'https://text.pollinations.ai/openai',
    key: env.POLLINATIONS_TOKEN || '',
    model: env.POLLINATIONS_MODEL || 'openai-fast',
  };
}

export function providerInfo() {
  const { name, model } = pickProvider();
  return { provider: name, model, hasKey: name !== 'pollinations' || Boolean(process.env.POLLINATIONS_TOKEN) };
}

async function readSafely(res) {
  try {
    const text = await res.text();
    return text.slice(0, 400);
  } catch {
    return '';
  }
}

/** تحلیل‌گر استریم SSE سازگار با OpenAI. */
async function* parseSSE(body) {
  const decoder = new TextDecoder();
  let buffer = '';

  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });

    let newline = buffer.indexOf('\n');
    while (newline !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf('\n');

      if (!line || line.startsWith(':')) continue;
      if (!line.startsWith('data:')) continue;

      const data = line.slice(5).trim();
      if (!data || data === '[DONE]') continue;

      let parsed;
      try {
        parsed = JSON.parse(data);
      } catch {
        continue;
      }

      const delta = parsed?.choices?.[0]?.delta;
      const piece = typeof delta?.content === 'string' ? delta.content : '';
      if (piece) yield piece;
    }
  }
}

/**
 * گرفتن پاسخ کامل (غیر جریانی) با سقف نویسه — برای کارهایی مثل ساخت اسکریپت ویدیو.
 * @param {{messages: Array<{role: string, content: string}>, persona?: string, signal?: AbortSignal, maxChars?: number}} params
 */
export async function collectChat({ messages, persona = 'friendly', signal, maxChars = 2000 }) {
  let out = '';
  for await (const piece of streamChat({ messages, persona, signal })) {
    out += piece;
    if (out.length >= maxChars) {
      out = out.slice(0, maxChars);
      break;
    }
  }
  return out.trim();
}

/**
 * ارسال گفتگو به مدل و گرفتن پاسخ به‌صورت جریانی (async iterator از تکه‌های متن).
 * @param {{messages: Array<{role: string, content: string}>, persona?: string, signal?: AbortSignal}} params
 */
export async function* streamChat({ messages, persona = 'friendly', signal: outerSignal }) {
  const provider = pickProvider();
  const payload = {
    model: provider.model,
    messages: buildMessages(messages, persona),
    stream: true,
  };

  const headers = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
  };
  if (provider.key) headers.Authorization = `Bearer ${provider.key}`;

  let res;
  const timeout = AbortSignal.timeout ? AbortSignal.timeout(PROVIDER_TIMEOUT_MS) : null;
  const signal = timeout && AbortSignal.any ? AbortSignal.any([outerSignal, timeout].filter(Boolean)) : outerSignal;
  try {
    res = await fetch(provider.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal,
    });
  } catch (error) {
    if (error?.name === 'AbortError') {
      if (outerSignal?.aborted) throw error;
      throw new ProviderError('پاسخ سرویس هوش مصنوعی بیش از حد طول کشید. لطفاً دوباره تلاش کنید.', {
        detail: 'provider timeout',
      });
    }
    throw new ProviderError('ارتباط با سرویس هوش مصنوعی برقرار نشد. لطفاً دوباره تلاش کنید.', {
      detail: String(error?.message || error),
    });
  }

  if (!res.ok) {
    const detail = await readSafely(res);
    throw new ProviderError(
      res.status === 429
        ? 'سرویس هوش مصنوعی در این لحظه شلوغ است. چند لحظه بعد دوباره تلاش کنید.'
        : 'سرویس هوش مصنوعی پاسخ نداد. لطفاً دوباره تلاش کنید.',
      { status: res.status, detail },
    );
  }

  const contentType = res.headers.get('content-type') || '';

  // اگر ارائه‌دهنده استریم نداشت، پاسخ کامل را یک‌جا می‌خوانیم.
  if (!contentType.includes('event-stream')) {
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content === 'string' && content.trim()) {
      yield content;
      return;
    }
    const fallbackText = typeof data === 'string' ? data : '';
    if (fallbackText.trim()) {
      yield fallbackText;
      return;
    }
    throw new ProviderError('پاسخ سرویس هوش مصنوعی قابل خواندن نبود. لطفاً دوباره تلاش کنید.');
  }

  if (!res.body) {
    throw new ProviderError('پاسخ سرویس هوش مصنوعی خالی بود. لطفاً دوباره تلاش کنید.');
  }

  yield* parseSSE(res.body);
}
