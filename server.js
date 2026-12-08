import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PERSONAS,
  ProviderError,
  ValidationError,
  prepareMessages,
  providerInfo,
  streamChat,
} from './lib/ai.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '1mb' }));

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});

// محدودیت ساده نرخ درخواست برای هر آی‌پی (چت باز است، اما از سوءاستفاده جلوگیری می‌کنیم)
const WINDOW_MS = 60_000;
const MAX_REQUESTS_PER_WINDOW = 30;
const hits = new Map();

function rateLimit(req, res, next) {
  const key = req.ip || 'unknown';
  const now = Date.now();
  const entry = hits.get(key);
  if (!entry || now - entry.start > WINDOW_MS) {
    hits.set(key, { start: now, count: 1 });
    return next();
  }
  entry.count += 1;
  if (entry.count > MAX_REQUESTS_PER_WINDOW) {
    return res.status(429).json({ error: 'درخواست‌های زیادی فرستادید. یک دقیقه صبر کنید.' });
  }
  return next();
}

const cleanup = setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of hits) {
    if (now - entry.start > WINDOW_MS * 5) hits.delete(key);
  }
}, WINDOW_MS * 5);
cleanup.unref?.();

app.get('/api/health', (req, res) => {
  const info = providerInfo();
  res.json({ ok: true, app: 'بالشت', ...info });
});

app.get('/api/personas', (req, res) => {
  res.json({ personas: PERSONAS });
});

app.post('/api/chat', rateLimit, async (req, res) => {
  let messages;
  try {
    messages = prepareMessages(req.body?.messages);
  } catch (error) {
    if (error instanceof ValidationError) {
      return res.status(400).json({ error: error.message });
    }
    return res.status(400).json({ error: 'درخواست نامعتبر است.' });
  }

  const persona = typeof req.body?.persona === 'string' ? req.body.persona : 'friendly';

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  // هدرها و یک کامنت ابتدایی را فوراً بفرست تا پروکسی‌ها بافر نکنند.
  res.flushHeaders?.();
  res.write(': open\n\n');

  const controller = new AbortController();
  let closed = false;

  const send = (payload) => {
    if (closed || res.writableEnded) return;
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  };

  // فقط قطع اتصال واقعی کلاینت را تشخیص می‌دهیم (نه پایان بدنه درخواست).
  res.on('close', () => {
    closed = true;
    controller.abort();
  });

  const keepAlive = setInterval(() => {
    if (!closed && !res.writableEnded) res.write(': ping\n\n');
  }, 15_000);

  let received = 0;
  try {
    for await (const piece of streamChat({ messages, persona, signal: controller.signal })) {
      received += piece.length;
      send({ delta: piece });
    }
    if (received === 0) {
      send({ error: 'پاسخی از سرویس هوش مصنوعی دریافت نشد. دوباره تلاش کنید.' });
    } else {
      send({ done: true });
    }
  } catch (error) {
    if (error?.name !== 'AbortError') {
      const message =
        error instanceof ProviderError
          ? error.message
          : 'خطای غیرمنتظره در تولید پاسخ رخ داد. دوباره تلاش کنید.';
      if (error?.detail) console.error('[balasht] provider detail:', error.detail);
      send({ error: message });
    }
  } finally {
    clearInterval(keepAlive);
    if (!closed && !res.writableEnded) res.end();
  }
});

app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

// هر مسیر ناشناخته به صفحه چت برمی‌گردد (چت تک‌صفحه‌ای)
app.use((req, res) => {
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ error: 'مسیر یافت نشد.' });
  }
  return res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.use((error, req, res, next) => {
  console.error('[balasht] unhandled:', error?.message || error);
  if (res.headersSent) return res.end();
  return res.status(500).json({ error: 'خطای داخلی سرور.' });
});

app.listen(PORT, HOST, () => {
  const info = providerInfo();
  console.log(`بالشت روی http://${HOST}:${PORT} بالا آمد (ارائه‌دهنده: ${info.provider}/${info.model})`);
});
