#!/usr/bin/env node
/**
 * 无垠学堂 · 课程结构批量工具
 *
 * 依赖：本机桥（http://127.0.0.1:8787）+ 「无垠学堂 · AI 桥」Chrome 扩展 + 已登录的教师端标签页。
 * 零依赖，直接用 node 跑。
 *
 * 用法：
 *   node structure.js tree    <courseId>                      # 打印整棵结构树
 *   node structure.js add     <courseId> <名称> [--parent 节点ID]  # 新建一个章/节（走页面自动化）
 *   node structure.js move    <courseId> <plan.json>           # 按计划批量改顺序/归属（走接口）
 *   node structure.js demo    <courseId>                       # 演示：读结构 → 原样回写（验证链路）
 *
 * 已验证可用的接口：
 *   GET  /teacher/courses/{id}/draft-navigation   → 全量结构 + workspace.lockVersion
 *   PUT  /teacher/courses/{id}/authoring/ops      → 提交全量结构快照（排序/移动）
 *   注意：Idempotency-Key 必须放在 HTTP header，只放 body 会 400。
 */

const BRIDGE = 'http://127.0.0.1:8787';
const crypto = require('crypto');

/* ---------------- 桥通信 ---------------- */

// 账号槽：带 X-Acct 才会路由到目标老师；不带就落到默认槽，多账号下会误报 course not found
const ACCT = process.env.REACH_ACCT || '';

async function bridge(tool, params) {
  const res = await fetch(`${BRIDGE}/tool/${tool}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(ACCT ? { 'X-Acct': ACCT } : {}) },
    body: JSON.stringify(params || {})
  });
  const j = await res.json();
  if (!j.ok) throw new Error(`${tool} 失败：${j.error}`);
  return j.result;
}

async function api(path, method = 'GET', body, headers) {
  const r = await bridge('api', { path, method, body, headers });
  if (r.status >= 400) {
    const text = typeof r.data === 'string' ? r.data : JSON.stringify(r.data);
    throw new Error(`HTTP ${r.status} ${method} ${path}\n${text}`);
  }
  let data = r.data;
  if (typeof data === 'string') {
    try { data = JSON.parse(data); } catch (e) { throw new Error('返回不是 JSON：' + data.slice(0, 300)); }
  }
  return data;
}

/* ---------------- 结构读写 ---------------- */

async function readTree(courseId) {
  const j = await api(`/teacher/courses/${courseId}/draft-navigation`);
  const d = j.result || j.data || j;
  if (!d || !Array.isArray(d.nodes)) throw new Error('draft-navigation 返回结构异常');
  return { lockVersion: d.workspace.lockVersion, nodes: d.nodes, raw: d };
}

async function writeTree(courseId, lockVersion, nodes) {
  const key = crypto.randomUUID();
  const body = {
    expectedLockVersion: lockVersion,
    idempotencyKey: key,
    nodes: nodes.map(n => ({
      courseNodeId: n.courseNodeId,
      parentNodeId: n.parentNodeId ?? null,
      sortKey: n.sortKey
    }))
  };
  const j = await api(`/teacher/courses/${courseId}/authoring/ops`, 'PUT', JSON.stringify(body), {
    'Idempotency-Key': key
  });
  const r = j.result || j;
  return r.lockVersion;
}

/* ---------------- 静默开页 ----------------
 * 默认在扩展自建的最小化窗口里跑：不抢焦点、不在标签栏多开、屏幕上没有任何变化。
 * 需要看的时候设环境变量 REACH_VISIBLE=1，才会开一个可见标签页。
 */
async function openPage(url) {
  const silent = process.env.REACH_VISIBLE !== '1';
  return await bridge('open', { url, silent });
}

async function closeHidden() {
  try { await bridge('close', { all: 'auto' }); } catch (e) { }
}

/* ---------------- 树形展示 ---------------- */

const ICON = { chapter: '第', section: '节', module: '▸' };

function renderTree(nodes) {
  const byParent = new Map();
  for (const n of nodes) {
    const p = n.parentNodeId || '__root__';
    if (!byParent.has(p)) byParent.set(p, []);
    byParent.get(p).push(n);
  }
  for (const arr of byParent.values()) arr.sort((a, b) => a.sortKey - b.sortKey);

  const out = [];
  const walk = (pid, depth) => {
    for (const n of byParent.get(pid) || []) {
      const pad = '  '.repeat(depth);
      const tag = ICON[n.nodeType] || '·';
      const title = n.title || n.moduleTitle || '(无标题)';
      const extra = n.nodeType === 'module'
        ? ` [${n.moduleType}${n.moduleVersionStatus ? '/' + n.moduleVersionStatus : ''}]`
        : '';
      out.push(`${pad}${tag} ${title}  sortKey=${n.sortKey}  id=${n.courseNodeId}${extra}`);
      walk(n.courseNodeId, depth + 1);
    }
  };
  walk('__root__', 0);
  return out.join('\n');
}

/* ---------------- 页面自动化：新建章 ---------------- */

/**
 * 建立章节走页面自动化（接口的建节点 body 目前拿不到，实测建章是异步提交的）。
 * 步骤：打开模块页 → 点「新建章」→ 填名称 → 点「创建」→ 回读结构确认。
 */
async function addNode(courseId, title, parentNodeId) {
  const tab = await openPage(`https://teacher.reachacademy.cn/teacher/courses/${courseId}?tab=modules`);
  const tabId = tab.id;
  await sleep(4000);

  // 等页面主体出来
  for (let i = 0; i < 20; i++) {
    const t = await bridge('dom', { op: 'text', selector: 'body', tabId });
    if (t && t.length > 200) break;
    await sleep(1000);
  }

  await bridge('dom', { op: 'clickText', selector: 'button', value: '新建章', tabId });
  await sleep(800);

  // 弹窗里的名称框没有 placeholder/aria-label，只能按 type 筛：取最后一个文本框（弹窗追加在末尾）
  const cnt = await bridge('dom', { op: 'count', selector: 'input', tabId });
  let target = -1;
  for (let i = 0; i < cnt; i++) {
    const tp = String((await bridge('dom', { op: 'attr', selector: 'input', attr: 'type', index: i, tabId })) || '');
    if (tp === '' || tp === 'text') target = i;
  }
  if (target < 0) throw new Error('找不到名称输入框，页面结构可能变了');

  await bridge('dom', { op: 'fill', selector: 'input', index: target, value: title, tabId });
  await sleep(200);
  await bridge('dom', { op: 'clickText', selector: 'button', value: '创建', tabId });
  await sleep(2500);

  const after = await readTree(courseId);
  const hit = after.nodes.find(n => (n.title || n.moduleTitle) === title);
  if (!hit) throw new Error('点了创建但回读结构里没有找到「' + title + '」，可能没提交成功');
  return hit;
}

async function count(tabId, selector) {
  try {
    return (await bridge('dom', { op: 'count', selector, tabId })) | 0;
  } catch (e) {
    if (/找不到元素/.test(e.message)) return 0;
    throw e;
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ---------------- 页面自动化：删除章 ---------------- */

/**
 * 删除章节同样走页面自动化。按钮上有精确的 aria-label（删除章“X”），可以直接命中，
 * 不受列表滚动位置影响（DOM click 不要求元素在视口内）。
 */
async function delNode(courseId, title) {
  const tab = await openPage(`https://teacher.reachacademy.cn/teacher/courses/${courseId}?tab=modules`);
  const tabId = tab.id;
  await sleep(4000);
  for (let i = 0; i < 20; i++) {
    const t = await bridge('dom', { op: 'text', selector: 'body', tabId });
    if (t && t.length > 200) break;
    await sleep(1000);
  }

  const sel = `button[aria-label="删除章“${title}”"]`;
  // 列表是异步渲染的，必须轮询到按钮真的出现，不能只看 body 有没有文字
  let exists = 0;
  for (let i = 0; i < 25; i++) {
    exists = await count(tabId, sel);
    if (exists) break;
    await sleep(1000);
  }
  if (!exists) throw new Error(`页面上没有「${title}」这一章（可能名字不对，或列表还没渲染）`);

  await bridge('dom', { op: 'click', selector: sel, index: 0, tabId });
  await sleep(800);

  // 确认弹窗追加在 body 末尾，所以最后一个「删除」就是弹窗里的那个
  const texts = await bridge('dom', { op: 'texts', selector: 'button', tabId });
  let last = -1;
  texts.forEach((t, i) => { if (String(t).trim() === '删除') last = i; });
  if (last < 0) throw new Error('没找到确认弹窗的「删除」按钮');

  await bridge('dom', { op: 'click', selector: 'button', index: last, tabId });
  await sleep(2500);

  const after = await readTree(courseId);
  const still = after.nodes.find(n => n.nodeType === 'chapter' && (n.title || '') === title);
  if (still) throw new Error('点了删除但章还在，可能被拦下了');
  return true;
}

/* ---------------- 批量改顺序 ---------------- */

/**
 * plan.json 格式：
 * {
 *   "chapterId": "6e8aa0c4-...",          // 要重排的那一章（可省略 = 重排根层）
 *   "order": ["节点ID", "节点ID", ...]      // 期望的先后顺序
 * }
 * 只改这些节点的 sortKey，其余结构不动。
 */
async function applyPlan(courseId, planPath) {
  const plan = JSON.parse(require('fs').readFileSync(planPath, 'utf8'));
  const order = plan.order;
  if (!Array.isArray(order) || !order.length) throw new Error('plan.order 必须是非空数组');

  for (let attempt = 0; attempt < 3; attempt++) {
    const { lockVersion, nodes } = await readTree(courseId);
    const map = new Map(nodes.map(n => [n.courseNodeId, n]));

    const missing = order.filter(id => !map.has(id));
    if (missing.length) throw new Error('这些节点不存在：' + missing.join(', '));

    // 同一父级下取原 sortKey 的间距，按顺序重新平均分配
    const sameLevel = nodes
      .filter(n => (n.parentNodeId || null) === (plan.chapterId || null))
      .sort((a, b) => a.sortKey - b.sortKey);
    const base = sameLevel.length ? sameLevel[0].sortKey : 1024;
    const step = 1024;

    order.forEach((id, i) => {
      const n = map.get(id);
      if (plan.chapterId !== undefined) n.parentNodeId = plan.chapterId;
      n.sortKey = base + step * (i + 1);
    });

    try {
      const next = await writeTree(courseId, lockVersion, nodes);
      return { lockVersion: next, moved: order.length };
    } catch (e) {
      if (/HTTP 409/.test(String(e.message)) && attempt < 2) {
        console.log(`锁版本冲突，重读后重试（第 ${attempt + 1} 次）…`);
        await sleep(500);
        continue;
      }
      throw e;
    }
  }
  throw new Error('连续 3 次锁冲突，放弃');
}

/* ---------------- CLI ---------------- */

async function main() {
  const [cmd, courseId, arg1, ...rest] = process.argv.slice(2);
  if (!cmd || !courseId) {
    console.log('用法：\n  node structure.js tree <courseId>\n  node structure.js add <courseId> <名称>\n  node structure.js move <courseId> <plan.json>\n  node structure.js demo <courseId>');
    process.exit(1);
  }

  if (cmd === 'tree') {
    const { lockVersion, nodes } = await readTree(courseId);
    console.log(`课程 ${courseId}  锁版本=${lockVersion}  节点数=${nodes.length}\n`);
    console.log(renderTree(nodes));

  } else if (cmd === 'add') {
    if (!arg1) throw new Error('要给出章的名称');
    const hit = await addNode(courseId, arg1, rest[0]);
    console.log(`已创建：${hit.title || hit.moduleTitle}  id=${hit.courseNodeId}  sortKey=${hit.sortKey}`);

  } else if (cmd === 'del') {
    if (!arg1) throw new Error('要给出章的名称');
    await delNode(courseId, arg1);
    console.log(`已删除章「${arg1}」`);

  } else if (cmd === 'move') {
    if (!arg1) throw new Error('要给出 plan.json 路径');
    const r = await applyPlan(courseId, arg1);
    console.log(`已提交，锁版本 → ${r.lockVersion}，改动 ${r.moved} 个节点`);

  } else if (cmd === 'cleanup') {
    await closeHidden();
    console.log('已关闭静默工作窗口');

  } else if (cmd === 'demo') {
    const { lockVersion, nodes } = await readTree(courseId);
    console.log(`读到 ${nodes.length} 个节点，锁版本 ${lockVersion}`);
    const next = await writeTree(courseId, lockVersion, nodes);
    console.log(`原样回写成功，锁版本 → ${next}（说明链路通）`);

  } else {
    throw new Error('未知命令：' + cmd);
  }
}

main().catch(e => {
  console.error('\n出错了：' + e.message);
  process.exit(1);
});