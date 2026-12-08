import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import {
  PERSONAS,
  ValidationError,
  buildMessages,
  normalizePersona,
  prepareMessages,
  systemPrompt,
} from '../lib/ai.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PORT = 3457;
const base = `http://127.0.0.1:${PORT}`;
let server;

/* ----------------------------- unit: lib/ai ----------------------------- */

test('prepareMessages پیام‌های خالی را حذف می‌کند', () => {
  const result = prepareMessages([
    { role: 'user', content: '  سلام  ' },
    { role: 'assistant', content: '' },
    { role: 'system', content: 'نباید عبور کند' },
    { role: 'assistant', content: 'سلام! چطور کمکت کنم؟' },
    { role: 'user', content: 'خوبم' },
  ]);

  assert.deepEqual(result, [
    { role: 'user', content: 'سلام' },
    { role: 'assistant', content: 'سلام! چطور کمکت کنم؟' },
    { role: 'user', content: 'خوبم' },
  ]);
});

test('prepareMessages ورودی نامعتبر را رد می‌کند', () => {
  assert.throws(() => prepareMessages([]), ValidationError);
  assert.throws(() => prepareMessages(null), ValidationError);
  assert.throws(() => prepareMessages([{ role: 'assistant', content: 'سلام' }]), ValidationError);
  assert.throws(() => prepareMessages([{ role: 'user', content: 'a'.repeat(9000) }]), ValidationError);
});

test('prepareMessages فقط آخرین پیام‌ها را نگه می‌دارد', () => {
  const history = [];
  for (let i = 0; i < 31; i += 1) {
    history.push({ role: i % 2 === 0 ? 'user' : 'assistant', content: `پیام ${i}` });
  }
  const result = prepareMessages(history);
  assert.equal(result.length, 24);
  assert.equal(result[result.length - 1].role, 'user');
  assert.equal(result[result.length - 1].content, 'پیام 30');
});

test('buildMessages پرامپت سیستم و لحن را اضافه می‌کند', () => {
  const messages = buildMessages([{ role: 'user', content: 'سلام' }], 'creative');
  assert.equal(messages.length, 2);
  assert.equal(messages[0].role, 'system');
  assert.match(messages[0].content, /بالشت/);
  assert.match(messages[0].content, /خلاق/);
});

test('normalizePersona مقدار نامعتبر را به friendly برمی‌گرداند', () => {
  assert.equal(normalizePersona('creative'), 'creative');
  assert.equal(normalizePersona('unknown'), 'friendly');
  assert.equal(normalizePersona(undefined), 'friendly');
  assert.equal(PERSONAS.length, 3);
  assert.match(systemPrompt('precise'), /فشرده|حرفه‌ای/);
});

/* ----------------------------- integration: server ----------------------------- */

before(async () => {
  server = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: { ...process.env, PORT: String(PORT), NODE_ENV: 'test' },
    stdio: 'ignore',
  });

  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${base}/api/health`);
      if (response.ok) return;
    } catch {
      /* سرور هنوز بالا نیامده */
    }
    await delay(200);
  }
  throw new Error('سرور در زمان انتظار بالا نیامد');
});

after(() => {
  server?.kill('SIGTERM');
});

test('GET /api/health وضعیت برنامه و ارائه‌دهنده را برمی‌گرداند', async () => {
  const response = await fetch(`${base}/api/health`);
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.ok, true);
  assert.equal(data.app, 'بالشت');
  assert.ok(typeof data.provider === 'string' && data.provider.length > 0);
  assert.ok(typeof data.model === 'string' && data.model.length > 0);
});

test('GET / صفحه چت را سرو می‌کند', async () => {
  const response = await fetch(`${base}/`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') || '', /text\/html/);
  const html = await response.text();
  assert.match(html, /بالشت/);
  assert.match(html, /app\.js/);
  assert.match(html, /dir="rtl"/);
});

test('فایل‌های استاتیک با نوع درست سرو می‌شوند', async () => {
  const css = await fetch(`${base}/styles.css`);
  assert.equal(css.status, 200);
  assert.match(css.headers.get('content-type') || '', /text\/css/);

  const js = await fetch(`${base}/app.js`);
  assert.equal(js.status, 200);
  assert.match(js.headers.get('content-type') || '', /javascript/);
});

test('POST /api/chat برای ورودی خالی خطای ۴۰۰ می‌دهد', async () => {
  const response = await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages: [] }),
  });
  assert.equal(response.status, 400);
  const data = await response.json();
  assert.ok(data.error);
});

test('POST /api/chat وقتی آخرین پیام از دستیار است خطا می‌دهد', async () => {
  const response = await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'assistant', content: 'سلام' }] }),
  });
  assert.equal(response.status, 400);
});

test('مسیر ناشناخته /api به ۴۰۴ و مسیر صفحه به HTML برمی‌گردد', async () => {
  const api = await fetch(`${base}/api/unknown`);
  assert.equal(api.status, 404);

  const page = await fetch(`${base}/some/chat/page`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type') || '', /text\/html/);
});
