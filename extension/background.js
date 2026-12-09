// 后台：连本机桥、执行指令、顺手把 /api 请求记下来
const WS_URL = 'ws://127.0.0.1:8787/ws';
const HOST = 'https://teacher.reachacademy.cn';
const NET_CAP = 400;

let sock = null;
let retryMs = 1000;
let lastError = '';

/* ---------- 连接 ---------- */
function connect() {
  if (sock && (sock.readyState === 0 || sock.readyState === 1)) return;
  try { sock = new WebSocket(WS_URL); } catch (e) { lastError = String(e); return schedule(); }
  sock.onopen = () => { retryMs = 1000; lastError = ''; badge('ON', '#2e7d32'); };
  sock.onclose = () => { badge('', '#000'); schedule(); };
  sock.onerror = () => { lastError = '连不上本机桥，确认 bridge 是否在跑'; };
  sock.onmessage = async ev => {
    let m; try { m = JSON.parse(ev.data); } catch (e) { return; }
    try {
      const result = await handle(m.method, m.params || {});
      sock.send(JSON.stringify({ id: m.id, ok: true, result }));
    } catch (e) {
      sock.send(JSON.stringify({ id: m.id, ok: false, error: String((e && e.message) || e) }));
    }
  };
}
function schedule() {
  setTimeout(connect, retryMs);
  retryMs = Math.min(retryMs * 1.6, 15000);
}
function badge(text, color) {
  try { chrome.action.setBadgeText({ text }); chrome.action.setBadgeBackgroundColor({ color }); } catch (e) { }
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
  if (method === 'ping') return { pong: Date.now(), tabs: (await chrome.tabs.query({ url: HOST + '/*' })).length };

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
    const { net = [] } = await chrome.storage.local.get('net');
    const limit = Math.max(1, Math.min(p.limit || 100, NET_CAP));
    return net.slice(-limit);
  }

  if (method === 'netClear') {
    await chrome.storage.local.set({ net: [] });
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
    const out = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      args: [p.limit || 80, p.onlyWrites !== false],
      func: (limit, onlyWrites) => {
        const log = window.__REACH_LOG__ || [];
        const pick = onlyWrites ? log.filter(r => r.method && r.method !== 'GET') : log;
        return { total: log.length, list: pick.slice(-limit) };
      }
    });
    return (out && out[0] && out[0].result) || { total: 0, list: [] };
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
    const out = await chrome.scripting.executeScript({
      target: { tabId },
      args: [JSON.stringify({ op: p.op, selector: p.selector, value: p.value, index: p.index || 0, attr: p.attr })],
      func: (raw) => {
        const a = JSON.parse(raw);
        const els = a.selector ? Array.from(document.querySelectorAll(a.selector)) : [document.body];
        if (a.op === 'count') return { ok: true, value: els.length };
        const el = els[a.index];
        if (!el) return { ok: false, error: '找不到元素: ' + a.selector };
        const txt = e => (e.innerText || e.textContent || '').replace(/\s+/g, ' ').trim();
        try {
          switch (a.op) {
            case 'text': return { ok: true, value: txt(el) };
            case 'texts': return { ok: true, value: els.slice(0, 300).map(txt) };
            case 'html': return { ok: true, value: el.innerHTML.slice(0, 200000) };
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
            // 通用文本写入：input/textarea 走原生 setter，contenteditable / 富文本编辑器
            // （ProseMirror、Slate、Lexical 这类）走 execCommand('insertText')，
            // 这样 beforeinput/input 事件是浏览器真实派发的，受控组件才会同步状态。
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
              let ok = false;
              try { ok = document.execCommand('insertText', false, text); } catch (e) { ok = false; }
              const got = (el.innerText || el.textContent || '').trim();
              if (!ok || got.length < text.trim().length) {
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
    });
    const r = out && out[0] && out[0].result;
    if (!r) throw new Error('页面操作没有返回结果');
    if (!r.ok) throw new Error(r.error);
    return r.value;
  }

  // 二进制上传：桥那边把文件读成 base64 传进来，这里在页面上下文里还原成字节流发出去
  if (method === 'upload') {
    const tabId = await pickTab(p.tabId);
    const out = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'ISOLATED',
      args: [JSON.stringify({
        path: p.path,
        method: p.method || 'POST',
        headers: p.headers || {},
        contentType: p.contentType || 'application/octet-stream',
        b64: p.bodyBase64 || ''
      })],
      func: async (raw) => {
        const a = JSON.parse(raw);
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
          return { ok: true, status: res.status, data, length: text.length };
        } catch (e) {
          return { ok: false, error: String((e && e.stack) || e) };
        }
      }
    });
    const ru = out && out[0] && out[0].result;
    if (!ru) throw new Error('上传没有返回结果');
    if (!ru.ok) throw new Error(ru.error);
    return ru;
  }

  // 把本机真实文件塞进页面的 input[type=file]，再派发 change，让页面自己走它的上传逻辑。
  // 用途：抓那种「只有点上传才会发请求」的接口（如批量导入），参数 { file, selector?, index?, name?, mime? }
  if (method === 'setFile') {
    const tabId = await pickTab(p.tabId);
    if (!p.file) throw new Error('setFile 需要 file（本地绝对路径）');
    const fr = await fetch('http://127.0.0.1:8787/sink?path=' + encodeURIComponent(p.file), { cache: 'no-store' });
    if (!fr.ok) throw new Error('读本地文件失败 HTTP ' + fr.status);
    const bytes = new Uint8Array(await fr.arrayBuffer());
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    const b64 = btoa(s);
    const out = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'ISOLATED',
      args: [JSON.stringify({
        selector: p.selector || 'input[type=file]',
        index: p.index || 0,
        name: p.name || (p.file.split(/[\\/]/).pop()),
        mime: p.mime || 'text/csv',
        b64
      })],
      func: (raw) => {
        const a = JSON.parse(raw);
        const els = document.querySelectorAll(a.selector);
        const el = els[a.index];
        if (!el) return { ok: false, error: '找不到文件输入框: ' + a.selector + ' 共 ' + els.length + ' 个' };
        const bin = atob(a.b64);
        const u8 = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
        const f = new File([u8], a.name, { type: a.mime });
        const dt = new DataTransfer();
        dt.items.add(f);
        el.files = dt.files;
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: true, count: el.files.length, name: el.files[0] && el.files[0].name, size: el.files[0] && el.files[0].size };
      }
    });
    const rf = out && out[0] && out[0].result;
    if (!rf) throw new Error('setFile 没有返回结果');
    return rf;
  }

  // 流式读取：有的接口边推送边保持连接，常规 fetch 永远等不到结尾，这里读到上限就主动断开
  if (method === 'stream') {
    const tabId = await pickTab(p.tabId);
    const out = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'ISOLATED',
      args: [JSON.stringify({
        path: p.path,
        method: p.method || 'GET',
        headers: p.headers || {},
        body: p.body === undefined ? null : p.body,
        maxMs: p.maxMs || 8000,
        maxChars: p.maxChars || 400000
      })],
      func: async (raw) => {
        const a = JSON.parse(raw);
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
            return { ok: true, status: res.status, contentType: ctype, text: t, partial: false };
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
          return { ok: true, status: res.status, contentType: ctype, text, partial: !done, chunks };
        } catch (e) {
          return { ok: false, error: String((e && e.message) || e) };
        } finally { clearTimeout(timer); }
      }
    });
    const rs = out && out[0] && out[0].result;
    if (!rs) throw new Error('流式读取没有返回结果');
    if (!rs.ok) throw new Error(rs.error);
    return rs;
  }

  if (method === 'api') {
    const tabId = await pickTab(p.tabId);
    const out = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'ISOLATED',
      args: [JSON.stringify({ path: p.path, method: p.method || 'GET', body: p.body, headers: p.headers || {} })],
      func: async (raw) => {
        const a = JSON.parse(raw);
        try {
          const res = await fetch(a.path, {
            method: a.method,
            credentials: 'include',
            headers: Object.assign({ 'Content-Type': 'application/json' }, a.headers),
            body: a.body === undefined || a.body === null ? undefined
              : (typeof a.body === 'string' ? a.body : JSON.stringify(a.body))
          });
          const text = await res.text();
          let data = text;
          try { data = JSON.parse(text); } catch (e) { }
          return { ok: true, status: res.status, data, length: text.length };
        } catch (e) {
          return { ok: false, error: String((e && e.stack) || e) };
        }
      }
    });
    const r = out && out[0] && out[0].result;
    if (!r) throw new Error('接口调用没有返回结果');
    if (!r.ok) throw new Error(r.error);
    return r;
  }

  // 大响应落盘：边读边把内容 POST 给本机桥 /sink 追加写文件，绕开插件消息体积上限
  // 参数：{ path, sink: 'E:\\插件\\cache\\x.json', method?, headers?, body?, maxMs?, maxBytes?, chunkChars? }
  if (method === 'download') {
    const tabId = await pickTab(p.tabId);
    if (!p.sink) throw new Error('download 需要 sink（落盘的绝对路径）');
    const out = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'ISOLATED',
      args: [JSON.stringify({
        path: p.path,
        sink: p.sink,
        method: p.method || 'GET',
        headers: p.headers || {},
        body: p.body === undefined ? null : p.body,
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
          const res = await fetch(a.path, {
            method: a.method,
            credentials: 'include',
            signal: ac.signal,
            headers: Object.assign({ 'Content-Type': 'application/json' }, a.headers),
            body: a.body === null ? undefined : (typeof a.body === 'string' ? a.body : JSON.stringify(a.body))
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
    });
    const rd = out && out[0] && out[0].result;
    if (!rd) throw new Error('落盘没有返回结果');
    if (!rd.ok) throw new Error(rd.error);
    return rd;
  }

  // 读页面本地存储：草稿类数据在接口挂掉时通常还有本地副本
  if (method === 'storage') {
    const tabId = await pickTab(p.tabId);
    const out = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'ISOLATED',
      args: [JSON.stringify({ kind: p.kind || 'keys', key: p.key || '', max: p.max || 40000 })],
      func: async (raw) => {
        const a = JSON.parse(raw);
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
          if (a.kind === 'keys') return { ok: true, value: { local: Object.keys(localStorage), session: Object.keys(sessionStorage) } };
          if (a.kind === 'local') return { ok: true, value: dump(localStorage) };
          if (a.kind === 'session') return { ok: true, value: dump(sessionStorage) };
          if (a.kind === 'get') return { ok: true, value: localStorage.getItem(a.key) ?? sessionStorage.getItem(a.key) };
          if (a.kind === 'idb') {
            const dbs = indexedDB.databases ? await indexedDB.databases() : [];
            return { ok: true, value: dbs };
          }
          return { ok: false, error: '未知存储操作: ' + a.kind };
        } catch (e) { return { ok: false, error: String(e) }; }
      }
    });
    const r = out && out[0] && out[0].result;
    if (!r) throw new Error('读存储没有返回结果');
    if (!r.ok) throw new Error(r.error);
    return r.value;
  }

  // 大请求体直发：页面从本机桥取文件内容，再原样 POST 给站点接口（大 JSON 回写用）
  // 参数：{ path, file: 'E:\\插件\\cache\\x.json', method?, headers?, maxMs? }
  if (method === 'postFile') {
    const tabId = await pickTab(p.tabId);
    if (!p.file) throw new Error('postFile 需要 file（本地绝对路径）');
    const out = await chrome.scripting.executeScript({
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
    });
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
function save(item) {
  return chrome.storage.local.get('net').then(({ net = [] }) => {
    const hit = net.findIndex(x => x.rid === item.rid);
    if (hit >= 0) net[hit] = item; else net.push(item);
    if (net.length > NET_CAP) net = net.slice(-NET_CAP);
    return chrome.storage.local.set({ net });
  });
}

chrome.webRequest.onBeforeRequest.addListener(
  d => {
    const isApi = /^https:\/\/teacher\.reachacademy\.cn\/api\//.test(d.url);
    const isWrite = d.method !== 'GET' && /^https:\/\/teacher\.reachacademy\.cn\//.test(d.url);
    if (!isApi && !isWrite) return;
    save({ rid: d.requestId, t: Date.now(), method: d.method, url: d.url, headers: {}, body: decodeBody(d.requestBody) });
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
    chrome.storage.local.get('net').then(({ net = [] }) => {
      const it = net.find(x => x.rid === d.requestId);
      if (!it) return;
      it.headers = hdrs;
      chrome.storage.local.set({ net });
    });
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