// 无垠学堂 AI 桥 · 本机服务
// 作用：给 Chrome 插件和外部 AI（豆包 / Codex）牵一根线。
// 插件连 ws://127.0.0.1:8787/ws，外部调 http://127.0.0.1:8787/tool/<名字>
//
// 2026-12-21 修写入通道故障（依据实测，不是推测）：
//   证据 1：请求飞行中让扩展重载，旧版桥要等满 60 秒才报超时，期间 /health 一直 connected:true
//          → 断线不拒挂起请求、socket 半开也能"健康"，是这个"90–120 秒卡死"的直接原因。
//   修法：断线立即拒绝全部 pending；8 秒心跳 + 连续 2 次无 pong 判死并主动断开；/health 暴露 alive/build。
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const pathMod = require('path');

const PORT = Number(process.env.PORT) || 8787;
const LOG_FILE = process.env.BRIDGE_LOG || '';   // 设了就同时写文件，便于事后取证
const HEARTBEAT_MS = Number(process.env.BRIDGE_HEARTBEAT_MS) || 3000;
const PONG_GATE_MS = Number(process.env.BRIDGE_PONG_MS) || 2500;
const MISS_LIMIT = 2;                             // 连续 2 次心跳无 pong 判死（≈16 秒内发现）
// 大结果落盘目录：页面侧超过阈值的内容写到这里，桥读盘回填后删除，不长期堆积
// （想事后取证就设 BRIDGE_SPILL_DIR 到自己的目录，并临时把下面的 unlink 注释掉）
const SPILL_DIR = process.env.BRIDGE_SPILL_DIR || pathMod.join(os.tmpdir(), 'reach-spill');
const spillStats = { sent: 0, filled: 0, recovered: 0, lost: 0 };

let conn = null;          // 当前插件连接
const pending = new Map(); // 等待回包的请求
let seq = 0;
const chan = { alive: false, lastPongAt: 0, build: null, connects: 0, misses: 0, sinceConnect: 0 };

/** 读回页面侧落盘的结果；不存在/没写完/不是合法 JSON 都返回 null */
function readSpill(p) {
  try {
    const st = fs.statSync(p);
    if (!st.size) return null;
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) { return null; }
}

function log(...a) {
  const line = new Date().toLocaleTimeString() + ' ' + a.map(x => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ');
  console.log(line);
  if (LOG_FILE) { try { fs.appendFileSync(LOG_FILE, line + '\n', 'utf8'); } catch (e) { } }
}

function json(res, obj, code = 200) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Access-Control-Allow-Origin': '*'
  });
  res.end(body);
}

/* ---------- WebSocket 服务端（手写，零依赖） ---------- */
function wsAccept(key) {
  return crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
}
function wsSend(o) {
  if (!conn) throw new Error('插件未连接（桥内发送失败）');
  const data = Buffer.from(JSON.stringify(o));
  const len = data.length;
  let hdr;
  if (len < 126) { hdr = Buffer.from([0x81, len]); }
  else if (len < 65536) { hdr = Buffer.alloc(4); hdr[0] = 0x81; hdr[1] = 126; hdr.writeUInt16BE(len, 2); }
  else { hdr = Buffer.alloc(10); hdr[0] = 0x81; hdr[1] = 127; hdr.writeBigUInt64BE(BigInt(len), 2); }
  conn.socket.write(Buffer.concat([hdr, data]));
}

/** 断线/判死时把所有在等的请求立即打回：绝不让调用方干等到 90 秒 */
function failAllPending(reason) {
  if (!pending.size) return;
  const n = pending.size;
  for (const [id, p] of pending) {
    clearTimeout(p.timer);
    pending.delete(id);
    p.reject(new Error(reason));
  }
  log(`已立即失败 ${n} 条挂起请求：${reason}`);
}

function dropConn(reason) {
  const c = conn;
  conn = null;
  chan.alive = false;
  failAllPending(reason);
  if (c) { try { c.socket.destroy(); } catch (e) { } }
}

function wsDrain(c) {
  for (;;) {
    const b = c.buf;
    if (b.length < 2) return;
    const op = b[0] & 0x0f;
    const masked = (b[1] & 0x80) !== 0;
    let len = b[1] & 0x7f, off = 2;
    if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
    else if (len === 127) { if (b.length < 10) return; len = Number(b.readBigUInt64BE(2)); off = 10; }
    const mlen = masked ? 4 : 0;
    if (b.length < off + mlen + len) return;
    let payload = b.slice(off + mlen, off + mlen + len);
    if (masked) { const m = b.slice(off, off + 4); payload = Buffer.from(payload.map((v, i) => v ^ m[i % 4])); }
    c.buf = b.slice(off + mlen + len);
    if (op === 8) { try { c.socket.end(); } catch (e) { } if (conn === c) dropConn('插件主动断开（发出 close）'); return; }
    if (op === 9) { // ping
      try { c.socket.write(Buffer.from([0x8a, 0x00])); } catch (e) { }
      continue;
    }
    if (op === 1) {
      let msg; try { msg = JSON.parse(payload.toString('utf8')); } catch (e) { continue; }
      const p = pending.get(msg.id);
      if (p) {
        pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.ok) {
          const r = msg.result;
          // 页面侧把大结果写到本机文件了，这里读回来，上层拿到的和以前一模一样
          if (r && r.__spilled && r.sink) {
            const v = readSpill(r.sink);
            if (v === null) {
              spillStats.lost++;
              p.reject(new Error('结果已在页面侧落盘，但桥读不到：' + r.sink));
            } else {
              spillStats.filled++;
              try { fs.unlinkSync(r.sink); } catch (e) { }
              p.resolve(v);
            }
          } else p.resolve(r);
        } else p.reject(new Error(msg.error || '插件返回错误'));
      } else {
        log('收到未知 id 的回包（早已超时或已失败）', msg.id);
      }
    }
  }
}

/* ---------- 调用插件 ---------- */
function call(method, params = {}, timeout = 60000) {
  if (!conn) return Promise.reject(new Error('插件未连接：先在 Chrome 里打开扩展并确认状态为已连接'));
  // 心跳判死之后不再发新请求，直接告诉调用方"通道坏了"，让它重试或重启扩展
  if (!chan.alive && method !== 'ping') {
    return Promise.reject(new Error('插件通道无心跳响应（判死）：重启扩展或刷新桥后再试'));
  }
  const id = ++seq;
  // 每次调用配一个落盘目标：页面侧超过阈值的响应直接写到这个路径，回包只带回指针。
  // 实测同一份 71KB 响应，走消息回传 8 次只成功 2 次，走落盘 8/8。ping 不配，别为心跳建文件。
  let spill = null;
  if (method !== 'ping') {
    spill = pathMod.join(SPILL_DIR, 'spill-' + id + '.json');
    try { fs.mkdirSync(SPILL_DIR, { recursive: true }); } catch (e) { }
    params = Object.assign({}, params, { __spill: spill });
    spillStats.sent++;
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      // 兜底：页面可能早就执行完并把结果落盘了，只是"执行完毕"这个确认包在回传那一跳丢了
      // （实测这种失败既不 resolve 也不 reject，只能干等超时）。文件在就直接当成功。
      if (spill) {
        const v = readSpill(spill);
        if (v !== null) {
          spillStats.recovered++;
          log('回传丢失但结果已落盘，直接采用：' + method);
          resolve(v);
          return;
        }
      }
      spillStats.lost++;
      reject(new Error('等待插件超时：' + method));
    }, timeout);
    pending.set(id, { resolve, reject, timer });
    try { wsSend({ id, method, params }); }
    catch (e) { clearTimeout(timer); pending.delete(id); reject(e); }
  });
}

/* ---------- 心跳：判活 + 顺手保活 MV3 的 Service Worker ---------- */
setInterval(() => {
  if (!conn) return;
  call('ping', {}, PONG_GATE_MS)
    .then(r => { chan.alive = true; chan.lastPongAt = Date.now(); chan.misses = 0; if (r && r.build) chan.build = r.build; })
    .catch(e => {
      chan.misses++;
      log(`心跳失败 ${chan.misses}/${MISS_LIMIT}：${String(e.message).slice(0, 60)}`);
      if (chan.misses >= MISS_LIMIT && conn) {
        chan.alive = false;
        dropConn('插件无响应（心跳连续 ' + MISS_LIMIT + ' 次失败，桥主动断开让扩展重连）');
      }
    });
}, HEARTBEAT_MS).unref();

/* ---------- HTTP 入口 ---------- */
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'content-type' });
    return res.end();
  }
  if (u.pathname === '/health') {
    return json(res, {
      ok: true,
      connected: !!conn,
      // alive 才是"扩展真的在应答"，connected 只说明 socket 还挂着（可能是半开）
      alive: !!conn && chan.alive,
      build: chan.build,
      pending: pending.size,
      connects: chan.connects,
      lastPongMsAgo: chan.lastPongAt ? Date.now() - chan.lastPongAt : null,
      misses: chan.misses,
      // 落盘回传的体检数：sent 发出的调用数，filled 走了落盘并读回，recovered 确认包丢失但结果捞回，
      // lost 真失败。只要 recovered 在涨、lost 不涨，就说明这条修法在生效。
      spill: spillStats
    });
  }
  // 取本地文件给页面用：GET /sink?path=<绝对路径>
  if (u.pathname === '/sink' && req.method === 'GET') {
    const target = u.searchParams.get('path');
    if (!target) return json(res, { ok: false, error: '缺少 path' }, 400);
    return fs.readFile(target, (err, buf) => {
      if (err) return json(res, { ok: false, error: String(err.message) }, 404);
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': buf.length,
        'Access-Control-Allow-Origin': '*'
      });
      res.end(buf);
    });
  }
  // 落盘入口：插件把大响应一段段 POST 进来，绕开插件消息体积上限
  // POST /sink?path=<绝对路径>&truncate=1
  if (u.pathname === '/sink' && req.method === 'POST') {
    const target = u.searchParams.get('path');
    if (!target) return json(res, { ok: false, error: '缺少 path' }, 400);
    const trunc = u.searchParams.get('truncate') === '1';
    const chunks = [];
    req.on('data', d => chunks.push(d));
    req.on('end', () => {
      try {
        const buf = Buffer.concat(chunks);
        fs.mkdirSync(pathMod.dirname(target), { recursive: true });
        if (trunc) fs.writeFileSync(target, buf); else fs.appendFileSync(target, buf);
        json(res, { ok: true, bytes: fs.statSync(target).size });
      } catch (e) {
        json(res, { ok: false, error: String(e.message || e) }, 500);
      }
    });
    return;
  }
  if (u.pathname.startsWith('/tool/') && req.method === 'POST') {
    let body = '';
    req.on('data', d => body += d);
    req.on('end', async () => {
      let p = {};
      try { p = body ? JSON.parse(body) : {}; } catch (e) { return json(res, { ok: false, error: '参数不是合法 JSON' }, 400); }
      const name = u.pathname.slice(6);
      const t0 = Date.now();
      try {
        const r = await call(name, p, p.timeout || 60000);
        json(res, { ok: true, result: r, ms: Date.now() - t0 });
      } catch (e) {
        json(res, { ok: false, error: String(e.message || e), ms: Date.now() - t0 }, 502);
      }
    });
    return;
  }
  json(res, { ok: false, error: '未知入口' }, 404);
});

server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return; }
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    'Sec-WebSocket-Accept: ' + wsAccept(key) + '\r\n\r\n'
  );
  // 新连接顶掉旧连接：旧连接上的请求立即失败，而不是留成半开幽灵
  if (conn) {
    const old = conn;
    conn = null;
    failAllPending('插件重连：旧连接上的请求已作废');
    try { old.socket.destroy(); } catch (e) { }
    log('旧插件连接被新连接替换');
  }
  const c = { socket, buf: Buffer.alloc(0) };
  conn = c;
  chan.connects++;
  chan.misses = 0;
  chan.alive = true;          // 先假定活着，第一次心跳失败才翻
  chan.sinceConnect = Date.now();
  log('插件已连接（第 ' + chan.connects + ' 次）');
  socket.setNoDelay(true);
  socket.on('data', d => { c.buf = Buffer.concat([c.buf, d]); wsDrain(c); });
  socket.on('close', () => { if (conn === c) dropConn('插件断线（socket close）'); });
  socket.on('error', () => { if (conn === c) dropConn('插件断线（socket error）'); });
  socket.on('end', () => { if (conn === c) dropConn('插件断线（socket end）'); });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('无垠学堂 AI 桥已启动  http://127.0.0.1:' + PORT);
  console.log('健康检查: GET /health    调用工具: POST /tool/<名字>');
  if (LOG_FILE) console.log('日志文件: ' + LOG_FILE);
});

