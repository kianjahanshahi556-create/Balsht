import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PERSONAS,
  ProviderError,
  ValidationError,
  normalizePersona,
  prepareMessages,
  providerInfo,
  streamChat,
} from './lib/ai.js';
import {
  VideoError,
  cleanupVideos,
  ffmpegStatus,
  generateScript,
  renderVideo,
  timeline,
  validatePrompt,
  videoFilePath,
} from './lib/video.js';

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

// ساخت ویدیو سنگین است؛ سقف جداگانه و سخاوتمندانه‌تر برای هر آی‌پی.
const VIDEO_WINDOW_MS = 10 * 60_000;
const MAX_VIDEOS_PER_WINDOW = 8;
const videoHits = new Map();

function videoRateLimit(req, res, next) {
  const key = req.ip || 'unknown';
  const now = Date.now();
  const entry = videoHits.get(key);
  if (!entry || now - entry.start > VIDEO_WINDOW_MS) {
    videoHits.set(key, { start: now, count: 1 });
    return next();
  }
  entry.count += 1;
  if (entry.count > MAX_VIDEOS_PER_WINDOW) {
    return res.status(429).json({ error: 'ساخت ویدیو در این بازه زیاد بوده است. چند دقیقه بعد دوباره تلاش کنید.' });
  }
  return next();
}

app.get('/api/health', async (req, res) => {
  const info = providerInfo();
  const ffmpeg = await ffmpegStatus();
  res.json({ ok: true, app: 'بالشت', video: ffmpeg.available, ...info });
});

app.get('/api/personas', (req, res) => {
  res.json({ personas: PERSONAS });
});

app.get('/api/video/status', async (req, res) => {
  const status = await ffmpegStatus();
  res.json({ ok: status.available, ...status, ...providerInfo() });
});

app.post('/api/video/script', videoRateLimit, async (req, res) => {
  let prompt;
  try {
    prompt = validatePrompt(req.body?.prompt);
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }

  try {
    const script = await generateScript({ prompt, persona: normalizePersona(req.body?.persona) });
    return res.json({ script, durationSec: timeline(script).total });
  } catch (error) {
    return res.status(502).json({ error: error instanceof VideoError ? error.message : 'ساخت اسکریپت ویدیو ناموفق بود.' });
  }
});

// ساخت ویدیو: اسکریپت + رندر، با گزارش مرحله‌به‌مرحله روی SSE.
app.post('/api/video', videoRateLimit, async (req, res) => {
  let prompt;
  try {
    prompt = validatePrompt(req.body?.prompt);
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }

  const persona = normalizePersona(req.body?.persona);

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders?.();
  res.write(': open\n\n');

  const controller = new AbortController();
  let closed = false;
  const send = (payload) => {
    if (closed || res.writableEnded) return;
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  };

  res.on('close', () => {
    closed = true;
    controller.abort();
  });

  const keepAlive = setInterval(() => {
    if (!closed && !res.writableEnded) res.write(': ping\n\n');
  }, 15_000);

  try {
    send({ step: 'script', message: 'نوشتن اسکریپت ویدیو…' });
    const script = await generateScript({ prompt, persona, signal: controller.signal });
    const durationSec = timeline(script).total;
    send({ step: 'render', message: 'رندر فریم‌ها و ساخت MP4…', script, durationSec });

    const video = await renderVideo({ script, signal: controller.signal });
    await cleanupVideos();

    send({
      step: 'done',
      video: {
        id: video.id,
        url: `/api/video/${video.id}`,
        downloadUrl: `/api/video/${video.id}?download=1`,
        title: video.script.title,
        fileName: video.fileName,
        durationSec: video.durationSec,
        bytes: video.bytes,
        renderMs: video.renderMs,
        sceneCount: video.script.scenes.length,
        source: video.script.source,
        scenes: video.script.scenes,
      },
    });
  } catch (error) {
    if (error?.name !== 'AbortError') {
      if (error?.detail) console.error('[balsht] video detail:', error.detail);
      send({
        error:
          error instanceof VideoError || error instanceof ProviderError
            ? error.message
            : 'ساخت ویدیو ناموفق بود. دوباره تلاش کنید.',
      });
    }
  } finally {
    clearInterval(keepAlive);
    if (!closed && !res.writableEnded) res.end();
  }
});

app.get('/api/video/:id', (req, res) => {
  const filePath = videoFilePath(req.params.id);
  if (!filePath) {
    return res.status(400).json({ error: 'شناسه ویدیو نامعتبر است.' });
  }
  const download = req.query.download === '1';
  res.setHeader('Content-Type', 'video/mp4');
  res.setHeader('Cache-Control', 'private, max-age=1800');
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader(
    'Content-Disposition',
    `${download ? 'attachment' : 'inline'}; filename="balsht-${req.params.id}.mp4"`,
  );
  return res.sendFile(filePath, (error) => {
    if (error && !res.headersSent) {
      res.status(404).json({ error: 'ویدیو پیدا نشد یا منقضی شده است. یک ویدیوی تازه بسازید.' });
    }
  });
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
