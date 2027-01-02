// 无垠学堂 AI 桥 · 多账号槽候选版（提案用，未进仓库）
// 基线：reach-ai-bridge/bridge/server.js（2026-12-21-genui 那一版）
// 唯一改动主题：把「单连接、新连接顶旧连接」改成「多连接并存 + 按槽路由」。
// 其余（/sink、心跳保活、快速失败、手写 WebSocket）沿用基线逻辑。
//
// 环境变量：PORT（默认 8787）、BRIDGE_LOG、BRIDGE_HEARTBEAT_MS、BRIDGE_PONG_MS
// 新入口：
//   GET  /health            旧字段全部保留（connected / alive / build / pending / connects / lastPongMsAgo / misses），
//                           额外给 mode、count、conns[]（含 id、label、org、teacherId、alive、misses、since）
//   GET  /accounts          只看在线槽（与 /health 的 conns 同构，等价快捷方式）
//   GET  /reprobe?acct=c1   重新探测某个槽的身份（用户在浏览器里刚登录完时用）
//   POST /tool/<name>       新增可选 X-Acct 头（或 ?acct=）指定槽；不指定时落到「默认槽」
// 默认槽规则：优先「已认证且最近接入」的槽；没有已认证的，才退到最近接入的存活槽。
//   —— 这一条是对基线「最后连上的赢」的修正：未登录的实例不会再把默认槽抢走。

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const pathMod = require('path');
const net = require('net');
const os = require('os');
const { spawn, spawnSync } = require('child_process');

const PORT = Number(process.env.PORT) || 8787;
const LOG_FILE = process.env.BRIDGE_LOG || '';
const HEARTBEAT_MS = Number(process.env.BRIDGE_HEARTBEAT_MS) || 3000;
const PONG_GATE_MS = Number(process.env.BRIDGE_PONG_MS) || 2500;
const MISS_LIMIT = Number(process.env.BRIDGE_MISS_LIMIT) || 2;
const PROBE_PATH = process.env.BRIDGE_PROBE_PATH || '/api/portal/teacher/courses?page=1&pageSize=5';

// —— 请求埋点（实验测量用）：每次 /tool/* 落一行，并做内存聚合
// 为什么要有：/health 只有汇总计数，测不了单任务耗时和调用放大率。
// 关掉：BRIDGE_REQLOG=off
const REQLOG_ON = (process.env.BRIDGE_REQLOG || 'on').toLowerCase() !== 'off';
const STATS_DIR = process.env.BRIDGE_STATS_DIR || pathMod.join(__dirname, '..', 'logs');
const REQ_LOG = pathMod.join(STATS_DIR, 'requests.jsonl');
const reqStats = { since: Date.now(), total: 0, errors: 0, byRoute: {} };

function recordReq(o) {
  o.ts = Date.now();
  reqStats.total++;
  if (o.status >= 400) reqStats.errors++;
  const k = o.tool || o.route || 'unknown';
  const b = reqStats.byRoute[k] || (reqStats.byRoute[k] = { count: 0, errors: 0, ms: [], reqBytes: 0, respBytes: 0 });
  b.count++; if (o.status >= 400) b.errors++;
  b.reqBytes += o.reqBytes || 0; b.respBytes += o.respBytes || 0;
  b.ms.push(o.ms || 0);
  if (b.ms.length > 500) b.ms.shift();
  if (!REQLOG_ON) return;
  try { fs.mkdirSync(STATS_DIR, { recursive: true }); fs.appendFileSync(REQ_LOG, JSON.stringify(o) + '\n'); } catch (e) { }
}

function pctOf(arr, p) {
  if (!arr.length) return 0;
  const a = [...arr].sort((x, y) => x - y);
  return a[Math.min(a.length - 1, Math.floor(a.length * p))];
}

function statsView() {
  const out = { since: reqStats.since, total: reqStats.total, errors: reqStats.errors, log: REQLOG_ON ? REQ_LOG : '(off)', routes: {} };
  for (const [k, b] of Object.entries(reqStats.byRoute)) {
    out.routes[k] = {
      count: b.count, errors: b.errors,
      p50: pctOf(b.ms, 0.5), p95: pctOf(b.ms, 0.95),
      avgReqKB: b.count ? +(b.reqBytes / b.count / 1024).toFixed(1) : 0,
      avgRespKB: b.count ? +(b.respBytes / b.count / 1024).toFixed(1) : 0
    };
  }
  return out;
}

// —— 由 UI 直接新建账号槽时用到的三个路径
const CHROME = process.env.BRIDGE_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
// 扩展在仓库内（bridge 的上一级），克隆到任何位置都成立
const EXT_PATH = process.env.BRIDGE_EXT || pathMod.join(__dirname, '..', 'extension');
// 账号配置是运行数据、不属于仓库：默认放在仓库外的 _run/acct-lab/profiles，可用 BRIDGE_PROFILES 覆盖
const PROFILES_DIR = process.env.BRIDGE_PROFILES || pathMod.join(__dirname, '..', '..', '_run', 'acct-lab', 'profiles');

// 大结果落盘目录：页面侧超过阈值的内容写到这里，桥读盘回填后删除，不长期堆积
// （想事后取证就设 BRIDGE_SPILL_DIR 到自己的目录，并临时把读回时的 unlink 注释掉）
const SPILL_DIR = process.env.BRIDGE_SPILL_DIR || pathMod.join(os.tmpdir(), 'reach-spill');
const spillStats = { sent: 0, filled: 0, recovered: 0, lost: 0 };

/** 读回页面侧落盘的结果；不存在/没写完/不是合法 JSON 都返回 null */
function readSpill(p) {
  try {
    const st = fs.statSync(p);
    if (!st.size) return null;
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) { return null; }
}

const conns = new Map();   // id -> { id, socket, buf, alive, misses, build, since, label, org, teacherId, authed }
const pending = new Map(); // reqId -> { connId, resolve, reject, timer }
let seq = 0;
let nextConn = 0;
let totalConnects = 0;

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
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'content-type, x-acct'
  });
  res.end(body);
}

/* ---------- 由 UI 新建账号槽：开独立 Chrome 配置 + 用 CDP 装扩展 ---------- */
function portFree(p) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.once('listening', () => s.close(() => resolve(true)));
    s.listen(p, '127.0.0.1');
  });
}
async function findDebugPort() {
  for (let p = 9301; p <= 9399; p++) if (await portFree(p)) return p;
  throw new Error('9301-9399 都被占用了');
}
async function waitDebug(port, ms) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (r.ok) { const j = await r.json(); if (j.webSocketDebuggerUrl) return j.webSocketDebuggerUrl; }
    } catch (e) { }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error('Chrome 调试端口没起来（' + port + '）');
}
async function loadExtViaCDP(wsUrl, extPath) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', () => reject(new Error('CDP 连接失败')), { once: true });
  });
  try {
    const msg = await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('loadUnpacked 超时')), 20000);
      ws.addEventListener('message', (ev) => {
        let m; try { m = JSON.parse(ev.data); } catch (e) { return; }
        if (m.id === 1) { clearTimeout(t); resolve(m); }
      });
      ws.send(JSON.stringify({ id: 1, method: 'Extensions.loadUnpacked', params: { path: extPath } }));
    });
    if (msg.error) throw new Error(JSON.stringify(msg.error));
    return msg.result;
  } finally { try { ws.close(); } catch (e) { } }
}

/* ---------- WebSocket 服务端（沿用基线手写实现，零依赖） ---------- */
function wsAccept(key) {
  return crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
}
function wsSend(c, o) {
  const data = Buffer.from(JSON.stringify(o));
  const len = data.length;
  let hdr;
  if (len < 126) { hdr = Buffer.from([0x81, len]); }
  else if (len < 65536) { hdr = Buffer.alloc(4); hdr[0] = 0x81; hdr[1] = 126; hdr.writeUInt16BE(len, 2); }
  else { hdr = Buffer.alloc(10); hdr[0] = 0x81; hdr[1] = 127; hdr.writeBigUInt64BE(BigInt(len), 2); }
  c.socket.write(Buffer.concat([hdr, data]));
}

/** 只打回某一条连接上挂着的请求；其它槽不受影响 */
function failPendingOf(connId, reason) {
  let n = 0;
  for (const [id, p] of pending) {
    if (p.connId === connId) { clearTimeout(p.timer); pending.delete(id); p.reject(new Error(reason)); n++; }
  }
  return n;
}

function dropConn(c, reason) {
  if (!conns.has(c.id)) return;
  const n = failPendingOf(c.id, reason);
  conns.delete(c.id);
  try { c.socket.destroy(); } catch (e) { }
  log(`槽 ${c.id}（${c.label || '未识别'}）断开：${reason}` + (n ? `，作废 ${n} 条挂起请求` : ''));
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
    if (op === 8) { try { c.socket.end(); } catch (e) { } dropConn(c, '插件主动断开（发出 close）'); return; }
    if (op === 9) { try { c.socket.write(Buffer.from([0x8a, 0x00])); } catch (e) { } continue; }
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

/* ---------- 调用指定槽 ---------- */
function call(c, method, params = {}, timeout = 60000) {
  if (!c || !conns.has(c.id)) return Promise.reject(new Error('该账号槽不存在或已断开'));
  if (!c.alive && method !== 'ping') {
    return Promise.reject(new Error(`槽 ${c.id} 无心跳响应（判死）：重启该浏览器里的扩展后再试`));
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
    pending.set(id, { connId: c.id, resolve, reject, timer });
    try { wsSend(c, { id, method, params }); }
    catch (e) { clearTimeout(timer); pending.delete(id); reject(e); }
  });
}

/* ---------- 删除账号槽：关窗口 + 清掉它的独立配置目录 ---------- */
// 只删「由控制台新建、有独立配置目录」的槽（profiles\<账号名>）。
// 不是控制台建的槽（例如 profile-A）没有这份目录，删它等于只关窗口，容易误伤，直接拒绝并说明。
function profileDirOf(name) {
  return pathMod.join(PROFILES_DIR, String(name || '').trim());
}
function profilePidOf(name) {
  const f = pathMod.join(PROFILES_DIR, '_' + String(name || '').trim() + '.pid');
  try { return Number(fs.readFileSync(f, 'utf8').trim()) || 0; } catch (e) { return 0; }
}
function killTree(pid) {
  try {
    const r = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, encoding: 'utf8' });
    return { ok: r.status === 0, out: ((r.stdout || '') + (r.stderr || '')).trim().slice(0, 200) };
  } catch (e) { return { ok: false, out: String((e && e.message) || e) }; }
}

// 拿一次「进程 + 命令行」全表（3 秒内复用）。
// PowerShell 输出统一改 UTF-8，否则中文路径在管道里会被换成乱码，后面就永远对不上。
let procCache = { at: 0, rows: [] };
function processList() {
  if (Date.now() - procCache.at < 3000) return procCache.rows;
  const ps = '[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId)`t$($_.CommandLine)" }';
  let out = '';
  try { out = (spawnSync('powershell', ['-NoProfile', '-Command', ps], { windowsHide: true, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).stdout || ''); } catch (e) { }
  const rows = [];
  for (const line of out.split(/\r?\n/)) {
    const i = line.indexOf('\t');
    if (i <= 0) continue;
    rows.push({ pid: Number(line.slice(0, i).trim()), cmd: line.slice(i + 1) });
  }
  procCache = { at: Date.now(), rows };
  return rows;
}

// 一个槽到底对应哪个配置目录：不靠猜，靠这条 WebSocket 是谁发的。
// socket 的客户端端口 → netstat 找到那个进程 → 读它的 --user-data-dir → 目录名就是账号名。
// 所以未登录的槽也能被准确认领（登录前的槽 name 是空的，但目录名知道）。
function seatOfConn(c) {
  if (c.name) return c.name;
  if (c.seat) return c.seat;
  const rp = c.remotePort;
  if (!rp) return null;
  if (c.seatTries >= 3) return null;
  c.seatTries = (c.seatTries || 0) + 1;
  let cliPid = 0;
  try {
    const out = (spawnSync('netstat', ['-ano'], { windowsHide: true, encoding: 'utf8' }).stdout || '');
    const re = new RegExp('^\\s*TCP\\s+127\\.0\\.0\\.1:' + rp + '\\s+\\S+\\s+\\S+\\s+(\\d+)\\s*$');
    for (const line of out.split(/\r?\n/)) {
      const m = re.exec(line);
      if (m) { cliPid = Number(m[1]); break; }
    }
  } catch (e) { }
  if (!cliPid) { log(`认领 ${c.id}：netstat 里没找到客户端端口 ${rp} 的归属进程`); return null; }
  const row = processList().find(r => r.pid === cliPid);
  const cmd = row ? row.cmd : '';
  if (!cmd) { log(`认领 ${c.id}：读不到 pid ${cliPid} 的命令行`); return null; }
  // 用「profiles 下已有的目录名」去命令行里对，比解析引号稳（中文路径、引号、转义都不怕）
  let nm = null;
  try {
    const dirs = fs.readdirSync(PROFILES_DIR).filter(n => !n.startsWith('_') && !n.startsWith('.'));
    const low = cmd.toLowerCase();
    nm = dirs.find(n => low.includes(('\\' + n).toLowerCase()) || low.includes(('/' + n).toLowerCase())) || null;
  } catch (e) { }
  if (!nm) {
    const m2 = /--user-data-dir="?([^"\r\n]+)"?/.exec(cmd);
    if (m2) {
      const dirFull = pathMod.resolve(m2[1].trim().replace(/[\\/]+$/, ''));
      if (pathMod.dirname(dirFull).toLowerCase() === pathMod.resolve(PROFILES_DIR).toLowerCase() && fs.existsSync(dirFull)) nm = pathMod.basename(dirFull);
    }
  }
  if (!nm) { log(`认领 ${c.id}：命令行里没对上 profiles 下的任何目录（pid ${cliPid}，${cmd.length} 字）`); return null; }
  // 只认 profiles 这个目录下的（profile-A 那种手建的浏览器不算，删了只会关窗口）
  if (!fs.existsSync(pathMod.join(PROFILES_DIR, nm))) return null;
  c.seat = nm;
  log(`槽 ${c.id} 认领到配置目录：${nm}（依据 socket→进程→user-data-dir）`);
  return nm;
}

// 关掉用某个配置目录的所有 chrome 进程（不依赖那个 spawn 出来的 pid，chrome 有时会自己重启换 pid）
function killProfile(dir) {
  const lowDir = String(dir).toLowerCase();
  let pids = [];
  try {
    pids = processList()
      .filter(r => r.pid && r.pid !== process.pid && String(r.cmd || '').toLowerCase().includes(lowDir))
      .map(r => r.pid);
  } catch (e) { }
  let okN = 0, out = '';
  pids.forEach(p => { const k = killTree(p); if (k.ok) okN++; else out += k.out + '; '; });
  return { pids, killed: okN, out: out.slice(0, 200) };
}

/* ---------- 机构：读取 ---------- */
// 平台自己的机构清单：GET /auth/organization 返回 { action, currentOrgId, organizations:[{code,id,name}] }
// 这个接口在教师端域名就能读，不需要动 portal 域。
async function readOrgs(c) {
  const r = await call(c, 'api', { path: '/auth/organization', method: 'GET', timeout: 15000, maxMs: 15000 }, 25000);
  const d = (r && r.data) || {};
  if (!Array.isArray(d.organizations)) {
    throw new Error('读不到机构列表：' + String(JSON.stringify(r)).slice(0, 180));
  }
  const orgs = d.organizations.map(o => ({ id: o.id, name: o.name, code: o.code, current: o.id === d.currentOrgId }));
  const cur = orgs.find(o => o.current);
  return { currentOrgId: d.currentOrgId, current: cur ? cur.name : null, orgs };
}

/* ---------- 自动识别槽的身份 ---------- */
// 刚登录/刚打开标签页时探测常会先失败一次，所以失败后按 4s 退避自动重试（最多 6 次），
// 这样用户在浏览器里登录完，控制台刷新几次就会自己变成“已登录”，不必手点“重新识别身份”。
function probeIdentity(c, attempt) {
  attempt = attempt || 0;
  c.lastProbeAt = Date.now();
  if (!conns.has(c.id)) return Promise.resolve(null);
  return call(c, 'api', { path: PROBE_PATH, method: 'GET', maxMs: 20000 }, 25000)
    .then(r => {
      const d = r && r.data;
      const rows = d && d.data ? (Array.isArray(d.data) ? d.data : (d.data.data || [])) : [];
      // 优先取“自己拥有”的课程行，里面的 creatorName 就是账号名（如 张长乐）
      const own = rows.find(x => x && x.ownedByActor) || rows[0];
      if (r && r.status === 200 && own) {
        c.authed = true;
        c.blocked = false;
        c.org = own.organizationName || '';
        c.teacherId = own.ownerTeacherId || '';
        c.name = own.creatorName || '';
        c.label = c.name || ((c.org || '?') + (c.teacherId ? '/' + c.teacherId.slice(0, 8) : ''));
      } else {
        c.authed = false;
        c.label = '未登录（status ' + (r && r.status) + '）';
      }
      log(`槽 ${c.id} 身份：${c.label}（第 ${attempt + 1} 次探测）`);
      retryProbeLater(c, attempt);
      return c.label;
    })
    .catch(e => {
      c.authed = false;
      const msg = String((e && e.message) || e);
      // 权限被浏览器拦：重试没有意义，直接标成“权限异常”，UI 用红色区分
      if (msg.includes('Cannot access contents of the page') || msg.includes('must request permission')) {
        c.blocked = true;
        c.label = '权限异常 / 扩展缺少页面权限';
        log(`槽 ${c.id} 权限异常：${msg.slice(0, 80)}`);
        return c.label;
      }
      c.blocked = false;
      c.label = '未登录 / 无教师端标签页';
      log(`槽 ${c.id} 身份探测失败（第 ${attempt + 1} 次）：${msg.slice(0, 80)}`);
      retryProbeLater(c, attempt);
      return c.label;
    });
}

function retryProbeLater(c, attempt) {
  if (c.authed || c.blocked || attempt >= 30) return;
  const delay = attempt < 6 ? 4000 : 10000;   // 前 6 次 4s，之后 10s；登录常常要几十秒才生效
  const t = setTimeout(() => {
    if (conns.has(c.id) && !c.authed) probeIdentity(c, attempt + 1);
  }, delay);
  if (t.unref) t.unref();
}

/* ---------- 选槽 ---------- */
function allConns() { return [...conns.values()]; }

function pick(acct) {
  if (acct) {
    const exact = conns.get(acct);
    if (exact) return exact;
    const key = String(acct).toLowerCase();
    return allConns().find(c =>
      (c.label || '').toLowerCase().includes(key) ||
      (c.org || '').toLowerCase().includes(key) ||
      (c.teacherId || '').toLowerCase().includes(key)
    ) || null;
  }
  // 默认槽：优先已认证、且最近接入的；否则最近接入的存活槽
  const alive = allConns().filter(c => c.alive);
  const pool = alive.length ? alive : allConns();
  const authed = pool.filter(c => c.authed);
  const list = authed.length ? authed : pool;
  return list.sort((a, b) => b.since - a.since)[0] || null;
}

function slotsView() {
  return allConns()
    .sort((a, b) => a.since - b.since)
    .map(c => {
      const nm = String(c.name || c.seat || '').trim();
      return {
        id: c.id, label: c.label || null, org: c.org || null, name: c.name || null, seat: c.seat || null, teacherId: c.teacherId || null,
        authed: !!c.authed, blocked: !!c.blocked, alive: !!c.alive, misses: c.misses, since: c.since, build: c.build || null,
        // 能删的前提：这个槽确实对应一个控制台建的配置目录（未登录也一样认得出）
        deletable: !!(nm && fs.existsSync(profileDirOf(nm)))
      };
    });
}

/* ---------- 心跳：按槽独立判活 ---------- */
setInterval(() => {
  for (const c of allConns()) {
    call(c, 'ping', {}, PONG_GATE_MS)
      .then(r => { c.alive = true; c.misses = 0; c.lastPongAt = Date.now(); if (r && r.build) c.build = r.build; })
      .catch(() => {
        c.misses++;
        c.alive = false;
        log(`槽 ${c.id} 心跳失败 ${c.misses}/${MISS_LIMIT}`);
        if (c.misses >= MISS_LIMIT) dropConn(c, '心跳连续失败，判死');
      });
  }
}, HEARTBEAT_MS).unref();

/* ---------- 期望身份（可选）：钉住「这台机器该用哪个老师」，防止拿别人的登录态干活 ---------- */
const EXPECT_PATH = pathMod.join(__dirname, '..', 'config', 'expect.json');
function readExpect() {
  try { return JSON.parse(fs.readFileSync(EXPECT_PATH, 'utf8')) || {}; } catch (e) { return {}; }
}
// 只比账号级字段。scopeHash 是会话级的（重登就变），拿它比会在每次重登后误判换人。
//
// 硬判据只留「是不是同一个人」：teacherId（稳定 ID）+ teacherName（人能看懂的名字）。
// organizationId 默认【软判据】只进 warns —— 因为切机构和钉身份是两件事：
// 老师把工作台切到另一个机构，人没换，若机构进了硬判据就会当场判 mismatch、
// 被当成换人踢回登录页，等于「切机构」这个动作自己撤销自己。
// 只有当这台机器必须钉死在某一个机构时才开 orgStrict，把它升级成硬判据。
function matchExpect(id, exp) {
  const diffs = [];   // 硬判据不符：判定「不是这个人」
  const warns = [];   // 软判据不符：只提醒，不判定
  const judgedBy = [];
  const softJudgedBy = [];

  if (exp.teacherId) {
    judgedBy.push('teacherId');
    if (id.teacherId && exp.teacherId !== id.teacherId) diffs.push(`teacherId 期望 ${exp.teacherId} 实为 ${id.teacherId}`);
  }
  // 名字默认硬判据：ID 相同但名字不同，通常是平台侧串号或改派，值得直接报错；
  // 但名字可能被老师自己改掉，硬件环境需要放宽时传 nameStrict:false 降级成提醒
  if (exp.teacherName) {
    if (exp.nameStrict === false) {
      softJudgedBy.push('teacherName');
      if (id.teacherName && exp.teacherName !== id.teacherName) warns.push(`teacherName 期望 ${exp.teacherName} 实为 ${id.teacherName}`);
    } else {
      judgedBy.push('teacherName');
      if (id.teacherName && exp.teacherName !== id.teacherName) diffs.push(`teacherName 期望 ${exp.teacherName} 实为 ${id.teacherName}`);
    }
  }
  if (exp.organizationId) {
    if (exp.orgStrict === true) {
      judgedBy.push('organizationId');
      if (id.organizationId && exp.organizationId !== id.organizationId) diffs.push(`organizationId 期望 ${exp.organizationId} 实为 ${id.organizationId}（orgStrict 已开）`);
    } else {
      softJudgedBy.push('organizationId');
      if (id.organizationId && exp.organizationId !== id.organizationId) warns.push(`organizationId 期望 ${exp.organizationId} 实为 ${id.organizationId}（软判据，仅提醒）`);
    }
  }
  const pinned = judgedBy.length > 0 || softJudgedBy.length > 0;
  return { pinned, ok: diffs.length === 0, diffs, warns, judgedBy, softJudgedBy };
}

/* ---------- HTTP 入口 ---------- */
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'content-type, x-acct' });
    return res.end();
  }

  if (u.pathname === '/health') {
    const list = allConns();
    const primary = pick('');
    const deep = u.searchParams.get('deep') === '1';
    const acct = (u.searchParams.get('acct') || '').trim();
    const base = {
      ok: true,
      mode: 'multi-slot',
      // —— 以下字段保持基线形状，老调用方（pipeline 的 connected 判定等）不受影响
      connected: list.length > 0,
      alive: list.some(c => c.alive),
      build: primary ? (primary.build || null) : null,
      pending: pending.size,
      connects: totalConnects,
      lastPongMsAgo: primary && primary.lastPongAt ? Date.now() - primary.lastPongAt : null,
      misses: primary ? primary.misses : 0,
      // —— 新增
      count: list.length,
      conns: slotsView(),
      // 落盘回传的体检数：sent 发出的调用数，filled 走了落盘并读回，recovered 确认包丢失但结果捞回，
      // lost 真失败。只要 recovered 在涨、lost 不涨，就说明这条修法在生效。
      spill: spillStats
    };
    if (!deep) return json(res, base);
    // 深查：连「登录的是谁」一起报。会话有效不等于人是对的
    const c0 = pick(acct);
    if (!c0) return json(res, { ...base, identityError: acct ? '没有这个账号槽：' + acct : '没有任何插件连接' });
    return call(c0, 'whoami', {}, 20000)
      .then(id => {
        const exp = readExpect();
        const m = matchExpect(id, exp);
        json(res, {
          ...base, identity: id, expect: exp,
          identityMatch: !m.pinned ? 'unpinned' : (m.ok ? 'match' : 'mismatch'),
          diffs: m.diffs, warns: m.warns,
          judgedBy: m.judgedBy, softJudgedBy: m.softJudgedBy
        });
      })
      .catch(e => json(res, { ...base, identityError: '取身份失败: ' + String(e.message || e) }, 502));
  }
  // 我是谁：显式查询入口
  if (u.pathname === '/whoami' && req.method === 'GET') {
    const acct = (u.searchParams.get('acct') || '').trim();
    const c = pick(acct);
    if (!c) return json(res, { ok: false, error: acct ? '没有这个账号槽：' + acct : '没有任何插件连接', conns: slotsView() }, 503);
    return call(c, 'whoami', {}, 20000)
      .then(id => {
        const exp = readExpect();
        const m = matchExpect(id, exp);
        json(res, {
          ok: true, acct: c.id, identity: id, expect: exp,
          identityMatch: !m.pinned ? 'unpinned' : (m.ok ? 'match' : 'mismatch'),
          diffs: m.diffs, warns: m.warns,
          judgedBy: m.judgedBy, softJudgedBy: m.softJudgedBy,
          note: m.pinned ? '已钉住期望身份（config/expect.json）' : '未钉住期望身份：跑 node tools/whoami.js --pin 可固定当前账号'
        });
      })
      .catch(e => json(res, { ok: false, acct: c.id, error: String(e.message || e) }, 502));
  }

  // 每次 /health 都顺带把「还没认出身份」的槽补探一次（15 秒节流），
  // 这样用户登录完只要刷新界面，就会自己变「已登录」，完全不用手点按钮。
  for (const c of conns.values()) {
    if (!c.authed && !c.blocked && Date.now() - (c.lastProbeAt || 0) > 15000) {
      probeIdentity(c, 0);
    }
    // 顺带把「这个槽是哪个配置目录」认出来（20 秒节流、最多试 3 次），删槽要用
    if (!c.name && !c.seat && c.remotePort && Date.now() - (c.seatAt || 0) > 4000) {
      c.seatAt = Date.now();
      try { seatOfConn(c); } catch (e) { }
    }
  }

  if (u.pathname === '/accounts') {
    return json(res, { ok: true, count: conns.size, conns: slotsView() });
  }

  // 实验测量入口：GET /stats（按工具聚合 count/errors/p50/p95/体积）
  if (u.pathname === '/stats') {
    return json(res, { ok: true, ...statsView() });
  }

  // 控制台页面：GET /ui （优先同目录 ui-v5.html → v4 → v3 → v2 → ui.html；BRIDGE_UI_FILE 可强制指定）
  if (u.pathname === '/ui' || u.pathname === '/ui/') {
    const cand = ['ui-v12.html', 'ui-v11.html', 'ui-v10.html', 'ui-v9.html', 'ui-v8.html', 'ui-v7.html', 'ui-v6.html', 'ui-v5.html', 'ui-v4.html', 'ui-v3.html', 'ui-v2.html', 'ui.html'].map((f) => pathMod.join(__dirname, f));
    const uiFile = process.env.BRIDGE_UI_FILE || cand.find((p) => fs.existsSync(p)) || cand[1];
    return fs.readFile(uiFile, 'utf8', (err, html) => {
      if (err) return json(res, { ok: false, error: '找不到 UI 文件：' + uiFile }, 404);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
    });
  }

  if (u.pathname === '/acct/new' && req.method === 'POST') {
    let body = '';
    req.on('data', d => body += d);
    req.on('end', async () => {
      let b = {}; try { b = body ? JSON.parse(body) : {}; } catch (e) { return json(res, { ok: false, error: '参数不是合法 JSON' }, 400); }
      const name = String(b.name || '').trim();
      if (!/^[\w\u4e00-\u9fa5-]{1,24}$/.test(name)) {
        return json(res, { ok: false, error: '账号名只能用中文、英文、数字、下划线或连字符（1-24 字）' }, 400);
      }
      const prof = pathMod.join(PROFILES_DIR, name);
      try {
        if (!fs.existsSync(CHROME)) throw new Error('找不到 Chrome：' + CHROME);
        if (!fs.existsSync(EXT_PATH)) throw new Error('找不到扩展目录：' + EXT_PATH);
        fs.mkdirSync(prof, { recursive: true });
        const port = await findDebugPort();
        const child = spawn(CHROME, [
          '--user-data-dir=' + prof,
          '--remote-debugging-port=' + port,
          '--no-first-run',
          '--no-default-browser-check',
          '--window-size=1500,1000',
          'https://teacher.reachacademy.cn/teacher',
          'http://127.0.0.1:8787/ui'
        ], { detached: true, stdio: 'ignore' });
        child.unref();
        fs.writeFileSync(pathMod.join(PROFILES_DIR, '_' + name + '.pid'), String(child.pid));
        log('新建账号槽 ' + name + '（端口 ' + port + '，pid ' + child.pid + '）');
        const wsUrl = await waitDebug(port, 15000);
        let extResult = null, extError = null;
        try { extResult = await loadExtViaCDP(wsUrl, EXT_PATH); }
        catch (e) { extError = String((e && e.message) || e); }
        log('账号槽 ' + name + ' 扩展：' + (extResult ? '已装 ' + JSON.stringify(extResult) : '失败 ' + extError));
        json(res, { ok: true, name, profile: prof, port, pid: child.pid, extension: extResult, extensionError: extError });
      } catch (e) {
        json(res, { ok: false, error: String((e && e.message) || e) }, 500);
      }
    });
    return;
  }

  // 删除一个账号槽：确认后关掉它的 Chrome（连带子进程）+ 删掉 profiles\<账号名> 整个目录
  if (u.pathname === '/acct/remove' && req.method === 'POST') {
    let body = '';
    req.on('data', d => body += d);
    req.on('end', async () => {
      let p = {};
      try { p = body ? JSON.parse(body) : {}; } catch (e) { return json(res, { ok: false, error: '参数不是合法 JSON' }, 400); }
      const acct = String(p.acct || req.headers['x-acct'] || '').trim();
      const c = pick(acct);
      let name = String(p.name || (c && (c.name || seatOfConn(c))) || '').trim();
      if (!c && !name) return json(res, { ok: false, error: acct ? '没有这个账号槽：' + acct : '没有任何插件连接' }, 404);
      if (!name) return json(res, { ok: false, error: '认不出这个槽对应哪个配置目录，先点「重新识别身份」，或者等它登录一次' }, 400);
      if (p.confirm !== true) {
        return json(res, { ok: false, need: 'confirm', name, error: '删除前要带 confirm:true（界面会再确认一次）' }, 400);
      }
      const dir = profileDirOf(name);
      if (!fs.existsSync(dir)) {
        return json(res, {
          ok: false,
          error: `「${name}」没有独立配置目录，不是从控制台新建的槽。删它只会关窗口、并不清掉登录态，容易误伤，先手动处理。`,
          name, profile: dir
        }, 409);
      }
      const sid = c ? c.id : null;
      // 按“用这个配置目录的 chrome 进程”来关，而不是信 spawn 时的 pid（chrome 可能自己换 pid）
      const k = killProfile(dir);
      const killed = k.killed > 0;
      if (c) dropConn(c, '用户从控制台删除该槽');
      await new Promise(r => setTimeout(r, 1200));
      if (sid && conns.has(sid)) dropConn(conns.get(sid), '删除后的清理');
      let removed = false, leftError = null;
      for (let i = 0; i < 8; i++) {
        try {
          fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 });
          if (!fs.existsSync(dir)) { removed = true; break; }
        } catch (e) { leftError = String((e && e.message) || e); }
        await new Promise(r => setTimeout(r, 500));
      }
      try { const pf = pathMod.join(PROFILES_DIR, '_' + name + '.pid'); if (fs.existsSync(pf)) fs.unlinkSync(pf); } catch (e) { }
      log(`删除账号槽 ${name}（${sid}）：窗口${killed ? '已关（' + k.killed + ' 个进程）' : '没关掉' + (k.out ? ' ' + k.out : '')}，配置目录${removed ? '已删' : '有残留 ' + (leftError || '')}`);
      json(res, { ok: true, name, acct: sid, killed, removed, leftError, profile: dir, pids: k.pids });
    });
    return;
  }

  if (u.pathname === '/reprobe' && req.method === 'GET') {
    const c = pick(u.searchParams.get('acct') || '');
    if (!c) return json(res, { ok: false, error: '没有可探测的槽', conns: slotsView() }, 503);
    probeIdentity(c).then(label => json(res, { ok: true, id: c.id, label }));
    return;
  }

  // 取本地文件给页面用：GET /sink?path=<绝对路径>（基线行为不变）
  if (u.pathname === '/sink' && req.method === 'GET') {
    const target = u.searchParams.get('path');
    if (!target) return json(res, { ok: false, error: '缺少 path' }, 400);
    return fs.readFile(target, (err, buf) => {
      if (err) return json(res, { ok: false, error: String(err.message) }, 404);
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': buf.length, 'Access-Control-Allow-Origin': '*' });
      res.end(buf);
    });
  }
  // 落盘入口（基线行为不变）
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
      } catch (e) { json(res, { ok: false, error: String(e.message || e) }, 500); }
    });
    return;
  }

  // 常用卡片：把平台数据削成「人话列表」，前端一行一条，不需要看 JSON
  if (u.pathname === '/cards' && req.method === 'GET') {
    const acct = (u.searchParams.get('acct') || '').trim();
    const what = (u.searchParams.get('what') || 'courses').trim();
    const c = pick(acct);
    if (!c) return json(res, { ok: false, error: acct ? '没有这个账号槽：' + acct : '没有任何插件连接' }, 404);

    // —— 三个「点一下就出结果」的常用查询：待批阅 / 班级学生 / 课程广场 ——
    // 都不需要懂 JSON，也不用 Agent 编排：桥这边把平台数据削成一行一条的人话
    const rowsOf = (body) => {
      const d = (body && body.data !== undefined) ? body.data : body;
      if (Array.isArray(d)) return d;
      if (d && Array.isArray(d.data)) return d.data;
      if (d && Array.isArray(d.items)) return d.items;
      return [];
    };
    const getJson = async (p, ms) => {
      const lim = ms || 15000;
      const r = await call(c, 'api', { path: p, method: 'GET', timeout: lim, maxMs: lim }, lim + 5000);
      if (!r || (r.status && r.status >= 400)) throw new Error('平台返回 HTTP ' + ((r && r.status) || '无回包'));
      return r.data;
    };
    const classesOf = async (n) => {
      const all = rowsOf(await getJson('/api/portal/teacher/me/projects', 15000));
      return all.slice(0, n || all.length);
    };
    const shortErr = (e) => String((e && e.message) || e).slice(0, 60);

    if (what === 'reviews') {
      (async () => {
        const items = [];
        let need = 0, total = 0, bad = 0;
        for (const k of await classesOf(3)) {
          try {
            const subs = rowsOf(await getJson('/api/teacher/quiz/review/submissions?projectId=' + encodeURIComponent(k.id) + '&limit=50', 12000));
            // 平台上「待批」的真实判据是 reviewRequired:true 且还没 reviewedAt，不是 status（客观题自动出分后 status 是 completed）
            const pend = subs.filter(x => x.reviewRequired === true && !x.reviewedAt);
            const scored = subs.filter(x => x.totalScore != null);
            const avg = scored.length ? (scored.reduce((a, x) => a + (x.totalScore || 0), 0) / scored.length) : null;
            need += pend.length; total += subs.length;
            const last = subs.map(x => x.submittedAt || x.completedAt || '').sort().pop() || '';
            items.push({
              t: k.name,
              s: subs.length
                ? ('共 ' + subs.length + ' 份提交' + (avg != null ? ' · 平均 ' + avg.toFixed(1) + ' 分' : '') + (pend.length ? ' · 待批 ' + pend.length + ' 份' : ''))
                : '还没有人交卷',
              m: last.slice(0, 10).slice(5)
            });
            if (pend.length) {
              pend.slice(0, 2).forEach(x => items.push({
                t: '· 待批 ' + (x.studentName || '学生'),
                s: (x.moduleTitle || '未知模块').slice(0, 22),
                m: (x.submittedAt || '').slice(0, 10)
              }));
            }
            const latest = subs.slice().sort((a, b) => String(b.submittedAt || '').localeCompare(String(a.submittedAt || ''))).slice(0, 3);
            latest.forEach(x => items.push({
              t: '· ' + (x.studentName || '学生'),
              s: (x.totalScore != null ? x.totalScore + ' 分' : '未出分') + ' · ' + (x.moduleTitle || '未知模块').slice(0, 18),
              m: (x.submittedAt || '').slice(5, 10)
            }));
          } catch (e) {
            bad++;
            items.push({ t: k.name, s: '这次没读出来：' + shortErr(e), m: '' });
          }
        }
        json(res, {
          ok: true, acct: c.id, title: '交卷情况', count: items.length,
          note: bad ? ('有 ' + bad + ' 个班这次没读出来，可以再点一次')
            : ('共 ' + total + ' 份提交 · ' + (need ? '要你手动批的有 ' + need + ' 份' : '没有要你手动批的（客观题平台上已经自动出分）')),
          empty: '这个账号下还没有人交过卷。',
          items
        });
      })().catch(e => json(res, { ok: false, acct: c.id, error: String((e && e.message) || e) }, 502));
      return;
    }

    if (what === 'roster') {
      (async () => {
        const items = [];
        for (const k of await classesOf(3)) {
          try {
            const st = rowsOf(await getJson('/api/portal/teacher/me/projects/' + encodeURIComponent(k.id) + '/students', 15000));
            const joined = st.filter(x => x.membershipStatus === 'active');
            const notIn = st.filter(x => x.membershipStatus !== 'active');
            items.push({
              t: k.name,
              s: st.length ? ('共 ' + st.length + ' 人 · 在班 ' + joined.length + (notIn.length ? ' · 未进班 ' + notIn.length : '')) : '这个班还没加学生',
              m: String(k.code || '').replace('PROJECT-', '').slice(0, 8)
            });
            if (st.length) {
              items.push({ t: '· 名单', s: st.slice(0, 40).map(x => x.displayName || x.username || '学生').join('、'), m: '' });
            }
            if (notIn.length) {
              items.push({ t: '· 未进班', s: notIn.map(x => x.displayName || x.username || '学生').join('、'), m: '' });
            }
          } catch (e) {
            items.push({ t: k.name, s: '这次没读出来：' + shortErr(e), m: '' });
          }
        }
        json(res, {
          ok: true, acct: c.id, title: '班级学生', count: items.length, note: '',
          empty: '这个账号下还没有带学生的班级。', items
        });
      })().catch(e => json(res, { ok: false, acct: c.id, error: String((e && e.message) || e) }, 502));
      return;
    }

    if (what === 'market') {
      getJson('/api/portal/teacher/courses/cards/page?collection=marketplace&sort=favorites&page=1&pageSize=10&locale=zh-CN', 20000)
        .then(body => {
          const d = (body && body.data && Array.isArray(body.data.items)) ? body.data : body;
          const rows = (d && Array.isArray(d.items)) ? d.items : [];
          const items = rows.slice(0, 10).map(x => ({
            t: x.name || '(未命名课程)',
            s: [x.creatorName, x.gradeLevel, ((x.moduleCount || 0) + ' 个模块')].filter(Boolean).join(' · '),
            m: '★' + (x.starCount || 0) + ' · 用过 ' + (x.useCount || 0)
          }));
          json(res, {
            ok: true, acct: c.id, title: '课程广场 · 收藏最多', count: items.length,
            note: (d && d.total) ? ('广场上共 ' + d.total + ' 门课，这里列被收藏最多的十门') : '',
            empty: '广场这次没返回内容，过会儿再点一次。', items
          });
        })
        .catch(e => json(res, { ok: false, acct: c.id, error: String((e && e.message) || e) }, 502));
      return;
    }

    const spec = {
      courses: { path: '/api/portal/teacher/courses?page=1&pageSize=20', title: '我的课程' },
      classes: { path: '/api/portal/teacher/me/projects', title: '我的班级' },
      timetable: { path: '/api/portal/teacher/me/timetables', title: '我的课表' },
    }[what];
    if (!spec) return json(res, { ok: false, error: '不认识的类型：' + what }, 400);
    call(c, 'api', { path: spec.path, method: 'GET', timeout: 20000, maxMs: 20000 }, 25000)
      .then(r => {
        const d = (r && r.data) || {};
        const rows = (d && d.data && Array.isArray(d.data.data)) ? d.data.data : (Array.isArray(d.data) ? d.data : []);
        let items = [];
        if (what === 'courses') {
          items = rows.map(x => ({
            t: x.name,
            s: [x.gradeLevel, x.subjectCode].filter(Boolean).join(' · ') + (x.moduleCount ? '，' + x.moduleCount + ' 个模块' : ''),
            m: (x.updatedAt || '').slice(0, 10) + (x.code && x.code.indexOf('DECK') === 0 ? ' · ' + x.code : ''),
          }));
        } else if (what === 'classes') {
          items = rows.map(x => ({ t: x.name, s: x.description || '班级项目', m: x.status || '' }));
        } else {
          items = rows.map(x => ({ t: x.name, s: (x.slots ? x.slots.length : 0) + ' 节课', m: (x.updatedAt || '').slice(0, 10) }));
        }
        json(res, {
          ok: true, acct: c.id, title: spec.title, count: items.length, items,
          note: '',
          empty: what === 'courses' ? '这个账号下还没有课程。'
            : what === 'classes' ? '这个账号下还没有班级。'
            : '这个账号的课表是空的。'
        });
      })
      .catch(e => json(res, { ok: false, acct: c.id, error: String(e.message || e) }, 502));
    return;
  }

  // 一键把这个槽的教师端页面调出来（窗口被关掉时用）
  if (u.pathname === '/slot/open' && req.method === 'POST') {
    let body = '';
    req.on('data', d => body += d);
    req.on('end', async () => {
      let p = {};
      try { p = body ? JSON.parse(body) : {}; } catch (e) { return json(res, { ok: false, error: '参数不是合法 JSON' }, 400); }
      const c = pick((p.acct || req.headers['x-acct'] || '').toString().trim());
      if (!c) return json(res, { ok: false, error: '没有这个账号槽' }, 404);
      try {
        const r = await call(c, 'open', { url: 'https://teacher.reachacademy.cn/teacher', silent: false }, 30000);
        json(res, { ok: true, acct: c.id, tab: r });
      } catch (e) {
        json(res, { ok: false, acct: c.id, error: String(e.message || e) }, 502);
      }
    });
    return;
  }

  if (u.pathname === '/orgs' && req.method === 'GET') {
    const acct = (u.searchParams.get('acct') || '').trim();
    const c = pick(acct);
    if (!c) return json(res, { ok: false, error: acct ? '没有这个账号槽：' + acct : '没有任何插件连接' }, 404);
    readOrgs(c)
      .then(o => json(res, { ok: true, acct: c.id, name: c.name, currentOrgId: o.currentOrgId, current: o.current, orgs: o.orgs }))
      .catch(e => json(res, { ok: false, acct: c.id, error: String(e.message || e) }, 502));
    return;
  }

  // 切机构：走平台自己的机构下拉（点开 → 点目标机构 → 平台自己 POST 到 portal 再跳回教师端）
  // 不伪造请求：接口侧拦不到 portal 域，只有平台页面自己发得出去。
  if (u.pathname === '/org/switch' && req.method === 'POST') {
    let body = '';
    req.on('data', d => body += d);
    req.on('end', async () => {
      let p = {};
      try { p = body ? JSON.parse(body) : {}; } catch (e) { return json(res, { ok: false, error: '参数不是合法 JSON' }, 400); }
      const acct = (p.acct || req.headers['x-acct'] || u.searchParams.get('acct') || '').toString().trim();
      const c = pick(acct);
      if (!c) return json(res, { ok: false, error: acct ? '没有这个账号槽：' + acct : '没有任何插件连接' }, 404);
      const orgId = String(p.orgId || '').trim();
      if (!orgId) return json(res, { ok: false, error: '缺少 orgId' }, 400);

      try {
        const before = await readOrgs(c);
        const want = before.orgs.find(o => o.id === orgId);
        if (!want) return json(res, { ok: false, error: '这个账号没有该机构', orgs: before.orgs }, 400);
        if (before.currentOrgId === orgId) {
          return json(res, { ok: true, changed: false, current: before.current, currentOrgId: orgId, orgs: before.orgs });
        }

        await call(c, 'dom', { op: 'click', selector: 'button[aria-haspopup="menu"]' }, 20000);
        const items = await call(c, 'dom', { op: 'texts', selector: '[role="menuitemradio"]' }, 20000);
        const idx = (items || []).findIndex(t => String(t || '').indexOf(want.name) >= 0);
        if (idx < 0) return json(res, { ok: false, error: '机构下拉里没找到「' + want.name + '」', items }, 502);

        await call(c, 'dom', { op: 'click', selector: '[role="menuitemradio"]', index: idx }, 20000);

        // 平台会整页跳转一次，这期间教师端接口会短暂不可用，所以轮询而非死等一次
        let after = null;
        for (let i = 0; i < 20; i++) {
          await new Promise(r => setTimeout(r, 1000));
          try {
            const o = await readOrgs(c);
            if (o.currentOrgId === orgId) { after = o; break; }
          } catch (e) { /* 跳转中，忽略 */ }
        }
        if (!after) return json(res, { ok: false, error: '点了但没切过去（页面可能还在跳转，稍后重试）', items }, 504);

        c.org = after.current;
        probeIdentity(c, 0);
        log('槽 ' + c.id + ' 切机构：' + before.current + ' → ' + after.current);
        json(res, { ok: true, changed: true, before: before.current, current: after.current, currentOrgId: after.currentOrgId, orgs: after.orgs });
      } catch (e) {
        json(res, { ok: false, error: String(e.message || e) }, 502);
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
      const acct = (req.headers['x-acct'] || u.searchParams.get('acct') || '').toString().trim();
      const c = pick(acct);
      if (!c) {
        return json(res, {
          ok: false,
          error: acct ? `没有这个账号槽：${acct}` : '没有任何插件连接（先打开浏览器里的扩展）',
          conns: slotsView()
        }, acct ? 404 : 503);
      }
      const t0 = Date.now();
      let out, st;
      try {
        const r = await call(c, name, p, p.timeout || 60000);
        out = { ok: true, servicedBy: c.id, label: c.label || null, result: r, ms: Date.now() - t0 };
        st = 200;
      } catch (e) {
        out = { ok: false, servicedBy: c.id, label: c.label || null, error: String(e.message || e), ms: Date.now() - t0 };
        st = 502;
      }
      recordReq({
        route: '/tool', tool: name, acct: acct || c.id, status: st,
        reqBytes: Buffer.byteLength(body || ''),
        respBytes: Buffer.byteLength(JSON.stringify(out) || ''),
        ms: Date.now() - t0
      });
      return json(res, out, st);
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
  // 关键改动：不再顶掉旧连接，而是各自入册
  const c = {
    id: 'c' + (++nextConn), socket, buf: Buffer.alloc(0),
    alive: true, misses: 0, build: null, since: Date.now(), lastPongAt: 0,
    label: null, name: null, org: null, teacherId: null, authed: false, blocked: false, lastProbeAt: 0,
    remotePort: socket.remotePort, seat: null, seatTries: 0, seatAt: 0
  };
  conns.set(c.id, c);
  totalConnects++;
  log(`槽 ${c.id} 接入，当前在线 ${conns.size} 个`);
  socket.setNoDelay(true);
  socket.on('data', d => { c.buf = Buffer.concat([c.buf, d]); wsDrain(c); });
  socket.on('close', () => dropConn(c, '插件断线（socket close）'));
  socket.on('error', () => dropConn(c, '插件断线（socket error）'));
  socket.on('end', () => dropConn(c, '插件断线（socket end）'));
  // 接入后稍等再探身份，避开连接建立瞬间的忙
  setTimeout(() => probeIdentity(c), 600);
  // 同时把这个槽认领到它的配置目录（删槽要用；不靠界面刷新触发）
  setTimeout(() => { try { seatOfConn(c); } catch (e) { } }, 1200);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('无垠学堂 AI 桥（多账号槽）已启动  http://127.0.0.1:' + PORT);
  console.log('GET /health · GET /accounts · GET /reprobe?acct=<槽> · POST /tool/<名字> 可带 X-Acct');
});





