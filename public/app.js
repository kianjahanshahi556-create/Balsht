const STORAGE_KEY = 'balsht.v1';
const MAX_INPUT = 8000;

const SUGGESTIONS = [
  { title: 'یک برنامه ۷ روزه برای یادگیری جاوااسکریپت بنویس', sub: 'آموزش قدم‌به‌قدم' },
  { title: 'یک ایمیل مؤدبانه برای درخواست مرخصی بنویس', sub: 'نوشتن حرفه‌ای' },
  { title: 'تفاوت هوش مصنوعی و یادگیری ماشین را ساده توضیح بده', sub: 'توضیح مفهوم' },
  { title: 'چند ایده برای اسم یک کافه کوچک پیشنهاد بده', sub: 'ایده‌پردازی' },
];

const $ = (selector, root = document) => root.querySelector(selector);

const els = {
  app: $('#app'),
  sidebar: $('#sidebar'),
  sidebarClose: $('#sidebarClose'),
  menuBtn: $('#menuBtn'),
  overlay: $('#overlay'),
  newChat: $('#newChat'),
  clearAll: $('#clearAll'),
  convList: $('#convList'),
  statusDot: $('#statusDot'),
  statusText: $('#statusText'),
  convTitle: $('#convTitle'),
  personaPicker: $('#personaPicker'),
  themeToggle: $('#themeToggle'),
  chatScroll: $('#chatScroll'),
  welcome: $('#welcome'),
  suggestions: $('#suggestions'),
  messages: $('#messages'),
  composer: $('#composer'),
  input: $('#input'),
  sendBtn: $('#sendBtn'),
  stopBtn: $('#stopBtn'),
  toast: $('#toast'),
};

/* ------------------------------ state ------------------------------ */

function emptyState() {
  return { conversations: [], activeId: null, persona: 'friendly', theme: null };
}

function loadState() {
  const base = emptyState();
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return base;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return base;
    return {
      conversations: Array.isArray(parsed.conversations)
        ? parsed.conversations.filter((c) => c && typeof c.id === 'string' && Array.isArray(c.messages))
        : [],
      activeId: typeof parsed.activeId === 'string' ? parsed.activeId : null,
      persona: ['friendly', 'precise', 'creative'].includes(parsed.persona) ? parsed.persona : 'friendly',
      theme: parsed.theme === 'light' || parsed.theme === 'dark' ? parsed.theme : null,
    };
  } catch {
    return base;
  }
}

const state = loadState();

function saveState() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    /* حافظه پر است یا دسترسی نداریم؛ چت همچنان کار می‌کند */
  }
}

const streaming = { active: false, controller: null, convId: null, msg: null, frame: 0 };

function getActive() {
  return state.conversations.find((c) => c.id === state.activeId) || null;
}

function makeId() {
  return `c_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

/* ------------------------------ helpers ------------------------------ */

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderInline(text) {
  const tokens = [];
  const stash = (html) => {
    tokens.push(html);
    return `\u0001${tokens.length - 1}\u0001`;
  };

  let out = text;
  out = out.replace(/`([^`\n]+)`/g, (_, code) => stash(`<code>${code}</code>`));
  out = out.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) =>
    stash(`<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`),
  );
  out = out.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/__([^_\n]+)__/g, '<strong>$1</strong>');
  out = out.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
  out = out.replace(/(^|[\s(«"'])\*([^*\n]+)\*(?=$|[\s.,،؛:!?)»"'])/g, '$1<em>$2</em>');
  out = out.replace(
    /(https?:\/\/[^\s<"\u0001]+)/g,
    (url) => `<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`,
  );
  out = out.replace(/\u0001(\d+)\u0001/g, (_, index) => tokens[Number(index)] ?? '');
  return out;
}

function renderMarkdown(source) {
  const normalized = String(source ?? '').replace(/\r\n?/g, '\n');
  const blocks = [];

  const withBlocks = normalized.replace(/```([^\n`]*)\n?([\s\S]*?)```/g, (_, lang, code) => {
    const language = (lang || '').trim().split(/\s+/)[0] || 'code';
    blocks.push(
      `<div class="code-block"><div class="code-head"><span>${escapeHtml(language)}</span>` +
        `<button type="button" class="code-copy">کپی</button></div>` +
        `<pre><code>${escapeHtml(code.replace(/\n+$/, ''))}</code></pre></div>`,
    );
    return `\n\u0000BLOCK${blocks.length - 1}\u0000\n`;
  });

  const lines = escapeHtml(withBlocks).split('\n');
  const html = [];
  let paragraph = [];
  let quote = [];
  let listType = null;

  const flushParagraph = () => {
    if (!paragraph.length) return;
    html.push(`<p>${renderInline(paragraph.join('<br>'))}</p>`);
    paragraph = [];
  };
  const flushList = () => {
    if (!listType) return;
    html.push(`</${listType}>`);
    listType = null;
  };
  const flushQuote = () => {
    if (!quote.length) return;
    html.push(`<blockquote>${renderInline(quote.join('<br>'))}</blockquote>`);
    quote = [];
  };
  const flushAll = () => {
    flushParagraph();
    flushList();
    flushQuote();
  };

  for (const rawLine of lines) {
    const line = rawLine.replace(/\s+$/, '');
    const block = line.match(/^\u0000BLOCK(\d+)\u0000$/);
    if (block) {
      flushAll();
      html.push(blocks[Number(block[1])] ?? '');
      continue;
    }
    if (!line.trim()) {
      flushAll();
      continue;
    }

    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      flushAll();
      const level = Math.min(heading[1].length, 4);
      html.push(`<h${level}>${renderInline(heading[2])}</h${level}>`);
      continue;
    }

    if (/^(-{3,}|\*{3,}|_{3,})$/.test(line.trim())) {
      flushAll();
      html.push('<hr>');
      continue;
    }

    if (/^&gt;\s?/.test(line)) {
      flushParagraph();
      flushList();
      quote.push(line.replace(/^&gt;\s?/, ''));
      continue;
    }
    flushQuote();

    const unordered = line.match(/^\s*[-*+]\s+(.*)$/);
    if (unordered) {
      flushParagraph();
      if (listType !== 'ul') {
        flushList();
        html.push('<ul>');
        listType = 'ul';
      }
      html.push(`<li>${renderInline(unordered[1])}</li>`);
      continue;
    }

    const ordered = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (ordered) {
      flushParagraph();
      if (listType !== 'ol') {
        flushList();
        html.push('<ol>');
        listType = 'ol';
      }
      html.push(`<li>${renderInline(ordered[1])}</li>`);
      continue;
    }

    flushList();
    paragraph.push(line);
  }

  flushAll();
  return html.join('');
}

function timeLabel(ts) {
  if (!ts) return '';
  try {
    return new Date(ts).toLocaleTimeString('fa-IR', { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

function dayLabel(ts) {
  if (!ts) return '';
  const date = new Date(ts);
  const today = new Date();
  const isToday = date.toDateString() === today.toDateString();
  if (isToday) return 'امروز';
  try {
    return new Intl.DateTimeFormat('fa-IR', { month: 'short', day: 'numeric' }).format(date);
  } catch {
    return '';
  }
}

let toastTimer = 0;
function toast(message) {
  els.toast.textContent = message;
  els.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    els.toast.hidden = true;
  }, 2400);
}

function makeTitle(text) {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > 42 ? `${clean.slice(0, 42)}…` : clean || 'گفتگوی تازه';
}

/* ------------------------------ rendering ------------------------------ */

function renderSidebar() {
  els.convList.innerHTML = '';
  if (!state.conversations.length) {
    const empty = document.createElement('p');
    empty.className = 'conv-empty';
    empty.textContent = 'هنوز گفتگویی نساخته‌اید. یک سؤال بپرسید تا اینجا ذخیره شود.';
    els.convList.appendChild(empty);
    return;
  }

  for (const conv of state.conversations) {
    const item = document.createElement('div');
    item.className = `conv-item${conv.id === state.activeId ? ' active' : ''}`;
    item.dataset.id = conv.id;
    item.setAttribute('role', 'button');
    item.tabIndex = 0;

    const main = document.createElement('span');
    main.className = 'conv-item-main';
    const title = document.createElement('span');
    title.className = 'conv-item-title';
    title.textContent = conv.title || 'گفتگوی تازه';
    const time = document.createElement('span');
    time.className = 'conv-item-time';
    time.textContent = dayLabel(conv.updatedAt || conv.createdAt);
    main.append(title, time);

    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'conv-del';
    del.dataset.action = 'delete-conv';
    del.dataset.id = conv.id;
    del.setAttribute('aria-label', 'حذف گفتگو');
    del.innerHTML =
      '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13"/></svg>';

    item.append(main, del);
    els.convList.appendChild(item);
  }
}

function messageMeta(msg, index, isLast) {
  const meta = document.createElement('div');
  meta.className = 'msg-meta';

  const stamp = document.createElement('span');
  stamp.textContent = timeLabel(msg.ts);
  meta.appendChild(stamp);

  if (!msg.pending && msg.content) {
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'mini-btn';
    copy.dataset.action = 'copy';
    copy.dataset.index = String(index);
    copy.textContent = 'کپی';
    meta.appendChild(copy);
  }

  if (!msg.pending && msg.role === 'assistant' && isLast) {
    const again = document.createElement('button');
    again.type = 'button';
    again.className = 'mini-btn';
    again.dataset.action = 'regenerate';
    again.textContent = 'پاسخ دوباره';
    meta.appendChild(again);
  }

  return meta;
}

function renderMessages() {
  const conv = getActive();
  const messages = conv?.messages ?? [];

  els.welcome.hidden = messages.length > 0;
  els.messages.innerHTML = '';
  if (!messages.length) return;

  const fragment = document.createDocumentFragment();

  messages.forEach((msg, index) => {
    const isUser = msg.role === 'user';
    const isLast = index === messages.length - 1;

    const wrap = document.createElement('article');
    wrap.className = `msg ${isUser ? 'user' : 'assistant'}`;
    wrap.dataset.index = String(index);
    if (msg.pending) wrap.dataset.streaming = '1';

    const avatar = document.createElement('div');
    avatar.className = 'avatar';
    avatar.textContent = isUser ? 'شما' : 'ب';
    avatar.setAttribute('aria-hidden', 'true');

    const body = document.createElement('div');
    body.className = 'msg-body';

    const bubble = document.createElement('div');
    bubble.className = `bubble${msg.error ? ' error' : ''}`;

    if (msg.pending && !msg.content) {
      bubble.innerHTML = '<span class="typing"><i></i><i></i><i></i></span>';
    } else if (msg.error && !msg.content) {
      const note = document.createElement('span');
      note.textContent = msg.error;
      bubble.appendChild(note);
    } else {
      const md = document.createElement('div');
      md.className = `md${msg.pending ? ' cursor' : ''}`;
      md.innerHTML = renderMarkdown(msg.content);
      bubble.appendChild(md);
      if (msg.stopped) {
        const stopped = document.createElement('span');
        stopped.className = 'stopped-note';
        stopped.textContent = 'پاسخ متوقف شد.';
        bubble.appendChild(stopped);
      }
      if (msg.error) {
        const err = document.createElement('span');
        err.className = 'stopped-note';
        err.textContent = msg.error;
        bubble.appendChild(err);
      }
    }

    body.append(bubble, messageMeta(msg, index, isLast));
    wrap.append(avatar, body);
    fragment.appendChild(wrap);
  });

  els.messages.appendChild(fragment);
}

function renderHeader() {
  const conv = getActive();
  els.convTitle.textContent = conv?.title || 'گفتگوی تازه';
  document.title = conv?.title ? `${conv.title} — بالشت` : 'بالشت — چت باز با هوش مصنوعی';
}

function renderPersona() {
  els.personaPicker.querySelectorAll('button').forEach((button) => {
    button.setAttribute('aria-checked', String(button.dataset.persona === state.persona));
  });
}

function render() {
  renderSidebar();
  renderHeader();
  renderPersona();
  renderMessages();
  updateComposerState();
}

function updateComposerState() {
  els.sendBtn.disabled = streaming.active || !els.input.value.trim();
  els.stopBtn.hidden = !streaming.active;
  els.sendBtn.hidden = streaming.active;
}

function nearBottom() {
  const el = els.chatScroll;
  return el.scrollHeight - el.scrollTop - el.clientHeight < 140;
}

function scrollToBottom(force = false) {
  if (!force && !nearBottom()) return;
  els.chatScroll.scrollTop = els.chatScroll.scrollHeight;
}

function paintStreaming() {
  const node = els.messages.querySelector('[data-streaming="1"] .md');
  if (!node || !streaming.msg) return;
  node.innerHTML = renderMarkdown(streaming.msg.content);
  scrollToBottom();
}

function schedulePaint() {
  if (streaming.frame) return;
  streaming.frame = requestAnimationFrame(() => {
    streaming.frame = 0;
    paintStreaming();
  });
}

/* ------------------------------ actions ------------------------------ */

function closeSidebar() {
  els.app.classList.remove('sidebar-open');
  els.overlay.hidden = true;
}

function openSidebar() {
  els.app.classList.add('sidebar-open');
  els.overlay.hidden = false;
}

function newConversation({ focus = true } = {}) {
  const conv = {
    id: makeId(),
    title: 'گفتگوی تازه',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    messages: [],
  };
  state.conversations.unshift(conv);
  state.activeId = conv.id;
  saveState();
  render();
  closeSidebar();
  if (focus) els.input.focus();
  return conv;
}

function selectConversation(id) {
  if (!state.conversations.some((c) => c.id === id)) return;
  state.activeId = id;
  saveState();
  render();
  closeSidebar();
  requestAnimationFrame(() => scrollToBottom(true));
}

function deleteConversation(id) {
  const index = state.conversations.findIndex((c) => c.id === id);
  if (index === -1) return;
  if (streaming.active && streaming.convId === id) stopStreaming();
  state.conversations.splice(index, 1);
  if (state.activeId === id) {
    state.activeId = state.conversations[0]?.id ?? null;
  }
  saveState();
  render();
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('کپی شد ✓');
  } catch {
    toast('کپی نشد؛ دستی انتخاب کنید.');
  }
}

function stopStreaming() {
  if (streaming.controller) streaming.controller.abort();
}

async function requestReply(conv) {
  if (streaming.active) return;

  const assistant = { role: 'assistant', content: '', ts: Date.now(), pending: true };
  conv.messages.push(assistant);
  conv.updatedAt = Date.now();

  streaming.active = true;
  streaming.convId = conv.id;
  streaming.msg = assistant;
  streaming.controller = new AbortController();

  render();
  scrollToBottom(true);

  const history = conv.messages
    .filter((m) => !m.pending && m.content)
    .map((m) => ({ role: m.role, content: m.content }));

  try {
    const response = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: history, persona: state.persona }),
      signal: streaming.controller.signal,
    });

    if (!response.ok) {
      let message = 'ارسال پیام ناموفق بود. لطفاً دوباره تلاش کنید.';
      try {
        const data = await response.json();
        if (data?.error) message = data.error;
      } catch {
        /* پاسخ غیر JSON */
      }
      throw new Error(message);
    }

    if (!response.body) throw new Error('مرورگر شما پاسخ جریانی را پشتیبانی نمی‌کند.');

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let serverError = '';

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let newline = buffer.indexOf('\n');
      while (newline !== -1) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf('\n');

        if (!line.startsWith('data:')) continue;
        const raw = line.slice(5).trim();
        if (!raw) continue;

        let event;
        try {
          event = JSON.parse(raw);
        } catch {
          continue;
        }

        if (typeof event.delta === 'string' && event.delta) {
          assistant.content += event.delta;
          schedulePaint();
        } else if (event.error) {
          serverError = event.error;
        }
      }
    }

    if (serverError) throw new Error(serverError);
    if (!assistant.content.trim()) throw new Error('پاسخی دریافت نشد. دوباره تلاش کنید.');
  } catch (error) {
    if (error?.name === 'AbortError') {
      assistant.stopped = true;
    } else {
      assistant.error = error?.message || 'خطا در دریافت پاسخ.';
      if (!assistant.content.trim()) assistant.content = '';
    }
  } finally {
    assistant.pending = false;
    streaming.active = false;
    streaming.controller = null;
    streaming.msg = null;
    streaming.convId = null;
    conv.updatedAt = Date.now();
    saveState();
    render();
    scrollToBottom();
  }
}

async function sendMessage(text) {
  const content = text.replace(/\s+$/, '');
  if (!content.trim() || streaming.active) return;

  let conv = getActive();
  if (!conv) conv = newConversation({ focus: false });

  conv.messages.push({ role: 'user', content, ts: Date.now() });
  if (!conv.messages.some((m) => m.role === 'assistant')) conv.title = makeTitle(content);
  conv.updatedAt = Date.now();

  els.input.value = '';
  autoSize();
  updateComposerState();
  saveState();
  render();
  scrollToBottom(true);

  await requestReply(conv);
}

function regenerateLast() {
  const conv = getActive();
  if (!conv || streaming.active) return;
  const messages = conv.messages;
  while (messages.length && messages[messages.length - 1].role === 'assistant') messages.pop();
  if (!messages.length || messages[messages.length - 1].role !== 'user') return;
  conv.updatedAt = Date.now();
  saveState();
  render();
  requestReply(conv);
}

/* ------------------------------ ui wiring ------------------------------ */

function autoSize() {
  els.input.style.height = 'auto';
  els.input.style.height = `${Math.min(els.input.scrollHeight, 190)}px`;
}

function buildSuggestions() {
  els.suggestions.innerHTML = '';
  for (const item of SUGGESTIONS) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'suggestion';
    const title = document.createElement('span');
    title.textContent = item.title;
    const sub = document.createElement('span');
    sub.textContent = item.sub;
    button.append(title, sub);
    button.addEventListener('click', () => sendMessage(item.title));
    els.suggestions.appendChild(button);
  }
}

function applyTheme(theme) {
  const resolved = theme || (window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark');
  document.documentElement.dataset.theme = resolved;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', resolved === 'light' ? '#f4f5fb' : '#0b0d17');
}

async function checkHealth() {
  try {
    const response = await fetch('/api/health', { headers: { Accept: 'application/json' } });
    if (!response.ok) throw new Error('bad status');
    const data = await response.json();
    els.statusDot.className = 'status-dot online';
    els.statusText.textContent = data.provider ? `متصل — مدل ${data.model}` : 'متصل';
  } catch {
    els.statusDot.className = 'status-dot offline';
    els.statusText.textContent = 'اتصال به سرور برقرار نیست';
  }
}

function bindEvents() {
  els.composer.addEventListener('submit', (event) => {
    event.preventDefault();
    if (streaming.active) return;
    sendMessage(els.input.value);
  });

  els.input.addEventListener('input', () => {
    autoSize();
    updateComposerState();
  });

  els.input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      if (!streaming.active) sendMessage(els.input.value);
    }
  });

  els.stopBtn.addEventListener('click', stopStreaming);
  els.newChat.addEventListener('click', () => newConversation());
  els.menuBtn.addEventListener('click', openSidebar);
  els.sidebarClose.addEventListener('click', closeSidebar);
  els.overlay.addEventListener('click', closeSidebar);

  els.clearAll.addEventListener('click', () => {
    if (!state.conversations.length) return;
    if (!window.confirm('همه گفتگوها از این مرورگر پاک شوند؟')) return;
    if (streaming.active) stopStreaming();
    state.conversations = [];
    state.activeId = null;
    saveState();
    render();
  });

  els.convList.addEventListener('click', (event) => {
    const del = event.target.closest('[data-action="delete-conv"]');
    if (del) {
      event.stopPropagation();
      deleteConversation(del.dataset.id);
      return;
    }
    const item = event.target.closest('.conv-item');
    if (item) selectConversation(item.dataset.id);
  });

  els.convList.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const item = event.target.closest('.conv-item');
    if (!item) return;
    event.preventDefault();
    selectConversation(item.dataset.id);
  });

  els.messages.addEventListener('click', (event) => {
    const codeCopy = event.target.closest('.code-copy');
    if (codeCopy) {
      const code = codeCopy.closest('.code-block')?.querySelector('code');
      if (code) copyText(code.textContent || '');
      return;
    }

    const action = event.target.closest('[data-action]');
    if (!action) return;

    if (action.dataset.action === 'copy') {
      const conv = getActive();
      const msg = conv?.messages[Number(action.dataset.index)];
      if (msg) copyText(msg.content);
    } else if (action.dataset.action === 'regenerate') {
      regenerateLast();
    }
  });

  els.personaPicker.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-persona]');
    if (!button) return;
    state.persona = button.dataset.persona;
    saveState();
    renderPersona();
    toast('لحن پاسخ تغییر کرد.');
  });

  els.themeToggle.addEventListener('click', () => {
    const current = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
    const next = current === 'light' ? 'dark' : 'light';
    state.theme = next;
    applyTheme(next);
    saveState();
  });

  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeSidebar();
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      els.input.focus();
    }
  });
}

function init() {
  applyTheme(state.theme);
  buildSuggestions();
  bindEvents();
  if (!state.activeId && state.conversations.length) {
    state.activeId = state.conversations[0].id;
  }
  render();
  autoSize();
  updateComposerState();
  checkHealth();
  els.input.focus();
}

init();
