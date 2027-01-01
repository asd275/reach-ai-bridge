#!/usr/bin/env node
// 实验驱动：同一任务集，两种传输（CLI 子进程 / MCP stdio），输出可直接对比的 JSONL。
//
// 为什么这样设计：
//   比"MCP 好还是 CLI 好"时，最容易犯的错是两边跑的活不一样。
//   这里任务定义只有一份，MODE 只决定"怎么把活送到桥上"，其余完全相同。
//
// 用法：
//   node experiments/bench.js --mode cli --acct c1 --course <课程ID> --node <节点ID> --nodename <原名>
//   node experiments/bench.js --mode mcp --acct c1 --course <课程ID> --node <节点ID> --nodename <原名>
//
// 输出：每条任务一行 JSON + 汇总；同时写 experiments/results/<mode>-<时间>.jsonl

const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const ROOT = path.resolve(__dirname, '..');
const NODE = process.execPath;
const BRIDGE = process.env.REACH_BRIDGE || 'http://127.0.0.1:8787';

function parseArgs(list) {
  const o = { _: [] };
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      o[k] = (list[i + 1] && !list[i + 1].startsWith('--')) ? list[++i] : 'true';
    } else o._.push(a);
  }
  return o;
}
const A = parseArgs(process.argv.slice(2));
const MODE = A.mode || 'cli';
const ACCT = A.acct || '';
const COURSE = A.course || '';
const NODE_ID = A.node || '';
const NODE_NAME = A.nodename || '秦的统一';
const TMP_NAME = A.tmpname || '实验临时名-v1';
const OUT_DIR = path.join(__dirname, 'results');
const OUT = A.out || path.join(OUT_DIR, `${MODE}-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`);
// MCP 的写路径有两种：node=reach_node_op（进程内直调） / cli=reach_cli（起子进程，等价于 CLI 的成本）
const WRITE = A.writepath || 'node';
const renvia = (s, t) => WRITE === 'node'
  ? s.call('reach_node_op', { action: 'rename', courseId: COURSE, courseNodeId: NODE_ID, title: t, acct: ACCT })
  : s.call('reach_cli', { cmd: 'rename', args: [COURSE, NODE_ID, t], acct: ACCT });

async function bridgeStats() {
  const r = await fetch(`${BRIDGE}/stats`, { signal: AbortSignal.timeout(4000) });
  return await r.json();
}

/* ---------- CLI 通道：一条命令一个进程 ---------- */
function spawnCli(cmd, argv, acct) {
  return new Promise(resolve => {
    const t0 = Date.now();
    const p = spawn(NODE, [path.join(ROOT, 'pipeline', 'platform-client.js'), cmd, ...argv], {
      cwd: ROOT,
      env: { ...process.env, ...(acct ? { REACH_ACCT: acct } : {}) }
    });
    let out = '', err = '';
    p.stdout.on('data', d => out += d);
    p.stderr.on('data', d => err += d);
    p.on('close', code => resolve({ ok: code === 0, ms: Date.now() - t0, out: out.trim(), err: err.trim() }));
    p.on('error', e => resolve({ ok: false, ms: Date.now() - t0, out, err: String(e.message) }));
  });
}

/* ---------- MCP 通道：一次会话，initialize 只做一次 ---------- */
/**
 * 判定一次调用是否真的成功。
 * 为什么需要这么严：MCP 工具的失败回执是 JSON 里的 ok:false + node 的 stack trace，
 * 早期版本只看"文本里有没有'失败'俩字"，会把 ENOENT 当成成功，整轮数据全废。
 */
function judgeOk(txt, msg) {
  if (msg && msg.error) return false;
  const s = String(txt || '');
  const head = s.slice(0, 2000);
  if (/Cannot find module|ENOENT|ECONNREFUSED|ETIMEDOUT|Error:|\bat Function\./.test(head)) return false;
  try {
    const j = JSON.parse(s);
    if (j && typeof j === 'object' && j.ok === false) return false;
  } catch { }
  return true;
}

class McpSession {
  constructor() { this.id = 0; this.waiters = new Map(); this.buf = ''; }
  async start() {
    const t0 = Date.now();
    this.child = spawn(NODE, [path.join(ROOT, 'mcp', 'server.js')], { cwd: ROOT, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child.stdout.on('data', d => {
      this.buf += d.toString('utf8');
      let i;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i).trim();
        this.buf = this.buf.slice(i + 1);
        if (!line) continue;
        let msg; try { msg = JSON.parse(line); } catch { continue; }
        const w = this.waiters.get(msg.id);
        if (w) { this.waiters.delete(msg.id); w(msg); }
      }
    });
    this.child.stderr.on('data', () => { });
    await this.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'bench', version: '1' } });
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    return Date.now() - t0;
  }
  request(method, params, timeoutMs = 180000) {
    const id = ++this.id;
    const t0 = Date.now();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.waiters.delete(id); reject(new Error(`MCP 超时 ${timeoutMs}ms`)); }, timeoutMs);
      this.waiters.set(id, msg => { clearTimeout(timer); resolve({ msg, ms: Date.now() - t0 }); });
      try { this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); }
      catch (e) { clearTimeout(timer); reject(e); }
    });
  }
  async call(name, args) {
    const r = await this.request('tools/call', { name, arguments: args });
    const txt = (r.msg.result && r.msg.result.content && r.msg.result.content[0] && r.msg.result.content[0].text) || JSON.stringify(r.msg);
    return { ok: judgeOk(txt, r.msg), ms: r.ms, out: txt };
  }
  stop() { try { this.child.stdin.end(); this.child.kill(); } catch { } }
}

/* ---------- 任务定义（只有一份） ---------- */
// 每个任务返回 {ok, parts:[{ok,ms,out}], note}
const TASKS = {
  T1: {
    desc: '只读：列出我的课程（≤5 门）',
    cli: async () => [{ ...(await spawnCli('courses', [], ACCT)) }],
    mcp: async (s) => [{ ...(await s.call('reach_api', { path: '/api/portal/teacher/courses?page=1&pageSize=5', acct: ACCT })) }]
  },
  T2: {
    desc: '只读：读某课结构树',
    cli: async () => [{ ...(await spawnCli('tree', [COURSE], ACCT)) }],
    mcp: async (s) => [{ ...(await s.call('reach_tree', { courseId: COURSE, acct: ACCT })) }]
  },
  T3: {
    desc: '写：改节点名再改回（2 次调用，可逆）',
    cli: async () => {
      const a = await spawnCli('rename', [COURSE, NODE_ID, TMP_NAME], ACCT);
      if (!a.ok) return [a];
      const b = await spawnCli('rename', [COURSE, NODE_ID, NODE_NAME], ACCT);
      return [a, b];
    },
    mcp: async (s) => {
      const a = await renvia(s, TMP_NAME);
      if (!a.ok) return [a];
      const b = await renvia(s, NODE_NAME);
      return [a, b];
    }
  },
  T4: {
    desc: '复合写：读树→改名→回读验证→改回（真实场景：改完要自证）',
    cli: async () => {
      const r = [];
      r.push(await spawnCli('tree', [COURSE], ACCT));
      r.push(await spawnCli('rename', [COURSE, NODE_ID, TMP_NAME], ACCT));
      r.push(await spawnCli('tree', [COURSE], ACCT));
      r.push(await spawnCli('rename', [COURSE, NODE_ID, NODE_NAME], ACCT));
      return r;
    },
    mcp: async (s) => {
      const r = [];
      r.push(await s.call('reach_tree', { courseId: COURSE, acct: ACCT }));
      r.push(await renvia(s, TMP_NAME));
      r.push(await s.call('reach_tree', { courseId: COURSE, acct: ACCT }));
      r.push(await renvia(s, NODE_NAME));
      return r;
    }
  },
  T5: {
    desc: '大响应：拉一次大 JSON，看通道是否会被撑断',
    cli: async () => [{ ...(await spawnCli('tree', [COURSE, '--ids'], ACCT)) }],
    mcp: async (s) => [{ ...(await s.call('reach_api', { path: '/api/portal/teacher/courses?page=1&pageSize=300', acct: ACCT })) }]
  },
  T7: {
    desc: '多账号：切到另一个老师账号查课程数',
    cli: async () => [{ ...(await spawnCli('courses', [], A.other || 'c3')) }],
    mcp: async (s) => [
      { ...(await s.call('reach_accounts', {})) },
      { ...(await s.call('reach_api', { path: '/api/portal/teacher/courses?page=1&pageSize=5', acct: A.other || 'c3' })) }
    ]
  }
};

/* ---------- 执行 ---------- */
(async () => {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const lines = [];
  const before = await bridgeStats();
  const s0 = Date.now();
  let session = null, setupMs = 0;
  if (MODE === 'mcp') {
    session = new McpSession();
    setupMs = await session.start();
    lines.push(JSON.stringify({ kind: 'setup', mode: MODE, setupMs }));
  }

  const order = (A.tasks && A.tasks !== 'ALL') ? A.tasks.split(',') : Object.keys(TASKS);
  const rows = [];

  for (const t of order) {
    const def = TASKS[t];
    if (!def) { console.log(`跳过未知任务 ${t}`); continue; }
    const st0 = (await bridgeStats()).total;
    const t0 = Date.now();
    let parts = [];
    try {
      parts = MODE === 'cli' ? await def.cli() : await def.mcp(session);
    } catch (e) {
      parts = [{ ok: false, ms: Date.now() - t0, out: '', err: String(e.message || e) }];
    }
    const wallMs = Date.now() - t0;
    const st1 = (await bridgeStats()).total;
    const row = {
      kind: 'task', mode: MODE, task: t, desc: def.desc,
      wallMs, calls: st1 - st0,
      ok: parts.every(p => p.ok),
      partMs: parts.map(p => p.ms),
      retries: Math.max(0, parts.length - 1),
      sample: (parts[parts.length - 1] && (parts[parts.length - 1].out || parts[parts.length - 1].err) || '').slice(0, 160)
    };
    rows.push(row);
    lines.push(JSON.stringify(row));
    console.log(`[${MODE}] ${t} ${row.ok ? 'OK ' : 'FAIL'} wall=${wallMs}ms calls=${row.calls} retries=${row.retries}  ${def.desc}`);
  }

  if (session) session.stop();
  const totalMs = Date.now() - s0;
  const after = await bridgeStats();
  const summary = {
    kind: 'summary', mode: MODE, setupMs, totalMs,
    tasks: rows.length, ok: rows.filter(r => r.ok).length,
    totalCalls: after.total - before.total,
    // 调用放大率：实际调用 / 理论最少（T1=1,T2=1,T3=2,T7=1/2）
    minCalls: order.reduce((n, t) => n + (t === 'T3' ? 2 : t === 'T7' ? (MODE === 'mcp' ? 2 : 1) : 1), 0),
    bridgeP95: after.routes && Object.fromEntries(Object.entries(after.routes).map(([k, v]) => [k, v.p95]))
  };
  summary.amplification = summary.minCalls ? +(summary.totalCalls / summary.minCalls).toFixed(2) : 0;
  lines.push(JSON.stringify(summary));
  fs.writeFileSync(OUT, lines.join('\n') + '\n', 'utf8');
  console.log('\n对照：' + OUT);
  console.log(JSON.stringify(summary, null, 1));
})().catch(e => { console.error('跑挂了：' + (e && e.message || e)); process.exit(1); });
