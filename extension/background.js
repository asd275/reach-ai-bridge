// 后台：连本机桥、执行指令、顺手把 /api 请求记下来
const WS_URL = 'ws://127.0.0.1:8787/ws';
const HOST = 'https://teacher.reachacademy.cn';
const NET_CAP = 400;
// 扩展唯一来源（2026-12-19 起）：浏览器直接加载本仓库的 extension，不再有第二份。
// build 会随 ping 返回：改了扩展就用它确认"浏览器里跑的是不是这份"。
const BUILD = '2026-12-31-spill';

let sock = null;
let retryMs = 1000;
let lastError = '';
// 断开期间攒下的回包：重连后补发，别让桥那边等到超时（2026-12-21 修写入通道故障）
const outbox = [];

/* ---------- 连接 ---------- */
function connect() {
  if (sock && (sock.readyState === 0 || sock.readyState === 1)) return;
  try { sock = new WebSocket(WS_URL); } catch (e) { lastError = String(e); return schedule(); }
  sock.onopen = () => {
    retryMs = 1000; lastError = ''; badge('ON', '#2e7d32');
    // 把断线期间没发出去的回包补上
    const s = sock;
    while (outbox.length) {
      const payload = outbox.shift();
      try { s.send(payload); } catch (e) { outbox.unshift(payload); break; }
    }
  };
  sock.onclose = () => { badge('', '#000'); schedule(); };
  sock.onerror = () => { lastError = '连不上本机桥，确认 bridge 是否在跑'; };
  sock.onmessage = async ev => {
    const s = sock;                       // 绑定"收到这条消息的连接"，不用全局变量回包
    let m; try { m = JSON.parse(ev.data); } catch (e) { return; }
    let out;
    try {
      out = { id: m.id, ok: true, result: await handle(m.method, m.params || {}) };
    } catch (e) {
      out = { id: m.id, ok: false, error: String((e && e.message) || e) };
    }
    reply(s, JSON.stringify(out));
  };
}

/** 回包：连接还在就直接发；断了就排队，重连后补发（桥那边也会在断线时立刻失败，双保险） */
function reply(s, payload) {
  if (s && s === sock && s.readyState === 1) {
    try { s.send(payload); return; } catch (e) { /* 落到排队 */ }
  }
  if (outbox.length > 50) outbox.shift();
  outbox.push(payload);
}

function schedule() {
  setTimeout(connect, retryMs);
  retryMs = Math.min(retryMs * 1.6, 15000);
}
function badge(text, color) {
  try { chrome.action.setBadgeText({ text }); chrome.action.setBadgeBackgroundColor({ color }); } catch (e) { }
}

/* ---------- 页面脚本执行 ---------- */
// 2026-12-31 复核实测：同一份 71KB 响应，api 通道把整个响应体当 executeScript 的返回值回传，
// 8 次只成功 2 次；失败的既不 resolve 也不 reject，桥只能干等超时。小包（<16KB）20/20 全过。
// 所以这里定死一条规矩：executeScript 的返回值只能是状态和指针，大内容让页面自己 POST 到桥的
// /sink，由桥读盘回填（桥侧 spill-<id>.json），上层 CLI 完全无感。
// 阈值 8KB：实测通道在这个量级稳，往上风险陡增；落盘多花一次本地 POST（20ms 级）。
const SPILL_MAX = 8192;
const SPILL_PAD_MS = 15000;   // 页面闸门之外再留的余量，用于落盘和回传

/** executeScript 的统一入口：外挂超时，避免"页面跑完了但结果没回来"时静默挂死 */
async function xScript(opts, pageMs, label) {
  let timer;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(
      '执行结果没有回传（' + label + '）：页面侧已经执行完，是回传那一跳丢了，重试一次通常就过'
    )), (pageMs || 60000) + SPILL_PAD_MS);
  });
  try { return await Promise.race([chrome.scripting.executeScript(opts), guard]); }
  finally { clearTimeout(timer); }
}

/* ---------- 找标签页 ---------- */
async function pickTab(tabId) {
  if (tabId) return tabId;
  // 优先用静默工作标签页，完全不碰用户正在看的页面
  const { autoWin } = await chrome.storage.local.get('autoWin');
  if (autoWin) {
    try {
      const ts = await chrome.tabs.query({ windowId: autoWin });
      if (ts.length && String(ts[0].url || '').startsWith(HOST)) return ts[0].id;
    } catch (e) { }
  }
  const tabs = await chrome.tabs.query({ url: HOST + '/*' });
  if (!tabs.length) throw new Error('没有打开的无垠学堂教师端标签页');
  tabs.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
  return tabs[0].id;
}

/* ---------- 静默工作标签页：独立最小化窗口，不抢焦点、不占标签栏 ---------- */
async function ensureAutoTab(url) {
  const { autoWin } = await chrome.storage.local.get('autoWin');
  let winId = autoWin || null;
  if (winId) {
    try { await chrome.windows.get(winId); } catch (e) { winId = null; }
  }
  if (!winId) {
    const win = await chrome.windows.create({ url, state: 'minimized', focused: false });
    winId = win.id;
    await chrome.storage.local.set({ autoWin: winId });
    return { id: win.tabs[0].id, url, windowId: winId, created: true };
  }
  const tabs = await chrome.tabs.query({ windowId: winId });
  if (!tabs.length) {
    const t = await chrome.tabs.create({ windowId: winId, url, active: false });
    return { id: t.id, url, windowId: winId, created: true };
  }
  const cur = tabs[0];
  if (cur.url !== url) await chrome.tabs.update(cur.id, { url, active: false });
  return { id: cur.id, url, windowId: winId, created: false };
}

/* ---------- 指令分发 ---------- */
async function handle(method, p) {
  if (method === 'ping') return { pong: Date.now(), tabs: (await chrome.tabs.query({ url: HOST + '/*' })).length, build: BUILD };

  if (method === 'tabs') {
    const tabs = await chrome.tabs.query({ url: HOST + '/*' });
    return tabs.map(t => ({ id: t.id, url: t.url, title: t.title }));
  }

  if (method === 'close') {
    if (p.all === 'auto') {
      const { autoWin } = await chrome.storage.local.get('autoWin');
      if (autoWin) { try { await chrome.windows.remove(autoWin); } catch (e) {} }
      await chrome.storage.local.remove('autoWin');
      return true;
    }
    if (p.tabId) { try { await chrome.tabs.remove(p.tabId); } catch (e) {} return true; }
    return false;
  }

  if (method === 'open') {
    const url = p.url || HOST + '/teacher';
    // 默认静默：在独立最小化窗口里跑，用户屏幕上不会有任何变化
    if (p.silent === false) {
      const tab = await chrome.tabs.create({ url });
      await new Promise(r => setTimeout(r, 1200));
      return { id: tab.id, url: tab.url, silent: false };
    }
    const t = await ensureAutoTab(url);
    await new Promise(r => setTimeout(r, 1200));
    return { ...t, silent: true };
  }

  if (method === 'autoTab') {
    return await ensureAutoTab(p.url || HOST + '/teacher');
  }

  if (method === 'net') {
    const net = netCache || (await chrome.storage.local.get('net')).net || [];
    const limit = Math.max(1, Math.min(p.limit || 100, NET_CAP));
    return net.slice(-limit);
  }

  if (method === 'netAll') {
    await chrome.storage.local.set({ netAll: !!p.on });
    return { netAll: !!p.on };
  }

  if (method === 'netClear') {
    netCache = [];
    queueFlush();
    return { cleared: true };
  }

  if (method === 'nav') {
    const tabId = await pickTab(p.tabId);
    await chrome.tabs.update(tabId, { url: p.url, active: false });
    return { id: tabId, url: p.url };
  }

  // 在主世界挂一层 fetch / XHR 探针，把写请求的 body 也记下来（webRequest 拿不到 body）
  if (method === 'hook') {
    const tabId = await pickTab(p.tabId);
    const out = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      args: [p.cap || 4000],
      func: (cap) => {
        if (window.__REACH_HOOK__) return { installed: true, existing: true, n: (window.__REACH_LOG__ || []).length };
        const log = (window.__REACH_LOG__ = []);
        const push = r => { log.push(r); if (log.length > 300) log.shift(); };
        const cut = v => {
          try {
            if (v == null) return null;
            if (typeof v === 'string') return v.length > cap ? v.slice(0, cap) + '…' : v;
            if (v instanceof URLSearchParams) return v.toString().slice(0, cap);
            if (typeof FormData !== 'undefined' && v instanceof FormData) {
              const o = {}; v.forEach((x, k) => { o[k] = typeof x === 'string' ? x.slice(0, 200) : '[file]'; }); return o;
            }
            return JSON.stringify(v).slice(0, cap);
          } catch (e) { return '[unserializable]'; }
        };
        const of = window.fetch;
        window.fetch = function (input, init) {
          const url = typeof input === 'string' ? input : (input && input.url) || '';
          const method = ((init && init.method) || (input && input.method) || 'GET').toUpperCase();
          const body = init && init.body ? cut(init.body) : null;
          const t0 = Date.now();
          return of.apply(this, arguments).then(
            res => { push({ kind: 'fetch', url, method, body, status: res.status, ms: Date.now() - t0, t: Date.now() }); return res; },
            err => { push({ kind: 'fetch', url, method, body, error: String(err), t: Date.now() }); throw err; }
          );
        };
        const OX = window.XMLHttpRequest;
        function NX() {
          const x = new OX();
          let m = 'GET', u = '';
          const oo = x.open, os = x.send;
          x.open = function (mm, uu) { m = (mm || 'GET').toUpperCase(); u = uu; return oo.apply(x, arguments); };
          x.send = function (b) {
            const t0 = Date.now();
            x.addEventListener('loadend', () => push({ kind: 'xhr', url: u, method: m, body: b == null ? null : cut(b), status: x.status, ms: Date.now() - t0, t: Date.now() }));
            return os.apply(x, arguments);
          };
          return x;
        }
        NX.prototype = OX.prototype;
        window.XMLHttpRequest = NX;
        window.__REACH_HOOK__ = true;
        return { installed: true, existing: false };
      }
    });
    return (out && out[0] && out[0].result) || { installed: false };
  }

  if (method === 'hookLog') {
    const tabId = await pickTab(p.tabId);
    const out = await xScript({
      target: { tabId },
      world: 'MAIN',
      args: [p.limit || 80, p.onlyWrites !== false, p.__spill || null],
      func: async (limit, onlyWrites, spillPath) => {
        const log = window.__REACH_LOG__ || [];
        const pick = onlyWrites ? log.filter(r => r.method && r.method !== 'GET') : log;
        const o = { total: log.length, list: pick.slice(-limit) };
        const s = JSON.stringify(o);
        if (!spillPath || s.length <= 8192) return o;
        try {
          const sr = await fetch('http://127.0.0.1:8787/sink?truncate=1&path=' + encodeURIComponent(spillPath), {
            method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: s
          });
          if (!sr.ok) return o;
          const sj = await sr.json();
          return { __spilled: true, sink: spillPath, len: s.length, bytes: sj.bytes };
        } catch (e) { return o; }
      }
    }, 30000, '读请求日志');
    const rl = (out && out[0] && out[0].result) || { total: 0, list: [] };
    return rl;
  }

  if (method === 'hookClear') {
    const tabId = await pickTab(p.tabId);
    await chrome.scripting.executeScript({
      target: { tabId }, world: 'MAIN',
      func: () => { window.__REACH_LOG__ = []; return true; }
    });
    return { cleared: true };
  }

  // 固定动作集：页面 CSP 禁掉了字符串 eval，所以这里只能跑预置操作，不能跑任意代码
  if (method === 'dom') {
    const tabId = await pickTab(p.tabId);
    const out = await xScript({
      target: { tabId },
      args: [JSON.stringify({ op: p.op, selector: p.selector, value: p.value, index: p.index || 0, attr: p.attr, spill: p.__spill || null })],
      func: async (raw) => {
        const a = JSON.parse(raw);
        // 取整块 HTML 这种操作动辄上百 KB，一样走落盘，别压回传那一跳
        const spill = async o => {
          const s = JSON.stringify(o);
          if (!a.spill || s.length <= 8192) return o;
          try {
            const sr = await fetch('http://127.0.0.1:8787/sink?truncate=1&path=' + encodeURIComponent(a.spill), {
              method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: s
            });
            if (!sr.ok) return o;
            const sj = await sr.json();
            return { __spilled: true, sink: a.spill, len: s.length, bytes: sj.bytes };
          } catch (e) { return o; }
        };
        const els = a.selector ? Array.from(document.querySelectorAll(a.selector)) : [document.body];
        if (a.op === 'count') return { ok: true, value: els.length };
        const el = els[a.index];
        if (!el) return { ok: false, error: '找不到元素: ' + a.selector };
        const txt = e => (e.innerText || e.textContent || '').replace(/\s+/g, ' ').trim();
        try {
          switch (a.op) {
            case 'text': return { ok: true, value: txt(el) };
            case 'texts': return await spill({ ok: true, value: els.slice(0, 300).map(txt) });
            case 'html': return await spill({ ok: true, value: el.innerHTML.slice(0, 200000) });
            case 'attr': return { ok: true, value: el.getAttribute(a.attr) };
            case 'count': return { ok: true, value: els.length };
            case 'clickText': {
              const hit = els.find(e => (e.innerText || e.textContent || '').trim() === a.value);
              if (!hit) return { ok: false, error: '没有文字等于「' + a.value + '」的元素，候选：' + els.slice(0, 25).map(txt).join(' / ') };
              hit.click();
              return { ok: true, value: 'clicked' };
            }
            case 'click': el.click(); return { ok: true, value: 'clicked' };
            case 'fill': {
              const setter = Object.getOwnPropertyDescriptor(el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, 'value').set;
              setter.call(el, a.value);
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
              return { ok: true, value: el.value };
            }
            // 通用文本写入：input/textarea 走原生 setter；contenteditable / 富文本
            // （ProseMirror、Slate、Lexical）走 execCommand('insertText')，让浏览器真实
            // 派发 beforeinput/input，受控组件才会同步状态。
            case 'type': {
              const text = a.value == null ? '' : String(a.value);
              el.focus();
              if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
                const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
                Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, text);
                el.dispatchEvent(new Event('input', { bubbles: true }));
                el.dispatchEvent(new Event('change', { bubbles: true }));
                return { ok: true, value: el.value };
              }
              const sel = window.getSelection();
              const range = document.createRange();
              range.selectNodeContents(el);
              sel.removeAllRanges();
              sel.addRange(range);
              if (a.replace !== false) document.execCommand('delete', false, null);
              let done = false;
              try { done = document.execCommand('insertText', false, text); } catch (e) { done = false; }
              const got = (el.innerText || el.textContent || '').trim();
              if (!done || got.length < text.trim().length) {
                el.textContent = text;
                el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
              }
              sel.removeAllRanges();
              return { ok: true, value: (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 200) };
            }
            default: return { ok: false, error: '未知页面操作: ' + a.op };
          }
        } catch (e) { return { ok: false, error: String(e) }; }
      }
    }, 30000, '页面操作 ' + String(p.op));
    const r = out && out[0] && out[0].result;
    if (!r) throw new Error('页面操作没有返回结果');
    if (r.__spilled) return r;
    if (!r.ok) throw new Error(r.error);
    return r.value;
  }

  // 二进制上传：桥那边把文件读成 base64 传进来，这里在页面上下文里还原成字节流发出去
  if (method === 'upload') {
    const tabId = await pickTab(p.tabId);
    const out = await xScript({
      target: { tabId },
      world: 'ISOLATED',
      args: [JSON.stringify({
        path: p.path,
        method: p.method || 'POST',
        headers: p.headers || {},
        contentType: p.contentType || 'application/octet-stream',
        b64: p.bodyBase64 || '',
        spill: p.__spill || null
      })],
      func: async (raw) => {
        const a = JSON.parse(raw);
        const spill = async o => {
          const s = JSON.stringify(o);
          if (!a.spill || s.length <= 8192) return o;
          try {
            const sr = await fetch('http://127.0.0.1:8787/sink?truncate=1&path=' + encodeURIComponent(a.spill), {
              method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: s
            });
            if (!sr.ok) return o;
            const sj = await sr.json();
            return { __spilled: true, sink: a.spill, len: s.length, bytes: sj.bytes };
          } catch (e) { return o; }
        };
        try {
          const bin = atob(a.b64);
          const buf = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
          const res = await fetch(a.path, {
            method: a.method,
            credentials: 'include',
            headers: Object.assign({ 'Content-Type': a.contentType }, a.headers),
            body: buf
          });
          const text = await res.text();
          let data = text;
          try { data = JSON.parse(text); } catch (e) { }
          return await spill({ ok: true, status: res.status, data, length: text.length });
        } catch (e) {
          return { ok: false, error: String((e && e.stack) || e) };
        }
      }
    }, p.maxMs || 180000, '上传');
    const ru = out && out[0] && out[0].result;
    if (!ru) throw new Error('上传没有返回结果');
    if (ru.__spilled) return ru;
    if (!ru.ok) throw new Error(ru.error);
    return ru;
  }

  // 流式读取：有的接口边推送边保持连接，常规 fetch 永远等不到结尾，这里读到上限就主动断开
  if (method === 'stream') {
    const tabId = await pickTab(p.tabId);
    const out = await xScript({
      target: { tabId },
      world: 'ISOLATED',
      args: [JSON.stringify({
        path: p.path,
        method: p.method || 'GET',
        headers: p.headers || {},
        body: p.body === undefined ? null : p.body,
        maxMs: p.maxMs || 8000,
        maxChars: p.maxChars || 400000,
        spill: p.__spill || null
      })],
      func: async (raw) => {
        const a = JSON.parse(raw);
        const spill = async o => {
          const s = JSON.stringify(o);
          if (!a.spill || s.length <= 8192) return o;
          try {
            const sr = await fetch('http://127.0.0.1:8787/sink?truncate=1&path=' + encodeURIComponent(a.spill), {
              method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: s
            });
            if (!sr.ok) return o;
            const sj = await sr.json();
            return { __spilled: true, sink: a.spill, len: s.length, bytes: sj.bytes };
          } catch (e) { return o; }
        };
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), a.maxMs);
        try {
          const res = await fetch(a.path, {
            method: a.method,
            credentials: 'include',
            signal: ac.signal,
            headers: Object.assign({ 'Content-Type': 'application/json' }, a.headers),
            body: a.body === null ? undefined : (typeof a.body === 'string' ? a.body : JSON.stringify(a.body))
          });
          const ctype = res.headers.get('content-type') || '';
          if (!res.body) {
            const t = await res.text();
            return await spill({ ok: true, status: res.status, contentType: ctype, text: t, partial: false });
          }
          const reader = res.body.getReader();
          const dec = new TextDecoder('utf-8');
          let text = '', done = false, chunks = 0;
          while (!done) {
            const r = await reader.read();
            if (r.done) { done = true; break; }
            text += dec.decode(r.value, { stream: true });
            chunks++;
            if (text.length >= a.maxChars) { try { await reader.cancel(); } catch (e) { } break; }
          }
          return await spill({ ok: true, status: res.status, contentType: ctype, text, partial: !done, chunks });
        } catch (e) {
          return { ok: false, error: String((e && e.message) || e) };
        } finally { clearTimeout(timer); }
      }
    }, p.maxMs || 8000, '流式读取');
    const rs = out && out[0] && out[0].result;
    if (!rs) throw new Error('流式读取没有返回结果');
    if (rs.__spilled) return rs;
    if (!rs.ok) throw new Error(rs.error);
    return rs;
  }

  if (method === 'api') {
    const tabId = await pickTab(p.tabId);
    const out = await xScript({
      target: { tabId },
      world: 'ISOLATED',
      args: [JSON.stringify({ path: p.path, method: p.method || 'GET', body: p.body, headers: p.headers || {}, maxMs: p.maxMs || 60000, spill: p.__spill || null })],
      func: async (raw) => {
        const a = JSON.parse(raw);
        // 大响应不穿消息通道：超过 8KB 就写到桥给的路径，只回一个指针（实测 71KB 走回传约 70% 丢）
        const spill = async o => {
          const s = JSON.stringify(o);
          if (!a.spill || s.length <= 8192) return o;
          try {
            const sr = await fetch('http://127.0.0.1:8787/sink?truncate=1&path=' + encodeURIComponent(a.spill), {
              method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: s
            });
            if (!sr.ok) return o;                        // 落盘失败就退回原样回传，别把结果丢了
            const sj = await sr.json();
            return { __spilled: true, sink: a.spill, len: s.length, bytes: sj.bytes };
          } catch (e) { return o; }
        };
        // 页面里也要有闸门：接口真慢就主动 abort，别把整条通道连带拖死
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), a.maxMs);
        try {
          const res = await fetch(a.path, {
            method: a.method,
            credentials: 'include',
            signal: ac.signal,
            headers: Object.assign({ 'Content-Type': 'application/json' }, a.headers),
            body: a.body === undefined || a.body === null ? undefined
              : (typeof a.body === 'string' ? a.body : JSON.stringify(a.body))
          });
          const text = await res.text();
          let data = text;
          try { data = JSON.parse(text); } catch (e) { }
          return await spill({ ok: true, status: res.status, data, length: text.length });
        } catch (e) {
          const aborted = e && (e.name === 'AbortError' || /aborted/i.test(String(e.message || e)));
          return { ok: false, error: aborted ? `平台接口超时（页面侧 ${a.maxMs}ms 闸门已 abort）` : String((e && e.stack) || e) };
        } finally { clearTimeout(timer); }
      }
    }, p.maxMs || 60000, '接口调用 ' + String(p.path).slice(0, 60));
    const r = out && out[0] && out[0].result;
    if (!r) throw new Error('接口调用没有返回结果');
    if (r.__spilled) return r;                          // 桥侧读盘回填，这里只把指针交上去
    if (!r.ok) throw new Error(r.error);
    return r;
  }

  // 我是谁、我在哪个机构。判定只认 ID，不认页面文字。
  // 用途：多账号/多机部署时，确认「这次操作是不是在用我以为的那个人」，避免拿别人的登录态干活。
  // 口径必须与桥的 probeIdentity 一致：都用 /api/portal/teacher/courses 的 ownerTeacherId。
  // /api/portal/teacher/me/projects 里的 ownerId 是另一个 id（实测 01a0bce8… vs 01a1a56b…），不能混用。
  // scopeHash 是会话级的（重登就变），只能用于「会话换没换」，不能当账号指纹。
  if (method === 'whoami') {
    const tabId = await pickTab(p.tabId);
    const out = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'ISOLATED',
      func: async () => {
        const res = { teacherId: null, teacherName: null, organizationId: null, orgName: null, scopeHash: null, url: location.href, error: null };
        try {
          const r = await fetch('/api/portal/teacher/courses?page=1&pageSize=5', { credentials: 'include' });
          if (r.status === 401) { res.error = 'session_expired'; return res; }
          const j = await r.json();
          const rows = (j.data && j.data.data) ? j.data.data : (Array.isArray(j.data) ? j.data : []);
          const own = rows.find(x => x && x.ownedByActor) || rows[0] || null;
          if (own) {
            res.teacherId = own.ownerTeacherId || null;
            res.teacherName = own.creatorName || null;
            res.organizationId = own.organizationId || null;
            res.orgName = own.organizationName || null;
          }
        } catch (e) { res.error = 'courses: ' + String(e && e.message); }
        try {
          const tally = {};
          for (const s of [window.sessionStorage, window.localStorage]) {
            for (let i = 0; i < s.length; i++) {
              const k = s.key(i) || '';
              const m = k.match(/[:\/]([0-9a-f]{32,64})$/);
              if (m) tally[m[1]] = (tally[m[1]] || 0) + 1;
            }
          }
          const top = Object.entries(tally).sort((a, b) => b[1] - a[1])[0];
          if (top) res.scopeHash = top[0];
        } catch (e) { /* 取不到不影响身份判定 */ }
        return res;
      }
    });
    const r = out && out[0] && out[0].result;
    if (!r) throw new Error('whoami 没有返回结果');
    if (r.error === 'session_expired') throw new Error('登录态已过期：先在自动化窗口里登录教师端，再重试');
    return r;
  }

  // 大响应落盘：边读边把内容 POST 给本机桥 /sink 追加写文件，绕开插件消息体积上限
  // 参数：{ path, sink: 'E:\\插件\\cache\\x.json', method?, headers?, body?, bodyFile?, maxMs?, maxBytes?, chunkChars? }
  // bodyFile：请求体太大时改从本机文件读（页面先 GET 桥的 /sink），省得把几百 KB 塞进脚本参数
  if (method === 'download') {
    const tabId = await pickTab(p.tabId);
    if (!p.sink) throw new Error('download 需要 sink（落盘的绝对路径）');
    const out = await xScript({
      target: { tabId },
      world: 'ISOLATED',
      args: [JSON.stringify({
        path: p.path,
        sink: p.sink,
        method: p.method || 'GET',
        headers: p.headers || {},
        body: p.body === undefined ? null : p.body,
        bodyFile: p.bodyFile || null,
        maxMs: p.maxMs || 120000,
        maxBytes: p.maxBytes || 20000000,
        chunkChars: p.chunkChars || 40000
      })],
      func: async (raw) => {
        const a = JSON.parse(raw);
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), a.maxMs);
        let written = 0, seq = 0, status = 0, ctype = '', partial = false;
        const post = async (txt, trunc) => {
          const url = 'http://127.0.0.1:8787/sink?truncate=' + (trunc ? 1 : 0) + '&path=' + encodeURIComponent(a.sink);
          const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: txt });
          if (!r.ok) throw new Error('落盘失败 HTTP ' + r.status);
          const j = await r.json();
          written = j.bytes;
          seq++;
        };
        try {
          let bodyInit = a.body === null ? undefined : (typeof a.body === 'string' ? a.body : JSON.stringify(a.body));
          if (a.bodyFile) {
            const fr = await fetch('http://127.0.0.1:8787/sink?path=' + encodeURIComponent(a.bodyFile), { cache: 'no-store' });
            if (!fr.ok) throw new Error('读本地请求体失败 HTTP ' + fr.status);
            bodyInit = await fr.text();
          }
          const res = await fetch(a.path, {
            method: a.method,
            credentials: 'include',
            signal: ac.signal,
            headers: Object.assign({ 'Content-Type': 'application/json' }, a.headers),
            body: bodyInit
          });
          status = res.status;
          ctype = res.headers.get('content-type') || '';
          const reader = res.body.getReader();
          const dec = new TextDecoder('utf-8');
          let buf = '';
          while (true) {
            const r = await reader.read();
            if (r.done) break;
            buf += dec.decode(r.value, { stream: true });
            while (buf.length >= a.chunkChars) {
              const cut = buf.slice(0, a.chunkChars);
              buf = buf.slice(a.chunkChars);
              await post(cut, seq === 0);
            }
            if (buf.length >= a.maxBytes) { partial = true; try { await reader.cancel(); } catch (e) { } break; }
          }
          buf += dec.decode();
          if (buf.length || seq === 0) await post(buf, seq === 0);
          return { ok: true, status, contentType: ctype, bytes: written, chunks: seq, partial };
        } catch (e) {
          return { ok: false, error: String((e && e.message) || e), bytes: written, status, chunks: seq };
        } finally { clearTimeout(timer); }
      }
    }, p.maxMs || 120000, '落盘下载 ' + String(p.path).slice(0, 60));
    const rd = out && out[0] && out[0].result;
    if (!rd) throw new Error('落盘没有返回结果');
    if (!rd.ok) throw new Error(rd.error);
    return rd;
  }

  // 读页面本地存储：草稿类数据在接口挂掉时通常还有本地副本
  if (method === 'storage') {
    const tabId = await pickTab(p.tabId);
    const out = await xScript({
      target: { tabId },
      world: 'ISOLATED',
      args: [JSON.stringify({ kind: p.kind || 'keys', key: p.key || '', max: p.max || 40000, spill: p.__spill || null })],
      func: async (raw) => {
        const a = JSON.parse(raw);
        const spill = async o => {
          const s = JSON.stringify(o);
          if (!a.spill || s.length <= 8192) return o;
          try {
            const sr = await fetch('http://127.0.0.1:8787/sink?truncate=1&path=' + encodeURIComponent(a.spill), {
              method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: s
            });
            if (!sr.ok) return o;
            const sj = await sr.json();
            return { __spilled: true, sink: a.spill, len: s.length, bytes: sj.bytes };
          } catch (e) { return o; }
        };
        const dump = st => {
          const o = {};
          for (let i = 0; i < st.length; i++) {
            const k = st.key(i);
            let v = st.getItem(k) || '';
            o[k] = v.length > a.max ? v.slice(0, a.max) + '…（共 ' + v.length + ' 字）' : v;
          }
          return o;
        };
        try {
          if (a.kind === 'keys') return await spill({ ok: true, value: { local: Object.keys(localStorage), session: Object.keys(sessionStorage) } });
          if (a.kind === 'local') return await spill({ ok: true, value: dump(localStorage) });
          if (a.kind === 'session') return await spill({ ok: true, value: dump(sessionStorage) });
          if (a.kind === 'get') return await spill({ ok: true, value: localStorage.getItem(a.key) ?? sessionStorage.getItem(a.key) });
          if (a.kind === 'idb') {
            const dbs = indexedDB.databases ? await indexedDB.databases() : [];
            return await spill({ ok: true, value: dbs });
          }
          return { ok: false, error: '未知存储操作: ' + a.kind };
        } catch (e) { return { ok: false, error: String(e) }; }
      }
    }, 30000, '读本地存储');
    const r = out && out[0] && out[0].result;
    if (!r) throw new Error('读存储没有返回结果');
    if (r.__spilled) return r;
    if (!r.ok) throw new Error(r.error);
    return r.value;
  }

  // 大请求体直发：页面从本机桥取文件内容，再原样 POST 给站点接口（大 JSON 回写用）
  // 参数：{ path, file: 'E:\\插件\\cache\\x.json', method?, headers?, maxMs? }
  if (method === 'postFile') {
    const tabId = await pickTab(p.tabId);
    if (!p.file) throw new Error('postFile 需要 file（本地绝对路径）');
    const out = await xScript({
      target: { tabId },
      world: 'ISOLATED',
      args: [JSON.stringify({
        path: p.path,
        file: p.file,
        method: p.method || 'POST',
        headers: p.headers || {},
        maxMs: p.maxMs || 180000
      })],
      func: async (raw) => {
        const a = JSON.parse(raw);
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), a.maxMs);
        try {
          const fr = await fetch('http://127.0.0.1:8787/sink?path=' + encodeURIComponent(a.file), { cache: 'no-store' });
          if (!fr.ok) throw new Error('读本地文件失败 HTTP ' + fr.status);
          const body = await fr.text();
          const res = await fetch(a.path, {
            method: a.method,
            credentials: 'include',
            signal: ac.signal,
            headers: Object.assign({ 'Content-Type': 'application/json' }, a.headers),
            body
          });
          const text = await res.text();
          // 只回传状态和一小段摘要：大响应原样回传会把插件消息通道堵死
          let snippet = text;
          try { snippet = JSON.stringify(JSON.parse(text)).slice(0, 1500); } catch (e) { snippet = text.slice(0, 1500); }
          return { ok: true, status: res.status, snippet, length: text.length, sentBytes: body.length };
        } catch (e) {
          return { ok: false, error: String((e && e.message) || e) };
        } finally { clearTimeout(timer); }
      }
    }, p.maxMs || 180000, '发文件 ' + String(p.path).slice(0, 60));
    const rp = out && out[0] && out[0].result;
    if (!rp) throw new Error('发文件没有返回结果');
    if (!rp.ok) throw new Error(rp.error);
    return rp;
  }

  // 自重启：升级代码后不用再去 chrome://extensions 手点
  if (method === 'selfReload') {
    setTimeout(() => { try { chrome.runtime.reload(); } catch (e) { } }, 400);
    return { reloading: true };
  }

  throw new Error('未知指令: ' + method);
}

/* ---------- 请求监听：把 /api 调用记下来 ---------- */
// 2026-12-21 改：原来是「每来一条请求就读一次 storage、整份序列化写回一次」，
// 一次请求写两遍（onBeforeRequest + onBeforeSendHeaders），160 次写请求 ≈ 320 次全量写，
// 直接堵住 SW 主线程。现在改成内存缓存 + 1.5 秒合并落盘。
let netCache = null;
let netDirty = false;
let netTimer = null;

async function loadNet() {
  if (netCache) return netCache;
  const { net = [] } = await chrome.storage.local.get('net');
  netCache = net;
  return netCache;
}
function queueFlush() {
  netDirty = true;
  if (netTimer) return;
  netTimer = setTimeout(async () => {
    netTimer = null;
    if (!netDirty) return;
    netDirty = false;
    try { await chrome.storage.local.set({ net: netCache }); } catch (e) { /* 落盘失败不影响业务 */ }
  }, 1500);
}

function decodeBody(rb) {
  if (!rb) return null;
  if (rb.formData) return { formData: rb.formData };
  if (rb.raw) {
    try {
      const chunks = rb.raw.map(b => new Uint8Array(b));
      const total = chunks.reduce((n, c) => n + c.length, 0);
      const buf = new Uint8Array(total);
      let off = 0;
      chunks.forEach(c => { buf.set(c, off); off += c.length; });
      return new TextDecoder('utf-8').decode(buf);
    } catch (e) { return { decodeError: String(e) }; }
  }
  if (rb.error) return { bodyError: rb.error };
  return { bodyKeys: Object.keys(rb) };
}

const WANT = new Set(['next-action', 'content-type', 'x-requested-with', 'rsc', 'next-router-state-tree']);
async function save(item) {
  const net = await loadNet();
  const hit = net.findIndex(x => x.rid === item.rid);
  if (hit >= 0) net[hit] = item; else net.push(item);
  if (net.length > NET_CAP) net.splice(0, net.length - NET_CAP);
  queueFlush();
}

chrome.webRequest.onBeforeRequest.addListener(
  d => {
    const isApi = /^https:\/\/teacher\.reachacademy\.cn\/api\//.test(d.url);
    const isWrite = d.method !== 'GET' && /^https:\/\/teacher\.reachacademy\.cn\//.test(d.url);
    if (isApi || isWrite) {
      save({ rid: d.requestId, t: Date.now(), method: d.method, url: d.url, headers: {}, body: decodeBody(d.requestBody) });
      return;
    }
    // 抓静态资源（chunk / 页面）要临时开 netAll，默认关
    chrome.storage.local.get('netAll').then(({ netAll }) => {
      if (!netAll) return;
      if (d.type === 'image' || d.type === 'font') return;
      save({ rid: d.requestId, t: Date.now(), method: d.method, url: d.url, headers: {}, body: decodeBody(d.requestBody) });
    });
  },
  { urls: ['https://teacher.reachacademy.cn/*'] },
  ['requestBody']
);

chrome.webRequest.onBeforeSendHeaders.addListener(
  d => {
    const hdrs = {};
    (d.requestHeaders || []).forEach(h => {
      const k = (h.name || '').toLowerCase();
      if (WANT.has(k)) hdrs[k] = h.value;
    });
    if (!netCache) return;                       // 还没建缓存就不为一条头信息去读整份 storage
    const it = netCache.find(x => x.rid === d.requestId);
    if (!it) return;
    it.headers = hdrs;
    queueFlush();
  },
  { urls: ['https://teacher.reachacademy.cn/*'] },
  ['requestHeaders', 'extraHeaders']
);

/* ---------- 保活 ---------- */
chrome.alarms.create('keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(() => { connect(); });
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
connect();