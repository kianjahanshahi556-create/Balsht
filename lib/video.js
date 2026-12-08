/**
 * ساخت ویدیوی واقعی «بالشت».
 *
 * مسیر کار:
 *   1) هوش مصنوعی یک اسکریپت صحنه‌ای فارسی می‌سازد (با جایگزین قطعی اگر مدل در دسترس نبود).
 *   2) اسکریپت به فایل زیرنویس ASS تبدیل می‌شود (libass شکل‌دهی درست حروف فارسی را انجام می‌دهد).
 *   3) ffmpeg پس‌زمینه‌ی متحرک + متن + نوار پیشرفت را رندر می‌کند و یک فایل MP4 واقعی می‌سازد.
 *
 * خروجی: فایل MP4 (H.264 + AAC) در پوشه‌ی موقت با عمر محدود.
 */

import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { mkdtemp, mkdir, writeFile, stat, readdir, rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { ProviderError, collectChat } from './ai.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const FONTS_DIR = path.join(__dirname, '..', 'assets', 'fonts');
const FONT_FAMILY = 'Vazirmatn';

/**
 * انتخاب ffmpeg: بعضی محیط‌ها یک باینری ناقص در /usr/local/bin می‌گذارند که
 * فیلترهای لازم (subtitles) را ندارد؛ باینری سیستمی را ترجیح می‌دهیم.
 */
function resolveFfmpegBin() {
  if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH;
  for (const candidate of ['/usr/bin/ffmpeg', '/bin/ffmpeg', '/usr/local/bin/ffmpeg']) {
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      /* کاندید بعدی */
    }
  }
  return 'ffmpeg';
}

const FFMPEG_BIN = resolveFfmpegBin();
const FONTCONF_PATH = path.join(os.tmpdir(), 'balsht-fonts.conf');
const FONT_CACHE_DIR = path.join(os.tmpdir(), 'balsht-fontcache');

/** پیکربندی fontconfig تا libass فونت فارسی داخل مخزن را پیدا کند. */
async function ensureFontConf() {
  const xml = `<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "fonts.dtd">
<fontconfig>
  <dir>${FONTS_DIR}</dir>
  <dir>/usr/share/fonts</dir>
  <cachedir>${FONT_CACHE_DIR}</cachedir>
</fontconfig>
`;
  try {
    await mkdir(FONT_CACHE_DIR, { recursive: true });
    await writeFile(FONTCONF_PATH, xml, 'utf8');
  } catch {
    /* اگر نوشتن ممکن نبود، libass با fontsdir کار می‌کند */
  }
}

export const VIDEO_DIR = path.join(os.tmpdir(), 'balsht-videos');
export const VIDEO_TTL_MS = 30 * 60 * 1000;
const MAX_STORED_VIDEOS = 24;

export const WIDTH = 1280;
export const HEIGHT = 720;
const FPS = 24;

const INTRO_SEC = 2.6;
const SCENE_SEC = 2.8;
const OUTRO_SEC = 2.2;

export const MIN_SCENES = 2;
export const MAX_SCENES = 5;
const MAX_TITLE = 48;
const MAX_HEADING = 32;
const MAX_LINE = 110;

export class VideoError extends Error {
  constructor(message, detail = '') {
    super(message);
    this.name = 'VideoError';
    this.detail = detail;
  }
}

/** پاک‌سازی متن کاربر/مدل پیش از رفتن به فایل ASS (جلوگیری از تزریق تگ و خط جدید). */
export function cleanText(value, max) {
  if (typeof value !== 'string') return '';
  const flat = value
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[{}]/g, '')
    .replace(/\\[Nnh]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return flat.slice(0, max);
}

function cleanPrompt(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').trim().slice(0, 600);
}

export function validatePrompt(raw) {
  const prompt = cleanPrompt(raw);
  if (prompt.length < 3) {
    throw new VideoError('برای ساخت ویدیو یک موضوع کوتاه بنویسید (حداقل ۳ نویسه).');
  }
  return prompt;
}

/** اسکریپت جایگزین: اگر مدل در دسترس نبود، ویدیو باز هم ساخته می‌شود. */
export function fallbackScript(prompt) {
  const topic = cleanText(prompt, MAX_LINE) || 'یک موضوع تازه';
  return {
    title: cleanText(topic, MAX_TITLE),
    subtitle: 'ویدیوی کوتاه ساخته‌شده با بالشت',
    scenes: [
      { heading: 'موضوع', line: topic },
      { heading: 'نگاه کوتاه', line: `این ویدیو نگاهی سریع به «${cleanText(topic, 60)}» است.` },
      { heading: 'جمع‌بندی', line: 'برای جزئیات بیشتر، همین موضوع را در چت بالشت بپرسید.' },
    ],
    source: 'fallback',
  };
}

/** اعتبارسنجی و پاک‌سازی اسکریپتی که از مدل یا مرورگر می‌آید. */
export function sanitizeScript(raw, prompt) {
  const fallback = fallbackScript(prompt);
  if (!raw || typeof raw !== 'object') return fallback;

  const title = cleanText(raw.title, MAX_TITLE) || fallback.title;
  const subtitle = cleanText(raw.subtitle, 64) || fallback.subtitle;

  const scenes = [];
  if (Array.isArray(raw.scenes)) {
    for (const scene of raw.scenes) {
      if (!scene || typeof scene !== 'object') continue;
      const heading = cleanText(scene.heading, MAX_HEADING);
      const line = cleanText(scene.line, MAX_LINE);
      if (!line) continue;
      scenes.push({ heading: heading || `صحنه ${scenes.length + 1}`, line });
      if (scenes.length >= MAX_SCENES) break;
    }
  }

  // اگر مدل صحنه‌ی قابل استفادهای نداد، اسکریپت کاملاً از الگوی آماده می‌آید.
  const fromModel = scenes.length > 0;
  while (scenes.length < MIN_SCENES) {
    scenes.push(fallback.scenes[scenes.length % fallback.scenes.length]);
  }

  return {
    title,
    subtitle,
    scenes,
    source: fromModel && raw.source !== 'fallback' ? 'ai' : 'fallback',
  };
}

/** استخراج JSON از پاسخ مدل، حتی وقتی داخل بلوک کد یا متن اضافه پیچیده شده باشد. */
export function parseScriptJson(text) {
  if (typeof text !== 'string') return null;
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  const slice = text.slice(start, end + 1);
  try {
    return JSON.parse(slice);
  } catch {
    return null;
  }
}

const SCRIPT_INSTRUCTIONS = `تو نویسنده‌ی ویدیوهای کوتاه فارسی برای اپ «بالشت» هستی.
برای موضوعی که کاربر می‌دهد، یک ویدیوی کوتاه عمودی‌نما (۱۶:۹) با ۳ تا ۴ صحنه بنویس.
خروجی را فقط به‌صورت JSON خام و بدون توضیح اضافه بده، دقیقاً با این ساختار:
{"title":"عنوان کوتاه ویدیو","subtitle":"یک خط توضیح","scenes":[{"heading":"تیتر کوتاه صحنه","line":"یک جمله‌ی روشن و قابل نمایش روی تصویر"}]}
قواعد:
- همه‌ی متن‌ها فارسی، روان و بدون مارک‌داون باشند.
- عنوان حداکثر ۴۰ نویسه، تیتر صحنه حداکثر ۲۵ نویسه، هر جمله حداکثر ۹۰ نویسه.
- جمله‌ها کوتاه و قابل خواندن روی صفحه باشند؛ شماره‌گذاری و ایموجی نگذار.`;

/** گرفتن اسکریپت از مدل؛ در صورت خطا اسکریپت جایگزین برمی‌گردد. */
export async function generateScript({ prompt, persona = 'friendly', signal } = {}) {
  const safePrompt = validatePrompt(prompt);
  try {
    const answer = await collectChat({
      messages: [
        { role: 'user', content: `${SCRIPT_INSTRUCTIONS}\n\nموضوع ویدیو: ${safePrompt}` },
      ],
      persona,
      signal,
      maxChars: 1500,
    });
    const parsed = parseScriptJson(answer);
    if (!parsed) throw new VideoError('اسکریپت ویدیو قابل خواندن نبود.', answer.slice(0, 200));
    return sanitizeScript(parsed, safePrompt);
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    if (error instanceof ProviderError || error instanceof VideoError) {
      return sanitizeScript(null, safePrompt);
    }
    throw error;
  }
}

/** محاسبه‌ی زمان‌بندی صحنه‌ها و طول کل ویدیو. */
export function timeline(script) {
  const scenes = script?.scenes ?? [];
  const sceneCount = Math.max(MIN_SCENES, scenes.length);
  const total = INTRO_SEC + sceneCount * SCENE_SEC + OUTRO_SEC;
  return {
    introStart: 0.2,
    introEnd: INTRO_SEC,
    sceneStart: INTRO_SEC,
    sceneSec: SCENE_SEC,
    outroStart: INTRO_SEC + sceneCount * SCENE_SEC,
    total: Number(total.toFixed(2)),
    sceneCount,
  };
}

function assTime(seconds) {
  const safe = Math.max(0, seconds);
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = Math.floor(safe % 60);
  const cs = Math.round((safe - Math.floor(safe)) * 100);
  const csFixed = cs === 100 ? 99 : cs;
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(csFixed).padStart(2, '0')}`;
}

const ASS_HEADER = `[Script Info]
ScriptType: v4.00+
PlayResX: ${WIDTH}
PlayResY: ${HEIGHT}
WrapStyle: 2
ScaledBorderAndShadow: yes
YCbCr Matrix: TV.601

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Title,${FONT_FAMILY},76,&H00FFFFFF,&H00FFFFFF,&H00200E0B,&H80000000,-1,0,0,0,100,100,0,0,1,4,3,5,80,80,60,1
Style: Sub,${FONT_FAMILY},36,&H00F0D8C0,&H00FFFFFF,&H00200E0B,&H80000000,0,0,0,0,100,100,0,0,1,3,2,5,80,80,60,1
Style: Head,${FONT_FAMILY},40,&H00EED322,&H00FFFFFF,&H00200E0B,&H80000000,-1,0,0,0,100,100,0,0,1,3,2,5,80,80,60,1
Style: Line,${FONT_FAMILY},52,&H00FFFFFF,&H00FFFFFF,&H00200E0B,&H80000000,-1,0,0,0,100,100,0,0,1,4,3,5,90,90,60,1
Style: Brand,${FONT_FAMILY},26,&H00C8B8A0,&H00FFFFFF,&H00200E0B,&H80000000,0,0,0,0,100,100,0,0,1,2,1,8,40,40,36,1
Style: Foot,${FONT_FAMILY},28,&H00E6DCD0,&H00FFFFFF,&H00200E0B,&H80000000,0,0,0,0,100,100,0,0,1,3,2,2,60,60,40,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;

/** شکستن جمله‌ی بلند به حداکثر دو خط برای خوانایی روی تصویر. */
export function wrapLine(text, maxChars = 42) {
  const words = String(text).split(' ').filter(Boolean);
  const lines = [];
  let current = '';
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (candidate.length > maxChars && current) {
      lines.push(current);
      current = word;
    } else {
      current = candidate;
    }
  }
  if (current) lines.push(current);
  return lines.slice(0, 3).join('\\N');
}

/** ساخت فایل ASS از اسکریپت. */
export function buildAss(script) {
  const t = timeline(script);
  const events = [];

  const title = wrapLine(script.title, 24);
  const subtitle = wrapLine(script.subtitle, 46);

  events.push(
    `Dialogue: 0,${assTime(t.introStart)},${assTime(t.introEnd)},Brand,,0,0,0,,{\\pos(${WIDTH / 2},44)\\fad(300,200)}بالشت — ساخت ویدیو با هوش مصنوعی`,
  );
  events.push(
    `Dialogue: 0,${assTime(t.introStart)},${assTime(t.introEnd)},Title,,0,0,0,,{\\pos(${WIDTH / 2},300)\\fad(400,350)}${title}`,
  );
  events.push(
    `Dialogue: 0,${assTime(t.introStart + 0.3)},${assTime(t.introEnd)},Sub,,0,0,0,,{\\pos(${WIDTH / 2},420)\\fad(500,350)}${subtitle}`,
  );

  script.scenes.forEach((scene, index) => {
    const start = t.sceneStart + index * t.sceneSec;
    const end = start + t.sceneSec;
    events.push(
      `Dialogue: 0,${assTime(start)},${assTime(end)},Brand,,0,0,0,,{\\pos(${WIDTH / 2},44)\\fad(200,200)}بالشت`,
    );
    events.push(
      `Dialogue: 0,${assTime(start)},${assTime(end)},Head,,0,0,0,,{\\pos(${WIDTH / 2},250)\\fad(280,240)}${wrapLine(scene.heading, 26)}`,
    );
    events.push(
      `Dialogue: 0,${assTime(start)},${assTime(end)},Line,,0,0,0,,{\\pos(${WIDTH / 2},390)\\fad(320,260)}${wrapLine(scene.line, 34)}`,
    );
  });

  const outroEnd = t.outroStart + OUTRO_SEC;
  events.push(
    `Dialogue: 0,${assTime(t.outroStart)},${assTime(outroEnd)},Title,,0,0,0,,{\\pos(${WIDTH / 2},300)\\fad(400,400)}بالشت`,
  );
  events.push(
    `Dialogue: 0,${assTime(t.outroStart + 0.2)},${assTime(outroEnd)},Foot,,0,0,0,,{\\pos(${WIDTH / 2},410)\\fad(500,400)}چت باز با هوش مصنوعی — بدون ثبت‌نام`,
  );

  return `${ASS_HEADER}${events.join('\n')}\n`;
}

function escapeFilterPath(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/:/g, '\\:').replace(/'/g, "\\'");
}

function runFfmpeg(args, { cwd, signal } = {}) {
  return new Promise((resolve, reject) => {
    let stderr = '';
    let child;
    try {
      child = spawn(FFMPEG_BIN, args, {
        cwd,
        signal,
        stdio: ['ignore', 'ignore', 'pipe'],
        env: { ...process.env, FONTCONFIG_FILE: FONTCONF_PATH, FONTCONFIG_PATH: undefined },
      });
    } catch (error) {
      reject(new VideoError('ffmpeg روی این سرور در دسترس نیست.', String(error?.message || error)));
      return;
    }
    child.stderr?.on('data', (chunk) => {
      stderr += chunk.toString();
      if (stderr.length > 6000) stderr = stderr.slice(-6000);
    });
    child.on('error', (error) => {
      reject(
        error?.code === 'ENOENT'
          ? new VideoError('ffmpeg روی این سرور نصب نیست، پس ساخت ویدیو ممکن نیست.')
          : new VideoError('اجرای ffmpeg ناموفق بود.', String(error?.message || error)),
      );
    });
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new VideoError('رندر ویدیو ناموفق بود. دوباره تلاش کنید.', stderr.slice(-1200)));
    });
  });
}

let ffmpegCheck = null;
/** بررسی یک‌باره‌ی موجود بودن ffmpeg و پشتیبانی libass. */
export function ffmpegStatus() {
  if (!ffmpegCheck) {
    ffmpegCheck = new Promise((resolve) => {
      let output = '';
      let child;
      try {
        child = spawn(FFMPEG_BIN, ['-hide_banner', '-version'], { stdio: ['ignore', 'pipe', 'pipe'] });
      } catch {
        resolve({ available: false, version: '', libass: false });
        return;
      }
      child.stdout?.on('data', (chunk) => {
        output += chunk.toString();
      });
      child.stderr?.on('data', (chunk) => {
        output += chunk.toString();
      });
      child.on('error', () => resolve({ available: false, version: '', libass: false }));
      child.on('close', (code) => {
        const version = output.split('\n')[0]?.replace('ffmpeg version ', '').slice(0, 40) || '';
        resolve({ available: code === 0, version, libass: /--enable-libass/.test(output) });
      });
    });
  }
  return ffmpegCheck;
}

// رندر روی یک vCPU انجام می‌شود؛ درخواست‌ها را پشت سر هم اجرا می‌کنیم.
let queue = Promise.resolve();
function enqueue(task) {
  const run = queue.then(task, task);
  queue = run.catch(() => {});
  return run;
}

async function ensureDir() {
  await mkdir(VIDEO_DIR, { recursive: true });
}

/** پاک‌سازی ویدیوهای منقضی و محدودکردن تعداد فایل‌های روی دیسک. */
export async function cleanupVideos(now = Date.now()) {
  await ensureDir();
  let entries;
  try {
    entries = await readdir(VIDEO_DIR, { withFileTypes: true });
  } catch {
    return 0;
  }
  const dirs = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const full = path.join(VIDEO_DIR, entry.name);
    try {
      const info = await stat(full);
      dirs.push({ full, mtime: info.mtimeMs });
    } catch {
      /* نادیده بگیر */
    }
  }
  dirs.sort((a, b) => b.mtime - a.mtime);
  let removed = 0;
  for (const [index, dir] of dirs.entries()) {
    const expired = now - dir.mtime > VIDEO_TTL_MS;
    if (expired || index >= MAX_STORED_VIDEOS) {
      await rm(dir.full, { recursive: true, force: true }).catch(() => {});
      removed += 1;
    }
  }
  return removed;
}

const sweeper = setInterval(() => {
  cleanupVideos().catch(() => {});
}, 5 * 60 * 1000);
sweeper.unref?.();

/**
 * رندر یک ویدیوی MP4 واقعی از اسکریپت.
 * @returns {Promise<{id: string, fileName: string, filePath: string, durationSec: number, bytes: number, renderMs: number}>}
 */
export function renderVideo({ script, signal } = {}) {
  const safeScript = sanitizeScript(script, script?.title || 'ویدیوی بالشت');
  return enqueue(async () => {
    const status = await ffmpegStatus();
    if (!status.available) {
      throw new VideoError('ffmpeg روی این سرور در دسترس نیست، پس ساخت ویدیو ممکن نیست.');
    }

    await ensureDir();
    await ensureFontConf();
    // شناسه‌ی کوچک و امن برای URL (فقط حروف کوچک و رقم).
    const id = `v-${randomBytes(6).toString('hex')}`;
    const dir = path.join(VIDEO_DIR, id);
    await mkdir(dir, { recursive: true });
    const assPath = path.join(dir, 'overlay.ass');
    const outPath = path.join(dir, 'balsht.mp4');
    const duration = timeline(safeScript).total;

    await writeFile(assPath, buildAss(safeScript), 'utf8');

    const bgPath = path.join(dir, 'background.png');

    // پس‌زمینه یک‌بار ساخته می‌شود؛ تولید گرادیان و ویگنیت در هر فریم روی یک vCPU
    // بیشترین زمان رندر را می‌گرفت و ظاهر نهایی هم تغییر نمی‌کند.
    const bgFilters = [
      `drawbox=x=0:y=${HEIGHT - 10}:w=iw:h=10:color=0x22d3ee@0.22:t=fill`,
      'vignette=PI/5',
    ].join(',');

    await runFfmpeg(
      [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        `gradients=s=${WIDTH}x${HEIGHT}:c0=0x0b0d17:c1=0x241a52:c2=0x0f3b4a:c3=0x3b1250:n=4:type=radial`,
        '-frames:v',
        '1',
        '-vf',
        bgFilters,
        bgPath,
      ],
      { cwd: dir, signal },
    );

    const filters = [
      `subtitles=overlay.ass:fontsdir=${escapeFilterPath(FONTS_DIR)}`,
      'format=yuv420p',
    ].join(',');

    const args = [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-loop',
      '1',
      '-framerate',
      String(FPS),
      '-i',
      bgPath,
      '-f',
      'lavfi',
      '-i',
      'anullsrc=r=44100:cl=stereo',
      '-vf',
      filters,
      '-t',
      String(duration),
      '-r',
      String(FPS),
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '25',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-b:a',
      '64k',
      '-shortest',
      '-movflags',
      '+faststart',
      outPath,
    ];

    const started = Date.now();
    try {
      await runFfmpeg(args, { cwd: dir, signal });
    } catch (error) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      throw error;
    }

    const info = await stat(outPath);
    if (!info.size) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      throw new VideoError('فایل ویدیو خالی ساخته شد. دوباره تلاش کنید.');
    }

    return {
      id,
      fileName: `${slug(safeScript.title) || 'balsht'}.mp4`,
      filePath: outPath,
      durationSec: duration,
      bytes: info.size,
      renderMs: Date.now() - started,
      script: safeScript,
    };
  });
}

function slug(value) {
  return cleanText(value, 40)
    .replace(/[\\/:*?"<>|]/g, '')
    .replace(/\s+/g, '-')
    .slice(0, 40);
}

/** مسیر امن فایل ویدیو با شناسه. */
export function videoFilePath(id) {
  if (typeof id !== 'string' || !/^v-[a-z0-9]{6,24}$/.test(id)) return null;
  return path.join(VIDEO_DIR, id, 'balsht.mp4');
}
