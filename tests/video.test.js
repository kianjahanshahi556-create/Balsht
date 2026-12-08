import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { rm, stat } from 'node:fs/promises';
import path from 'node:path';

import {
  VideoError,
  buildAss,
  cleanText,
  fallbackScript,
  ffmpegStatus,
  parseScriptJson,
  renderVideo,
  sanitizeScript,
  timeline,
  validatePrompt,
  videoFilePath,
  wrapLine,
} from '../lib/video.js';

/* ----------------------------- واحد: اسکریپت و متن ----------------------------- */

test('validatePrompt موضوع کوتاه را رد و موضوع درست را پاک‌سازی می‌کند', () => {
  assert.throws(() => validatePrompt(''), VideoError);
  assert.throws(() => validatePrompt('  ab '), VideoError);
  assert.throws(() => validatePrompt(null), VideoError);
  assert.equal(validatePrompt('  سه   راه برای تمرکز  '), 'سه راه برای تمرکز');
});

test('cleanText تگ‌های ASS و خط جدید را حذف می‌کند', () => {
  assert.equal(cleanText('سلام\n{world}\\Nخوبی', 60), 'سلام world خوبی');
  assert.equal(cleanText('a'.repeat(80), 10), 'a'.repeat(10));
  assert.equal(cleanText(undefined, 10), '');
});

test('parseScriptJson خروجی JSON مدل را از متن اضافه بیرون می‌کشد', () => {
  const raw = '```json\n{"title":"عنوان","scenes":[{"heading":"یک","line":"متن"}]}\n```';
  const parsed = parseScriptJson(raw);
  assert.equal(parsed.title, 'عنوان');
  assert.equal(parsed.scenes.length, 1);
  assert.equal(parseScriptJson('بدون جیسون'), null);
  assert.equal(parseScriptJson('{"broken": '), null);
});

test('sanitizeScript اسکریپت نامعتبر را به الگوی جایگزین تبدیل می‌کند', () => {
  const script = sanitizeScript({ title: '', scenes: [] }, 'موضوع آزمون');
  assert.ok(script.title.length > 0);
  assert.ok(script.scenes.length >= 2);
  assert.equal(script.source, 'fallback');

  const big = sanitizeScript(
    {
      title: 'x'.repeat(200),
      subtitle: 'y'.repeat(200),
      scenes: Array.from({ length: 12 }, (_, i) => ({ heading: 'h'.repeat(100), line: `خط ${i}` })),
    },
    'موضوع',
  );
  assert.equal(big.scenes.length, 5);
  assert.ok(big.title.length <= 48);
  assert.equal(big.source, 'ai');
});

test('fallbackScript همیشه اسکریپت قابل رندر می‌سازد', () => {
  const script = fallbackScript('یک موضوع تازه');
  assert.equal(script.scenes.length, 3);
  assert.ok(script.title.length > 0);
  const t = timeline(script);
  assert.ok(t.total > 8 && t.total < 30);
});

test('timeline طول ویدیو را از تعداد صحنه‌ها حساب می‌کند', () => {
  const two = timeline({ scenes: [{ line: 'a' }, { line: 'b' }] });
  const four = timeline({ scenes: [{ line: 'a' }, { line: 'b' }, { line: 'c' }, { line: 'd' }] });
  assert.ok(four.total > two.total);
  assert.equal(four.sceneCount, 4);
  assert.equal(two.sceneCount, 2);
});

test('wrapLine متن بلند را برای نمایش چندخطی می‌شکند', () => {
  const wrapped = wrapLine('یک دو سه چهار پنج شش هفت هشت نه ده', 12);
  assert.match(wrapped, /\\N/);
});

test('buildAss زمان‌بندی، فید و متن صحنه‌ها را می‌سازد', () => {
  const script = sanitizeScript(
    { title: 'عنوان آزمون', subtitle: 'زیرنویس', scenes: [{ heading: 'یک', line: 'سلام دنیا' }, { heading: 'دو', line: 'پایان' }] },
    'موضوع',
  );
  const ass = buildAss(script);
  assert.match(ass, /\[Script Info\]/);
  assert.match(ass, /PlayResX: 1280/);
  assert.match(ass, /Style: Title,Vazirmatn/);
  assert.match(ass, /Dialogue: 0,/);
  assert.match(ass, /\\fad\(/);
  assert.match(ass, /سلام دنیا/);
  assert.ok(!ass.includes('{world}'));
  // تعداد رویدادها: ۳ (اینترو) + ۳ به‌ازای هر صحنه + ۲ (اوترو)
  const dialogueCount = ass.split('Dialogue:').length - 1;
  assert.equal(dialogueCount, 3 + script.scenes.length * 3 + 2);
});

test('videoFilePath شناسه‌های مشکوک را رد می‌کند', () => {
  assert.equal(videoFilePath('../etc/passwd'), null);
  assert.equal(videoFilePath('v-../../secret'), null);
  assert.equal(videoFilePath(''), null);
  assert.match(videoFilePath('v-abc12345'), /balsht\.mp4$/);
});

/* ----------------------------- یکپارچه: رندر واقعی MP4 ----------------------------- */

let rendered = null;

after(async () => {
  if (rendered?.filePath) {
    await rm(path.dirname(rendered.filePath), { recursive: true, force: true });
  }
});

test('renderVideo یک فایل MP4 واقعی با H.264 می‌سازد', async (t) => {
  const status = await ffmpegStatus();
  if (!status.available) {
    t.skip('ffmpeg در این محیط نصب نیست');
    return;
  }

  const script = sanitizeScript(
    {
      title: 'آزمون ساخت ویدیو',
      subtitle: 'بالشت ویدیو می‌سازد',
      scenes: [
        { heading: 'صحنه یک', line: 'این یک ویدیوی واقعی است.' },
        { heading: 'صحنه دو', line: 'خروجی MP4 قابل پخش است.' },
      ],
    },
    'آزمون',
  );

  rendered = await renderVideo({ script });

  assert.ok(rendered.bytes > 5000, 'فایل ویدیو باید حجم داشته باشد');
  assert.match(rendered.id, /^v-[a-z0-9]{6,}$/);

  const info = await stat(rendered.filePath);
  assert.equal(info.size, rendered.bytes);

  const probe = spawnSync(
    'ffprobe',
    [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=codec_name,width,height,pix_fmt',
      '-show_entries',
      'format=duration,format_name',
      '-of',
      'json',
      rendered.filePath,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(probe.status, 0, probe.stderr);
  const parsed = JSON.parse(probe.stdout);
  const stream = parsed.streams[0];
  assert.equal(stream.codec_name, 'h264');
  assert.equal(stream.width, 1280);
  assert.equal(stream.height, 720);
  assert.equal(stream.pix_fmt, 'yuv420p');
  assert.ok(Number(parsed.format.duration) > 5, 'طول ویدیو باید بیش از ۵ ثانیه باشد');
  assert.match(parsed.format.format_name, /mp4/);
});

test('فریم ویدیو متن روشن روی پس‌زمینه دارد (متن رندر شده است)', async (t) => {
  if (!rendered?.filePath) {
    t.skip('رندر ویدیو در دسترس نیست');
    return;
  }

  const framePath = path.join(path.dirname(rendered.filePath), 'frame.png');
  const extract = spawnSync(
    'ffmpeg',
    ['-y', '-hide_banner', '-loglevel', 'error', '-ss', '1.5', '-i', rendered.filePath, '-frames:v', '1', framePath],
    { encoding: 'utf8' },
  );
  if (extract.status !== 0) {
    t.skip(`استخراج فریم ممکن نبود: ${extract.stderr}`);
    return;
  }

  const measure = spawnSync('convert', [framePath, '-threshold', '90%', '-format', '%[fx:mean]', 'info:'], {
    encoding: 'utf8',
  });
  if (measure.status !== 0) {
    t.skip('ImageMagick برای سنجش فریم در دسترس نیست');
    return;
  }
  const brightRatio = Number(measure.stdout);
  assert.ok(brightRatio > 0.001, `نسبت پیکسل‌های روشن (متن) باید بیشتر از صفر باشد، دریافت شد: ${brightRatio}`);
  assert.ok(brightRatio < 0.5, 'فریم نباید کاملاً سفید باشد');
});
