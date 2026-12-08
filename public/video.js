/**
 * استودیو ویدیوی بالشت (سمت مرورگر).
 *
 * جریان کار: موضوع را می‌گیرد → سرور اسکریپت را با هوش مصنوعی می‌نویسد و با ffmpeg
 * یک فایل MP4 واقعی می‌سازد → همان‌جا در صفحه پخش و قابل دانلود می‌شود.
 */

const $ = (selector) => document.querySelector(selector);

const els = {
  open: $('#videoBtn'),
  cta: $('#videoCta'),
  studio: $('#studio'),
  close: $('#studioClose'),
  form: $('#studioForm'),
  prompt: $('#videoPrompt'),
  ideas: $('#videoIdeas'),
  submit: $('#videoMake'),
  hint: $('#videoHint'),
  status: $('#videoStatus'),
  result: $('#videoResult'),
  player: $('#videoPlayer'),
  download: $('#videoDownload'),
  again: $('#videoAgain'),
  meta: $('#videoMeta'),
  scenes: $('#videoScenes'),
  toast: $('#toast'),
};

const IDEAS = [
  'سه راه ساده برای تمرکز بیشتر در کار',
  'چطور در پنج دقیقه یک ایمیل حرفه‌ای بنویسیم',
  'جاوااسکریپت در یک نگاه: از صفر تا اولین برنامه',
  'چهار نکته برای خواب بهتر',
];

const state = {
  busy: false,
  currentUrl: '',
};

function toast(message) {
  if (!els.toast) return;
  els.toast.textContent = message;
  els.toast.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => {
    els.toast.hidden = true;
  }, 3200);
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} کیلوبایت`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} مگابایت`;
}

function setStatus(text, { spinner = true } = {}) {
  if (!els.status) return;
  els.status.hidden = false;
  els.status.innerHTML = '';
  const row = document.createElement('div');
  row.className = 'studio-step';
  if (spinner) {
    const dot = document.createElement('span');
    dot.className = 'studio-spinner';
    dot.setAttribute('aria-hidden', 'true');
    row.appendChild(dot);
  }
  const label = document.createElement('span');
  label.textContent = text;
  row.appendChild(label);
  els.status.appendChild(row);
}

function clearStatus() {
  if (els.status) {
    els.status.hidden = true;
    els.status.innerHTML = '';
  }
}

function renderScenes(scenes) {
  if (!els.scenes) return;
  els.scenes.innerHTML = '';
  if (!Array.isArray(scenes) || !scenes.length) return;
  scenes.forEach((scene, index) => {
    const item = document.createElement('li');
    const head = document.createElement('strong');
    head.textContent = scene.heading || `صحنه ${index + 1}`;
    const line = document.createElement('span');
    line.textContent = scene.line;
    item.append(head, line);
    els.scenes.appendChild(item);
  });
}

function setBusy(busy) {
  state.busy = busy;
  if (els.submit) {
    els.submit.disabled = busy;
    els.submit.textContent = busy ? 'در حال ساخت…' : 'ساخت ویدیو';
  }
  if (els.prompt) els.prompt.disabled = busy;
}

function openStudio() {
  if (!els.studio) return;
  els.studio.hidden = false;
  document.body.classList.add('studio-open');
  requestAnimationFrame(() => els.prompt?.focus());
}

function closeStudio() {
  if (!els.studio || state.busy) return;
  els.studio.hidden = true;
  document.body.classList.remove('studio-open');
  els.open?.focus();
}

/** خواندن پاسخ SSE از سرور و اجرای callback برای هر رویداد. */
async function readEvents(response, onEvent) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let index = buffer.indexOf('\n\n');
    while (index !== -1) {
      const chunk = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      index = buffer.indexOf('\n\n');
      for (const line of chunk.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        try {
          onEvent(JSON.parse(trimmed.slice(5).trim()));
        } catch {
          /* رویداد ناخوانا را نادیده بگیر */
        }
      }
    }
  }
}

function showResult(video) {
  clearStatus();
  if (els.result) els.result.hidden = false;
  if (els.player) {
    state.currentUrl = video.url;
    els.player.src = video.url;
    els.player.load();
  }
  if (els.download) {
    els.download.href = video.downloadUrl || video.url;
    els.download.setAttribute('download', video.fileName || 'balsht.mp4');
  }
  if (els.meta) {
    const parts = [
      `«${video.title}»`,
      `${video.durationSec} ثانیه`,
      formatBytes(video.bytes),
      `اسکریپت: ${video.source === 'ai' ? 'هوش مصنوعی' : 'الگوی آماده'}`,
    ].filter(Boolean);
    els.meta.textContent = parts.join(' • ');
  }
  renderScenes(video.scenes);
}

async function makeVideo(event) {
  event?.preventDefault?.();
  if (state.busy) return;

  const prompt = els.prompt?.value.trim() || '';
  if (prompt.length < 3) {
    toast('یک موضوع کوتاه برای ویدیو بنویسید.');
    els.prompt?.focus();
    return;
  }

  setBusy(true);
  if (els.result) els.result.hidden = true;
  if (els.scenes) els.scenes.innerHTML = '';
  setStatus('نوشتن اسکریپت ویدیو…');

  try {
    const response = await fetch('/api/video', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt, persona: document.querySelector('#personaPicker [aria-checked="true"]')?.dataset.persona || 'friendly' }),
    });

    if (!response.ok || !response.body) {
      let message = 'ساخت ویدیو ناموفق بود.';
      try {
        const data = await response.json();
        if (data?.error) message = data.error;
      } catch {
        /* پاسخ غیر JSON */
      }
      throw new Error(message);
    }

    let failed = false;
    await readEvents(response, (data) => {
      if (data.error) {
        failed = true;
        clearStatus();
        toast(data.error);
        return;
      }
      if (data.step === 'script') setStatus(data.message || 'نوشتن اسکریپت ویدیو…');
      if (data.step === 'render') {
        setStatus(data.message || 'رندر ویدیو…');
        renderScenes(data.script?.scenes);
      }
      if (data.step === 'done' && data.video) showResult(data.video);
    });

    if (failed) return;
    if (els.result?.hidden) {
      clearStatus();
      toast('ویدیو ساخته نشد. دوباره تلاش کنید.');
    }
  } catch (error) {
    clearStatus();
    toast(error?.message || 'ساخت ویدیو ناموفق بود.');
  } finally {
    setBusy(false);
  }
}

function initStudio() {
  if (!els.studio || !els.form) return;

  if (els.ideas) {
    IDEAS.forEach((idea) => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'studio-chip';
      chip.textContent = idea;
      chip.addEventListener('click', () => {
        if (state.busy) return;
        els.prompt.value = idea;
        els.prompt.focus();
      });
      els.ideas.appendChild(chip);
    });
  }

  els.open?.addEventListener('click', openStudio);
  els.cta?.addEventListener('click', openStudio);
  els.close?.addEventListener('click', closeStudio);
  els.studio.querySelector('[data-close-studio]')?.addEventListener('click', closeStudio);
  els.form.addEventListener('submit', makeVideo);
  els.again?.addEventListener('click', () => {
    if (els.result) els.result.hidden = true;
    clearStatus();
    els.prompt?.focus();
  });
  els.prompt?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      makeVideo();
    }
  });

  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !els.studio.hidden) closeStudio();
  });
}

initStudio();
