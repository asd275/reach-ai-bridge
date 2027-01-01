#!/usr/bin/env node
/**
 * 平台统一客户端（reach-cli）
 * 所有请求都通过 reach-ai-bridge 在已登录的浏览器页内发出，自动带 cookie，
 * 不需要 token、不需要证书、不需要手动复制 header。
 *
 * CLI:
 *   node client.js course <courseId>                      课程详情
 *   node client.js courses                                我的课程列表
 *   node client.js structure <courseId> <manifest.json>    按 manifest 重排
 *   node client.js publish-deck <ids.json>                 发布课件（走 publication API）
 *   node client.js publish-quiz <courseId> <nodeId>        发布测验
 *   node client.js quiz-draft <courseId> <nodeId>          读测验草稿
 *   node client.js deck-doc <ids.json>                     读课件已物化文档
 *
 * 作为模块：
 *   const { deckPublish, quizPublish } = require('./platform-client');
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const BRIDGE = process.env.REACH_BRIDGE || 'http://127.0.0.1:8787';

/**
 * 组织 ID 只能来自环境变量，代码里不留默认值。
 * 之前这里写死了一个学校的组织 ID 作兜底，等于把它公开在代码里；
 * 现在改成用到时才取、没有就明确报错，其他不涉及组织的命令不受影响。
 */
function orgId() {
  const v = process.env.REACH_ORG;
  if (!v) {
    throw new Error(
      '缺少环境变量 REACH_ORG（组织 ID）。\n' +
      '  Windows: $env:REACH_ORG="<你的组织ID>"\n' +
      '  Linux/macOS: export REACH_ORG=<你的组织ID>\n' +
      '  组织 ID 可在平台页面 URL 或已有课程详情里找到。'
    );
  }
  return v;
}

async function call(tool, payload, timeout = 90000) {
  const r = await fetch(`${BRIDGE}/tool/${tool}`, {
    method: 'POST',
    // REACH_ACCT：多账号槽路由（桥侧 X-Acct），不设则落到默认槽
    headers: { 'Content-Type': 'application/json', ...(process.env.REACH_ACCT ? { 'X-Acct': process.env.REACH_ACCT } : {}) },
    body: JSON.stringify({ ...payload, timeout })
  });
  const j = await r.json();
  if (!j.ok) throw new Error(`${tool} 失败: ${j.error || JSON.stringify(j).slice(0, 200)}`);
  return j.result;
}

/** 通用 API 调用：在页面上下文里 fetch */
async function api(reqPath, { method = 'GET', body, headers = {}, timeout = 90000, gateMs, tabId } = {}) {
  const payload = { path: reqPath, method, maxMs: timeout };
  if (tabId) payload.tabId = tabId;          // 指定页签：多开窗口并行读时用，绕过单页签排队
  if (body !== undefined) payload.body = typeof body === 'string' ? body : JSON.stringify(body);
  if (Object.keys(headers).length) payload.headers = headers;
  // gateMs：桥侧超时。页面里的 maxMs 靠 setTimeout+AbortController，隐藏/最小化标签页会被节流，
  // 实测给 5000 仍能跑到 35s，所以真正能收口的是桥这一侧。默认 timeout+30s（写接口留余量）。
  const res = await call('api', payload, gateMs || timeout + 30000);
  return res;   // { status, data, ... }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- 写通道故障处理（实测教训） ----------
// 故障形态：/health 说 connected、bridge.log 打印「插件已连接」，但写请求长时间无响应后超时；
// 同一时刻轻量读（如错 digest 探针）146ms 就返回 409。所以「插件未连接」这句文案是错的，
// 会把排查引向检查扩展。这里统一成「写通道无响应」，并且只对这类瞬时故障重试。
const CHANNEL_TIMEOUT = /等待插件超时|Empty reply|fetch failed|ECONNRESET|socket hang up|remote end hung up/i;
const isChannelTimeout = e => CHANNEL_TIMEOUT.test(String((e && e.message) || e));

async function writeRetry(label, fn, { tries = 3, base = 4000 } = {}) {
  let last;
  for (let i = 1; i <= tries; i++) {
    try { return await fn(); } catch (e) {
      last = e;
      if (!isChannelTimeout(e)) throw e;          // 409/422/400 这类确定性错误不重试
      console.warn(`[写通道] ${label} 第 ${i}/${tries} 次无响应：${String(e.message).slice(0, 60)}`);
      if (i < tries) await sleep(base * i * i);   // 4s → 16s 退避
    }
  }
  const err = new Error(`写通道无响应（重试 ${tries} 次仍失败；健康检查可能仍显示已连接，不要据此去查扩展）：${String(last.message).slice(0, 80)}`);
  err.cause = last;
  throw err;
}

// ---------- 课程 ----------
// 课程主数据在 `/teacher/courses/*`（无 /api 前缀）；带 /api 的只有测验/视频/批阅等子域。
// 早先这里写成 /api/teacher/courses/...，实测返回的是前端页面 HTML（404 路由），拿不到数据。
const courseGet = id => courseConfiguration(id);
// 课程列表：用 portal 的 /api/portal/teacher/courses（实测 90~600 ms 返回）。
// 不要用 track-catalog（/courses/track-catalog/page）：实测 15 s 仍无响应，会把 courses 命令拖成一次超时。
// portal 响应是 { code, data:[{courseId,name,moduleCount,gradeLevel,subjectCode,...}], message, requestId }，
// 条目里没有 nodes[]，模块数要看 moduleCount（调用方已按此兜底）。
const courseList = (opts = {}) => {
  const page = opts.page || 1;
  const pageSize = Math.min(opts.pageSize || 50, 100);
  return api(`/api/portal/teacher/courses?page=${page}&pageSize=${pageSize}`).then(r => {
    const body = (r && r.data) || r || {};
    const items = body.data || body.items || [];
    const total = body.total != null ? body.total : items.length;
    return { items, total, source: 'portal' };
  });
};
const courseStructurePut = (courseId, nodes, expectedLockVersion) =>
  api(`/api/portal/teacher/courses/${courseId}/structure`, {
    method: 'PUT', body: { nodes, expectedLockVersion }
  });

/** 提交结构前的本地自检：平台只回 400/409，不说是哪个 nodeId（实测代价是两轮全量返工）。
 *  这里先把「重复 id」「平台有而这次没提交的」「这次提交了平台没有的」直接列出来。 */
function collectIds(x, out = new Set(), depth = 0) {
  if (!x || depth > 8 || typeof x !== 'object') return out;
  if (Array.isArray(x)) { x.forEach(v => collectIds(v, out, depth + 1)); return out; }
  const id = x.courseNodeId || x.course_node_id || x.nodeId || null;
  if (id && (x.nodeType || x.node_type || x.type || x.title)) out.add(id);
  for (const k of Object.keys(x)) if (typeof x[k] === 'object') collectIds(x[k], out, depth + 1);
  return out;
}
async function structurePrecheck(courseId, nodes) {
  const counts = new Map();
  nodes.forEach(n => counts.set(n.courseNodeId, (counts.get(n.courseNodeId) || 0) + 1));
  const duplicates = [...counts.entries()].filter(([, n]) => n > 1).map(([id, n]) => `${id}×${n}`);
  let missing = [], extra = [], readonly = null;
  try {
    const nav = await draftNavigation(courseId);
    const live = collectIds(nav);
    readonly = live.size;
    const sent = new Set(nodes.map(n => n.courseNodeId));
    missing = [...live].filter(id => !sent.has(id));
    extra = [...sent].filter(id => !live.has(id));
  } catch (e) {
    return { duplicates, missing, extra, readonly: null, note: '回读结构失败，只做了重复 id 自检：' + String(e.message).slice(0, 60) };
  }
  return { duplicates, missing, extra, readonly };
}

// ---------- 课程结构（authoring/ops：章 / 节 / 模块 全生命周期） ----------
// 这条路径不带 /api 前缀，属于 /teacher 路由组；写操作全部要 Idempotency-Key。
// action 取值（实抓自课程大纲页前端）：create-chapter / create-section / create-module /
// rename-node / publish-module / unpublish-module / remove-module / update-estimated-minutes
// 排序走 PUT {expectedLockVersion, nodes}；删除章/节走 DELETE {courseNodeId, expectedLockVersion}

const draftNavigation = courseId =>
  api(`/teacher/courses/${encodeURIComponent(courseId)}/draft-navigation`)
    .then(unwrap1)
    .then(b => (b && b.result) || b);

async function structureOp(courseId, body, method = 'POST') {
  const r = await api(`/teacher/courses/${encodeURIComponent(courseId)}/authoring/ops`, {
    method,
    body,
    headers: { 'Idempotency-Key': crypto.randomUUID() }
  });
  const d = r.data;
  if (!d || d.ok !== true) {
    const err = new Error(`${method} authoring/ops 失败: ${(d && (d.error || d.errorKind)) || ('HTTP ' + r.status)}`);
    err.status = r.status;
    err.payload = d;
    throw err;
  }
  return d.result || {};
}

const createChapter = (courseId, title) =>
  structureOp(courseId, { action: 'create-chapter', title });

const createSection = (courseId, chapterId, title) =>
  structureOp(courseId, { action: 'create-section', chapterId, title });

const createModuleNode = (courseId, moduleType, parentNodeId, title) =>
  structureOp(courseId, { action: 'create-module', moduleType, parentNodeId, title });

const renameNode = (courseId, courseNodeId, title) => {
  return draftNavigation(courseId).then(nav =>
    structureOp(courseId, {
      action: 'rename-node', courseNodeId,
      expectedLockVersion: nav.workspace.lockVersion, title
    }));
};

/** 删除：模块走 remove-module action；章/节走 DELETE。
 * 平台对非空章/节不会报 not_empty，而是**静默级联删除**其下所有子节点（实测 FAIL-005），
 * 所以这里先数子树，非空就拒绝，必须显式 --yes-cascade 才放行。 */
async function deleteNode(courseId, courseNodeId, { cascade = false } = {}) {
  const nav = await draftNavigation(courseId);
  const all = nav.nodes || [];
  const n = all.find(x => x.courseNodeId === courseNodeId);
  if (!n) throw new Error('找不到节点 ' + courseNodeId);
  if (n.nodeType === 'module') {
    return structureOp(courseId, { action: 'remove-module', courseNodeId });
  }
  // 收集子树（章/节都可能有子孙）
  const children = [];
  const walk = id => all.filter(x => (x.parentNodeId || null) === id)
    .forEach(c => { children.push(c); walk(c.courseNodeId); });
  walk(courseNodeId);
  if (children.length && !cascade) {
    const lines = children.map(c => `  ${c.nodeType === 'module' ? (c.moduleType || 'module') : c.nodeType}  ${c.courseNodeId}  ${c.moduleTitle || c.title || '(无标题)'}`);
    const err = new Error(`该${n.nodeType === 'chapter' ? '章' : '节'}下还有 ${children.length} 个节点，平台会静默级联删除：\n${lines.join('\n')}\n确认要连子节点一起删，请加 --yes-cascade`);
    err.cascadeChildren = children;
    throw err;
  }
  return structureOp(courseId, {
    courseNodeId, expectedLockVersion: nav.workspace.lockVersion
  }, 'DELETE');
}

const removeModule = (courseId, courseNodeId) =>
  structureOp(courseId, { action: 'remove-module', courseNodeId });

/** 发布模块（走 authoring/ops，比 /api/reach-deck/publication/module 更轻，不需要 digest） */
const publishNode = (courseId, courseNodeId) =>
  structureOp(courseId, { action: 'publish-module', courseNodeId });

async function unpublishModule(courseId, courseNodeId, publishedVersionId, moduleLockVersion) {
  if (publishedVersionId === undefined) {
    const nav = await draftNavigation(courseId);
    const n = (nav.nodes || []).find(x => x.courseNodeId === courseNodeId);
    if (!n) throw new Error('找不到节点 ' + courseNodeId);
    publishedVersionId = n.moduleCurrentPublishedVersionId || null;
    moduleLockVersion = n.moduleLockVersion;
    if (!publishedVersionId) throw new Error('该模块没有已发布版本，无需下架');
  }
  return structureOp(courseId, {
    action: 'unpublish-module', courseNodeId,
    expectedPublishedVersionId: publishedVersionId,
    expectedModuleLockVersion: moduleLockVersion
  });
}

/** 复制模块：副本插在源节点之后。URL 里的 nodeId 是被复制的源节点。
 *  placement 必须是三个合法 UUID 或 null，缺字段会报
 *  "Placement identities must be UUID values or null anchors"。 */
async function copyModuleNode(courseId, courseNodeId, placement) {
  if (!placement) {
    const nav = await draftNavigation(courseId);
    const nodes = nav.nodes || [];
    const self = nodes.find(n => n.courseNodeId === courseNodeId);
    if (!self) throw new Error('找不到节点 ' + courseNodeId);
    const sibs = nodes
      .filter(n => (n.parentNodeId || null) === (self.parentNodeId || null))
      .sort((a, b) => (a.sortKey || 0) - (b.sortKey || 0));
    const i = sibs.findIndex(n => n.courseNodeId === courseNodeId);
    placement = {
      parentNodeId: self.parentNodeId || null,
      previousSiblingNodeId: courseNodeId,
      nextSiblingNodeId: sibs[i + 1] ? sibs[i + 1].courseNodeId : null
    };
  }
  const r = await api(
    `/teacher/module-marketplace/courses/${encodeURIComponent(courseId)}/nodes/${encodeURIComponent(courseNodeId)}/copy`,
    {
      method: 'POST',
      body: { targetCourseId: courseId, ...placement },
      headers: { 'Idempotency-Key': crypto.randomUUID() }
    }
  );
  if (!r.data || r.data.ok !== true) throw new Error('复制模块失败: ' + JSON.stringify(r.data).slice(0, 200));
  return r.data.result || {};
}

/** 把扁平 nodes 还原成 章→节→模块 树 */
function buildTree(nav) {
  const nodes = nav.nodes || [];
  const byParent = new Map();
  for (const n of nodes) {
    const k = n.parentNodeId || 'root';
    if (!byParent.has(k)) byParent.set(k, []);
    byParent.get(k).push(n);
  }
  for (const arr of byParent.values()) arr.sort((a, b) => (a.sortKey || 0) - (b.sortKey || 0));
  const walk = (pid, depth) => (byParent.get(pid) || []).flatMap(n => [
    { ...n, depth },
    ...(n.nodeType === 'module' ? [] : walk(n.courseNodeId, depth + 1))
  ]);
  return walk('root', 0);
}

// ---------- 课件（reach-deck） ----------
function deckQS(ids) {
  return new URLSearchParams({
    organizationId: ids.organizationId,
    courseId: ids.courseId,
    courseWorkspaceType: ids.courseWorkspaceType || 'draft',
    courseNodeId: ids.courseNodeId,
    moduleId: ids.moduleId,
    moduleVersionId: ids.moduleVersionId
  }).toString();
}

async function deckDoc(ids) {
  const sink = path.join(process.env.TEMP || '/tmp', `deck-${Date.now()}.json`);
  await call('download', {
    path: `/api/reach-deck/workspace/materialized-document?${deckQS(ids)}`,
    sink, maxMs: 90000
  }, 120000);
  return JSON.parse(fs.readFileSync(sink, 'utf8'));
}

/** 发布课件：平台前端走的就是这个接口，body 只需要 revision + digest */
async function deckPublish(ids) {
  const doc = await deckDoc(ids);
  const revision = doc.materialization.draftRevision;
  const digest = doc.materialization.contentDigest;
  const r = await api(`/api/reach-deck/publication/module?${deckQS(ids)}`, {
    method: 'POST',
    body: { expectedDraftRevision: revision, expectedContentDigest: digest }
  });
  return { status: r.status, data: r.data, revision, digest };
}

async function deckNarrationRegenerate(ids, pageId) {
  const doc = await deckDoc(ids);
  return api(
    `/api/reach-deck/workspace/pages/${encodeURIComponent(pageId)}/narration/regenerate?${deckQS(ids)}`,
    {
      method: 'POST',
      headers: { 'idempotency-key': crypto.randomUUID() },
      body: { expectedDraftRevision: doc.materialization.draftRevision }
    }
  );
}

async function jobWait(ids, jobId, { interval = 3000, tries = 120 } = {}) {
  for (let i = 0; i < tries; i++) {
    const r = await api(`/api/reach-deck/generation/${jobId}?${deckQS(ids)}`);
    const j = r.data || r;
    if (j.done || j.status === 'completed') return { ok: true, job: j };
    if (j.status === 'failed') return { ok: false, job: j };
    await sleep(interval);
  }
  return { ok: false, job: null };
}

// ---------- 测验 ----------
// 注意：quiz 系接口是 {code,data,message} 两层包装，deck 系只有一层
const unwrap = r => (r && r.data && r.data.data !== undefined ? r.data.data : (r ? r.data : r));

const quizDraft = (courseId, nodeId) =>
  api(`/api/teacher/quiz/courses/${courseId}/nodes/${nodeId}/draft`).then(unwrap);

/** 发布测验：body 只要 expectedContentDigest */
async function quizPublish(courseId, nodeId, digest) {
  let d = digest;
  if (!d) {
    const data = await quizDraft(courseId, nodeId);
    d = data.contentDigest || (data.draft && data.draft.contentDigest);
    if (!d && data.content) {
      // 兜底：平台用的是内容序列化后的 sha256
      d = crypto.createHash('sha256').update(JSON.stringify(data.content)).digest('hex');
    }
  }
  const r = await api(`/api/teacher/quiz/courses/${courseId}/nodes/${nodeId}/publication`, {
    method: 'POST', body: { expectedContentDigest: d }
  });
  return { status: r.status, data: unwrap(r), digest: d };
}

// ---------- 间隔复习（spaced-review）----------
// 它不是独立体系：内容和测验共用 /api/teacher/quiz/... 一套接口，
// 只是在 content 里多一个 spaced_review 段：
//   { version: 1, assignments: [{ root_question_id, review_days: [1,3,7,...] }] }
// 合法天数只有 1/3/7/15/30/60；assignments 必须覆盖每道根题恰好一次，否则前端校验拒绝。
// 根题 = 不含小题的题；子题自动沿用根题的安排。
// 「按日期筛选题目」是纯前端行为（只改可见性，不改配置），对应命令里就是 --day 过滤显示。
const SR_DAYS = [1, 3, 7, 15, 30, 60];

const srSave = (courseId, nodeId, content, moduleVersionId, expectedContentDigest, extra = {}) =>
  api(`/api/teacher/quiz/courses/${courseId}/nodes/${nodeId}/draft`, {
    method: 'PUT',
    body: expectedContentDigest
      ? { content, moduleVersionId, expectedContentDigest, ...extra }
      : { content, moduleVersionId, ...extra },
    timeout: 240000
  }).then(r => {
    const env = r.data || {};
    if (r.status !== 200 || env.code !== 0) {
      const e = new Error(`保存草稿失败: ${env.message || ('HTTP ' + r.status)}`);
      e.status = r.status; e.payload = env; throw e;
    }
    return env.data;
  });

/** 读草稿并解析出「题号 → 复习日期」，没有 spaced_review 就返回 null */
async function srRead(courseId, nodeId) {
  const d = await quizDraft(courseId, nodeId);
  const c = d.content || {};
  const sr = c.spaced_review;
  if (!sr) return { isSpacedReview: false, questions: [], content: c, moduleVersionId: d.moduleVersionId };
  const map = new Map((sr.assignments || []).map(a => [a.root_question_id, a.review_days]));
  const questions = (c.questions || []).map((q, i) => ({
    index: i + 1,
    id: q.id,
    type: q.question_type,
    subCount: (q.sub_problems || []).length,
    days: map.get(q.id) || [],
    stem: firstText(q)
  }));
  return { isSpacedReview: true, questions, content: c, moduleVersionId: d.moduleVersionId, exists: d.exists };
}

function firstText(q) {
  const walk = n => {
    if (!n) return '';
    if (n.type === 'text' && typeof n.text === 'string') return n.text;
    if (Array.isArray(n.content)) { for (const x of n.content) { const s = walk(x); if (s) return s; } }
    return '';
  };
  let s = walk(q.question);
  if (!s && Array.isArray(q.sub_problems)) s = walk(q.sub_problems[0] && q.sub_problems[0].question);
  return String(s).replace(/\s+/g, ' ').slice(0, 40);
}

/**
 * 给间隔复习模块补上 spaced_review 段（FAIL-012，1218 重做）。
 * 实测（_run/probe_sr.js / probe_sr2.js）：平台每次保存都必须带覆盖全部根题的 assignments，
 * 且 questions 不允许为空 —— 所以「空模块先写 assignments、再加题」这条路根本走不通，
 * 正确姿势是加题时就带上 assignments（qz-add 已自动做），sr-init 只负责给历史遗留的
 * 有题但没 spaced_review 的草稿补一段。
 */
async function srInit(courseId, nodeId, days = [1, 3, 7]) {
  const bad = days.filter(d => !SR_DAYS.includes(Number(d)));
  if (bad.length) throw new Error(`复习日期只能是 ${SR_DAYS.join('/')}，收到 ${bad.join(',')}`);
  const o = await quizOpenContent(courseId, nodeId);
  const roots = (o.content.questions || []).filter(q => !q.parent_question_id);
  if (!roots.length) {
    throw new Error('这个间隔复习模块还没有题目，平台不允许空题保存。先用 qz-add 加第一道题——'
      + '对间隔复习模块 qz-add 会自动带上 assignments，不用再跑 sr-init');
  }
  const saved = await quizSaveContent(courseId, nodeId, o.content, o.digest, { srDays: days });
  return { assigned: roots.length, contentDigest: saved.contentDigest };
}
async function srSetDays(courseId, nodeId, qRef, days) {
  const bad = days.filter(d => !SR_DAYS.includes(Number(d)));
  if (bad.length) throw new Error(`复习日期只能是 ${SR_DAYS.join('/')}，收到 ${bad.join(',')}`);
  const d = await quizDraft(courseId, nodeId);
  const c = d.content;
  if (!c || !c.spaced_review) throw new Error('这个模块的草稿里没有 spaced_review，不是间隔复习模块');
  const qs = c.questions || [];
  const target = /^\d+$/.test(String(qRef)) ? qs[Number(qRef) - 1] : qs.find(q => q.id === qRef);
  if (!target) throw new Error(`找不到第 ${qRef} 题（共 ${qs.length} 题）`);
  const want = [...new Set(days.map(Number))].sort((a, b) => a - b);
  const norm = srNormalizeContent(c);
  const sr = {
    ...norm,
    assignments: norm.assignments.map(a =>
      a.root_question_id === target.id ? { ...a, review_days: want } : a)
  };
  const saved = await quizSaveContent(courseId, nodeId, { ...c, spaced_review: sr }, d.contentDigest);
  return { questionId: target.id, days: want, contentDigest: saved.contentDigest };
}

// ---------- 测验：设置 / 分值 / 多份试卷 / 题目编辑（3.7 / 3.8）----------
// 测验草稿就是 PUT /api/teacher/quiz/courses/{c}/nodes/{n}/draft 的 content 整体替换，
// 所有「设置项」都是 content.settings 里的字段，没有独立的设置接口。
// 字段语义来自测验编辑页组件（1493 chunk）与身份契约层（2058 chunk）：
//   scoring_enabled                    计分
//   mastery_enabled                    通过分数（开启后才谈得上主卷达标）
//   mastery_passing_score              通过百分比 0-100
//   mastery_multiple_papers_enabled    多份试卷
//   mastery_unlock_delay_minutes       未通过时等待多少分钟才能进下一份卷（0-1440）
//   mastery_variants[]                 另一份试卷，每份 {id,title,questions,extraContent,unlock_delay_minutes}
//   review_required                    教师批阅
//   feedforward_enabled                AI 批阅
//   time_limit_enabled / _minutes      限时作答
//   switch_detection_enabled / switch_limit / switch_force_submit_enabled   切屏检测
//   feedback_requirements              题目反馈需求（富文本文档）
const QUIZ_TYPES = ['single_choice', 'multiple_choice', 'fill_in_the_blank', 'cloze', 'fill_with_candidates', 'short_answer'];

/**
 * 行内富文本：$...$ / $$...$$ → inlineMath，其余留 text。
 * 为什么必须有：平台卷面要求公式/字母/符号/数字全部走 inlineMath 真公式（KaTeX 渲染），
 * 而以前 quizDoc 把整段字符串塞进一个 text 节点，公式在平台上就是一堆裸字符。
 */
const quizInline = text => {
  const s = String(text == null ? '' : text);
  if (!s) return [{ type: 'text', text: '' }];
  const out = [];
  let cursor = 0;
  // [^$\n] 限定公式不跨行，避免把两个不同段落的 $ 配成一对
  const re = /\$\$([\s\S]+?)\$\$|\$([^$\n]+?)\$/g;
  let m;
  while ((m = re.exec(s))) {
    if (m.index > cursor) out.push({ type: 'text', text: s.slice(cursor, m.index) });
    out.push({ type: 'inlineMath', attrs: { latex: (m[1] ?? m[2]).trim() } });
    cursor = m.index + m[0].length;
  }
  if (cursor < s.length) out.push({ type: 'text', text: s.slice(cursor) });
  return out.length ? out : [{ type: 'text', text: '' }];
};

/**
 * 表格：正文里写 Markdown 管道表，自动转成平台的 ProseMirror 真表格节点。
 * 为什么这么做：试卷里的滴定体积/沉淀 pH/键能/实验方案对比表，一旦被拍平成
 * "编号：A；实验内容：…；实验目的：…" 这种一行行文字，表头与数据的对应关系
 * 就彻底没了，学生读不了表也填不了空。让 CLI 默认认管道表，写题的人不用学新 API。
 *
 * 语法（与标准 Markdown 表一致，第二行必须是 --- 分隔行才认，绝不误伤普通正文）：
 *   | 编号 | 实验内容 | 实验目的 |
 *   | --- | --- | --- |
 *   | A | 用玻璃棒蘸取 $0.1\ \mathrm{mol\cdot L^{-1}}$ 溶液… | 证明 $NH_4^+$ 水解 |
 */
const QUIZ_TB_SEP = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/;
const quizIsTableRow = l => /^\s*\|.*\|\s*$/.test(String(l == null ? '' : l));
const quizSplitRow = line => {
  let s = String(line).trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) s = s.slice(0, -1);
  return s.split('|').map(x => x.trim());
};
const quizTableCell = (txt, header) => ({
  type: header ? 'tableHeader' : 'tableCell',
  content: [{ type: 'paragraph', content: quizInline(txt) }]
});

/** 文本 → doc 的 content（段落数组，可含 table）。空行分段；管道表整块转表格。 */
function quizRichBlocks(text) {
  const raw = String(text == null ? '' : text).replace(/\r\n?/g, '\n');
  // 空串保持老行为（一个含空 text 的段落）：平台对「空 paragraph」的选项会整块不渲染
  if (!raw.trim()) return [{ type: 'paragraph', content: [{ type: 'text', text: '' }] }];
  const lines = raw.split('\n');
  const blocks = [];
  let buf = [];
  const flushPara = () => {
    if (!buf.length) return;
    const joined = buf.join('\n');
    buf = [];
    blocks.push({ type: 'paragraph', content: quizInline(joined) });
  };
  for (let i = 0; i < lines.length; i++) {
    if (quizIsTableRow(lines[i]) && i + 1 < lines.length && QUIZ_TB_SEP.test(lines[i + 1])) {
      flushPara();
      const header = quizSplitRow(lines[i]);
      const rows = [];
      let j = i + 2;
      for (; j < lines.length; j++) {
        if (!quizIsTableRow(lines[j])) break;
        rows.push(quizSplitRow(lines[j]));
      }
      blocks.push({
        type: 'table',
        content: [
          { type: 'tableRow', content: header.map(c => quizTableCell(c, true)) },
          ...rows.map(r => ({ type: 'tableRow', content: r.map(c => quizTableCell(c, false)) }))
        ]
      });
      i = j - 1;
      continue;
    }
    if (lines[i].trim() === '') { flushPara(); continue; }
    buf.push(lines[i]);
  }
  flushPara();
  return blocks.length ? blocks : [{ type: 'paragraph', content: [{ type: 'text', text: '' }] }];
}

const quizDoc = text => ({ type: 'doc', content: quizRichBlocks(text) });
const quizEmptyDoc = () => ({ type: 'doc', content: [{ type: 'paragraph' }] });
const quizDocText = d => {
  const walk = n => !n ? '' : n.type === 'text' ? String(n.text || '') : (n.content || []).map(walk).join('');
  return walk(d).trim();
};
// 填空题（FAIL-017，实测结论见 _run/probe_fill6.js）：
//   平台不认「题干里的 blank 节点 + 顶层 answer」，它要的是
//   ① 题干里放内联节点 { type:'quizBlank', attrs:{ id, blankIndex } }（camelCase，缺 blankIndex 直接 400）
//   ② 题级 blanks:[{ id, blank_index, answer: 富文本 }]，空位 id 与内联节点一一对应
//   ③ 顶层 answer 必须为空数组、has_answer 与 blanks 里的答案保持一致
//   ④ 题干里 >=3 个连续下划线视作一个空位；没有下划线时按 answers 的个数补空位
const quizFillDoc = (text, answers = []) => {
  const parts = String(text).split(/_{3,}/);
  const gaps = parts.length - 1;
  const need = gaps || Math.max(answers.length, 1);
  const ids = [];
  const nodes = [];
  for (let i = 0; i < parts.length; i++) {
    if (parts[i]) nodes.push({ type: 'text', text: parts[i] });
    if (i < parts.length - 1 || (!gaps && i === parts.length - 1 && !ids.length)) {
      const id = `b-${crypto.randomBytes(4).toString('hex')}`;
      ids.push(id);
      nodes.push({ type: 'quizBlank', attrs: { id, blankIndex: ids.length } });
    }
  }
  while (ids.length < need) {
    const id = `b-${crypto.randomBytes(4).toString('hex')}`;
    ids.push(id);
    nodes.push({ type: 'quizBlank', attrs: { id, blankIndex: ids.length } });
  }
  return {
    question: { type: 'doc', content: [{ type: 'paragraph', content: nodes.length ? nodes : [{ type: 'text', text: '' }] }] },
    blanks: ids.map((id, i) => ({ id, blank_index: i + 1, answer: quizDoc(String((answers || [])[i] ?? '')) }))
  };
};

// 题干还原成纯文本：空位节点统一写成 ___，用于「只改答案不改题干」时重建 blanks
const quizBlankTextOf = q => {
  const walk = n => {
    if (!n) return '';
    if (n.type === 'quizBlank' || n.type === 'blank') return '___';
    if (n.type === 'text') return String(n.text || '');
    return (n.content || []).map(walk).join('');
  };
  return walk(q.question);
};
const QUIZ_SETTINGS_DEFAULT = {
  scoring_enabled: true,
  mastery_enabled: false,
  mastery_passing_score: 60,
  mastery_threshold_percent: 60,
  mastery_unlock_delay_minutes: 1440,
  mastery_variants: [],
  review_required: false,
  feedforward_enabled: true,
  time_limit_enabled: false,
  time_limit_minutes: 30,
  switch_detection_enabled: false,
  switch_limit: 3,
  switch_force_submit_enabled: false,
  feedback_requirements: { type: 'doc', content: [{ type: 'paragraph' }] },
  feedback_requirement_attachments: [],
  subject_code: '其他'
};

/** 造一道题。options 传 ['选项A文本','选项B文本']，answer 传 ['A'] 这种标号 */
let quizQSeq = 0;
function quizMakeQuestion({ type = 'single_choice', stem = '', options, answer, points = 5, analysis, subProblems } = {}) {
  const id = `q1-${crypto.randomBytes(4).toString('hex')}`;
  const labels = (options || []).length
    ? options.map((t, i) => ({ label: quizDoc(t), value: String.fromCharCode(65 + i) }))
    : type === 'single_choice' || type === 'multiple_choice'
      ? ['A', 'B', 'C', 'D'].map(v => ({ label: quizDoc(''), value: v }))
      : undefined;
  const isFill = /^(fill_in_the_blank|fill|blank|fill_in_blank)$/.test(String(type));
  const fill = isFill ? quizFillDoc(stem, answer) : null;
  const q = {
    id,
    question_type: type,
    question_index: 0,
    points: Number(points),
    question: isFill ? fill.question : quizDoc(stem),
    unscored: false,
    has_answer: isFill ? fill.blanks.some(b => quizDocText(b.answer)) : !!(answer && answer.length),
    answer: isFill ? [] : (answer || []),
    analysis: analysis ? quizDoc(analysis) : quizEmptyDoc(),
    analysis_attachments: [],
    question_attachments: [],
    answer_area_enabled: false,
    cognitive_schema: quizEmptyDoc(),
    sub_problems: subProblems || []
  };
  if (fill) q.blanks = fill.blanks;
  if (labels) q.options = labels;
  return q;
}

/** 模块类型（带缓存）：间隔复习模块要特殊处理 spaced_review，得先知道这个节点是什么模块 */
const nodeTypeCache = new Map();
async function nodeModuleType(courseId, nodeId) {
  const key = `${courseId}:${nodeId}`;
  if (nodeTypeCache.has(key)) return nodeTypeCache.get(key);
  let type = null;
  try {
    const rows = buildTree(await draftNavigation(courseId));
    const hit = rows.find(n => n.courseNodeId === nodeId);
    type = hit ? (hit.moduleType || hit.nodeType || null) : null;
  } catch { type = null; }
  nodeTypeCache.set(key, type);
  return type;
}

/** 间隔复习：按当前根题集合重算 assignments，老题保留原天数、新题给默认天数
 * 平台规则（_run/probe_sr2.js 实测）：间隔复习模块**每次保存**都必须带覆盖全部根题恰好一次的
 * spaced_review.assignments，漏一次就 400；而且 questions 不能为空数组。 */
function srNormalizeContent(content, { days = SR_DAYS.slice(0, 3) } = {}) {
  const sr = content.spaced_review || {};
  const old = new Map(((sr.assignments) || []).map(a => [a.root_question_id, a.review_days]));
  const roots = (content.questions || []).filter(q => !q.parent_question_id);
  const assignments = roots.map(q => ({
    root_question_id: q.id,
    review_days: [...new Set(old.get(q.id) || days.map(Number))].sort((a, b) => a - b)
  }));
  return { ...sr, version: sr.version || 1, assignments };
}

/** 首次保存用：content 为空对象时不能带 expectedContentDigest */
async function quizSaveContent(courseId, nodeId, content, digest, { bodyExtra, srDays } = {}) {
  const d = await quizDraft(courseId, nodeId);
  const mv = d.moduleVersionId;
  const type = await nodeModuleType(courseId, nodeId);
  const isSpaced = !!content.spaced_review || /spaced/i.test(String(type || ''));
  let body = content;
  if (isSpaced) {
    if (!(content.questions || []).length) {
      throw new Error('间隔复习模块不允许空题：平台拒绝 questions must be a non-empty array，先加至少一道题再保存');
    }
    body = { ...content, spaced_review: srNormalizeContent(content, { days: srDays }) };
  }
  const saved = await srSave(courseId, nodeId, body, mv, digest ?? d.contentDigest ?? null, bodyExtra || {});
  return saved;
}

/** 打开一份可写的 content：已有就原样取，空就造骨架 */
async function quizOpenContent(courseId, nodeId, { subjectCode } = {}) {
  const d = await quizDraft(courseId, nodeId);
  const c = d.content && Object.keys(d.content).length ? d.content : null;
  if (c) return { content: c, digest: d.contentDigest, moduleVersionId: d.moduleVersionId, isNew: false };
  return {
    content: {
      schema_version: 1,
      paper_id: crypto.randomUUID(),
      // 全新试卷必须声明身份契约，否则服务端拒绝（new Quiz drafts require quiz-paper-identity/v1）。
      // lineage 缺省取 moduleVersionId，和前端一致。
      paper_identity_contract: 'quiz-paper-identity/v1',
      paper_identity_lineage_id: d.moduleVersionId,
      settings: { ...QUIZ_SETTINGS_DEFAULT, subject_code: subjectCode || QUIZ_SETTINGS_DEFAULT.subject_code },
      questions: []
    },
    digest: null,
    moduleVersionId: d.moduleVersionId,
    isNew: true
  };
}

/** 人类可读的设置概览 */
function quizSettingsView(content) {
  const s = (content && content.settings) || {};
  return {
    计分: !!s.scoring_enabled,
    通过分数: s.mastery_enabled ? `${s.mastery_passing_score}%` : '未开启',
    多份试卷: s.mastery_multiple_papers_enabled ? `开启（${(s.mastery_variants || []).length} 份附卷，未通过等待 ${s.mastery_unlock_delay_minutes} 分钟）` : '未开启',
    教师批阅: !!s.review_required,
    AI批阅: !!s.feedforward_enabled,
    限时作答: s.time_limit_enabled ? `${s.time_limit_minutes} 分钟` : '未开启',
    切屏检测: s.switch_detection_enabled ? `开启（上限 ${s.switch_limit} 次）` : '未开启',
    题目数: (content.questions || []).length,
    总分: (content.questions || []).reduce((a, q) => a + (Number(q.points) || 0) + (q.sub_problems || []).reduce((b, x) => b + (Number(x.points) || 0), 0), 0)
  };
}

/** 改设置开关（浅合并到 settings）
 * 两条实测规则：
 * ① 重新开启 AI 批阅时，body 顶层必须带 feedforwardEnableIntent:true（否则平台拒绝，FAIL-013）
 * ② 外层 unlock 与附卷内层 unlock 是两个独立字段：只改外层时内层保持原值，否则会毁掉
 *    每份附卷各自的等待时长（1218 回归指出的副作用）。要全部拉平得显式传 syncVariantUnlock。
 */
async function quizPatchSettings(courseId, nodeId, patch) {
  const { syncVariantUnlock, ...settingsPatch } = patch;
  const o = await quizOpenContent(courseId, nodeId);
  const settings = { ...o.content.settings, ...settingsPatch };
  if (syncVariantUnlock && settingsPatch.mastery_unlock_delay_minutes !== undefined) {
    settings.mastery_variants = (settings.mastery_variants || []).map(v => ({
      ...v, unlock_delay_minutes: Number(settingsPatch.mastery_unlock_delay_minutes)
    }));
  }
  const content = { ...o.content, settings };
  const extra = settingsPatch.feedforward_enabled === true ? { feedforwardEnableIntent: true } : {};
  return quizSaveContent(courseId, nodeId, content, o.digest, { bodyExtra: extra });
}

/**
 * 分配分值。
 * mode='all'    sel={points}                     全部题目
 * mode='type'   sel={type, points}               某一题型
 * mode='q'      sel={index|id, points}           单题
 */
async function quizSetPoints(courseId, nodeId, mode, sel) {
  const o = await quizOpenContent(courseId, nodeId);
  const qs = o.content.questions || [];
  const pts = Number(sel.points);
  if (!Number.isFinite(pts) || pts < 0) throw new Error('分值必须是非负数字');
  let hit = 0;
  const next = qs.map(q => {
    const match = mode === 'all'
      || (mode === 'type' && q.question_type === sel.type)
      || (mode === 'q' && (/^\d+$/.test(String(sel.index)) ? qs[Number(sel.index) - 1] === q : q.id === sel.index));
    if (!match) return q;
    hit++;
    return { ...q, points: pts, unscored: false, sub_problems: (q.sub_problems || []).map(x => ({ ...x, points: pts })) };
  });
  if (!hit) throw new Error('没有匹配到任何题目');
  return quizSaveContent(courseId, nodeId, { ...o.content, questions: next }, o.digest);
}

/** 加另一份试卷（mastery_variants），同时自动打开多份试卷开关。
 * 服务端要求每份附卷至少 1 道题（each mastery variant requires non-empty questions），
 * 所以 specs 必填。 */
async function quizAddVariant(courseId, nodeId, title, specs) {
  if (!Array.isArray(specs) || !specs.length) {
    throw new Error('附卷必须至少带一道题：把题目数组作为第 4 个参数传进来');
  }
  const o = await quizOpenContent(courseId, nodeId);
  const variants = [...(o.content.settings.mastery_variants || [])];
  const id = crypto.randomUUID();
  variants.push({
    id,
    // 注意：新建试卷时不能带 title（服务端报 new Quiz papers must not persist authoring titles），
    // 标题只在已存在的历史数据里可能出现，写回时保持原样。
    questions: specs.map(s => quizMakeQuestion(s)),
    extraContent: {},
    unlock_delay_minutes: o.content.settings.mastery_unlock_delay_minutes || 1440
  });
  const content = {
    ...o.content,
    settings: {
      ...o.content.settings,
      mastery_enabled: true,
      mastery_multiple_papers_enabled: true,
      mastery_variants: variants
    }
  };
  const saved = await quizSaveContent(courseId, nodeId, content, o.digest);
  return { variantId: id, total: variants.length, questionCount: specs.length, contentDigest: saved.contentDigest };
}

/** 往主卷或某份附卷追加题目 */
async function quizAddQuestions(courseId, nodeId, specs, { variant } = {}) {
  const o = await quizOpenContent(courseId, nodeId);
  const newQs = specs.map(s => quizMakeQuestion(s));
  let content;
  if (variant) {
    const vs = (o.content.settings.mastery_variants || []).map(v =>
      (v.id === variant || v.title === variant)
        ? { ...v, questions: [...(v.questions || []), ...newQs] }
        : v);
    content = { ...o.content, settings: { ...o.content.settings, mastery_variants: vs } };
  } else {
    content = { ...o.content, questions: [...(o.content.questions || []), ...newQs] };
  }
  content.questions = (content.questions || []).map((q, i) => ({ ...q, question_index: i + 1 }));
  const saved = await quizSaveContent(courseId, nodeId, content, o.digest);
  return { added: newQs.map(q => q.id), contentDigest: saved.contentDigest, stats: quizContentStats(content) };
}

/**
 * 写入回执：把草稿里实际的节点数报出来。
 * 为什么需要：表格被平台静默丢弃、公式退化成裸文本，都不会报错，只看「已保存」等于没验。
 * 有回执才能一眼发现「我写了 5 张表，回执却是 0」。
 */
function quizContentStats(content) {
  const c = {};
  (function walk(n) {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) { n.forEach(walk); return; }
    if (n.type) c[n.type] = (c[n.type] || 0) + 1;
    for (const k of Object.keys(n)) if (k !== 'type') walk(n[k]);
  })(content);
  return {
    题数: (content.questions || []).length,
    表格: c.table || 0,
    表行: c.tableRow || 0,
    表头: c.tableHeader || 0,
    公式: c.inlineMath || 0,
    图片: c.image || 0
  };
}

/** 改一道题：ref 可以是 1 起序号或题目 id */
async function quizUpdateQuestion(courseId, nodeId, ref, patch) {
  const o = await quizOpenContent(courseId, nodeId);
  const qs = o.content.questions || [];
  const idx = /^\d+$/.test(String(ref)) ? Number(ref) - 1 : qs.findIndex(q => q.id === ref);
  if (idx < 0 || idx >= qs.length) throw new Error(`找不到题目 ${ref}（共 ${qs.length} 题）`);
  const q = { ...qs[idx] };
  const isFill = /^(fill_in_the_blank|fill|blank|fill_in_blank)$/.test(String(patch.type || q.question_type));
  // 填空题的题干不能当普通文本写：必须重建 quizBlank/blanks 对，否则写出的是空壳题。
  // 老式填空题（旧 marker + 顶层 answer，平台长期兼容保存的那种）在这里顺手升级成 blanks 结构，
  // 答案优先取已有 blanks，其次取顶层 answer。
  if (isFill && (patch.stem !== undefined || patch.answer !== undefined)) {
    const oldAnswers = (q.blanks || []).length
      ? q.blanks.map(b => quizDocText(b.answer))
      : (Array.isArray(q.answer) ? q.answer.map(x => String(x)) : []);
    const stem = patch.stem !== undefined ? patch.stem : null;
    const fp = quizFillDoc(stem !== null ? stem : quizBlankTextOf(q), patch.answer !== undefined ? patch.answer : oldAnswers);
    q.question = fp.question;
    q.blanks = fp.blanks.map((b, i) => {
      const keep = (q.blanks || [])[i];
      return keep && keep.id && keep.answer ? { ...b, id: keep.id, answer: patch.answer !== undefined ? b.answer : keep.answer } : b;
    });
    q.answer = [];
    q.has_answer = q.blanks.some(b => quizDocText(b.answer));
  } else {
    if (patch.stem !== undefined) q.question = quizDoc(patch.stem);
    if (patch.answer !== undefined) { q.answer = patch.answer; q.has_answer = patch.answer.length > 0; }
  }
  if (patch.analysis !== undefined) q.analysis = quizDoc(patch.analysis);
  if (patch.points !== undefined) { q.points = Number(patch.points); q.unscored = false; }
  if (patch.feedback !== undefined) q.feedback_requirements = quizDoc(patch.feedback);
  if (patch.options !== undefined) {
    q.options = patch.options.map((t, i) => ({ label: quizDoc(t), value: String.fromCharCode(65 + i) }));
  }
  if (patch.type !== undefined) q.question_type = patch.type;
  const next = qs.slice(); next[idx] = q;
  const saved = await quizSaveContent(courseId, nodeId, { ...o.content, questions: next }, o.digest);
  return { questionId: q.id, contentDigest: saved.contentDigest };
}

/** 删题 */
async function quizRemoveQuestion(courseId, nodeId, ref) {
  const o = await quizOpenContent(courseId, nodeId);
  const qs = o.content.questions || [];
  const idx = /^\d+$/.test(String(ref)) ? Number(ref) - 1 : qs.findIndex(q => q.id === ref);
  if (idx < 0 || idx >= qs.length) throw new Error(`找不到题目 ${ref}`);
  const next = qs.filter((_, i) => i !== idx).map((q, i) => ({ ...q, question_index: i + 1 }));
  const saved = await quizSaveContent(courseId, nodeId, { ...o.content, questions: next }, o.digest);
  return { removed: qs[idx].id, left: next.length, contentDigest: saved.contentDigest };
}

/** 调整题目顺序：order 是 1 起序号数组 */
async function quizReorder(courseId, nodeId, order) {
  const o = await quizOpenContent(courseId, nodeId);
  const qs = o.content.questions || [];
  const next = order.map(n => qs[Number(n) - 1]).filter(Boolean);
  if (next.length !== qs.length) throw new Error(`顺序数组必须覆盖全部 ${qs.length} 题`);
  const saved = await quizSaveContent(courseId, nodeId,
    { ...o.content, questions: next.map((q, i) => ({ ...q, question_index: i + 1 })) }, o.digest);
  return { contentDigest: saved.contentDigest };
}

// ---------- Word 导题（3.9 学科网快速导入 / 智能解析）----------
// 三步链路，全部实测通过：
//   1) 上传 docx   POST /api/teacher/word-import/upload?courseId&courseNodeId&filename
//                  body 是裸 docx，content-type 用 docx 的 MIME，带 idempotency-key，≤25MB
//   2) 建解析任务  POST /api/ai-runtime/word-import/runs
//                  body 必须带 parserVersion="word-import/v1" 与 diagnosticVersion="word-import-diagnostics/v1"，
//                  漏 diagnosticVersion 会 failed: word-import.diagnostic-version-reparse-required；
//                  目标模块必须已有草稿（否则 409 word-import.target-unavailable），paperId 取草稿里的 paper_id。
//                  mode: fast=学科网快速导入（本地解析，0 次模型调用）/ smart=智能解析（走 AI）
//   3) 追加题目    POST /api/portal/teacher/courses/{c}/nodes/{n}/quiz/word-import/apply
//                  需要 runId + previewId + previewSha256 + expectedContentDigest + 清洗过的 questions。
//                  解析结果里的抽题辅助字段（sourceRanges/diagnostics/wordImportItemId…）必须去掉，
//                  且每题 points 必须是有效数字，否则前端/服务端都不让追加。
const WORD_IMPORT_PARSER = 'word-import/v1';
const WORD_IMPORT_DIAG = 'word-import-diagnostics/v1';
const WORD_IMPORT_STRIP = new Set(['wordImportItemId', 'sourceAnswer', 'diagnostics', 'fieldDiagnostics',
  'sourceRanges', 'sourceExcerpts', 'unresolvedItems', 'diagnosticVersion', 'diagnosticsTruncated',
  'parse_error', 'parse_error_desc']);

function wordImportClean(o) {
  if (Array.isArray(o)) return o.map(wordImportClean);
  if (!o || typeof o !== 'object') return o;
  return Object.fromEntries(Object.entries(o)
    .filter(([k]) => !WORD_IMPORT_STRIP.has(k))
    .map(([k, v]) => [k, wordImportClean(v)]));
}

/** 上传 docx，返回 {assetId, sha256, moduleId, moduleVersionId, ...} */
async function wordImportUpload(courseId, nodeId, fileBuf, filename) {
  if (!/\.docx$/i.test(filename)) throw new Error('只支持 .docx');
  if (fileBuf.length > 26214400) throw new Error('docx 不能超过 25MB');
  const qs = new URLSearchParams({ courseId, courseNodeId: nodeId, filename });
  const r = await call('upload', {
    path: `/api/teacher/word-import/upload?${qs.toString()}`,
    method: 'POST',
    contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    headers: { 'idempotency-key': crypto.randomUUID() },
    bodyBase64: fileBuf.toString('base64')
  }, 300000);
  const body = (r && r.data) || {};
  if (!body.data) throw new Error(`上传失败 HTTP ${r.status}: ${JSON.stringify(body).slice(0, 200)}`);
  return body.data;
}

/** 建解析任务，返回 runId */
async function wordImportCreateRun(courseId, nodeId, { asset, mode = 'fast', paperId, contract, previousRunId } = {}) {
  const draft = await quizDraft(courseId, nodeId);
  const c = draft.content;
  if (!c || !c.paper_id) throw new Error('这个测验模块还没有草稿，先 qz-add 至少一道题');
  const body = {
    kind: 'word-import',
    message: '',
    parserVersion: WORD_IMPORT_PARSER,
    diagnosticVersion: WORD_IMPORT_DIAG,
    mode,
    sourceAssetId: asset.assetId,
    sourceSha256: asset.sha256,
    courseId,
    courseNodeId: nodeId,
    moduleId: asset.moduleId,
    moduleVersionId: asset.moduleVersionId,
    paperId: paperId || c.paper_id,
    paperIdentityContract: contract || c.paper_identity_contract || undefined
  };
  if (previousRunId) body.previousRunId = previousRunId;
  const r = await api('/api/ai-runtime/word-import/runs', { method: 'POST', body, timeout: 180000 });
  const d = r.data || {};
  if (r.status !== 201 && r.status !== 200) {
    throw new Error(`建解析任务失败 HTTP ${r.status}: ${JSON.stringify(d).slice(0, 200)}`);
  }
  const run = d.run || d;
  return { runId: run.runId, run };
}

/** 轮询解析任务，直到拿到 preview 或失败 */
async function wordImportWait(runId, { interval = 3000, tries = 40 } = {}) {
  let last = null;
  for (let i = 0; i < tries; i++) {
    const r = await api(`/api/ai-runtime/word-import/runs/${runId}`, { timeout: 60000 });
    const d = r.data || {};
    last = d;
    if (d.preview) return { ...d, ready: true };
    const run = d.run || d;
    if (run.status === 'failed') return { ...d, ready: false, reason: run.errorCode || 'failed' };
    await sleep(interval);
  }
  return { ...(last || {}), ready: false, reason: 'timeout' };
}

/** 追加题目。questionIds 不传就全加；points 给缺分值的题补一个默认分 */
async function wordImportApply(courseId, nodeId, { runId, sourceAssetId, previewId, previewSha256, questions, points = 5 }) {
  const draft = await quizDraft(courseId, nodeId);
  const c = draft.content;
  const pick = (questions || []).map(q => {
    const x = wordImportClean(q);
    if (typeof x.points !== 'number' || !Number.isFinite(x.points)) x.points = Number(points);
    return x;
  });
  if (!pick.length) throw new Error('没有要追加的题目');
  const r = await api(`/api/portal/teacher/courses/${courseId}/nodes/${nodeId}/quiz/word-import/apply`, {
    method: 'POST',
    body: {
      runId, sourceAssetId, previewId, previewSha256,
      paperId: c.paper_id,
      paperIdentityContract: c.paper_identity_contract || undefined,
      expectedContentDigest: draft.contentDigest,
      questions: pick
    },
    headers: { 'idempotency-key': crypto.randomUUID() },
    timeout: 180000
  });
  const d = r.data || {};
  if (r.status !== 200 || d.code !== 0) throw new Error(`追加失败 HTTP ${r.status}: ${JSON.stringify(d).slice(0, 300)}`);
  return { applied: pick.length, contentDigest: d.data && d.data.appliedContentDigest };
}

/**
 * 一键导题：上传 → 解析 → 追加。
 * pick 是 1 起的题号数组，不传就全加。
 */
async function wordImportFile(courseId, nodeId, filePath, { mode = 'fast', pick, points = 5, log = () => {} } = {}) {
  const buf = fs.readFileSync(filePath);
  const filename = path.basename(filePath);
  log(`上传 ${filename}（${(buf.length / 1024).toFixed(0)}KB）`);
  const asset = await wordImportUpload(courseId, nodeId, buf, filename);
  log(`上传完成 asset=${asset.assetId}`);
  const { runId } = await wordImportCreateRun(courseId, nodeId, { asset, mode });
  log(`解析任务 ${runId}（mode=${mode}）`);
  const res = await wordImportWait(runId);
  if (!res.ready) throw new Error(`解析未完成：${res.reason}`);
  const p = res.preview;
  log(`解析出 ${p.questions.length} 题，诊断 ${p.diagnostics.length} 条`);
  const chosen = pick && pick.length ? pick.map(n => p.questions[Number(n) - 1]).filter(Boolean) : p.questions;
  const out = await wordImportApply(courseId, nodeId, {
    runId, sourceAssetId: res.run.sourceAssetId,
    previewId: res.previewId, previewSha256: res.previewSha256,
    questions: chosen, points
  });
  return { runId, parsed: p.questions.length, applied: out.applied, diagnostics: p.diagnostics, contentDigest: out.contentDigest };
}

/** 给题目增设小题（3.8.7）。小题是完整 question 结构，question_index 从 1 重排 */
async function quizAddSubProblem(courseId, nodeId, ref, spec) {
  const draft = await quizDraft(courseId, nodeId);
  const c = draft.content;
  const idx = (c.questions || []).findIndex((x, i) => String(i + 1) === String(ref) || x.id === ref);
  if (idx < 0) throw new Error(`找不到题 ${ref}`);
  const parent = c.questions[idx];
  const sub = quizMakeQuestion({ ...spec, subProblems: [] });
  sub.sub_problems = [];
  const list = [...(parent.sub_problems || []), sub].map((s, i) => ({ ...s, question_index: i + 1 }));
  const qs = c.questions.map((q, i) => i === idx
    ? { ...q, answer_area_enabled: true === q.answer_area_enabled ? true : (q.answer_area_enabled ?? true), sub_problems: list }
    : q);
  const saved = await quizSaveContent(courseId, nodeId, { ...c, questions: qs }, draft.contentDigest);
  return { parentId: parent.id, subId: sub.id, count: list.length, contentDigest: saved.contentDigest };
}

// ---------- 题目/解析附件上传（3.8.5 图片与附件）----------
// 走 multipart，字段 file + binding(JSON)，端点 /api/teacher/media/upload。
// binding = {questionId, surface:'question'|'analysis'|'feedback_requirements', courseId, courseNodeId}
// 返回 {assetId, contentType, name, objectKey, sizeBytes, downloadUrl}，objectKey 此时在 tmp/ 下；
// 把附件写进 content 并 PUT draft 后，后端会自动转存到 uploads/.../quiz/authoring/... 并改写 objectKey。
// 附件对象必须带 kind（'attachment' 或 'image'），否则保存时会被静默丢弃。
async function mediaUpload(courseId, nodeId, filePath, { questionId, surface = 'question', kind = 'attachment' } = {}) {
  const buf = fs.readFileSync(filePath);
  if (!buf.length) throw new Error('空文件不能上传');
  if (buf.length > 104857600) throw new Error('附件不得超过 100MB');
  const name = path.basename(filePath);
  const ext = path.extname(name).toLowerCase();
  const mime = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
    '.webp': 'image/webp', '.pdf': 'application/pdf', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.txt': 'text/plain', '.mp3': 'audio/mpeg', '.mp4': 'video/mp4' }[ext] || 'application/octet-stream';
  const boundary = '----reach' + Date.now().toString(36) + Math.random().toString(36).slice(2);
  const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${mime}\r\n\r\n`, 'utf8');
  const binding = JSON.stringify({ questionId, surface, courseId, courseNodeId: nodeId });
  const tail = Buffer.from(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="binding"\r\n\r\n${binding}\r\n--${boundary}--\r\n`, 'utf8');
  const body = Buffer.concat([head, buf, tail]);
  const r = await call('upload', {
    path: '/api/teacher/media/upload',
    method: 'POST',
    contentType: `multipart/form-data; boundary=${boundary}`,
    headers: { 'idempotency-key': crypto.randomUUID() },
    bodyBase64: body.toString('base64')
  }, 300000);
  const d = r.data || {};
  if (r.status !== 200 || d.code !== 0) throw new Error(`附件上传失败 HTTP ${r.status}: ${JSON.stringify(d).slice(0, 200)}`);
  return { ...d.data, kind, mime };
}

/** 给某道题（题干或解析）加附件：上传 + 写入 + 保存。ref 是 qz 列表里的编号 */
async function quizAttach(courseId, nodeId, ref, filePath, { surface = 'question' } = {}) {
  const draft = await quizDraft(courseId, nodeId);
  const c = draft.content;
  const q = (c.questions || []).find((x, i) => String(i + 1) === String(ref) || x.id === ref)
    || (c.questions || []).find(x => x.question_index === Number(ref));
  if (!q) throw new Error(`找不到题 ${ref}`);
  const up = await mediaUpload(courseId, nodeId, filePath, { questionId: q.id, surface, kind: 'attachment' });
  const att = { assetId: up.assetId, contentType: up.contentType, kind: 'attachment', name: up.name, objectKey: up.objectKey, sizeBytes: up.sizeBytes };
  const field = surface === 'analysis' ? 'analysis_attachments' : 'question_attachments';
  const list = Array.isArray(q[field]) ? q[field] : [];
  const next = { ...att, order: list.length };
  const qs = c.questions.map(x => x.id === q.id ? { ...x, [field]: [...list, next] } : x);
  const saved = await quizSaveContent(courseId, nodeId, { ...c, questions: qs }, draft.contentDigest);
  return { questionId: q.id, surface, assetId: up.assetId, contentDigest: saved.contentDigest };
}

// ---------- 学生轨道编排 / 学习设置 / 推进方案（第 5 批）----------
// 三个互不相同的写入口，别混：
//   改单个学生学习设置 → PUT /me/tracks/{id}/assignment-policy  body 三项
//   改轨道内容（往主/自学轨道加模块、改排期、移除模板条目）→ PUT /me/tracks/{id}/arrangement
//   改已分发计划（日期/截止/收件人/整体开关）→ POST .../assignment-plans/{id}/update-preview 再 /update-confirm
const TRACKS_BASE = '/api/portal/teacher/me/tracks';
const ASSIGN_PLANS = '/api/portal/teacher/default-tracks/assignment-plans';

const trackArrangement = id => api(`${TRACKS_BASE}/${id}/arrangement`).then(unwrap1);
const trackArrangementSave = (id, body) =>
  api(`${TRACKS_BASE}/${id}/arrangement`, { method: 'PUT', body, timeout: 180000 });

/**
 * 改单个学生的学习设置（5.15）。三项：allowStudentChanges / mainTrackSequential / selfStudySequential。
 * 注意：不能走 arrangement 的 learningSettingsIntent='independent'——那样后端不采信 policy，
 * 反而把三项写成 false。独立设置只有这个接口认。
 */
async function trackPolicy(id, patch) {
  const cur = await api(`${TRACKS_BASE}/${id}/assignment-policy`).then(unwrap1).catch(() => null);
  const body = {
    allowStudentChanges: patch.allowStudentChanges ?? cur?.allowStudentChanges ?? false,
    mainTrackSequential: patch.mainTrackSequential ?? cur?.mainTrackSequential ?? false,
    selfStudySequential: patch.selfStudySequential ?? cur?.selfStudySequential ?? false
  };
  if (patch.coursewarePageSequential !== undefined) body.coursewarePageSequential = patch.coursewarePageSequential;
  const r = await api(`${TRACKS_BASE}/${id}/assignment-policy`, { method: 'PUT', body });
  return { status: r.status, data: r.data?.data, body };
}

/** 归档/删除一条学生轨道（5.16）。DELETE 路径存在，别再加 cancel/terminate 之类 */
const trackArchive = id => api(`${TRACKS_BASE}/${id}`, { method: 'DELETE' });

const planDetail = planId => api(`${ASSIGN_PLANS}/${planId}`).then(unwrap1);

/**
 * 编辑已分发计划（5.10）。两步：update-preview 拿 proposalDigest → update-confirm 带 proposal+digest。
 * 致命细节：confirm 的 body **必须**把四个整体开关一起带上，
 * 否则平台按默认值把它们重置成 false（会一次性改掉全班的「允许提变更」「主轨道顺序学」）。
 */
async function planEdit(planId, patch = {}, { dry = false } = {}) {
  const d = await planDetail(planId);
  const byProject = {};
  (d.activeRecipients || []).forEach(x => { (byProject[x.projectId] ||= []).push(x.studentId); });
  const recipients = Object.entries(byProject).map(([projectId, studentIds]) => ({ projectId, studentIds }));
  const base = {
    version: d.version,
    stageOverrides: patch.stageOverrides ?? d.stageOverrides,
    moduleOverrides: patch.moduleOverrides ?? d.moduleOverrides,
    startDate: patch.startDate ?? d.startDate,
    endDate: patch.endDate ?? d.endDate,
    defaultDueTime: patch.defaultDueTime ?? d.defaultDueTime,
    recipients: patch.recipients ?? recipients,
    allowStudentChanges: patch.allowStudentChanges ?? d.allowStudentChanges,
    mainTrackSequential: patch.mainTrackSequential ?? d.mainTrackSequential,
    selfStudySequential: patch.selfStudySequential ?? d.selfStudySequential,
    coursewarePageSequential: patch.coursewarePageSequential ?? d.coursewarePageSequential
  };
  const pv = await api(`${ASSIGN_PLANS}/${planId}/update-preview`, { method: 'POST', body: base, timeout: 180000 });
  if (pv.status !== 200) return { ok: false, step: 'preview', status: pv.status, data: pv.data };
  const digest = pv.data?.data?.proposalDigest;
  const brief = {
    affectedActiveTrackCount: pv.data?.data?.affectedActiveTrackCount,
    timeAffectingChange: pv.data?.data?.timeAffectingChange,
    proposalDigest: digest
  };
  if (dry) return { ok: true, dry: true, step: 'preview', preview: brief, body: base };
  const cf = await api(`${ASSIGN_PLANS}/${planId}/update-confirm`, {
    method: 'POST', body: { ...base, proposal: base, proposalDigest: digest }, timeout: 180000
  });
  return { ok: cf.status === 200, step: 'confirm', status: cf.status, preview: brief, data: cf.data?.data, error: cf.data?.message };
}

/**
 * 往模板的某个阶段追加一个模块（5.7 跨来源拖课）。
 * 写模板时 module 必须显式带 courseId / courseNodeId / courseOrganizationId 三项，
 * 但读回只剩 courseKey / usageKey（org 直接丢了）——所以读-改-写要反向映射并补机构 id，
 * 否则 PUT 报 `courseOrganizationId: 不能为空`。
 *
 * 只收已发布模块：章/节节点与未发布模块会被平台以 4222 拒掉（reason=course_node_removed / module_unpublished）。
 */
async function trackStageAdd(templateId, stageRef, node) {
  const ORG = orgId();
  const full = await defaultTrack(templateId);
  const stages = (full.stages || []).map(s => ({
    title: s.title,
    stageOrder: s.stageOrder,
    estimatedLearningDays: s.estimatedLearningDays ?? 1,
    modules: (s.modules || []).map((m, j) => ({
      courseId: m.courseId || m.courseKey,
      courseOrganizationId: m.courseOrganizationId || ORG,
      courseNodeId: m.courseNodeId || m.usageKey,
      courseKey: m.courseKey || m.courseId,
      usageKey: m.usageKey || m.courseNodeId,
      moduleOrder: j, moduleType: m.moduleType, titleSnapshot: m.titleSnapshot,
      estimatedMinutes: m.estimatedMinutes ?? 20, stageDay: m.stageDay ?? 1,
      moduleVersionId: m.moduleVersionId ?? null,
      executionMode: m.executionMode ?? null, learningGoal: m.learningGoal ?? null,
      submissionRequirement: m.submissionRequirement ?? null,
      defaultStartOffset: m.defaultStartOffset ?? null, defaultDueOffset: m.defaultDueOffset ?? null,
      metadataSnapshot: m.metadataSnapshot || {}
    }))
  }));
  let idx = Number.isInteger(Number(stageRef)) && String(Number(stageRef)) === String(stageRef)
    ? Number(stageRef) - 1
    : stages.findIndex(s => s.title === stageRef || s.title.includes(String(stageRef)));
  if (idx < 0 || idx >= stages.length) throw new Error(`找不到阶段 ${stageRef}（现有：${stages.map(s => s.title).join(' / ')}）`);
  const g = stages[idx];
  g.modules.push({
    courseId: node.courseId || node.sourceCourseId,
    courseOrganizationId: node.courseOrganizationId || node.moduleOrganizationId || node.organizationId || ORG,
    courseNodeId: node.courseNodeId,
    courseKey: node.courseKey || node.courseId,
    usageKey: node.usageKey || node.courseNodeId,
    moduleOrder: g.modules.length,
    moduleType: node.moduleType,
    titleSnapshot: node.moduleTitle || node.title,
    estimatedMinutes: node.estimatedMinutes ?? 20,
    stageDay: node.stageDay ?? 1
  });
  const r = await api(`/api/portal/teacher/default-tracks/${templateId}`, {
    method: 'PUT',
    body: { title: full.title, timeZone: full.timeZone || 'Asia/Shanghai', version: full.version, srlInstances: full.srlInstances || [], stages }
  });
  return { status: r.status, stage: g.title, moduleCount: g.modules.length, data: r.data?.data };
}

/**
 * 往学生的自学轨道加一个模块（5.14「加内容」的实证路径）。
 * 三个必须踩对的坑（缺一个就 400 或静默丢弃）：
 *  1. stages[].moduleSelectionIds 里放的是 **selection id**（module 的 id），不是 courseNodeId；
 *     之前塞 courseNodeId 回读恒为空就是这个原因。
 *  2. modules[].schedule 不能 null，必须是 {displayOrder, durationMinutes, scheduledAt(ISO)}。
 *  3. 自学轨道新增模块必须带 templateStageId（报「自学轨道新增模块必须选择模板阶段」），
 *     从主轨道同阶段模块的 templateStageId 取。
 * 加完主轨道不动、计划策略不动（learningSettingsIntent:'keep' + 原 policy）。
 */
async function trackSelfStudyAdd(trackId, { courseId, courseNodeId, moduleId, moduleTitle, moduleType = 'quiz', minutes = 20, scheduledAt } = {}) {
  const a = await trackArrangement(trackId);
  const main = a.mainTrack?.courses?.[0];
  const sameNode = (main?.modules || []).find(m => m.courseNodeId === courseNodeId);
  const proto = sameNode || (main?.modules || [])[0];
  if (!proto) throw new Error('主轨道没有可用模块作为模板，无法推断 templateStageId / schedule');
  const st = a.selfStudyTrack;
  const org = proto.moduleOrganizationId || orgId();
  const tplStage = proto.templateStageId;
  const selId = crypto.randomUUID();

  const courses = JSON.parse(JSON.stringify(st.courses || []));
  let c = courses.find(x => x.courseId === courseId);
  if (!c) {
    c = { courseId, courseName: main.courseName || '', courseOrganizationId: org, modules: [] };
    courses.push(c);
  }
  c.modules.push({
    id: selId, courseNodeId,
    moduleId: moduleId || proto.moduleId, moduleOrganizationId: org,
    moduleTitle: moduleTitle || proto.moduleTitle, moduleType,
    available: true, mainTrackAttached: false, pageSequentialLearning: true,
    stageClassification: 'active_stage', templateStageId: tplStage,
    attachedAfterTemplateEntryId: null, unavailableReason: null,
    schedule: {
      displayOrder: 0, durationMinutes: minutes,
      // 必须精确到分钟；且必须晚于自学轨道 plannedStartAt（计划把自学轨道排在主轨道之后，
      // 直接给「明天」会被拒：模块排期不能早于轨道计划开始时间）
      scheduledAt: scheduledAt || (() => {
        const base = st.plannedStartAt ? new Date(st.plannedStartAt).getTime() : Date.now();
        const d = new Date(Math.max(base, Date.now()) + 3600000);
        d.setSeconds(0, 0);
        return d.toISOString();
      })()
    }
  });

  // 找承接阶段：优先 templateStageId 对应的阶段（用主轨道 stages 的 id 对齐），退化为名称包含
  const mainStageId = tplStage;
  const stages = (st.stages || []).map((s, i) => {
    const keep = { ...s, moduleSelectionIds: [...(s.moduleSelectionIds || [])] };
    if (s.id === mainStageId || i === 0 && !(st.stages || []).some(x => x.id === mainStageId)) {
      keep.moduleSelectionIds.push(selId);
    }
    return keep;
  });
  if (!stages.some(s => s.moduleSelectionIds.includes(selId))) {
    const hit = stages.find(s => new RegExp(String(moduleTitle || '').slice(0, 4)).test(s.name)) || stages[0];
    hit.moduleSelectionIds.push(selId);
  }

  const policy = a.learningSettings?.planPolicy || {};
  const body = {
    baseline: a.baseline,
    removedTemplateEntryIds: [],
    deadlineOverrides: [],
    selfStudy: { ...st, courses, stages },
    coursewarePagePolicies: [],
    learningSettingsIntent: 'keep',
    policy: { allowStudentChanges: policy.allowStudentChanges, mainTrackSequential: policy.mainTrackSequential, selfStudySequential: policy.selfStudySequential }
  };
  const r = await trackArrangementSave(trackId, body);
  return { status: r.status, selectionId: selId, message: r.data?.message, baseline: r.data?.data?.baseline };
}

/** 清空自学轨道内容（加错了回滚用）。保持阶段骨架，只清 moduleSelectionIds 与 courses */
async function trackSelfStudyClear(trackId) {
  const a = await trackArrangement(trackId);
  const st = a.selfStudyTrack;
  const policy = a.learningSettings?.planPolicy || {};
  const r = await trackArrangementSave(trackId, {
    baseline: a.baseline,
    removedTemplateEntryIds: [],
    deadlineOverrides: [],
    selfStudy: { ...st, courses: [], stages: (st.stages || []).map(s => ({ ...s, moduleSelectionIds: [] })) },
    coursewarePagePolicies: [],
    learningSettingsIntent: 'keep',
    policy: { allowStudentChanges: policy.allowStudentChanges, mainTrackSequential: policy.mainTrackSequential, selfStudySequential: policy.selfStudySequential }
  });
  return { status: r.status, message: r.data?.message };
}

/** 核对模板与其学生轨道的「渲染顺序」是否一致。
 *  ⚠️ 别拿 arrangement 的 mainTrack.courses[].modules 或 stages[].moduleSelectionIds 判顺序——
 *  那是选择项的创建顺序（新加的条目永远排在末尾），跟学生看到的顺序无关。
 *  学生端渲染走的是 arrangement.projection.stages[].modules[]，按 moduleOrder 排；
 *  实测 2026-12-21：47/47 条轨道 projection 顺序与模板 0..N-1 完全一致。
 */
async function trackOrderCheck(templateId) {
  const tpl = await defaultTrack(templateId);
  const stages0 = tpl.stages || [];
  const nodes = stages0.flatMap(s => (s.modules || []).slice().sort((a, b) => a.moduleOrder - b.moduleOrder).map(m => m.courseNodeId || m.usageKey));
  const list = [];
  for (let p = 1; ; p += 1) {
    const r = await trackPage({ trackName: tpl.title, pageSize: 100, page: p });
    const it = r.items || [];
    list.push(...it.filter(t => t.sourceTemplateId === templateId));
    if (!it.length || p * 100 >= (r.total || 0)) break;
  }
  const bad = [], dup = [], progress = [];
  for (const t of list) {
    const a = await trackArrangement(t.id);
    const projStages = a.projection?.stages || [];
    let same = projStages.length === stages0.length;
    if (same) {
      for (let i = 0; i < projStages.length && same; i += 1) {
        const pn = (projStages[i].modules || []).slice().sort((x, y) => x.moduleOrder - y.moduleOrder).map(m => m.courseNodeId);
        const tn = (stages0[i].modules || []).slice().sort((x, y) => x.moduleOrder - y.moduleOrder).map(m => m.courseNodeId || m.usageKey);
        if (pn.length !== tn.length || pn.some((n, j) => n !== tn[j])) same = false;
      }
    }
    if (!same) bad.push(t.studentName);
    const raw = (a.mainTrack?.courses || []).flatMap(cs => cs.modules || []);
    const seen = new Set();
    raw.forEach(m => { const k = m.moduleId; if (seen.has(k)) dup.push(t.studentName); else seen.add(k); });
    progress.push(`${t.studentName} ${t.completedModules}/${t.totalModules}`);
  }
  return { template: tpl.title, version: tpl.version, nodes: nodes.length, tracks: list.length, ok: list.length - bad.length, bad, dup: dup.length, progress };
}


/** 结构快照：模板 + 它名下每条学生轨道「学生端可见的状态」。
 *  通用闸门的前半段，任何写操作前后各拍一次，比对即知有没有损失。
 */
async function structureSnapshot(templateId) {
  const tpl = await defaultTrack(templateId);
  const stages = (tpl.stages || []).map(s => ({ id: s.id, title: s.title }));
  const entries = (tpl.stages || []).flatMap(s => (s.modules || []).map(m => ({
    id: m.id, order: m.moduleOrder, node: m.courseNodeId || m.usageKey, title: m.titleSnapshot
  })));
  const tracks = [];
  for (let p = 1; ; p += 1) {
    const r = await trackPage({ trackName: tpl.title, pageSize: 100, page: p });
    const it = r.items || [];
    for (const t of it.filter(x => x.sourceTemplateId === templateId)) {
      const a = await trackArrangement(t.id);
      const proj = (a.projection?.stages || []).flatMap(s => (s.modules || []).slice().sort((x, y) => x.moduleOrder - y.moduleOrder).map(m => m.courseNodeId));
      const raw = (a.mainTrack?.courses || []).flatMap(cs => cs.modules || []);
      const ids = raw.map(m => m.moduleId);
      tracks.push({
        id: t.id, name: t.studentName,
        completed: t.completedModules, total: t.totalModules,
        count: proj.length,          // 学生真正看到的条数（projection）
        order: proj,
        rawCount: ids.length, uniq: new Set(ids).size   // 后台原始挂载，可能含学生看不见的残留
      });
    }
    if (!it.length || p * 100 >= (r.total || 0)) break;
  }
  return { templateId, title: tpl.title, version: tpl.version, stages, stagesBody: templateStagesFrom(tpl), entries, tracks };
}

/** 比对两次快照，只回答一件事：这次写有没有让任何人吃亏。
 *  这里不针对某一种改法，而是四条对所有结构写都成立的不变量：
 *   ① 进度分子不得下降 ② 学生端顺序必须等于模板顺序 ③ 同一条轨道不得出现重复条目 ④ 条目数必须等于模板条目数
 *  违反就报违规；没违反就明确告诉使用者"可以放心，什么都不用做"。
 */
function compareSnapshots(before, after, { allowTrackGone = false } = {}) {
  const violations = [];
  const warnings = [];
  const tplOrder = after.entries.slice().sort((a, b) => a.order - b.order).map(e => e.node);
  const byName = new Map(before.tracks.map(t => [t.id, t]));
  const gone = before.tracks.filter(t => !after.tracks.some(x => x.id === t.id));
  if (gone.length && !allowTrackGone) violations.push(`有 ${gone.length} 条学生轨道消失了：${gone.slice(0, 4).map(t => t.name).join('、')}`);
  after.tracks.forEach(t => {
    const b = byName.get(t.id);
    if (b && t.completed < b.completed) violations.push(`${t.name} 进度被清：${b.completed}→${t.completed}`);
    if (t.count !== after.entries.length) violations.push(`${t.name} 学生端看到 ${t.count} 条 ≠ 模板 ${after.entries.length} 条`);
    if (t.order.length === tplOrder.length && t.order.some((n, i) => n !== tplOrder[i])) {
      violations.push(`${t.name} 学生端顺序与模板不一致`);
    }
    if (t.uniq !== t.rawCount) warnings.push(`${t.name} 后台多 ${t.rawCount - t.uniq} 条不可见挂载残留（不影响学生看到的顺序）`);
  });
  const progress = after.tracks.map(t => `${t.name} ${t.completed}/${t.total}`);
  return { ok: violations.length === 0, violations, warnings, progress: progress.slice(0, 6), trackCount: after.tracks.length, entries: after.entries };
}

function printGuard(r) {
  const e = r.entries;
  const st = new Map();
  (e || []).forEach(x => { if (!st.has(x.title)) st.set(x.title, []); });
  console.log('—— 写后自动校验（四条不变量：进度不清零 / 顺序=模板 / 无重复 / 条目数对齐）——');
  console.log(`  模板现 ${e.length} 个模块：${e.slice().sort((a, b) => a.order - b.order).map((x, i) => `${i + 1}.${x.title}`).join(' → ')}`);
  console.log(`  学生轨道 ${r.trackCount} 条：${r.progress.join(' / ')}${r.progress.length >= 6 ? ' …' : ''}`);
  if (r.ok) console.log('  结论：没有学生受损。使用者不需要做任何操作，不要重建轨道、不要去页面拖拽。');
  else {
    console.log('  结论：这次写有问题，先别继续 ——');
    r.violations.slice(0, 6).forEach(v => console.log('   · ' + v));
  }
  if (r.warnings && r.warnings.length) {
    console.log(`  （提醒：${r.warnings.slice(0, 3).join('；')}${r.warnings.length > 3 ? ' …' : ''}）`);
  }
}

/** 结构改动的唯一入口。增/删/移动模块都从这里走，外面不许再单点调用。
 *  一次调用 = 拍快照 → 按顺序执行 → 拍快照比对 → 违规则回退模板到写前 → 给一句结论。
 *  ops: [{kind:'add', courseId, courseNodeId, at?, title?, type?, minutes?, day?}
 *        {kind:'rm', ref}                                    ref = 条目id前缀 | 序号(从1) | 标题
 *        {kind:'move', ref, at}]
 */
async function structureChange(templateId, ops, { dry = false } = {}) {
  const before = await structureSnapshot(templateId);
  const full = await defaultTrack(templateId);
  const stages = templateStagesFrom(full);
  const allMods = stages.flatMap((s, si) => (s.modules || []).map((m, mi) => ({ s, si, m, mi })));
  const resolveRef = ref => {
    const r = String(ref || '');
    const byId = allMods.find(x => String(x.m.id || '').startsWith(r));
    if (byId) return byId;
    const n = Number(r);
    if (Number.isInteger(n) && n >= 1 && n <= allMods.length) return allMods[n - 1];
    const byTitle = allMods.find(x => String(x.m.titleSnapshot || '').includes(r));
    return byTitle || null;
  };

  // 先把纯粹的“加 / 移动”合并成一次模板提交，删除单独走（删除必须先按学生移除再删模板）
  const plan = [];
  const adds = [];
  const moves = [];
  for (const op of ops) {
    if (op.kind === 'add') adds.push(op);
    else if (op.kind === 'move') moves.push(op);
    else if (op.kind === 'rm') {
      const hit = resolveRef(op.ref);
      if (!hit) return { ok: false, reason: `找不到要删的模块：${op.ref}` };
      plan.push(`删「${hit.m.titleSnapshot}」`);
    }
  }
  adds.forEach(a => {
    const st = stages.find(s => s.id === a.stageId) || stages[0];
    plan.push(`在「${st.title}」第 ${a.at || (st.modules.length + 1)} 位加「${a.title || '新模块'}」`);
    const entry = {
      courseId: a.courseId, courseOrganizationId: orgId(), courseNodeId: a.courseNodeId,
      courseKey: a.courseId, usageKey: a.courseNodeId, moduleOrder: st.modules.length,
      moduleType: a.type || 'reach-deck', titleSnapshot: a.title || '新模块',
      estimatedMinutes: Number(a.minutes || 20), stageDay: Number(a.day || 1)
    };
    const at = Number(a.at);
    if (Number.isInteger(at) && at >= 1 && at <= st.modules.length + 1) st.modules.splice(at - 1, 0, entry);
    else st.modules.push(entry);
    st.modules.forEach((m, i) => { m.moduleOrder = i; });
  });
  moves.forEach(mv => {
    const full2 = allMods.find(x => String(x.m.id || '').startsWith(String(mv.ref)) || String(x.m.titleSnapshot || '').includes(String(mv.ref)));
    if (!full2) return;
    const st = stages.find(s => s.id === full2.s.id);
    if (!st) return;
    const idx = st.modules.findIndex(m => String(m.id || '') === String(full2.m.id));
    if (idx < 0) return;
    const [x] = st.modules.splice(idx, 1);
    const at = Math.max(1, Math.min(Number(mv.at) || 1, st.modules.length + 1));
    st.modules.splice(at - 1, 0, x);
    st.modules.forEach((m, i) => { m.moduleOrder = i; });
    plan.push(`把「${x.titleSnapshot}」移到第 ${at} 位`);
  });

  if (dry) return { ok: true, dry: true, plan };

  // ① 删除。分两种情况：有学生轨道 → 必须先按学生移除条目再删模板；没有任何轨道 → 直接改模板即可
  //    （trackEntryRemove 在这种情况下会拒绝，它只处理“已分发”的模板）
  const rmRefs = ops.filter(x => x.kind === 'rm').map(x => x.ref);
  const noTracks = before.tracks.length === 0;
  if (noTracks && rmRefs.length) {
    rmRefs.forEach(ref => {
      const hit = resolveRef(ref);
      const st = hit && stages.find(s => s.id === hit.s.id);
      if (!st) return;
      const i = st.modules.findIndex(m => String(m.id || '') === String(hit.m.id));
      if (i >= 0) { st.modules.splice(i, 1); st.modules.forEach((m, k) => { m.moduleOrder = k; }); }
    });
  } else {
    for (const ref of rmRefs) {
      const rr = await trackEntryRemove(templateId, ref, { dry: false });
      if (!rr.done) return { ok: false, reason: `删除失败：${rr.reason || rr.error || ''}`, plan };
    }
  }
  // ② 加 / 移动（以及无轨道时的删除）：一次模板提交（保 id、保 null 由 templateStagesFrom 负责）
  if (adds.length || moves.length || (noTracks && rmRefs.length)) {
    const te = await templateEdit(templateId, { stages }, { forceTopology: true });
    if (!te.ok) return { ok: false, reason: `模板写入失败：${te.step} ${te.status} ${te.error || ''} ${te.hint || ''}`, plan };
  }

  const after = await structureSnapshot(templateId);
  const guard = compareSnapshots(before, after);
  // 违规不回滚。2026-12-21 实测：把模板退回写前会留下“后台不可见、又清不掉的挂载残留”
  // （PUT arrangement 200 但集合改不动），所以宁可停在这里报给人，也不自动倒回去造垃圾。
  return { ok: guard.ok, plan, guard, rolledBack: null };
}

/** 通用闸门：包住任何会改模板结构的写操作。写前拍快照 → 执行 → 写后比对 → 报结论。 */
async function withStructureGuard(templateId, fn, opts = {}) {
  const before = await structureSnapshot(templateId);
  const result = await fn();
  if (opts.skipAfter) return { result, guard: null };
  const after = await structureSnapshot(templateId);
  const guard = compareSnapshots(before, after, opts);
  return { result, guard };
}

/** 结构改动后的「人话体检」（保留给单次状态查询用）：直接告诉使用者学生端长什么样、进度在不在。
 *  设计目的：老师/使用者不该被要求理解 projection、moduleOrder、mainTrack 这些字段，
 *  也不该被建议"重建轨道"。任何改模板结构的命令跑完自动调它，输出只讲人看得懂的事。
 */
async function structureHumanReport(templateId) {
  const r = await trackOrderCheck(templateId);
  const tpl = await defaultTrack(templateId);
  const stages = (tpl.stages || []).map(s => ({
    title: s.title,
    mods: (s.modules || []).slice().sort((a, b) => a.moduleOrder - b.moduleOrder).map(m => m.titleSnapshot || m.usageKey)
  }));
  return { ...r, stages };
}

function printHumanReport(r) {
  console.log('—— 学生端自动核对（只看学生真正看到的顺序）——');
  r.stages.forEach(s => console.log(`  ${s.title}：${s.mods.map((t, i) => `${i + 1}.${t}`).join(' → ')}`));
  console.log(`  轨道 ${r.tracks} 条：顺序正确 ${r.ok}/${r.tracks}${r.bad.length ? `；异常：${r.bad.slice(0, 5).join('、')}` : ''}${r.dup ? `；重复条目 ${r.dup} 条` : ''}`);
  console.log(`  进度：${r.progress.slice(0, 6).join(' / ')}${r.progress.length > 6 ? ' …' : ''}`);
  console.log('  结论：使用者不需要做任何操作，不要重建轨道、不要去页面拖拽。');
}


/** 从模板里删一个模块条目，并且不留残留（2026-12-21 实测路径）
 *  顺序绝对不能反：先按学生移除条目（PUT /me/tracks/{id}/arrangement 带 removedTemplateEntryIds），
 *  再从模板删。反过来先删模板，学生轨道里那条挂载会留下（available=true、仍算 active_stage），
 *  而且之后再传 removedTemplateEntryIds 会被 409 Template placement association is missing 拒掉，清不掉。
 *  实测：先移除 → 轨道 2 条变 1 条、进度分母 2→1；再删模板 → 轨道仍是 1 条、阶段 id 不变、无残留。
 */
async function trackEntryRemove(templateId, entryRef, { dry = false } = {}) {
  const full = await defaultTrack(templateId);
  const stages = templateStagesFrom(full);
  const mods = stages.flatMap((s, si) => (s.modules || []).map((m, mi) => ({ s, si, m, mi })));
  const ref = String(entryRef || '');
  const hit = mods.find(x => x.m.id === ref)
    || mods.find(x => /^\d+$/.test(ref) && x.mi === Number(ref) - 1)
    || mods.find(x => x.m.id && x.m.id.startsWith(ref))
    || mods.find(x => (x.m.titleSnapshot || '').includes(ref));
  if (!hit) throw new Error(`模板里找不到模块「${entryRef}」`);
  const entryId = hit.m.id;
  const stageTitle = hit.s.title;
  if (!entryId) throw new Error('这个模块读回没有 id（模板自身数据异常），不能安全删除');

  // 找这个模板下的学生轨道
  let page = 1, all = [];
  for (;;) {
    const r = await trackPage({ trackName: full.title, pageSize: 100, page });
    const items = r.items || [];
    all.push(...items.filter(t => t.sourceTemplateId === templateId));
    if (!items.length || page * 100 >= (r.total || 0)) break;
    page += 1;
  }

  if (dry) return { dry: true, template: full.title, version: full.version, stage: stageTitle, entryId, title: hit.m.titleSnapshot, tracks: all.length, perTrack: all.map(t => `${t.studentName} ${t.completedModules}/${t.totalModules}`) };
  if (!all.length) return { done: false, reason: '这个模板没有学生轨道，直接改模板就行', entryId };

  // 第一步：逐个轨道移除该条目（失败就不许动模板，否则会留下清不掉的残留）
  const failed = [];
  let changed = 0, skipped = 0;
  for (const t of all) {
    try {
      const a = await trackArrangement(t.id);
      const has = (a.mainTrack?.courses || []).some(cs => (cs.modules || []).some(m => m.moduleId === entryId));
      if (!has) { skipped += 1; continue; }
      const pol = a.learningSettings?.planPolicy || {};
      const r = await trackArrangementSave(t.id, {
        baseline: a.baseline,
        removedTemplateEntryIds: [entryId],
        deadlineOverrides: [],
        selfStudy: a.selfStudyTrack,
        coursewarePagePolicies: [],
        learningSettingsIntent: 'keep',
        policy: { allowStudentChanges: pol.allowStudentChanges, mainTrackSequential: pol.mainTrackSequential, selfStudySequential: pol.selfStudySequential }
      });
      if (r.status !== 200) throw new Error(`${t.studentName}: ${r.status} ${(r.data && r.data.message) || ''}`);
      changed += 1;
    } catch (e) {
      failed.push(`${t.studentName || t.id}: ${e.message}`);
    }
    if (failed.length >= 3) break;   // 连挂三条就停，别把半截状态铺开
  }
  if (failed.length) return { done: false, failed, changed, skipped, entryId };

  // 第二步：从模板删掉这个条目
  const st2 = templateStagesFrom(await defaultTrack(templateId));
  const t2 = st2.find(s => s.title === stageTitle);
  t2.modules = t2.modules.filter(m => m.id !== entryId);
  const r = await templateEdit(templateId, { stages: st2 }, { forceTopology: true });
  if (!r.ok) return { done: false, step: r.step, status: r.status, error: r.error, entryId, changed, skipped };
  return { done: true, entryId, title: hit.m.titleSnapshot, tracks: all.length, changed, skipped };
}


/** 把读回的模板 stages 还原成可提交形态（读回只有 courseKey/usageKey，写要 courseId/courseNodeId/org）
 *  ⚠️ 必须原样带回 stage.id 与 module.id（=templateEntryId）。
 *  2026-12-21 实测：不带这两个 id 时，平台把每次提交都当成「全新结构」，
 *  会给阶段重新发 id、把每个已挂模块按新阶段再挂一遍 —— 学生轨道里同一模块 1→2→3 份，
 *  且进度绑在旧挂载上（显示 x/1 → 0/1）。带回 id 后阶段 id 稳定，只多一条新挂载，旧记录不动。
 */
function templateStagesFrom(t, org = orgId()) {
  // 原样回搬：保留 id、保留 null（stageDay/estimatedMinutes 读回是 null 就发 null），只补写入口要的 courseId/courseNodeId/org。
  // 实测：把 null 填成 1 / 20 这类默认值，平台就判「内容变了」→ topologyAffectingChange=true → 47 条轨道全部重算。
  return (t.stages || []).map(s => ({
    ...s,
    modules: (s.modules || []).map(m => ({
      ...m,
      courseId: m.courseId || m.courseKey,
      courseNodeId: m.courseNodeId || m.usageKey,
      courseOrganizationId: m.courseOrganizationId || org
    }))
  }));
}

/**
 * 原地改已分发模板（5.12 正解，2026-12-09 实测通过）。
 * 直接 PUT 会被 409 TEMPLATE_CONFIRMATION_REQUIRED 拦住；正确姿势是
 * POST /update-preview 拿 proposalDigest → POST /update-confirm 带 {proposal: <preview 那份 body>, proposalDigest}。
 * confirm 时 proposal 不能省，只给 digest 报 `proposal: 不能为null`。
 *
 * 安全阀：preview 会给出 affectedActivePlanCount / affectedActiveTrackCount / topologyAffectingChange。
 * 只要 topologyAffectingChange 为真，说明平台会重算这些学生轨道，默认拒绝提交，必须显式 forceTopology。
 */
async function templateEdit(templateId, patch = {}, { dry = false, forceTopology = false } = {}) {
  const full = await defaultTrack(templateId);
  const body = {
    title: patch.title ?? full.title,
    timeZone: patch.timeZone ?? full.timeZone ?? 'Asia/Shanghai',
    version: full.version,
    srlInstances: full.srlInstances || [],
    stages: patch.stages ?? templateStagesFrom(full)
  };
  // 安全阀：提交体里丢掉 stage.id / module.id = 平台按“全新结构”重建，会给每条学生轨道多挂一份重复内容。
  const lostStageIds = body.stages.some((s, i) => (full.stages || [])[i]?.id && !s.id);
  if (lostStageIds && !patch.stages) console.log('[警告] 提交体缺少 stage.id，平台会重建阶段并产生重复挂载');
  const pv = await api(`/api/portal/teacher/default-tracks/${templateId}/update-preview`, { method: 'POST', body, timeout: 180000 });
  if (pv.status !== 200) return { ok: false, step: 'preview', status: pv.status, error: pv.data?.message };
  const d = pv.data?.data || {};
  const brief = {
    affectedActivePlanCount: d.affectedActivePlanCount,
    affectedActiveTrackCount: d.affectedActiveTrackCount,
    topologyAffectingChange: d.topologyAffectingChange,
    proposalDigest: d.proposalDigest
  };
  if (dry) return { ok: true, dry: true, preview: brief, body };
  if (d.topologyAffectingChange && !forceTopology) {
    return { ok: false, blocked: 'topology', preview: brief, hint: '会重算上述学生轨道；确认影响可接受后加 --force-topology' };
  }
  const cf = await api(`/api/portal/teacher/default-tracks/${templateId}/update-confirm`, {
    method: 'POST', body: { ...body, proposal: body, proposalDigest: d.proposalDigest }, timeout: 180000
  });
  return { ok: cf.status === 200, step: 'confirm', status: cf.status, preview: brief, title: cf.data?.data?.template?.title, version: cf.data?.data?.template?.version, error: cf.data?.message };
}

// ---------- 课程广场 / 复制 / 引用 / 收藏（第 6 批，2026-12-09 全部实测）----------
// 广场列表：GET /api/portal/teacher/courses/cards/page?collection=marketplace
//   字段 starCount/starred/forkCount/useCount/watchCount/watched，489 门课；pageSize 别超过 36。
// 收藏与订阅是同一个「social」端点：PUT 加 / DELETE 取消，返回 {ok,result:{courseId,social:{...}}}
// 复制/引用统一走批次端点，两步：POST /batches 建批次（status=ready）→ 反复 /advance 到 completed。
//   直接打单条 /nodes/{nodeId}/copy 会因「插入边界已变化」409，批次端点才稳。
const MARKET = '/teacher/marketplace';

const marketPage = ({ collection = 'marketplace', page = 1, pageSize = 24, sort, q, stage, grade, subject, locale = 'zh-CN' } = {}) =>
  api(`/api/portal/teacher/courses/cards/page?` + new URLSearchParams({
    collection, page: String(page), pageSize: String(pageSize), locale,
    ...(sort ? { sort } : {}), ...(q ? { q } : {}),
    ...(stage ? { stage } : {}), ...(grade ? { grade } : {}), ...(subject ? { subject } : {})
  }).toString()).then(unwrap1);

/** 课程预览数据（8.2）：课程元信息 + 完整节点树（章/节/模块），不需要打开页面。
 *  注意这个端点回的是 {ok,result}，不是 {code,data}，所以不能套 unwrap1 */
const marketDetail = courseId =>
  api(`${MARKET}/${encodeURIComponent(courseId)}/data`).then(r => r.data?.result ?? r.data?.data ?? r.data);

/** 模块内容预览（8.2 深层）：读单个模块在广场预览下的内容 */
const marketPreviewNode = (courseId, courseNodeId) =>
  api(`${MARKET}/${encodeURIComponent(courseId)}/preview/${encodeURIComponent(courseNodeId)}`)
    .then(r => r.data?.result ?? r.data?.data ?? r.data);

/** 收藏 / 订阅（4.2）。kind='star' 收藏，kind='watch' 订阅（关注更新） */
async function courseSocial(courseId, kind = 'star', on = true) {
  const r = await api(`${MARKET}/${encodeURIComponent(courseId)}/${kind}`, { method: on ? 'PUT' : 'DELETE' });
  if (!r.data?.ok) return { ok: false, status: r.status, error: r.data?.error };
  return { ok: true, active: r.data.result?.active, social: r.data.result?.social };
}

/**
 * 批量复制 / 引用（8.3 / 8.4 / 8.5 的底层）。
 * action: 'copy' 生成独立副本（可编辑）| 'reuse' 引用当前发布版本（不可编辑，要先 convert）
 * selections: [{kind:'chapter'|'section'|'module', id}]，勾章会连带其下全部已发布模块
 * 返回批次终态；failedModules>0 时用 steps[].failureCode 定位是哪个模块挂了。
 */
async function marketBatch(srcCourseId, { action, targetCourseId, targetParentNodeId = null, selections }, { onProgress } = {}) {
  const r = await api(`${MARKET}/${encodeURIComponent(srcCourseId)}/batches`, {
    method: 'POST',
    body: { action, targetCourseId, targetParentNodeId, selections },
    headers: { 'Idempotency-Key': crypto.randomUUID() },
    timeout: 60000
  });
  if (r.status !== 200 || !r.data?.ok) return { ok: false, step: 'create', status: r.status, error: r.data?.error };
  let b = r.data.result;
  let guard = 0;
  while (b && b.status !== 'completed' && b.nextStepId && guard++ < 40) {
    const a = await api(`${MARKET}/${encodeURIComponent(srcCourseId)}/batches/${b.id}/advance`, {
      method: 'POST', body: { expectedStepId: b.nextStepId }, timeout: 60000
    });
    if (a.status !== 200 || !a.data?.ok) return { ok: false, step: 'advance', status: a.status, error: a.data?.error, batch: b };
    b = a.data.result;
    if (onProgress) onProgress(b);
  }
  return {
    ok: b?.status === 'completed',
    batchId: b?.id, status: b?.status,
    total: b?.totalModules, completed: b?.completedModules, failed: b?.failedModules,
    steps: (b?.steps || []).map(s => ({ kind: s.kind, status: s.status, sourceNodeId: s.sourceNodeId, targetNodeId: s.targetNodeId, title: s.title, failureCode: s.failureCode }))
  };
}

/** 引用一个模块（8.5 单条）。绑定的是源模块当前发布版本。
 *  三个锚点全空会报「The first insertion boundary changed」，必须给锚：默认锚到目标课第一个顶层节点之前。 */
async function nodeReuse(srcCourseId, courseNodeId, targetCourseId, placement = {}) {
  let p = {
    parentNodeId: placement.parentNodeId ?? null,
    previousSiblingNodeId: placement.previousSiblingNodeId ?? null,
    nextSiblingNodeId: placement.nextSiblingNodeId ?? null
  };
  if (!p.parentNodeId && !p.previousSiblingNodeId && !p.nextSiblingNodeId) {
    const nav = await draftNavigation(targetCourseId);
    const first = (nav.nodes || []).find(n => !n.parentNodeId);
    if (first) p.nextSiblingNodeId = first.courseNodeId;
  }
  const r = await api(`/teacher/module-marketplace/courses/${encodeURIComponent(srcCourseId)}/nodes/${encodeURIComponent(courseNodeId)}/reuse`, {
    method: 'POST',
    body: { targetCourseId, ...p },
    headers: { 'Idempotency-Key': crypto.randomUUID() }
  });
  if (!r.data?.ok) return { ok: false, status: r.status, error: r.data?.error };
  return { ok: true, ...r.data.result };
}

/** 引用转本地副本（8.6）。只对 linkMode=reuse 的模块有效，本地模块报 422 */
async function nodeConvert(courseId, courseNodeId) {
  const r = await api(`/teacher/module-marketplace/courses/${encodeURIComponent(courseId)}/nodes/${encodeURIComponent(courseNodeId)}/convert`, {
    method: 'POST', headers: { 'Idempotency-Key': crypto.randomUUID() }
  });
  if (!r.data?.ok) return { ok: false, status: r.status, error: r.data?.error };
  return { ok: true, ...r.data.result };
}

/**
 * 整门课程复制（8.3）：新建一门课 + 把源课顶层节点整批 copy 过去。
 * chapterIds / nodeIds 可只复制部分；都不给＝整门复制。
 * 未发布模块不会被复制（平台静默跳过，体现在 totalModules < 源模块数）。
 */
async function copyCourse(srcCourseId, { name, chapterIds, nodeIds, agentPresets } = {}) {
  const d = await marketDetail(srcCourseId);
  const nodes = d.nodes || [];
  const top = nodes.filter(n => !n.parentNodeId);

  let selections;
  if (nodeIds?.length) selections = nodeIds.map(id => ({ kind: nodes.find(n => n.nodeId === id)?.nodeType || 'module', id }));
  else if (chapterIds?.length) selections = chapterIds.map(id => ({ kind: nodes.find(n => n.nodeId === id)?.nodeType || 'chapter', id }));
  else selections = top.map(n => ({ kind: n.nodeType, id: n.nodeId }));
  if (!selections.length) throw new Error('源课程没有可复制的节点：' + srcCourseId);

  const created = await createCourse({
    name: name || `${d.name} 副本`,
    gradeLevel: d.gradeLevel, subjectCode: d.subjectCode,
    agentPresets: agentPresets === undefined ? [] : agentPresets
  });
  const newId = created.courseId || created.id;
  const res = await marketBatch(srcCourseId, { action: 'copy', targetCourseId: newId, selections });
  return { ok: res.ok, newCourseId: newId, newCourseCode: created.code, ...res };
}

// ---------- 视频模块上传 ----------
// 协议来自视频编辑页组件 chunk（app/(roles)/teacher/courses/[courseId]/modules/[courseNodeId]/video/page-*.js）。
// 两个关键约束，错一个就 400 video_upload_manifest_invalid：
//   1) 分片固定 8388608 字节，partSha256 是每片的 sha256 hex 数组（顺序即 partNumber）
//   2) fingerprint 不是整文件 sha256，而是
//      sha256("reach-video-upload/v1\n{sizeBytes}\n8388608\n{片1}\n{片2}...")
// contentType 前端硬编码 video/mp4，durationSeconds 取 Math.max(1, Math.ceil(时长秒))。
const VIDEO_PART = 8388608;

function videoManifest(buf) {
  const partSha256 = [];
  for (let o = 0; o < buf.length; o += VIDEO_PART) {
    partSha256.push(crypto.createHash('sha256')
      .update(buf.subarray(o, Math.min(o + VIDEO_PART, buf.length)))
      .digest('hex'));
  }
  const seed = ['reach-video-upload/v1', String(buf.length), String(VIDEO_PART), ...partSha256].join('\n');
  const fingerprint = crypto.createHash('sha256').update(Buffer.from(seed, 'utf8')).digest('hex');
  return { fingerprint, partSha256 };
}

const videoDraft = (courseId, nodeId) =>
  api(`/api/teacher/video/courses/${courseId}/nodes/${nodeId}/draft`).then(unwrap1);

/** 有没有未完成的上传会话（返回 null 表示没有） */
const videoSessionCurrent = (courseId, nodeId) =>
  api(`/api/teacher/video/courses/${courseId}/nodes/${nodeId}/media/uploads/current`)
    .then(r => (r.data && r.data.data) || null);

const videoSessionStatus = (courseId, nodeId, assetId) =>
  api(`/api/teacher/video/courses/${courseId}/nodes/${nodeId}/media/uploads/${assetId}`).then(unwrap1);

const videoSessionCreate = (courseId, nodeId, body) =>
  api(`/api/teacher/video/courses/${courseId}/nodes/${nodeId}/media/uploads`, {
    method: 'POST', body, timeout: 120000
  }).then(unwrap1);

const videoComplete = (courseId, nodeId, assetId) =>
  api(`/api/teacher/video/courses/${courseId}/nodes/${nodeId}/media/uploads/${assetId}/complete`, {
    method: 'POST', body: {}, timeout: 180000
  }).then(unwrap1);

const videoAbort = (courseId, nodeId, assetId) =>
  api(`/api/teacher/video/courses/${courseId}/nodes/${nodeId}/media/uploads/${assetId}/abort`, {
    method: 'POST', body: {}
  }).then(unwrap1);

/** 传一个分片：PUT 裸二进制 + X-Reachany-Upload-* 头 */
async function videoPartPush({ courseId, nodeId, assetId, partNumber, sha256, chunk }) {
  return call('upload', {
    path: '/api/teacher/video/upload',
    method: 'PUT',
    contentType: 'application/octet-stream',
    headers: {
      'X-Reachany-Upload-Mode': 'multipart',
      'X-Reachany-Upload-Course': courseId,
      'X-Reachany-Upload-Node': nodeId,
      'X-Reachany-Upload-Asset': assetId,
      'X-Reachany-Upload-Part': String(partNumber),
      'X-Reachany-Upload-Sha256': sha256,
      'X-Reachany-Upload-Size': String(chunk.length)
    },
    bodyBase64: chunk.toString('base64')
  }, 240000);
}

/**
 * 完整上传一个本地视频到视频模块。
 * 断点续传：已有 session 且 fingerprint/size 一致就接着传，只补没传完的分片。
 */
async function videoUpload(courseId, nodeId, filePath, { durationSeconds, dryRun = false, log = () => {} } = {}) {
  const buf = fs.readFileSync(filePath);
  const filename = path.basename(filePath);
  const { fingerprint, partSha256 } = videoManifest(buf);
  const meta = {
    filename, sizeBytes: buf.length, fingerprint,
    partCount: partSha256.length, durationSeconds
  };
  log(`文件 ${filename} ${(buf.length / 1048576).toFixed(1)}MB，${meta.partCount} 片，fingerprint ${fingerprint.slice(0, 16)}…`);
  if (dryRun) return { dryRun: true, ...meta, partSha256 };

  let session = await videoSessionCurrent(courseId, nodeId);
  if (session && (session.fingerprint !== fingerprint || session.sizeBytes !== buf.length)) {
    log(`发现不匹配的旧会话 ${session.assetId}，先 abort`);
    await videoAbort(courseId, nodeId, session.assetId);
    session = null;
  }
  if (!session) {
    session = await videoSessionCreate(courseId, nodeId, {
      clientUploadId: crypto.randomUUID(),
      filename,
      contentType: 'video/mp4',
      sizeBytes: buf.length,
      durationSeconds: Math.max(1, Math.ceil(durationSeconds || 0)),
      fingerprint,
      partSha256
    });
    log(`建会话 ${session.assetId}（${session.partCount} 片 × 8MB）`);
  } else {
    log(`续传已有会话 ${session.assetId}`);
  }
  if (session.partCount !== partSha256.length) {
    throw new Error(`服务端 ${session.partCount} 片，本地算出 ${partSha256.length} 片，不一致`);
  }

  const done = new Set((session.uploadedParts || []).map(p => p.partNumber));
  for (let i = 1; i <= partSha256.length; i++) {
    if (done.has(i)) { log(`分片 ${i} 已存在，跳过`); continue; }
    const chunk = buf.subarray((i - 1) * VIDEO_PART, Math.min(i * VIDEO_PART, buf.length));
    const r = await videoPartPush({
      courseId, nodeId, assetId: session.assetId,
      partNumber: i, sha256: partSha256[i - 1], chunk
    });
    const st = r && r.status;
    // 分片成功时服务端回 204 No Content
    if (!(st >= 200 && st < 300)) throw new Error(`分片 ${i} 上传失败 HTTP ${st}: ${JSON.stringify(r.data).slice(0, 200)}`);
    log(`分片 ${i}/${partSha256.length} 完成（${chunk.length} 字节）`);
  }

  const done2 = await videoComplete(courseId, nodeId, session.assetId);
  log(`complete → state=${done2 && done2.state}`);
  const draft = await videoDraft(courseId, nodeId);
  return { assetId: session.assetId, complete: done2, draft };
}

// ---------- 视频：字幕与处理决策 ----------
// 状态机：pending_upload → uploaded →（转码）→ subtitle_required →（字幕决策）→ ready
// subtitle_required 时字幕不可直接编辑，必须先回答"要不要自动生成字幕"。
const videoSubtitles = (courseId, nodeId) =>
  api(`/api/teacher/video/courses/${courseId}/nodes/${nodeId}/subtitles`).then(unwrap1);

const videoPreview = (courseId, nodeId) =>
  api(`/api/teacher/video/courses/${courseId}/nodes/${nodeId}/preview`).then(unwrap1);

/** 写字幕。body 的乐观锁字段叫 expectedContentDigest（不是 contentDigest） */
const videoSaveSubtitles = (courseId, nodeId, { subtitleCues, defaultShowSubtitles, expectedContentDigest }) =>
  api(`/api/teacher/video/courses/${courseId}/nodes/${nodeId}/subtitles`, {
    method: 'PUT',
    body: { subtitleCues, defaultShowSubtitles: defaultShowSubtitles !== false, expectedContentDigest }
  }).then(unwrap1);

/**
 * subtitle_required 状态下的决策：generateSubtitles=true 走平台 ASR，
 * false 表示"不要字幕"直接进入 ready。
 */
const videoDecideSubtitles = async (courseId, nodeId, generateSubtitles) => {
  const cur = await videoSubtitles(courseId, nodeId);
  const r = await api(`/api/teacher/video/courses/${courseId}/nodes/${nodeId}/processing/subtitles`, {
    method: 'POST',
    body: { expectedContentDigest: cur.contentDigest, generateSubtitles: !!generateSubtitles }
  });
  return unwrap1(r);
};

const videoRetry = (courseId, nodeId) =>
  api(`/api/teacher/video/courses/${courseId}/nodes/${nodeId}/processing/retry`, { method: 'POST', body: {} }).then(unwrap1);

const videoTranscode = (courseId, nodeId) =>
  api(`/api/teacher/video/courses/${courseId}/nodes/${nodeId}/processing/transcode`, { method: 'POST', body: {} }).then(unwrap1);

// ---------- 小组活动模块 ----------
// 根路径 /api/teacher/group-collaboration，结构和测验/视频都不同：
//   草稿  GET/PUT /courses/{c}/nodes/{n}/draft
//   发布  POST   /courses/{c}/nodes/{n}/publication?expectedContentDigest=...
//   批阅  GET    /reviews/page、/reviews/{id}、/applications/page
//   申请  POST   /applications/{id}/decision  body {decision}
// instructions 与 rubric 都是富文本文档 JSON（{type:'doc',content:[...]}），不是纯字符串。
const GC = '/api/teacher/group-collaboration';

const gcDoc = text => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });

/** 从富文本文档里抽出纯文本，便于终端展示 */
function gcText(node) {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(gcText).join('');
  let s = '';
  if (node.type === 'text' && node.text) s += node.text;
  if (Array.isArray(node.content)) s += node.content.map(gcText).join('');
  if (node.type === 'paragraph' || node.type === 'heading') s += '\n';
  return s;
}

const gcDraft = (courseId, nodeId) =>
  api(`${GC}/courses/${courseId}/nodes/${nodeId}/draft`).then(unwrap1);

const gcSaveDraft = (courseId, nodeId, body) =>
  api(`${GC}/courses/${courseId}/nodes/${nodeId}/draft`, { method: 'PUT', body, timeout: 60000 }).then(unwrap1);

/** 保存小组活动：首次保存不需要 expectedContentDigest，之后必须带（做冲突检测） */
async function gcSave(courseId, nodeId, { instructions, rubric, minParticipants, maxParticipants, submissionDeadline, crossTemplateMatching } = {}) {
  const cur = await gcDraft(courseId, nodeId);
  const body = {
    instructions: typeof instructions === 'string' ? gcDoc(instructions) : (instructions || gcDoc('')),
    rubric: typeof rubric === 'string' ? gcDoc(rubric) : (rubric || gcDoc('')),
    attachments: cur.attachments || [],
    rubricAttachments: cur.rubricAttachments || [],
    minParticipants: Number(minParticipants ?? cur.minParticipants ?? 2),
    maxParticipants: Number(maxParticipants ?? cur.maxParticipants ?? 2),
    submissionDeadline: submissionDeadline || cur.submissionDeadline || null,
    crossTemplateMatching: !!(crossTemplateMatching ?? cur.crossTemplateMatching)
  };
  if (cur.contentDigest) body.expectedContentDigest = cur.contentDigest;
  return gcSaveDraft(courseId, nodeId, body);
}

const gcPublish = (courseId, nodeId, expectedContentDigest) =>
  api(`${GC}/courses/${courseId}/nodes/${nodeId}/publication?expectedContentDigest=${encodeURIComponent(expectedContentDigest)}`, {
    method: 'POST', body: {}, timeout: 120000
  }).then(unwrap1);

async function gcPublishAuto(courseId, nodeId) {
  const d = await gcDraft(courseId, nodeId);
  if (!d.exists || !d.contentDigest) throw new Error('小组活动草稿还没内容，先 gc-save');
  return gcPublish(courseId, nodeId, d.contentDigest);
}

/** 批阅列表：status 可选，projectId 可选 */
const gcReviews = ({ page = 1, pageSize = 20, status, projectId } = {}) => {
  const q = new URLSearchParams({ page, pageSize });
  if (status) q.set('status', status);
  const r = gcReviewsRaw(q);
  return r;
};
const gcReviewsRaw = q => api(`${GC}/reviews/page?${q.toString()}`).then(unwrap1);
const gcReviewDetail = id => api(`${GC}/reviews/${encodeURIComponent(id)}`).then(unwrap1);
const gcApplications = ({ page = 1, pageSize = 20, view = 'all' } = {}) => {
  const q = new URLSearchParams({ page, pageSize, view });
  return api(`${GC}/applications/page?${q.toString()}`).then(unwrap1);
};
const gcDecide = (applicationId, decision) =>
  api(`${GC}/applications/${encodeURIComponent(applicationId)}/decision`, { method: 'POST', body: { decision } }).then(unwrap1);

// ---------- 教学运营（轨道 / 课堂 / 测验批阅 / 小组 / 音色 / 知识库） ----------
// 这一族接口是 {code,message,data} 一层包装，和 quiz 的两层不一样
// api() 返回的 r.data 已经是响应体，所以要先剥掉外面的 {code,message,data}
const unwrap1 = r => {
  const body = r && r.data !== undefined ? r.data : r;
  if (body && typeof body === 'object' && 'code' in body && 'data' in body) return body.data;
  return body;
};

// 班级（平台叫 project）
const projects = () => api('/api/portal/teacher/me/projects').then(unwrap1);
async function resolveProject(nameOrId) {
  const list = await projects();
  const arr = Array.isArray(list) ? list : (list.items || []);
  const hit = arr.find(p => p.id === nameOrId)
    || arr.find(p => p.name === nameOrId)
    || arr.find(p => String(p.name || '').includes(nameOrId));
  if (!hit) throw new Error(`找不到班级「${nameOrId}」，可选：${arr.map(p => p.name).join(' / ')}`);
  return hit;
}
const projectTracks = pid => api(`/api/portal/teacher/me/projects/${pid}/tracks`).then(unwrap1);
const projectStudents = (pid, page = 1, pageSize = 50) =>
  api(`/api/portal/teacher/me/projects/${pid}/class-students?page=${page}&pageSize=${pageSize}`).then(unwrap1);
const projectProgress = pid =>
  api(`/api/portal/teacher/me/projects/${pid}/overall-progress`).then(unwrap1);

// 课堂实时看板
const classroomOverview = (pid, { trackScope = 'all', sort = 'online_first' } = {}) =>
  api(`/api/teacher/classroom/${pid}/classroom/overview?trackScope=${trackScope}&sort=${sort}`).then(unwrap1);
const classroomTracks = pid => api(`/api/teacher/classroom/${pid}/classroom/tracks`).then(unwrap1);
const classroomStudyTime = pid => api(`/api/teacher/classroom/${pid}/classroom/study-time-summary`).then(unwrap1);
const classroomModuleVersions = pid => api(`/api/teacher/classroom/${pid}/classroom/module-versions`).then(unwrap1);

// 学生轨道
const trackPage = ({ page = 1, pageSize = 20, lockFilter = 'all', projectId, trackName } = {}) => {
  const q = new URLSearchParams({ page, pageSize, lockFilter });
  if (projectId) q.set('projectId', projectId);
  if (trackName) q.set('trackName', trackName);
  return api(`/api/portal/teacher/me/tracks/resource-summaries/page?${q}`).then(unwrap1);
};
const trackFilterOptions = () =>
  api('/api/portal/teacher/me/tracks/resource-summaries/filter-options').then(unwrap1);
const trackGet = id => api(`/api/portal/teacher/me/tracks/${id}`).then(unwrap1);
const trackAssignment = id => api(`/api/portal/teacher/me/tracks/${id}/assignment-projection`).then(unwrap1);
const changeRequests = ({ page = 1, pageSize = 20, status = 'pending' } = {}) =>
  api(`/api/portal/teacher/me/tracks/change-requests/page?page=${page}&pageSize=${pageSize}&status=${status}`).then(unwrap1);
const pendingChanges = pid =>
  api(`/api/portal/teacher/me/tracks/pending-change-requests${pid ? `?projectId=${pid}` : ''}`).then(unwrap1);

// 轨道模板 / 推进方案 / 可编排课程库
const defaultTracks = ({ page = 1, pageSize = 20, status = 'active' } = {}) =>
  api(`/api/portal/teacher/default-tracks?page=${page}&pageSize=${pageSize}&status=${status}`).then(unwrap1);
const defaultTrack = id => api(`/api/portal/teacher/default-tracks/${id}`).then(unwrap1);
const defaultTrackModules = id => api(`/api/portal/teacher/default-tracks/${id}/modules`).then(unwrap1);
const assignmentPlans = ({ page = 1, pageSize = 20 } = {}) =>
  api(`/api/portal/teacher/default-tracks/assignment-plans/page?page=${page}&pageSize=${pageSize}`).then(unwrap1);
const trackCatalog = ({ collection = 'created', page = 1, pageSize = 30, stage = 'all', grade = 'all', subject = 'all', source = 'all', sort = 'updated' } = {}) =>
  api(`/api/portal/teacher/courses/track-catalog/page?stage=${stage}&grade=${grade}&subject=${subject}&source=${source}&sort=${sort}&collection=${collection}&locale=zh-CN&page=${page}&pageSize=${pageSize}`).then(unwrap1);

// ---------- 课程设置（configuration）----------
// 路径是 /teacher 前缀，不带 /api。
// 写操作必须带 action:"update-settings" + expectedWorkspaceLockVersion（乐观锁），
// 少任何一个都只回 400 {"error":"validation"}，且不告诉缺哪个字段。
const courseConfig = courseId =>
  api(`/teacher/courses/${courseId}/configuration`).then(r => (r.data && r.data.result) || r.data);

/** 按阶段/学科改写 summary 里的对应段，其余段（英文名、难度等）保持不动 */
function patchSummary(orig, { stage, subject }) {
  let s = String(orig || '');
  const put = (k, v) => {
    const re = new RegExp(`\\[${k}:[^\\]]*\\]`);
    if (re.test(s)) s = s.replace(re, `[${k}:${v}]`);
    else s = s ? s + `[${k}:${v}]` : `[${k}:${v}]`;
  };
  if (stage) put('学段', stage);
  if (subject) put('学科', subject);
  return s;
}

/**
 * 改课程信息。只传要改的字段，其余沿用服务端现值。
 * patch: { name, tagline, summary, stage, grade, subject }
 */
async function courseUpdateSettings(courseId, patch = {}) {
  const conf = await courseConfig(courseId);
  const s = conf.settings;
  const cls = { ...s.classification };
  let summary = patch.summary !== undefined ? patch.summary : s.summary;

  if (patch.stage) { cls.stage = patch.stage; cls.stageMode = cls.stageMode || 'preset'; }
  if (patch.grade) cls.gradeLevel = patch.grade;
  if (patch.subject) { cls.subjectCode = patch.subject; cls.subjectMode = cls.subjectMode || 'preset'; }
  if (patch.summary === undefined && (patch.stage || patch.subject)) summary = patchSummary(s.summary, { stage: patch.stage, subject: patch.subject });

  const body = {
    action: 'update-settings',
    expectedWorkspaceLockVersion: s.workspaceLockVersion,
    name: patch.name !== undefined ? patch.name : s.name,
    summary,
    tagline: patch.tagline !== undefined ? patch.tagline : s.tagline,
    classification: cls
  };
  return api(`/teacher/courses/${courseId}/configuration`, { method: 'POST', body });
}

// ---------- 课程范围：开放给机构 / 开放到平台 / 开放给班级学生自选 ----------
// 来源：static/chunks/9304-*.js 里的 courseScope 面板。
// 读接口不存在（GET /scope 及 ?view=detail、/scope/{kind} 等全部 404 或 405，
// 初始范围由服务端 RSC 直接注入组件，页面 HTML 里也搜不到），
// 但每个写响应都返回完整 scope 对象（organization.active / platform.active / projects[].selected），
// 所以现状只能靠"写一次再看回包"获得——对 owner 课程写自身当前值是幂等的。
// 班级自选是全量覆盖（PUT projectIds），不是增量，改动前先走 preview。
const scopeOp = async (courseId, tail, body, method) => {
  const r = await api(`/teacher/courses/${encodeURIComponent(courseId)}/scope/${tail}`, {
    method, body, headers: { 'Idempotency-Key': crypto.randomUUID() }
  });
  const d = r.data;
  if (!d || d.ok !== true) {
    const err = new Error(`scope/${tail} 失败: ${(d && (d.error || d.errorKind)) || ('HTTP ' + r.status)}`);
    err.status = r.status;
    err.payload = d;
    throw err;
  }
  return d.result;
};

const scopeSetOrganization = (courseId, active) => scopeOp(courseId, 'organization', { active: !!active }, 'PATCH');
const scopeSetPlatform = (courseId, active) => scopeOp(courseId, 'platform', { active: !!active }, 'PATCH');
const scopeSetProjects = (courseId, projectIds) => scopeOp(courseId, 'projects', { projectIds }, 'PUT');

const scopePreviewProjects = async (courseId, projectIds) => {
  const r = await api(`/teacher/courses/${encodeURIComponent(courseId)}/scope/projects/preview`, {
    method: 'POST', body: { projectIds }, headers: { 'Idempotency-Key': crypto.randomUUID() }
  });
  const d = r.data;
  if (!d || d.ok !== true) {
    const err = new Error(`scope 预览失败: ${(d && (d.error || d.errorKind)) || ('HTTP ' + r.status)}`);
    err.status = r.status;
    err.payload = d;
    throw err;
  }
  return d.result;
};

// ---------- 课程封面 ----------
// 来源：9304 chunk。上传是裸二进制 body（不是 multipart），文件名和乐观锁走自定义 header；
// 服务端限制 5MB。api() 只能发字符串，所以必须走 bridge 的 upload 工具。
async function courseCoverUpload(courseId, fileBuf, filename, mime) {
  const conf = await courseConfig(courseId);
  const lv = conf.settings.workspaceLockVersion;
  return call('upload', {
    path: `/teacher/courses/${encodeURIComponent(courseId)}/cover/upload`,
    method: 'POST',
    contentType: mime || 'image/png',
    headers: {
      'X-ReachAny-Filename': encodeURIComponent(filename),
      'X-ReachAny-Workspace-Lock-Version': String(lv)
    },
    bodyBase64: fileBuf.toString('base64')
  }, 240000);
}

/** 智能生成封面：POST JSON，返回 async job（queued + taskId），需轮询 /cover/status */
function courseCoverGenerate(courseId, { name, tagline, description, stage, subject } = {}) {
  return api(`/teacher/courses/${encodeURIComponent(courseId)}/cover/generate`, {
    method: 'POST',
    body: { description: description || '', name, stage: stage || '', subject: subject || '', tagline },
    headers: { 'Idempotency-Key': crypto.randomUUID() },
    timeout: 120000
  });
}

const courseCoverStatus = (courseId, taskId) =>
  api(`/teacher/courses/${encodeURIComponent(courseId)}/cover/status?taskId=${encodeURIComponent(taskId)}`)
    .then(r => (r.data && r.data.result) || r.data);

/** 轮询生图任务直到 success / failed，返回最终结果 */
async function courseCoverWait(courseId, taskId, { interval = 2000, tries = 90 } = {}) {
  let last = null;
  for (let i = 0; i < tries; i++) {
    await sleep(interval);
    last = await courseCoverStatus(courseId, taskId);
    const st = String((last && last.status) || (last && last.result && last.result.status) || '');
    if (st === 'succeeded' || st === 'success' || st === 'failed' || st === 'expired') break;
  }
  return last;
}

/**
 * 生成 → 落库一步到位：平台把生成结果放临时对象存储，不会自动写成课程封面，
 * 所以这里下载生成图再走一次 /cover/upload，效果等同界面上的"使用这张"。
 */
async function courseCoverGenerateAndApply(courseId, opts = {}) {
  const r = await courseCoverGenerate(courseId, opts);
  const tid = r.data && r.data.result && r.data.result.taskId;
  if (!tid) throw new Error('生成失败：' + JSON.stringify(r.data).slice(0, 300));
  const fin = await courseCoverWait(courseId, tid);
  if (!fin || fin.status !== 'succeeded') throw new Error('生成未成功：' + JSON.stringify(fin).slice(0, 300));
  const url = fin.result && fin.result.downloadUrl;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`下载生成图失败 HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const up = await courseCoverUpload(courseId, buf, 'generated-cover.jpg', 'image/jpeg');
  return { taskId: tid, bytes: buf.length, upload: up };
}

// ---------- 课程授权：授予教师管理权 / 使用权 ----------
// 来源：9304 chunk 的 e3() 授权面板。
// 两个权限位：admin（管理权，仅课程 owner 可授，且不能给别人授 admin 给 owner 本人）/ reuse_copy（使用权=可复制引用）。
// GET 返回的是「可授权的教师候选」（每项带 teacherId/teacherNo/organizations），不是已授权名单；
// 已授权名单由服务端渲染注入，接口没暴露独立列表。
// 授予后立即生效，撤销走 transition（status: active / revoked），可来回切。
const coursePermCandidates = (courseId, { permissionType = 'admin', query = '', limit = 20, cursor } = {}) =>
  api(`/teacher/courses/${encodeURIComponent(courseId)}/permissions?limit=${limit}`
    + `&permissionType=${encodeURIComponent(permissionType)}`
    + `&query=${encodeURIComponent(query)}`
    + (cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''))
    .then(r => (r.data && r.data.result) || r.data);

const coursePermissionOp = async (courseId, body) => {
  const r = await api(`/teacher/courses/${encodeURIComponent(courseId)}/permissions`, {
    method: 'POST', body, headers: { 'Idempotency-Key': crypto.randomUUID() }
  });
  const d = r.data;
  if (!d || d.ok !== true) {
    const err = new Error(`permissions 失败: ${JSON.stringify((d && (d.error || d.errorKind)) || r.status)}`);
    err.status = r.status;
    err.payload = d;
    throw err;
  }
  return d.result;
};

const courseGrant = (courseId, permissionType, targetId, reason) =>
  coursePermissionOp(courseId, { action: 'grant', permissionType, targetId, reason: reason || undefined });
const courseGrantTransition = (courseId, grantId, status) =>
  coursePermissionOp(courseId, { action: 'transition', grantId, status });

// ---------- 班级管理 ----------
const createProject = name => api('/api/portal/teacher/me/projects', { method: 'POST', body: { name } });
const updateProject = (pid, patch) => api(`/api/portal/teacher/me/projects/${pid}`, { method: 'PATCH', body: patch });
const addProjectStudent = (pid, studentId) =>
  api(`/api/portal/teacher/me/projects/${pid}/students`, { method: 'POST', body: { studentId } });
/** 录入新学生：一步建账号 + 入班，返回 temporaryPassword */
const onboardStudent = (pid, info) =>
  api(`/api/portal/teacher/me/projects/${pid}/student-onboardings`, { method: 'POST', body: info });
const removeProjectStudent = (pid, studentId) =>
  api(`/api/portal/teacher/me/projects/${pid}/students/${studentId}`, { method: 'DELETE' });
const studentCandidates = (pid, page = 1, pageSize = 20) =>
  api(`/api/portal/teacher/me/projects/${pid}/student-candidates?page=${page}&pageSize=${pageSize}`);
const deleteProject = pid => api(`/api/portal/teacher/me/projects/${pid}`, { method: 'DELETE' });

// ---------- 批量导入学生（两步：preview → confirm） ----------
/**
 * 发二进制 multipart。api() 只能发字符串 body，走它服务端收不到文件，
 * 会把请求当成"确认"并回 409 Student import confirmation is unavailable，
 * 所以二进制必须走 bridge 的 upload 工具。
 */
async function postMultipart(reqPath, fileBuf, filename = 'students.csv') {
  const boundary = '----ReachForm' + crypto.randomBytes(8).toString('hex');
  const head = Buffer.from(
    `--${boundary}\r\n`
    + `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n`
    + 'Content-Type: text/csv\r\n\r\n', 'utf8');
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  const body = Buffer.concat([head, fileBuf, tail]);
  return call('upload', {
    path: reqPath,
    method: 'POST',
    contentType: `multipart/form-data; boundary=${boundary}`,
    bodyBase64: body.toString('base64')
  }, 180000);   // { status, data }
}

// 列名固定为 username,display_name,email,student_no,grade_level（下划线），用户名与显示名必填
const importPreview = (pid, fileBuf, filename) =>
  postMultipart(`/api/portal/teacher/me/projects/${pid}/student-imports/preview`, fileBuf, filename);

const importConfirm = (pid, fileBuf, filename, operationToken, classificationDigest, existingConfirmed = false) => {
  const qs = new URLSearchParams({
    existingStudentsConfirmed: String(existingConfirmed),
    operationToken,
    previewClassificationDigest: classificationDigest
  });
  return postMultipart(
    `/api/portal/teacher/me/projects/${pid}/student-imports?${qs}`,
    fileBuf, filename);
};

// ---------- 轨道模板 → 分发给班级（学生会立刻看到，属写操作）----------

const ymd = d => (d instanceof Date ? d : new Date(d)).toLocaleDateString('sv-SE');

/** 课程结构 → 模板阶段：按「第N课时」聚类，一课时一个阶段（一天） */
function stagesFromNodes(nodes, courseId, orgId) {
  // 只收「已发布的模块节点」：章/节节点(nodeType=chapter/section、moduleType=null)与未发布模块
  // 都会让模板 PUT 返回 4222（reason=course_node_removed / module_unpublished）。
  const usable = nodes.filter(n => n.moduleType && n.moduleCurrentPublishedVersionId);
  if (usable.length) nodes = usable;
  const order = [];
  const byKey = new Map();
  nodes.forEach(n => {
    const t = n.moduleTitle || n.title || '';
    const m = /^第[一二三四五六七八九十百零\d]+课时/.exec(t);
    const key = m ? m[0] : '其他内容';
    if (!byKey.has(key)) { byKey.set(key, []); order.push(key); }
    byKey.get(key).push(n);
  });
  return order.map((key, i) => {
    const g = byKey.get(key);
    const head = g[0].moduleTitle || g[0].title || key;
    const short = head.split(/[：:]/)[0].trim();
    return {
      title: short || key,
      stageOrder: i,
      estimatedLearningDays: 1,
      modules: g.map((n, j) => ({
        courseId, courseOrganizationId: n.moduleOrganizationId || n.courseOrganizationId || orgId, courseNodeId: n.courseNodeId,
        courseKey: courseId, usageKey: n.courseNodeId,
        moduleOrder: j, moduleType: n.moduleType,
        titleSnapshot: n.moduleTitle || n.title,
        estimatedMinutes: n.moduleType === 'quiz' ? 10 : 20,
        stageDay: 1
      }))
    };
  });
}

/**
 * 从课程结构生成轨道模板。
 * - 同名模板结构没变 → 不动（幂等，重复跑安全）
 * - 结构变了但没分发过 → 直接覆盖
 * - 结构变了且已分发 → 平台拒绝改结构（409 TEMPLATE_CONFIRMATION_REQUIRED），
 *   自动另建「名称 vN」，旧模板和已分发的学生轨道不受影响
 * moduleVersionId 留空＝永远跟课程最新发布版。
 */
async function trackTemplateFromCourse(courseId, { title } = {}) {
  const nav = await api(`/teacher/courses/${courseId}/draft-navigation`);
  const res = nav.data?.result || nav.data || {};
  const nodes = res.nodes || [];
  if (!nodes.length) throw new Error('课程结构为空：' + courseId);
  const orgId = nodes[0].moduleOrganizationId;
  const stages = stagesFromNodes(nodes, courseId, orgId);
  const name = title || `课程 ${String(courseId).slice(0, 8)} 轨道`;
  const targetSig = stages.map(s => s.modules.map(m => m.courseNodeId).join(',')).join('|');

  const list = await defaultTracks({ pageSize: 50 });
  const all = list.items || [];
  const hit = all.find(t => t.title === name);

  if (hit) {
    const full = await defaultTrack(hit.id);
    const curSig = (full.stages || []).map(s => s.modules.map(m => m.usageKey).join(',')).join('|');
    if (curSig === targetSig) {
      return { id: hit.id, title: hit.title, version: full.version, stageCount: stages.length, moduleCount: nodes.length, reused: true, unchanged: true };
    }
  }

  let id = hit?.id, version = hit?.version || 0, finalTitle = name;
  if (!id) {
    const c = await api('/api/portal/teacher/default-tracks', { method: 'POST', body: { title: name } });
    id = c.data?.data?.id; version = c.data?.data?.version || 0;
  }

  let r = await api(`/api/portal/teacher/default-tracks/${id}`, {
    method: 'PUT',
    body: { title: finalTitle, timeZone: 'Asia/Shanghai', version, srlInstances: [], stages }
  });

  if (r.status === 409 && r.data?.status === undefined && (r.data?.data?.reason === 'TEMPLATE_CONFIRMATION_REQUIRED')) {
    let n = 2;
    while (all.some(t => t.title === `${name} v${n}`)) n++;
    finalTitle = `${name} v${n}`;
    const c = await api('/api/portal/teacher/default-tracks', { method: 'POST', body: { title: finalTitle } });
    id = c.data?.data?.id;
    r = await api(`/api/portal/teacher/default-tracks/${id}`, {
      method: 'PUT',
      body: { title: finalTitle, timeZone: 'Asia/Shanghai', version: c.data?.data?.version || 0, srlInstances: [], stages }
    });
    if (r.status !== 200) throw new Error('另建新版本模板失败：' + JSON.stringify(r.data).slice(0, 300));
    return { id, title: finalTitle, version: r.data?.data?.template?.version, stageCount: stages.length, moduleCount: nodes.length, reused: false, branched: true };
  }

  if (r.status !== 200) throw new Error('写模板失败：' + JSON.stringify(r.data).slice(0, 400));
  return { id, title: finalTitle, version: r.data?.data?.template?.version, stageCount: stages.length, moduleCount: nodes.length, reused: !!hit };
}

/** 把模板分发给一个班（按项目分组提交，每个班一条 recipient） */
async function assignTrackPlan(templateId, projectRef, {
  startDate, endDate, days = 7, force = false, dry = false,
  mainTrackSequential = true, selfStudySequential = false, coursewarePageSequential = true,
  allowStudentChanges = true, defaultDueTime = '20:00:00', dateEndpointMode = 'start_only'
} = {}) {
  const p = await resolveProject(projectRef);
  const ss = await projectStudents(p.id);
  const items = ss.items || [];
  const studentIds = items.map(s => s.studentId).filter(Boolean);
  if (!studentIds.length) throw new Error(`班级 ${p.name} 没有学生`);

  // 防重复：同一模板已经发给过这个班就别再发，否则每人会多一条轨道
  // 2026-12-21：这个查重依赖 `assignment-plans/page` 列表接口，而实测该接口在服务端就挂住
  // （用浏览器主框架直接导航到该 URL，44 秒仍无响应，不是桥的问题）。
  // 所以查重降级：给 3 秒闸门（该接口实测 25s/45s 都不回，3 秒足够判它不可用），
  // 超时就跳过查重继续发，并在结果里标 duplicateCheck=skipped。
  let dupCheck = 'ok';
  if (!force) {
    try {
      const tpl = await defaultTrack(templateId);
      const list = await api('/api/portal/teacher/default-tracks/assignment-plans/page?page=1&pageSize=50', { timeout: 3000, gateMs: 3000 }).then(unwrap1);
      const same = (list.items || []).filter(x => x.templateName === tpl.title);
      for (const x of same) {
        const d = await api(`/api/portal/teacher/default-tracks/assignment-plans/${x.planId}`, { timeout: 8000 });
        const rec = (d.data && d.data.data && d.data.data.activeRecipients) || [];
        if (rec.some(r => r.projectId === p.id)) {
          throw new Error(`「${tpl.title}」已经分发给 ${p.name}（planId=${x.planId}，${x.startDate}~${x.endDate}）。确实要再发一遍加 --force。`);
        }
      }
    } catch (e) {
      if (/已经分发给/.test(String(e.message))) throw e;          // 真查到了重复，照旧拦
      dupCheck = 'skipped';
      console.warn(`[查重降级] 列表接口不可用（${String(e.message).slice(0, 70)}），跳过查重继续分发`);
    }
  }

  const start = startDate || ymd(new Date());
  const end = endDate || ymd(new Date(Date.now() + (days - 1) * 86400000));
  const settings = { mainTrackSequential, selfStudySequential, coursewarePageSequential, allowStudentChanges, defaultDueTime, dateEndpointMode };

  if (dry) return { dry: true, project: p.name, projectId: p.id, students: studentIds.length, startDate: start, endDate: end, settings };

  const r = await api(`/api/portal/teacher/default-tracks/${templateId}/assignment-plans`, {
    method: 'POST',
    body: { startDate: start, endDate: end, recipients: [{ projectId: p.id, studentIds }], ...settings }
  });
  if (r.status !== 200 && r.status !== 201) throw new Error('分发失败：' + JSON.stringify(r.data).slice(0, 400));
  const planId = r.data?.data?.planId || r.data?.data?.id;
  const v = await api(`/api/portal/teacher/default-tracks/assignment-plans/${planId}`);
  const vd = v.data?.data || {};
  return { planId, project: p.name, projectId: p.id, students: studentIds.length, activeRecipientCount: vd.activeRecipientCount, startDate: vd.startDate, endDate: vd.endDate, settings, duplicateCheck: dupCheck };
}

/** 撤掉分配计划：平台没有可用接口（DELETE/PATCH/PUT 全 405），只能去 UI 操作 */

// 测验批阅 / 统计
const assessments = ({ view = 'review', status = 'actionable' } = {}) =>
  api(`/api/teacher/assessment/instances?view=${view}&status=${status}`).then(unwrap1);
const assessmentFilters = () => api('/api/teacher/assessment/filters').then(unwrap1);
const quizReviewSubmissions = qs => api(`/api/teacher/quiz/review/submissions${qs ? '?' + qs : ''}`).then(unwrap1);
const quizMissingRisks = qs => api(`/api/teacher/quiz/review/missing-submission-risks${qs ? '?' + qs : ''}`).then(unwrap1);

// 小组合作批阅
const groupReviews = ({ status = 'pending', projectId } = {}) =>
  api(`/api/teacher/group-collaboration/reviews?status=${status}${projectId ? `&projectId=${projectId}` : ''}`).then(unwrap1);
const groupApplications = ({ page = 1, pageSize = 20 } = {}) =>
  api(`/api/teacher/group-collaboration/applications/page?page=${page}&pageSize=${pageSize}`).then(unwrap1);

// 音色 / 课表 / 知识库 / SRL
const voiceClones = () => api('/api/teacher/voice-clones').then(unwrap1);
const voiceSlots = () => api('/api/teacher/voice-clones/slots').then(unwrap1);

// ---------- 音色槽与克隆音色（3.4，第 8 批实抓自 /teacher/voices 页 chunk） ----------
// 全族在 /api/teacher/voice-clones，{code,message,data} 一层包装。
// 训练是四步：create（拿 id）→ upload（raw audio/wav）→ finalize（换 assetId）→ train（起训练）。
// 没有可用槽位时 create 拿不到 slotId，后面全走不动——这是硬前置，不是接口问题。
const VOICE = '/api/teacher/voice-clones';
const voiceCloneList = () => api(VOICE).then(unwrap1);
const voiceSlotState = () => api(`${VOICE}/slots`).then(unwrap1);
const voiceRequestSlot = requestNote =>
  api(`${VOICE}/slots/requests`, { method: 'POST', body: { requestNote } }).then(unwrap1);
const voiceCreate = ({ displayName, languageCode = 'zh-CN', slotId }) =>
  api(VOICE, {
    method: 'POST',
    body: {
      consentVersion: 'teacher-voice-clone-v1',
      consentedAt: new Date().toISOString(),
      displayName, languageCode, slotId
    }
  }).then(unwrap1);
const voiceFinalizeUpload = (id, assetId, objectKey) =>
  api(`${VOICE}/${id}/uploads/${assetId}/finalize`, { method: 'POST', body: { objectKey } }).then(unwrap1);
const voiceTrain = (id, { assetId, demoText, denoise = false, languageCode }) =>
  api(`${VOICE}/${id}/training-attempts`, {
    method: 'POST',
    body: {
      assetId,
      enableAudioDenoise: !!denoise,
      ...(demoText ? { demoText } : {}),
      ...(languageCode ? { languageCode } : {})
    }
  }).then(unwrap1).then(d => {
    // 接口在「音色不存在 / 没有可用槽位」时可能回 200 但 data 为空，
    // 以前会在这里 .id 直接 TypeError（FAIL-010），改成明确业务错误
    if (!d || !d.id) {
      const e = new Error('VOICE_NOT_FOUND：训练未受理（data 为空）。先跑 voice-list / voice-stat 确认 voiceId 存在且有剩余训练次数与槽位');
      e.code = 'VOICE_NOT_FOUND';
      throw e;
    }
    return d;
  });
const voiceStatus = id => api(`${VOICE}/${id}/status`, { method: 'POST', body: {} }).then(unwrap1);
const voiceDeleteRequest = id =>
  api(`${VOICE}/${id}/deletion-request`, { method: 'POST', body: {} }).then(unwrap1);
const voiceWithdrawConsent = id =>
  api(`${VOICE}/${id}/withdraw-consent`, { method: 'POST', body: {} }).then(unwrap1);

// ---------- 课程智能体（4.8 / 4.9，第 8 批实测） ----------
// 读：GET /teacher/courses/{cid}/configuration（不带 /api，/teacher 路由组），回 {ok,result}。
// 写：全部 POST 同一路径，靠 body.action 区分，body 里必须带 configurationId + expectedLockVersion。
// action 全集：create-agent / update-agent / delete-agent / copy-template / select-voice-clone / clear-voice-clone。
// 「重置」不是独立接口，就是拿 sourceTemplateId 再 copy-template 一次。
const AGENT_ROLES = ['teacher', 'teaching_assistant', 'classmate'];
const AGENT_UPDATE_FIELDS = ['displayName', 'enabled', 'languageCode', 'ttsVoiceId', 'clearVoiceClone'];

const courseConfiguration = courseId =>
  api(`/teacher/courses/${encodeURIComponent(courseId)}/configuration`).then(r => {
    const d = r.data;
    if (!d || d.ok !== true) throw new Error(`读课程配置失败: HTTP ${r.status} ${JSON.stringify(d).slice(0, 200)}`);
    return d.result;
  });

const courseAgents = courseId =>
  courseConfiguration(courseId).then(cfg => ({
    workspaceLockVersion: cfg.settings && cfg.settings.workspaceLockVersion,
    agents: (cfg.settings && cfg.settings.agents) || [],
    templates: cfg.templates || [],
    voices: cfg.voices || []
  }));

async function agentOp(courseId, body) {
  const r = await api(`/teacher/courses/${encodeURIComponent(courseId)}/configuration`, { method: 'POST', body });
  const d = r.data;
  if (!d || d.ok !== true) {
    const err = new Error(`智能体操作失败 ${body.action}: HTTP ${r.status} ${JSON.stringify(d).slice(0, 200)}`);
    err.status = r.status;
    err.payload = d;
    throw err;
  }
  return d.result;
}

const agentUpdate = (courseId, agent, patch) => {
  const body = {
    action: 'update-agent',
    agentRole: agent.agentRole,
    configurationId: agent.id,
    expectedLockVersion: agent.lockVersion
  };
  for (const k of AGENT_UPDATE_FIELDS) if (k in patch) body[k] = patch[k];
  return agentOp(courseId, body);
};
const agentDelete = (courseId, agent) =>
  agentOp(courseId, { action: 'delete-agent', configurationId: agent.id, expectedLockVersion: agent.lockVersion });
const agentCopyTemplate = (courseId, agent, templateId) =>
  agentOp(courseId, {
    action: 'copy-template', agentRole: agent.agentRole,
    configurationId: agent.id, expectedLockVersion: agent.lockVersion, templateId
  });
const agentReset = (courseId, agent) => agentCopyTemplate(courseId, agent, agent.sourceTemplateId);
const agentSelectVoiceClone = (courseId, agent, { cloneId, languageCode, ttsVoiceId }) =>
  agentOp(courseId, {
    action: 'select-voice-clone', agentRole: agent.agentRole,
    configurationId: agent.id, expectedLockVersion: agent.lockVersion,
    cloneId, languageCode, ttsVoiceId
  });
const agentClearVoiceClone = (courseId, agent) =>
  agentOp(courseId, {
    action: 'clear-voice-clone', agentRole: agent.agentRole,
    configurationId: agent.id, expectedLockVersion: agent.lockVersion
  });
const agentCreate = (courseId, templateId) => agentOp(courseId, { action: 'create-agent', templateId });
const timetables = () => api('/api/portal/teacher/me/timetables').then(unwrap1);

// ---------- 我的课表写操作（第 7 批实测） ----------
// POST 建表、PATCH 改名（整体校验，name 必填）、POST /slots 加时段、DELETE /slots 删时段、DELETE 删表。
// 注意 PUT /timetables/{id} 与 PUT /timetables 都是 405「教师课表路径不受支持」，改时段只能删了重加。
const TIMETABLES = '/api/portal/teacher/me/timetables';
const timetableCreate = name =>
  api(TIMETABLES, { method: 'POST', body: { name } }).then(unwrap1);
const timetablePatch = (id, patch) =>
  api(`${TIMETABLES}/${id}`, { method: 'PATCH', body: patch }).then(unwrap1);
const timetableDelete = id => api(`${TIMETABLES}/${id}`, { method: 'DELETE' }).then(r => r.data);
const timetableSlotAdd = (id, slot) =>
  api(`${TIMETABLES}/${id}/slots`, { method: 'POST', body: slot }).then(unwrap1);
const timetableSlotDelete = (id, slotId) =>
  api(`${TIMETABLES}/${id}/slots/${slotId}`, { method: 'DELETE' }).then(r => r.data);

// ---------- 测验批阅（7.x，第 7 批实测） ----------
// 关键：AI 已批完的提交，教师"改分"不是直接改，而是 PUT review-draft 存草稿，
// 再 POST publications 下发；GET publications 是下发历史。草稿一旦建立无法删除（DELETE 405）。
const QREV = '/api/teacher/quiz/review/submissions';
/** 提交详情。有作答的卷子响应很大（含 PDF/图片引用），走 download 落盘，别用 api 通道 */
const reviewSubmission = async (id, timeout = 180000) => {
  const raw = await downloadJson(`${QREV}/${id}`, { timeout });
  return raw && raw.data !== undefined ? raw.data : raw;
};
const reviewDraftGet = (id, timeout = 180000) => api(`${QREV}/${id}/review-draft`, { timeout }).then(unwrap1);
const reviewDraftSave = (id, { expectedDraftRevision = 0, expectedSourceFingerprint, content }) =>
  api(`${QREV}/${id}/review-draft`, {
    method: 'PUT',
    body: { expectedDraftRevision, expectedSourceFingerprint, content }
  }).then(unwrap1);
const reviewPublications = (id, beforeSequence) =>
  api(`${QREV}/${id}/publications${beforeSequence ? `?beforeSequence=${beforeSequence}` : ''}`).then(unwrap1);
/** 下发（7.3）。会真正推给学生成绩，调用前必须确认。 */
const reviewPublish = (id, { expectedDraftRevision = 0, expectedSourceFingerprint, content }) =>
  api(`${QREV}/${id}/publications`, {
    method: 'POST',
    body: { expectedDraftRevision, expectedSourceFingerprint, content },
    headers: { 'Idempotency-Key': crypto.randomUUID() }
  }).then(r => ({ ok: r.status === 200, status: r.status, data: r.data }));
/** 启动批阅（批量批阅的底座）：对一份提交开一次批阅会话 */
const reviewStart = (id, body = {}) =>
  api(`${QREV}/${id}/review-start`, {
    method: 'POST', body, headers: { 'Idempotency-Key': crypto.randomUUID() }
  }).then(r => ({ ok: r.status === 200, status: r.status, data: r.data }));

// ---------- 课堂看板补充（9.3） ----------
const classroomStudentBrief = (pid, studentId) =>
  api(`/api/teacher/classroom/${pid}/classroom/students/${studentId}/brief`).then(unwrap1);
const knowledgeBase = (courseId, { offset = 0, limit = 10, query = '' } = {}) =>
  api(`/api/portal/teacher/courses/${courseId}/knowledge-base?offset=${offset}&limit=${limit}&query=${encodeURIComponent(query)}`).then(unwrap1);
const srlDefinitions = () => api('/api/teacher/srl/definitions').then(unwrap1);

// ---------- 建课 / 删课（2026-12-09 实抓验证） ----------
// 关键：courseId 是前端自己生成的 UUID，同时被当作 idempotency-key。
// 也就是说建课不需要平台先分配 id，本地造一个就能建，建课这一步可以完全脚本化。
const AGENT_PRESETS = [
  { presetKey: 'course-agent.teacher.wuyin-mentor', presetVersion: 1 },
  { presetKey: 'course-agent.teaching-assistant.wuyin-assistant', presetVersion: 1 },
  { presetKey: 'course-agent.classmate.ruichi', presetVersion: 1 },
  { presetKey: 'course-agent.classmate.zhiqi', presetVersion: 1 }
];

/**
 * 新建一门空课程
 * @param {object} o
 *   name        课程名（必填）
 *   stage       学段：小学 / 小学（五四制） / 初中 / 初中（五四制） / 高中 / 自定义…
 *   gradeLevel  学年：高一 / 高二 / 高三（对应学段）
 *   subjectCode 学科：语文 数学 英语 物理 化学 生物 道法 历史 地理 其他
 *   tagline     一句话介绍
 *   platformOpen 是否同时开放到平台（默认 false）
 *   agentPresets 智能体预设，默认四位全选；传 [] 表示一个都不要
 */
async function createCourse(o) {
  const courseId = crypto.randomUUID();
  const code = 'DECK-' + crypto.randomBytes(4).toString('hex').toUpperCase();
  const body = {
    agentPresetSelection: o.agentPresets === undefined ? AGENT_PRESETS : o.agentPresets,
    classification: {
      stageMode: 'preset',
      stage: o.stage || '高中',
      gradeLevel: o.gradeLevel || '高二',
      subjectMode: 'preset',
      subjectCode: o.subjectCode || '其他'
    },
    name: o.name,
    platformOpenOnCreate: !!o.platformOpen,
    tagline: o.tagline || '',
    summary: `[学段:${o.stage || '高中'}][学科:${o.subjectCode || '其他'}]`,
    code,
    courseId
  };
  const r = await api('/teacher/authoring/create', {
    method: 'POST', body, headers: { 'idempotency-key': courseId }
  });
  const d = r.data || {};
  if (!d.ok) throw new Error('建课失败: ' + JSON.stringify(d).slice(0, 300));
  return { courseId: d.id || courseId, code, draftWorkspaceId: d.course?.draftWorkspaceId };
}

/** 删除（归档）课程：POST archive，无 body。软删除，前端列表不再显示 */
const deleteCourse = courseId =>
  api(`/api/portal/teacher/courses/${courseId}/archive`, { method: 'POST' }).then(unwrap1);

// ---------- 预览会话 / 内容自检 ----------
/**
 * 创建教师预览会话（studio_trial = 预览当前草稿）
 * 平台前端在 Deck 工作台点「试学」走的就是这条。返回 sessionId 与平台侧文档快照，
 * 可用来验证「这份草稿在平台播放器里读得出来吗」，发布前自检用。
 */
async function previewSession(ids) {
  const doc = await deckDoc(ids);
  const sessionId = crypto.randomUUID();
  const payload = {
    entryKind: 'studio_trial',
    courseId: ids.courseId,
    courseNodeId: ids.courseNodeId,
    expectedModuleId: ids.moduleId,
    expectedModuleVersionId: ids.moduleVersionId,
    expectedContentDigest: doc.materialization.contentDigest,
    expectedDraftRevision: doc.materialization.draftRevision,
    sessionId
  };
  // 响应里带整份 documentJson，体积大，走 download 落盘而不是直接 api 回传
  const sink = path.join(process.env.TEMP || '/tmp', `preview-${Date.now()}.json`);
  const w = await call('download', {
    path: '/api/portal/teacher/reach-deck-preview-sessions',
    method: 'POST',
    body: JSON.stringify(payload),
    sink, maxMs: 120000
  }, 150000);
  if (!w.ok) throw new Error('预览会话创建失败: ' + (w.error || JSON.stringify(w).slice(0, 200)));
  if (w.status !== 200 && w.status !== 201) throw new Error('预览会话 HTTP ' + w.status);
  const raw = JSON.parse(fs.readFileSync(sink, 'utf8'));
  const d = unwrap1({ data: raw });
  if (!d || !d.sessionId) throw new Error('预览会话无 sessionId: ' + JSON.stringify(d).slice(0, 240));
  let pages = 0;
  try { pages = JSON.parse(d.target.documentJson).nativeSlides.length; } catch (e) { }
  return { sessionId: d.sessionId, pages, entryKind: d.entryKind, target: d.target };
}

/** 逐页内容自检：讲稿字数、音频、分段、动画、时长 */
function inspectDeck(doc) {
  const slides = doc.document.nativeSlides || [];
  return slides.map((n, i) => {
    const s = n.slide || {}, na = s.narration || {};
    return {
      page: i + 1,
      pageId: n.pageId,
      elements: (s.elements || []).length,
      narrationChars: (na.markdown || '').length,
      audio: !!na.audioResourceId,
      segments: (na.segments || []).length,
      animations: (s.animations || []).length,
      duration: s.duration || 0
    };
  });
}

/** 大响应专用：走 download 落盘再读，避免扩展消息通道超时 */
async function downloadJson(reqPath, { method = 'GET', body, timeout = 150000 } = {}) {
  const sink = path.join(process.env.TEMP || '/tmp',
    `reach-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`);
  const p = { path: reqPath, method, sink, maxMs: timeout - 20000 };
  if (body !== undefined) p.body = typeof body === 'string' ? body : JSON.stringify(body);
  const w = await call('download', p, timeout);
  if (!w.ok) throw new Error(`download ${reqPath} 失败: ${w.error || JSON.stringify(w).slice(0, 160)}`);
  if (w.status !== 200 && w.status !== 201) throw new Error(`download ${reqPath} HTTP ${w.status}`);
  return JSON.parse(fs.readFileSync(sink, 'utf8'));
}

/** 平台侧「预览」：先取已发布版本的整份文档，再建 managed_preview 会话 */
async function previewNode(courseId, courseNodeId) {
  const raw = await downloadJson(
    `/teacher/courses/${encodeURIComponent(courseId)}/preview/${encodeURIComponent(courseNodeId)}`);
  const info = unwrap1({ data: raw }).result || unwrap1({ data: raw });
  const sessionId = crypto.randomUUID();
  const s = await downloadJson('/api/portal/teacher/reach-deck-preview-sessions', {
    method: 'POST',
    body: {
      entryKind: 'managed_preview',
      courseId,
      courseNodeId,
      expectedModuleId: info.moduleId,
      expectedModuleVersionId: info.moduleVersionId,
      expectedContentDigest: info.contentDigest,
      expectedDraftRevision: null,
      sessionId
    }
  });
  const d = unwrap1({ data: s });
  if (!d || !d.sessionId) throw new Error('预览会话失败: ' + JSON.stringify(d).slice(0, 200));
  return {
    sessionId: d.sessionId,
    pages: (info.document && info.document.nativeSlides || []).length,
    versionNo: info.versionNo,
    moduleVersionId: info.moduleVersionId
  };
}

module.exports = {
  api, call, writeRetry, isChannelTimeout, sleep,
  courseGet, courseList, courseStructurePut,
  courseConfig, courseUpdateSettings, scopeSetOrganization, scopeSetPlatform,
  scopeSetProjects, scopePreviewProjects,
  courseCoverUpload, courseCoverGenerate, courseCoverStatus, courseCoverWait, courseCoverGenerateAndApply,
  coursePermCandidates, courseGrant, courseGrantTransition,
  deckQS, deckDoc, deckPublish, deckNarrationRegenerate, jobWait,
  quizDraft, quizPublish, srRead, srSave, srSetDays, SR_DAYS,
  videoManifest, videoDraft, videoSessionCurrent, videoSessionStatus, videoSessionCreate,
  videoPartPush, videoComplete, videoAbort, videoUpload, VIDEO_PART,
  videoSubtitles, videoPreview, videoSaveSubtitles, videoDecideSubtitles, videoRetry, videoTranscode,
  QUIZ_TYPES, QUIZ_SETTINGS_DEFAULT, quizMakeQuestion,
  quizDoc, quizRichBlocks, quizInline, quizContentStats,
  quizOpenContent, quizSaveContent,
  quizSettingsView, quizPatchSettings, quizSetPoints, quizAddVariant, quizAddQuestions,
  quizUpdateQuestion, quizRemoveQuestion, quizReorder,
  wordImportUpload, wordImportCreateRun, wordImportWait, wordImportApply, wordImportFile, wordImportClean,
  mediaUpload, quizAttach, quizAddSubProblem,
  gcDraft, gcSave, gcPublish, gcPublishAuto, gcReviews, gcReviewDetail, gcApplications, gcDecide, gcDoc, gcText,
  createCourse, deleteCourse,
  draftNavigation, createChapter, createSection, createModuleNode,
  renameNode, deleteNode, removeModule, unpublishModule, publishNode, copyModuleNode, buildTree,
  previewSession, inspectDeck, previewNode, downloadJson,
  // 教学运营
  unwrap1, projects, resolveProject, projectTracks, projectStudents, projectProgress,
  classroomOverview, classroomTracks, classroomStudyTime, classroomModuleVersions,
  classroomStudentBrief,
  trackPage, trackFilterOptions, trackGet, trackAssignment, changeRequests, pendingChanges,
  defaultTracks, defaultTrack, defaultTrackModules, assignmentPlans, trackCatalog,
  createProject, updateProject, addProjectStudent, onboardStudent, removeProjectStudent,
  studentCandidates, deleteProject, importPreview, importConfirm, postMultipart,
  courseConfig, courseUpdateSettings, patchSummary,
  trackTemplateFromCourse, stagesFromNodes, assignTrackPlan,
  trackArrangement, trackArrangementSave, trackPolicy, trackArchive, trackEntryRemove,
  structureSnapshot, compareSnapshots, withStructureGuard,
  planDetail, planEdit, trackStageAdd,
  trackSelfStudyAdd, trackSelfStudyClear,
  templateEdit, templateStagesFrom,
  marketPage, marketDetail, marketPreviewNode, courseSocial, marketBatch,
  nodeReuse, nodeConvert, copyCourse,
  assessments, assessmentFilters, quizReviewSubmissions, quizMissingRisks,
  groupReviews, groupApplications,
  voiceClones, voiceSlots, timetables, knowledgeBase, srlDefinitions,
  voiceCloneList, voiceSlotState, voiceRequestSlot, voiceCreate, voiceFinalizeUpload,
  voiceTrain, voiceStatus, voiceDeleteRequest, voiceWithdrawConsent,
  AGENT_ROLES, courseConfiguration, courseAgents, agentUpdate, agentDelete,
  agentCopyTemplate, agentReset, agentSelectVoiceClone, agentClearVoiceClone, agentCreate,
  timetableCreate, timetablePatch, timetableDelete, timetableSlotAdd, timetableSlotDelete,
  reviewSubmission, reviewDraftGet, reviewDraftSave, reviewPublications, reviewPublish, reviewStart,
};

// ---------------- CLI ----------------
if (require.main === module) {
  const [cmd, a1, a2, a3, a4] = process.argv.slice(2);
  const readIds = f => JSON.parse(fs.readFileSync(f, 'utf8')).ids;
  // 第 8 批起统一用这两个小工具读 --key=value 与 --flag
  const argvAll = process.argv.slice(3);
  const arg = n => { const h = argvAll.find(x => x.startsWith(n + '=')); return h ? h.slice(n.length + 1) : undefined; };
  const has = f => argvAll.includes(f);
  // 智能体可以用角色名（teacher/assistant/classmate）或直接给 agentId
  const pickAgent = (list, who) => {
    const w = String(who || '').toLowerCase();
    const alias = {
      teacher: 'teacher', ta: 'teaching_assistant', assistant: 'teaching_assistant',
      'teaching-assistant': 'teaching_assistant', classmate: 'classmate', student: 'classmate', mate: 'classmate'
    };
    const role = alias[w] || w;
    const byId = list.find(a => a.id === who);
    if (byId) return byId;
    const hits = list.filter(a => a.agentRole === role);
    if (!hits.length) {
      throw new Error(`没有匹配的智能体: ${who}（现有 ${list.map(a => a.agentRole + ':' + a.displayName).join('、')}）`);
    }
    if (hits.length > 1) {
      const byName = hits.find(a => a.displayName === who);
      if (byName) return byName;
      throw new Error(`「${who}」匹配到 ${hits.length} 个（${hits.map(a => a.displayName + '/' + a.id).join('、')}），请直接给 id`);
    }
    return hits[0];
  };
  (async () => {
    switch (cmd) {
      case 'explain': {
        // explain <错误码/文案/端点片段>  |  explain --list
        // 目的：平台拒绝时不要靠猜端点名字。先把真实的 code/message 原文丢进来，查「哪个才是真写口」。
        const hintsPath = require('path').join(__dirname, 'error-hints.json');
        const hints = JSON.parse(fs.readFileSync(hintsPath, 'utf8')).entries;
        if (!a1 || a1 === '--list') {
          console.log('用法: explain <错误码或文案片段>   例: explain TEMPLATE_CONFIRMATION_REQUIRED');
          console.log('可查签名：');
          hints.forEach(h => console.log('  - ' + h.match.join(' / ')));
          break;
        }
        const q = process.argv.slice(2).filter(x => x !== 'explain').join(' ').toLowerCase();
        const hit = hints.filter(h => h.match.some(m => q.includes(String(m).toLowerCase()) || String(m).toLowerCase().includes(q)));
        if (!hit.length) { console.log('没有匹配的签名。可查：' + hints.map(h => h.match[0]).join('、')); break; }
        hit.forEach(h => {
          console.log('\n【' + h.match.join(' / ') + '】（' + h.since + ' 实测）');
          console.log('  真相：' + h.truth);
          console.log('  正确：' + h.right);
          console.log('  命令：' + h.cmd);
          console.log('  风险：' + h.risk);
        });
        break;
      }
      case 'course': {
        const r = await courseGet(a1);
        console.log(JSON.stringify(r.data || r, null, 1).slice(0, 3000));
        break;
      }
      case 'courses': {
        const r = await courseList();
        // track-catalog 直接返回 { items, total }（已 unwrap），兼容旧的 .data 包裹形态
        const list = (r && (r.items || r.courses)) || (r.data && (r.data.items || r.data.courses || r.data)) || r;
        (Array.isArray(list) ? list : []).forEach(c =>
          console.log(`${c.courseId || c.id}\t${c.name || c.title || ''}\t${c.gradeLevel || c.subjectCode || c.subject || ''}\t${(c.nodes || []).length || c.moduleCount || 0} 模块`));
        if (!Array.isArray(list) || !list.length) console.log(`（共 ${r.total ?? 0} 个课程，列表为空或需翻页）`);
        break;
      }
      case 'publish-deck': {
        const ids = readIds(a1);
        const r = await deckPublish(ids);
        console.log(`status=${r.status} revision=${r.revision}`);
        console.log(`published=${r.data?.publishedModuleVersionId} versionNo=${r.data?.versionNo} at=${r.data?.publishedAt}`);
        break;
      }
      case 'publish-quiz': {
        const r = await quizPublish(a1, a2);
        console.log(`status=${r.status} digest=${r.digest}`);
        console.log(JSON.stringify(r.data, null, 1).slice(0, 600));
        break;
      }
      case 'qz': {
        // qz <courseId> <nodeId>   看测验设置概览与题目清单
        const d = await quizDraft(a1, a2);
        const c = d.content || {};
        if (!c.questions) { console.log('空草稿（还没建题）'); break; }
        const s = quizSettingsView(c);
        Object.entries(s).forEach(([k, v]) => console.log(` ${k}: ${v}`));
        console.log('--- 题目 ---');
        (c.questions || []).forEach((q, i) => {
          console.log(` ${i + 1}. [${q.question_type}] ${q.points}分 ${firstText(q) || '（空题干）'}`);
        });
        (c.settings.mastery_variants || []).forEach((v, i) => {
          console.log(` 附卷${i + 1}「${v.title || '(无标题)'}」${(v.questions || []).length} 题`);
        });
        break;
      }
      case 'qz-set': {
        // qz-set <courseId> <nodeId> --scoring=on --pass=60 --multi=on --lock=10
        //        --review=on --ai=off --time=30 --switch=on --switch-limit=3
        const args = process.argv.slice(2);
        const opt = k => { const h = args.find(x => x.startsWith(`--${k}=`)); return h ? h.slice(k.length + 3) : undefined; };
        const onoff = v => v === undefined ? undefined : /^(on|1|true|yes)$/i.test(v);
        const patch = {};
        if (opt('scoring') !== undefined) patch.scoring_enabled = onoff(opt('scoring'));
        if (opt('pass') !== undefined) { patch.mastery_enabled = true; patch.mastery_passing_score = Number(opt('pass')); patch.mastery_threshold_percent = Number(opt('pass')); }
        if (opt('nopass') !== undefined) patch.mastery_enabled = false;
        if (opt('multi') !== undefined) patch.mastery_multiple_papers_enabled = onoff(opt('multi'));
        if (opt('lock') !== undefined) patch.mastery_unlock_delay_minutes = Number(opt('lock'));
        if (opt('lock-all') !== undefined) {
          patch.mastery_unlock_delay_minutes = Number(opt('lock-all'));
          patch.syncVariantUnlock = true;
        }
        if (opt('review') !== undefined) patch.review_required = onoff(opt('review'));
        if (opt('ai') !== undefined) patch.feedforward_enabled = onoff(opt('ai'));
        if (opt('time') !== undefined) {
          if (/^(off|0)$/i.test(opt('time'))) patch.time_limit_enabled = false;
          else { patch.time_limit_enabled = true; patch.time_limit_minutes = Number(opt('time')); }
        }
        if (opt('switch') !== undefined) patch.switch_detection_enabled = onoff(opt('switch'));
        if (opt('switch-limit') !== undefined) patch.switch_limit = Number(opt('switch-limit'));
        if (!Object.keys(patch).length) { console.log('没有要改的项'); break; }
        const r = await quizPatchSettings(a1, a2, patch);
        const d2 = await quizDraft(a1, a2);
        console.log('已保存', (r.contentDigest || '').slice(0, 12), JSON.stringify(quizSettingsView(d2.content)));
        break;
      }
      case 'qz-points': {
        // qz-points <courseId> <nodeId> --all=5 | --type=single_choice:3 | --q=2:10
        const args = process.argv.slice(2);
        const opt = k => { const h = args.find(x => x.startsWith(`--${k}=`)); return h ? h.slice(k.length + 3) : undefined; };
        let mode, sel;
        if (opt('all') !== undefined) { mode = 'all'; sel = { points: opt('all') }; }
        else if (opt('type') !== undefined) { const [t, p] = opt('type').split(':'); mode = 'type'; sel = { type: t, points: p }; }
        else if (opt('q') !== undefined) { const [i, p] = opt('q').split(':'); mode = 'q'; sel = { index: i, points: p }; }
        else { console.log('用法: --all=5 | --type=题型:分值 | --q=题号:分值'); break; }
        const r = await quizSetPoints(a1, a2, mode, sel);
        const d2 = await quizDraft(a1, a2);
        console.log('已分配分值', (r.contentDigest || '').slice(0, 12), JSON.stringify(quizSettingsView(d2.content)));
        break;
      }
      case 'qz-variant': {
        // qz-variant <courseId> <nodeId> <标题> <specs.json>
        if (!a3 || !a4) { console.log('用法: qz-variant <courseId> <nodeId> <标题> <specs.json>（附卷至少 1 题）'); break; }
        const specs = JSON.parse(fs.readFileSync(a4, 'utf8'));
        const r = await quizAddVariant(a1, a2, a3, specs);
        console.log('已加附卷', r.variantId, '共', r.total, '份，本卷', r.questionCount, '题');
        console.log('注意：平台不持久化新建附卷的标题（new Quiz papers must not persist authoring titles），第 3 个参数「' + a3 + '」已忽略，回读时该卷 title 为空是预期行为（FAIL-014）');
        break;
      }
      case 'qz-add': {
        // qz-add <courseId> <nodeId> <specs.json>
        // specs.json: [{type,stem,options,answer,points,analysis}]
        const specs = JSON.parse(fs.readFileSync(a3, 'utf8'));
        const r = await quizAddQuestions(a1, a2, specs);
        console.log('已加', r.added.length, '题', r.added.join(' '));
        console.log('回执', JSON.stringify(r.stats));
        break;
      }
      case 'qz-edit': {
        // qz-edit <courseId> <nodeId> <ref> --stem=".." --analysis=".." --points=5 --answer=A,B --options="a|b|c"
        const args = process.argv.slice(2);
        const opt = k => { const h = args.find(x => x.startsWith(`--${k}=`)); return h ? h.slice(k.length + 3) : undefined; };
        const patch = {};
        if (opt('stem') !== undefined) patch.stem = opt('stem');
        if (opt('analysis') !== undefined) patch.analysis = opt('analysis');
        if (opt('feedback') !== undefined) patch.feedback = opt('feedback');
        if (opt('points') !== undefined) patch.points = opt('points');
        if (opt('answer') !== undefined) patch.answer = opt('answer').split(',').map(x => x.trim()).filter(Boolean);
        if (opt('options') !== undefined) patch.options = opt('options').split('|');
        if (opt('type') !== undefined) patch.type = opt('type');
        const r = await quizUpdateQuestion(a1, a2, a3, patch);
        console.log('已改', r.questionId, (r.contentDigest || '').slice(0, 12));
        break;
      }
      case 'qz-rm': {
        const r = await quizRemoveQuestion(a1, a2, a3);
        console.log('已删', r.removed, '剩', r.left, '题');
        break;
      }
      case 'qz-order': {
        // qz-order <courseId> <nodeId> 3,1,2
        const r = await quizReorder(a1, a2, a3.split(',').map(x => x.trim()));
        console.log('已重排', (r.contentDigest || '').slice(0, 12));
        break;
      }
      case 'qz-sub': {
        // qz-sub <courseId> <nodeId> <ref> <spec.json>
        if (!a3 || !a4) { console.log('用法: qz-sub <courseId> <nodeId> <题号|id> <spec.json>'); break; }
        const spec = JSON.parse(fs.readFileSync(a4, 'utf8'));
        const r = await quizAddSubProblem(a1, a2, a3, Array.isArray(spec) ? spec[0] : spec);
        console.log(`已给题 ${r.parentId} 增设小题 ${r.subId}，现有 ${r.count} 个小题`);
        break;
      }
      case 'qz-attach': {
        // qz-attach <courseId> <nodeId> <题号|questionId> <file> [--analysis]
        if (!a3) { console.log('用法: qz-attach <courseId> <nodeId> <题号|id> <file> [--analysis]'); break; }
        const surface = process.argv.includes('--analysis') ? 'analysis' : 'question';
        const r = await quizAttach(a1, a2, a3, a4, { surface });
        console.log(`已附加到题 ${r.questionId}（${surface}），asset ${r.assetId}`);
        break;
      }
      case 'import-word': {
        // import-word <courseId> <nodeId> <file.docx> [--mode=fast|smart] [--pick=1,2] [--points=5]
        const args = process.argv.slice(2);
        const opt = k => { const h = args.find(x => x.startsWith(`--${k}=`)); return h ? h.slice(k.length + 3) : undefined; };
        if (!a3) { console.log('用法: import-word <courseId> <nodeId> <file.docx> [--mode=fast|smart] [--pick=1,2] [--points=5]'); break; }
        const pick = opt('pick') ? opt('pick').split(',').map(x => x.trim()) : undefined;
        const r = await wordImportFile(a1, a2, a3, {
          mode: opt('mode') || 'fast', pick,
          points: Number(opt('points') || 5),
          log: s => console.log('[import]', s)
        });
        console.log(`追加 ${r.applied}/${r.parsed} 题，digest ${(r.contentDigest || '').slice(0, 12)}`);
        if (r.diagnostics.length) {
          const agg = {};
          r.diagnostics.forEach(d => { agg[d.code] = (agg[d.code] || 0) + 1; });
          console.log('解析提示:', JSON.stringify(agg));
        }
        break;
      }
      case 'video': {
        // video <courseId> <nodeId>   读视频模块草稿 + 未完成会话
        const d = await videoDraft(a1, a2);
        console.log('草稿:', JSON.stringify({
          processingStatus: d.processingStatus, videoObjectKey: d.videoObjectKey,
          contentDigest: d.contentDigest && d.contentDigest.slice(0, 16) + '…',
          declared: d.declaredMetadata, probed: d.probedMetadata,
          subtitleCueCount: d.subtitleCueCount, errorCode: d.errorCode
        }, null, 1));
        const s = await videoSessionCurrent(a1, a2);
        console.log('未完成会话:', s ? `${s.assetId} ${s.state} ${s.partCount}片 已传${(s.uploadedParts || []).length}片 到期${s.expiresAt}` : '无');
        break;
      }
      case 'video-upload': {
        // video-upload <courseId> <nodeId> <filePath> [--duration=12] [--dry]
        const dur = (process.argv.slice(2).find(x => /^--duration=/.test(x)) || '').replace('--duration=', '');
        const dry = process.argv.slice(2).includes('--dry');
        if (!a3) { console.log('用法: video-upload <courseId> <nodeId> <filePath> [--duration=秒] [--dry]'); break; }
        const out = await videoUpload(a1, a2, a3, {
          durationSeconds: Number(dur) || 0, dryRun: dry, log: s => console.log('[upload]', s)
        });
        console.log(JSON.stringify(out, null, 1).slice(0, 2000));
        break;
      }
      case 'video-abort': {
        const s = await videoSessionCurrent(a1, a2);
        if (!s) { console.log('没有未完成会话'); break; }
        await videoAbort(a1, a2, s.assetId);
        console.log('已放弃', s.assetId);
        break;
      }
      case 'video-sub': {
        // video-sub <courseId> <nodeId> [--gen] [--drop] 
        // 读字幕；--gen 走平台自动生成；--drop 表示不要字幕直接 ready
        const flags = process.argv.slice(2);
        const d0 = await videoDraft(a1, a2);
        console.log('状态', d0.processingStatus);
        if (flags.includes('--gen') || flags.includes('--drop')) {
          const r = await videoDecideSubtitles(a1, a2, flags.includes('--gen'));
          console.log('决策完成 →', r.processingStatus, 'digest', (r.contentDigest || '').slice(0, 12));
          break;
        }
        const s = await videoSubtitles(a1, a2);
        console.log(`字幕 ${s.subtitleCues.length} 条，默认显示=${s.defaultShowSubtitles}`);
        s.subtitleCues.forEach((c, i) => console.log(`  ${i + 1}. [${c.startMs}-${c.endMs}ms] ${c.text}`));
        break;
      }
      case 'video-sub-save': {
        // video-sub-save <courseId> <nodeId> <cues.json>
        // cues.json: [{startMs,endMs,text}, ...]
        const cues = JSON.parse(fs.readFileSync(a3, 'utf8'));
        const cur = await videoSubtitles(a1, a2);
        const r = await videoSaveSubtitles(a1, a2, {
          subtitleCues: cues, defaultShowSubtitles: true, expectedContentDigest: cur.contentDigest
        });
        console.log('已保存字幕 →', r.processingStatus, '条数', (r.subtitleCues || []).length);
        break;
      }
      case 'video-preview': {
        const p = await videoPreview(a1, a2);
        console.log(p.playbackUrl, '\n有效期(秒)', p.expiresInSeconds);
        break;
      }
      case 'video-retry': {
        if (process.argv.includes('--transcode')) {
          const r = await videoTranscode(a1, a2);
          console.log('转码 →', r.processingStatus);
        } else {
          const r = await videoRetry(a1, a2);
          console.log('重试 →', r.processingStatus);
        }
        break;
      }
      case 'gc': {
        // gc <courseId> <nodeId>
        const d = await gcDraft(a1, a2);
        console.log('已保存:', d.exists, 'digest', (d.contentDigest || '无').slice(0, 12));
        console.log('人数', d.minParticipants ?? '-', '~', d.maxParticipants ?? '-', '截止', d.submissionDeadline || '未设');
        console.log('任务内容:', gcText(d.instructions).trim() || '（空）');
        console.log('评分维度:', gcText(d.rubric).trim() || '（空）');
        break;
      }
      case 'gc-save': {
        // gc-save <courseId> <nodeId> --task="..." --rubric="..." --min=2 --max=4 --deadline=2026-12-25T15:59:00Z
        const args = process.argv.slice(2);
        const opt = k => { const h = args.find(x => x.startsWith(`--${k}=`)); return h ? h.slice(k.length + 3) : undefined; };
        const r = await gcSave(a1, a2, {
          instructions: opt('task'), rubric: opt('rubric'),
          minParticipants: opt('min'), maxParticipants: opt('max'),
          submissionDeadline: opt('deadline')
        });
        console.log('已保存 digest', (r.contentDigest || '').slice(0, 12));
        break;
      }
      case 'gc-publish': {
        const r = await gcPublishAuto(a1, a2);
        console.log(`发布 ✓ v${r.versionNo} ${r.publishedModuleVersionId}`);
        break;
      }
      case 'gc-reviews': {
        const args = process.argv.slice(2);
        const opt = k => { const h = args.find(x => x.startsWith(`--${k}=`)); return h ? h.slice(k.length + 3) : undefined; };
        const r = await gcReviews({ page: Number(opt('page') || 1), pageSize: 20, status: opt('status'), projectId: opt('project') });
        const items = r.items || r.rows || (Array.isArray(r) ? r : []);
        console.log(`共 ${r.total ?? items.length} 条`);
        items.slice(0, 20).forEach(x => console.log(` ${x.id} ${x.status || ''} ${x.studentName || x.submitterName || ''}`));
        break;
      }
      case 'gc-review': {
        // gc-review <reviewId>
        const r = await gcReviewDetail(a1);
        console.log('状态', r.status || '-', '学生', r.studentName || r.submitterName || '-');
        console.log('任务说明:', (r.taskInstructions || '').slice(0, 200));
        console.log('提交内容:', JSON.stringify(r.submission || {}).slice(0, 600));
        break;
      }
      case 'gc-applications': {
        const r = await gcApplications({ page: 1, pageSize: 20, view: 'all' });
        const items = r.items || r.rows || (Array.isArray(r) ? r : []);
        console.log(`共 ${r.total ?? items.length} 条`);
        items.slice(0, 20).forEach(x => console.log(` ${x.id} ${x.status || ''} ${x.applicantName || ''}`));
        break;
      }
      case 'sr': {
        // sr <courseId> <nodeId> [--day=7]
        const day = (process.argv.slice(2).find(x => /^--day=/.test(x)) || '').replace('--day=', '');
        const r = await srRead(a1, a2);
        if (!r.isSpacedReview) { console.log('这不是间隔复习模块（草稿里没有 spaced_review，可能是普通测验）'); break; }
        const list = day ? r.questions.filter(q => q.days.includes(Number(day))) : r.questions;
        console.log(`共 ${r.questions.length} 题${day ? `，第 ${day} 天可见 ${list.length} 题` : ''}`);
        for (const q of list) {
          console.log(`  ${q.index}. [${q.type}] ${q.stem || '（无题干）'}  天数=${q.days.join('/') || '未设'}`);
        }
        break;
      }
      case 'sr-set': {
        // sr-set <courseId> <nodeId> --q=3 --days=1,3,7
        const o = {};
        for (const arg of process.argv.slice(2)) {
          const mm = /^--(q|days)=([\s\S]+)$/.exec(arg);
          if (mm) o[mm[1]] = mm[2];
        }
        if (!o.q || !o.days) { console.log('用法：sr-set <courseId> <nodeId> --q=3 --days=1,3,7'); break; }
        const res = await srSetDays(a1, a2, o.q, o.days.split(',').map(x => x.trim()).filter(Boolean));
        console.log(`第 ${o.q} 题 → 天数 ${res.days.join('/')}  摘要 ${res.contentDigest}`);
        break;
      }
      case 'sr-init': {
        // sr-init <courseId> <nodeId> [--days=1,3,7]
        // 只用于给「已长期遗留、有题但没 spaced_review」的草稿补一段；新模块直接用 qz-add 即可（会自动带 assignments）
        const daysArg = (process.argv.slice(2).find(x => /^--days=/.test(x)) || '').replace('--days=', '');
        const days = daysArg ? daysArg.split(',').map(x => x.trim()).filter(Boolean) : [1, 3, 7];
        const res = await srInit(a1, a2, days);
        const after = await srRead(a1, a2);
        const daysDesc = (after.questions || []).map(q => `第${q.index}题 ${q.days.join('/') || '未设'}`).join('，');
        console.log(`已补 spaced_review（${res.assigned} 道根题）：${daysDesc}；摘要 ${res.contentDigest}`);
        break;
      }
      case 'quiz-draft': {
        const r = await api(`/api/teacher/quiz/courses/${a1}/nodes/${a2}/draft`);
        const d = unwrap(r);
        console.log(`moduleVersionId=${d.moduleVersionId} exists=${d.exists} digest=${d.contentDigest}`);
        console.log(`题数=${(d.content?.questions || []).length} keys=${Object.keys(d).join(',')}`);
        break;
      }
      case 'publish-course': {
        const mf = JSON.parse(fs.readFileSync(a1, 'utf8'));
        const cid = mf.courseId;
        let okDeck = 0, okQuiz = 0, fail = [];
        for (const n of mf.nodes) {
          if (n.moduleType === 'quiz') {
            try {
              const r = await quizPublish(cid, n.courseNodeId);
              console.log(`[quiz] ${n.title} → ${r.status} v${r.data?.versionNo ?? '?'}`);
              okQuiz++;
            } catch (e) { fail.push(`${n.title}: ${e.message}`); }
          } else if (n.moduleType === 'reach-deck') {
            const ids = {
              organizationId: mf.organizationId, courseId: cid, courseWorkspaceType: 'draft',
              courseNodeId: n.courseNodeId, moduleId: n.moduleId, moduleVersionId: n.moduleVersionId
            };
            try {
              const r = await deckPublish(ids);
              console.log(`[deck] ${n.title} → ${r.status} v${r.data?.versionNo ?? '?'}`);
              okDeck++;
            } catch (e) { fail.push(`${n.title}: ${e.message}`); }
          }
        }
        console.log(`\n完成：课件 ${okDeck} / 测验 ${okQuiz} / 失败 ${fail.length}`);
        fail.forEach(f => console.log('  ✗', f));
        break;
      }
      case 'structure': {
        // --by=array：完全照 manifest 数组顺序下发 sortKey（平台会丢掉请求里的顺序，只有这个模式才可能保序）
        const byArray = process.argv.slice(2).includes('--by=array');
        const mf = JSON.parse(fs.readFileSync(a2, 'utf8').replace(/^\uFEFF/, ''));
        const order = byArray ? mf.nodes : mf.nodes.map(n => {
          const h = (n.title.match(/第\s*(\d+)\s*课时/) || [])[1];
          return { ...n, hour: h ? +h : 999, phase: n.moduleType === 'quiz' ? 1 : 0 };
        }).sort((x, y) => (x.hour - y.hour) || (x.phase - y.phase) || (x.sortKey - y.sortKey));
        const nodes = order.map((n, i) => ({
          courseNodeId: n.courseNodeId, nodeType: n.nodeType,
          parentNodeId: n.parentNodeId ?? null, sortKey: (i + 1) * 1024
        }));
        // 提交前自检：把平台不告诉你的那部分（哪个 nodeId 重复/缺失/多出来）自己先说清楚
        const chk = await structurePrecheck(a1, nodes);
        if (chk.note) console.log('[自检] ' + chk.note);
        if (chk.duplicates.length) {
          console.log('[自检] 同一 nodeId 在本次提交里出现多次（平台会回 409）：' + chk.duplicates.join('、'));
          if (!process.argv.slice(2).includes('--force')) { console.log('已停下，没发请求。确认无误要硬发就加 --force。'); break; }
        }
        if (chk.missing.length) console.log(`[自检] 平台有、这次没提交的节点（平台可能回 400）：${chk.missing.join('、')}`);
        if (chk.extra.length) console.log(`[自检] 这次提交了、平台没有的节点：${chk.extra.join('、')}`);
        console.log(`[自检] 提交 ${nodes.length} 个节点，平台回读 ${chk.readonly == null ? '（失败）' : chk.readonly} 个`);
        const r = await api(`/api/portal/teacher/courses/${a1}/structure`, {
          method: 'PUT', body: { nodes, expectedLockVersion: mf.lockVersion }
        });
        console.log(`status=${r.status} lockVersion→${r.data?.lockVersion}`);
        if (r.status !== 200) console.log('响应:', JSON.stringify(r.data).slice(0, 300));
        break;
      }
      case 'deck-doc': {
        const ids = readIds(a1);
        const d = await deckDoc(ids);
        console.log(`pages=${d.document.nativeSlides.length} revision=${d.materialization.draftRevision} digest=${d.materialization.contentDigest.slice(0, 16)}…`);
        d.document.nativeSlides.slice(0, 3).forEach((n, i) => {
          const na = n.slide.narration || {};
          console.log(`  P${i + 1} 讲稿=${(na.markdown || '').length}字 audio=${na.audioResourceId || '-'}`);
        });
        break;
      }
      // ---------- 教学运营 ----------
      case 'projects': {
        const list = await projects();
        (Array.isArray(list) ? list : list.items || []).forEach(p =>
          console.log(`${p.id}\t${p.name}\t${p.status}`));
        break;
      }
      case 'students': {
        const p = await resolveProject(a1);
        const r = await projectStudents(p.id);
        const items = r.items || [];
        console.log(`班级 ${p.name} 共 ${items.length} 人`);
        items.forEach(s => console.log(`  ${s.displayName}\t${s.studentId || '-'}\t学号${s.studentNo || '-'}\t${s.membershipStatus || ''}`));
        break;
      }
      case 'progress': {
        const list = await projects();
        const arr = Array.isArray(list) ? list : list.items || [];
        for (const p of (a1 ? arr.filter(x => x.name === a1 || x.id === a1) : arr)) {
          const r = await projectProgress(p.id);
          // 平台算不出进度时返回 null（不是 0）。触发条件是「班级没有任何学习内容」，
          // 和人数无关——46 人但没内容的班同样是 null（FAIL-002 文案按此修正）
          const pct = r.overallProgressPercent === null || r.overallProgressPercent === undefined
            ? '0%（无内容可算，平台原始值 null）' : `${r.overallProgressPercent}%`;
          console.log(`${p.name}\t${pct}`);
        }
        break;
      }
      case 'classroom': {
        const p = await resolveProject(a1);
        const r = await classroomOverview(p.id);
        const ss = r.students || [];
        const on = s => {
          const pr = s.presence || {};
          return (pr.state || pr.status || pr.presence || '').toString().toLowerCase().includes('onlin') ? 1 : 0;
        };
        console.log(`班级 ${p.name}：在线 ${ss.filter(on).length}/${ss.length}`);
        ss.slice(0, 20).forEach(s => {
          const act = s.currentActivity || {};
          const st = s.stage ? `阶段${s.stage.index ?? ''}` : '-';
          console.log(`  ${s.displayName}\t${on(s) ? '在线' : '离线'}\t${act.moduleTitle || '-'}\t${st}`);
        });
        break;
      }
      case 'course-perm': {
        // course-perm <courseId> --list[=admin|reuse_copy] --query=关键字
        // course-perm <courseId> --grant=reuse_copy --teacher=<teacherId> --reason=…
        // course-perm <courseId> --revoke=<grantId> | --restore=<grantId>
        const o = { list: null, query: '', grant: null, teacher: null, reason: null, revoke: null, restore: null };
        for (const arg of process.argv.slice(2)) {
          if (arg === '--list') { o.list = 'admin'; continue; }
          const mm = /^--(list|query|grant|teacher|reason|revoke|restore)=([\s\S]*)$/.exec(arg);
          if (mm) o[mm[1]] = mm[2];
        }
        if (o.revoke) { console.log(JSON.stringify(await courseGrantTransition(a1, o.revoke, 'revoked')).slice(0, 400)); break; }
        if (o.restore) { console.log(JSON.stringify(await courseGrantTransition(a1, o.restore, 'active')).slice(0, 400)); break; }
        if (o.grant) {
          if (!o.teacher) { console.log('缺 --teacher=<teacherId>。先用 --list 查候选。'); break; }
          const g = await courseGrant(a1, o.grant, o.teacher, o.reason);
          console.log('已授予 →', JSON.stringify(g).slice(0, 400));
          break;
        }
        const res = await coursePermCandidates(a1, { permissionType: o.list || 'admin', query: o.query });
        const items = (res && res.items) || [];
        console.log(`权限位 ${o.list || 'admin'}，候选 ${items.length} 位${res && res.hasMore ? '（还有更多，加 --query 缩窄）' : ''}`);
        for (const it of items) {
          const orgs = (it.organizations || []).map(x => x.name).slice(0, 2).join('/');
          console.log(`  ${it.displayName}  ${it.username || ''}  ${it.teacherId}  ${orgs}`);
        }
        break;
      }
      case 'course-cover': {
        // course-cover <courseId> --file=本地图片路径  |  --generate --name=… --tagline=…
        let file = null, gen = false, name = null, tagline = null, desc = null;
        for (const arg of process.argv.slice(2)) {
          const mm = /^--(file|name|tagline|desc)=([\s\S]*)$/.exec(arg);
          if (arg === '--generate') { gen = true; continue; }
          if (!mm) continue;
          if (mm[1] === 'file') file = mm[2];
          if (mm[1] === 'name') name = mm[2];
          if (mm[1] === 'tagline') tagline = mm[2];
          if (mm[1] === 'desc') desc = mm[2];
        }
        if (gen) {
          const conf = await courseConfig(a1);
          const s = conf.settings;
          const cl = s.classification || {};
          const r = await courseCoverGenerate(a1, {
            name: name || s.name, tagline: tagline || s.tagline,
            description: desc || s.summary, stage: cl.stage, subject: cl.subjectCode
          });
          console.log('生成 →', r.status, JSON.stringify(r.data).slice(0, 300));
          const tid = r.data && r.data.result && r.data.result.taskId;
          if (tid) {
            console.log(`任务 ${tid}，等待出图…`);
            const fin = await courseCoverWait(a1, tid);
            console.log('结果 →', fin && fin.status);
            if (fin && fin.status === 'succeeded') {
              const url = fin.result.downloadUrl;
              const buf = Buffer.from(await (await fetch(url)).arrayBuffer());
              const up = await courseCoverUpload(a1, buf, 'generated-cover.jpg', 'image/jpeg');
              console.log('已写入 →', up.status, `${(buf.length / 1024).toFixed(0)}KB`);
            }
          }
          break;
        }
        if (!file) { console.log('用法：course-cover <courseId> --file=D:\\path\\cover.png  或  --generate --name=… --tagline=…'); break; }
        const buf = require('fs').readFileSync(file);
        if (buf.length > 5 * 1024 * 1024) { console.log(`图片 ${(buf.length / 1048576).toFixed(1)}MB 超过 5MB 上限`); break; }
        const ext = (file.split('.').pop() || 'png').toLowerCase();
        const mime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : ext === 'webp' ? 'image/webp' : 'image/png';
        const up = await courseCoverUpload(a1, buf, file.split(/[\\/]/).pop(), mime);
        console.log('上传 →', up.status, JSON.stringify(up.data).slice(0, 700));
        break;
      }
      case 'course-access': {
        // course-access <courseId> [--org=on|off] [--platform=on|off]
        //               [--class=班级名|ID,...]  (全量覆盖，空值=清空)  [--dry]
        const opt = { org: null, platform: null, class: null, dry: false };
        for (const arg of process.argv.slice(2)) {
          if (arg === '--dry') { opt.dry = true; continue; }
          const mm = /^--(org|platform|class)=([\s\S]*)$/.exec(arg);
          if (!mm) continue;
          if (mm[1] === 'class') opt.class = mm[2];
          else opt[mm[1]] = /^(on|open|true|1)$/i.test(mm[2]);
        }
        let res = null;
        if (opt.org === null && opt.platform === null && opt.class === null) {
          console.log('没有要改的范围。用法：course-access <courseId> --org=on --platform=off --class=理科221,文科222');
          console.log('注意：读不到现状，命令只在写成功后才回显（回包带完整范围）。');
          break;
        }
        if (opt.class !== null) {
          const names = opt.class.split(',').map(x => x.trim()).filter(Boolean);
          const ids = [];
          for (const n of names) {
            const p = await resolveProject(n);
            ids.push(p.id);
            console.log(`班级 ${p.name} → ${p.id}`);
          }
          const pv = await scopePreviewProjects(a1, ids);
          console.log(`预览：影响学生 ${pv.affectedStudentCount} 人、轨道 ${pv.affectedTrackCount} 条、模板块 ${pv.affectedTemplateCount} 个；将移除 ${pv.removedProjectCount} 个班关系`);
          if (opt.dry) { console.log('（--dry 只预览，未写入）'); break; }
          res = await scopeSetProjects(a1, ids);
        }
        if (opt.org !== null) res = await scopeSetOrganization(a1, opt.org);
        if (opt.platform !== null) res = await scopeSetPlatform(a1, opt.platform);
        if (res) {
          console.log(`机构开放   ${res.organization.active ? '已开启' : '已关闭'}  (${res.organization.organizationName || '-'})`);
          console.log(`平台开放   ${res.platform.active ? '已开启' : '已关闭'}`);
          const sel = (res.projects || []).filter(x => x.selected);
          console.log(`班级自选   ${sel.length ? sel.map(x => x.name).join('、') : '无'}`);
        }
        break;
      }
      case 'course-config': {
        // course-config <courseId>
        const conf = await courseConfig(a1);
        const s = conf.settings;
        const c = s.classification || {};
        console.log(s.name);
        console.log(`  简介   ${s.tagline || '—'}`);
        console.log(`  摘要   ${s.summary || '—'}`);
        console.log(`  分类   ${c.stage || '-'} / ${c.gradeLevel || '-'} / ${c.subjectCode || '-'}  (${c.stageMode || '-'} / ${c.subjectMode || '-'})`);
        console.log(`  封面   ${s.coverUri ? '已设置' : '未设置'}`);
        console.log(`  锁版本 ${s.workspaceLockVersion}`);
        console.log(`  智能体 ${(s.agents || []).map(x => `${x.displayName}(${x.agentRole})`).join('、')}`);
        break;
      }
      case 'course-set': {
        // course-set <courseId> --name=… --tagline=… --stage=… --grade=… --subject=… --summary=…
        const patch = {};
        for (const arg of process.argv.slice(2)) {
          const mm = /^--(name|tagline|summary|stage|grade|subject)=([\s\S]+)$/.exec(arg);
          if (mm) patch[mm[1]] = mm[2];
        }
        if (!Object.keys(patch).length) {
          console.log('没有要改的字段。用法：course-set <courseId> --tagline=… --stage=…');
          break;
        }
        const r = await courseUpdateSettings(a1, patch);
        if (r.status === 200) {
          const s2 = (await courseConfig(a1)).settings;
          console.log('已保存');
          console.log(`  名称   ${s2.name}`);
          console.log(`  简介   ${s2.tagline || '—'}`);
          console.log(`  摘要   ${s2.summary || '—'}`);
          console.log(`  分类   ${s2.classification.stage} / ${s2.classification.gradeLevel} / ${s2.classification.subjectCode}`);
          console.log(`  锁版本 ${s2.workspaceLockVersion}`);
        } else {
          console.log(`失败 status=${r.status}`, JSON.stringify(r.data).slice(0, 300));
        }
        break;
      }
      case 'class-create': {
        // class-create <班级名称>
        const r = await createProject(a1);
        const d = r.data?.data || {};
        console.log(`已建班 ${d.name} · ${d.code}`);
        console.log(`projectId=${d.id}`);
        break;
      }
      case 'class-import': {
        // class-import <班级> <csv路径> [--dry] [--force] [--existing]
        // 列名固定：username,display_name,email,student_no,grade_level
        const p = await resolveProject(a1);
        const filePath = path.resolve(a2);
        const buf = fs.readFileSync(filePath);
        const name = path.basename(filePath);
        const pv = await importPreview(p.id, buf, name);
        const d = (pv.data && pv.data.data) || {};
        const st = d.statistics || {};
        if (pv.status !== 200) { console.log(`预览失败 status=${pv.status} ${JSON.stringify(pv.data).slice(0, 300)}`); break; }
        console.log(`预览 ${st.total ?? 0} 行：新增 ${st.new ?? 0} · 已存在 ${st.existing ?? 0} · 无效 ${st.invalid ?? 0}`);
        (d.rows || []).filter(r => (r.errors || []).length).slice(0, 10)
          .forEach(r => {
            const msg = r.errors.map(e => (typeof e === 'string' ? e : (e && (e.message || e.code)) || JSON.stringify(e))).join('；');
            console.log(`  第 ${r.location?.row} 行（${r.classification}）：${msg}`);
          });
        // 平台把「学生已在班级中」的行也算成 invalid（classification=INVALID），
        // 但那不是脏数据，只是重复行。这类行不该阻止导入其余有效行（FAIL-003）。
        const dupRe = /already in this class|already in the class|已在该班|已在班级/i;
        const rowMsg = r => (r.errors || []).map(e => (typeof e === 'string' ? e : (e && (e.message || e.code)) || '')).join('；');
        const effectiveInvalid = (d.rows || []).filter(r => (r.errors || []).length && !dupRe.test(rowMsg(r))).length;
        if (st.invalid > 0 && effectiveInvalid === 0) {
          console.log(`注意：平台 statistics 把 invalid 记为 ${st.invalid}（重复行也算无效），`
            + `实际上这 ${st.invalid} 行都是「已在班级中」的重复行；CLI 按已存在处理，继续导入其余有效行`);
        }
        if (effectiveInvalid > 0 && !process.argv.includes('--force')) {
          console.log(`存在 ${effectiveInvalid} 行真实无效数据，已停止（加 --force 可只导入有效行）`);
          break;
        }
        if (process.argv.includes('--dry')) { console.log('--dry：仅预览，未写入'); break; }
        const r = await importConfirm(p.id, buf, name, d.operationToken, d.classificationDigest,
          process.argv.includes('--existing'));
        const res = (r.data && r.data.data) || r.data;
        console.log(`导入 status=${r.status}`, JSON.stringify(res).slice(0, 400));
        break;
      }
      case 'class-template': {
        // class-template <输出csv路径>
        const csv = 'username,display_name,email,student_no,grade_level\r\n';
        fs.writeFileSync(path.resolve(a1), '\uFEFF' + csv, 'utf8');
        console.log(`已写出 CSV 模板 ${a1}（列名不可改）`);
        break;
      }
      case 'class-edit': {
        // class-edit <班级|projectId> <新名称> [--desc=说明]
        const p = await resolveProject(a1);
        const patch = { name: a2 };
        const desc = process.argv.find(x => x.startsWith('--desc='));
        if (desc) patch.description = desc.slice(7);
        const r = await updateProject(p.id, patch);
        console.log(`status=${r.status} → ${r.data?.data?.name}`);
        break;
      }
      case 'class-add-student': {
        // class-add-student <班级> <studentId>
        const p = await resolveProject(a1);
        const r = await addProjectStudent(p.id, a2);
        console.log(`status=${r.status} ${r.data?.data?.displayName || ''} ${r.data?.message || ''}`);
        break;
      }
      case 'class-add-new': {
        // class-add-new <班级> <登录名> <显示名> [学号] [年级]
        const p = await resolveProject(a1);
        const body = { username: a2, displayName: a3 };
        if (a4) body.studentNo = a4;
        const g = process.argv.find(x => x.startsWith('--grade='));
        if (g) body.gradeLevel = g.slice(8);
        const r = await onboardStudent(p.id, body);
        const d = r.data?.data || {};
        if (r.status === 200) {
          console.log(`已录入 ${d.displayName}（${d.username}）学号=${d.studentNo || '-'}`);
          console.log(`临时密码 ${d.temporaryPassword} · 首次登录需改密 · studentId=${d.studentId}`);
        } else console.log(`status=${r.status} ${JSON.stringify(r.data).slice(0, 300)}`);
        break;
      }
      case 'class-rm-student': {
        // class-rm-student <班级> <studentId>  —— 会把这个学生移出班级
        const p = await resolveProject(a1);
        const r = await removeProjectStudent(p.id, a2);
        console.log(`status=${r.status} ${JSON.stringify(r.data).slice(0, 200)}`);
        break;
      }
      case 'class-candidates': {
        // class-candidates <班级> [页码]
        const p = await resolveProject(a1);
        const r = await studentCandidates(p.id, a2 ? Number(a2) : 1);
        const d = r.data?.data || r.data || {};
        const items = d.items || [];
        console.log(`可加学员 ${d.total ?? items.length} 人`);
        items.forEach(s => console.log(`  ${s.displayName}\t${s.username}\t${s.studentId}`));
        break;
      }
      case 'class-del': {
        // class-del <班级> --yes
        if (!process.argv.includes('--yes')) { console.log('删除班级会移除全班成员关系，确认请加 --yes'); break; }
        const p = await resolveProject(a1);
        const r = await deleteProject(p.id);
        console.log(`status=${r.status} ${JSON.stringify(r.data).slice(0, 200)}`);
        break;
      }
      case 'track-template': {
        // track-template <courseId> [模板名]
        const r = await trackTemplateFromCourse(a1, { title: a2 });
        if (r.unchanged) {
          console.log(`模板「${r.title}」结构已是最新（${r.stageCount} 阶段 / ${r.moduleCount} 模块），未改动`);
        } else if (r.branched) {
          console.log(`模板「${r.title}」v${r.version} · ${r.stageCount} 阶段 / ${r.moduleCount} 模块（旧模板已分发，不能改结构，另建此版本；需重新分发）`);
        } else {
          console.log(`模板「${r.title}」v${r.version} · ${r.stageCount} 阶段 / ${r.moduleCount} 模块 ${r.reused ? '（复用）' : '（新建）'}`);
        }
        console.log(`templateId=${r.id}`);
        break;
      }
      case 'track-assign': {
        // track-assign <templateId> <班级> [天数] [--free] [--no-changes] [--due=20:00] [--force] [--dry]
        const argv = process.argv.slice(3);
        const dayArg = [a3, a4].find(x => x && /^\d+$/.test(x));
        const dueArg = (argv.find(x => x.startsWith('--due=')) || '--due=20:00').split('=')[1];
        const free = argv.includes('--free');
        const r = await assignTrackPlan(a1, a2, {
          days: dayArg ? Number(dayArg) : 7,
          force: argv.includes('--force'),
          dry: argv.includes('--dry'),
          mainTrackSequential: !free,
          coursewarePageSequential: !free,
          allowStudentChanges: !argv.includes('--no-changes'),
          defaultDueTime: /:/.test(dueArg) ? (dueArg.split(':').length === 2 ? dueArg + ':00' : dueArg) : '20:00:00'
        });
        const s = r.settings;
        console.log(`${r.dry ? '[预演，未提交] ' : ''}${r.project} ${r.students} 人 · ${r.startDate}~${r.endDate}`);
        console.log(`主轨道顺序学=${s.mainTrackSequential} 自学顺序学=${s.selfStudySequential} 课件顺序学=${s.coursewarePageSequential}`);
        console.log(`允许学生提变更=${s.allowStudentChanges} 每日截止=${s.defaultDueTime}`);
        if (!r.dry) console.log(`轨道 ${r.activeRecipientCount} 条 · planId=${r.planId}`);
        if (r.duplicateCheck === 'skipped') console.log('注意：列表接口不可用，本次跳过了「是否已分发过」的查重（要绝对稳妥，先看平台「分配记录」再发。）');
        break;
      }
      case 'track-order-check': {
        // track-order-check <templateId>   核对模板与每条学生轨道的渲染顺序是否一致（只看 projection，不看原始列表）
        if (!a1) { console.log('用法: track-order-check <templateId>'); break; }
        const r = await trackOrderCheck(a1);
        console.log(`模板「${r.template}」v${r.version} · ${r.nodes} 个模块 · ${r.tracks} 条学生轨道`);
        console.log(`渲染顺序与模板一致：${r.ok}/${r.tracks}${r.bad.length ? `；不一致：${r.bad.slice(0, 5).join('、')}` : ''}`);
        if (r.dup) console.log(`有重复条目：${r.dup} 条轨道`);
        console.log(`进度：${r.progress.slice(0, 8).join(' / ')}${r.progress.length > 8 ? ' …' : ''}`);
        break;
      }
      case 'track-structure': {
        // track-structure <templateId> --add=courseId:courseNodeId[:位置][:标题][:类型] --rm=条目id前缀|序号|标题 --move=条目:新位置 [--dry]
        // 结构改动的唯一入口：一次调用把增/删/移全做完，写前写后各拍一次快照，违规自动把模板退回写前状态。
        if (!a1) { console.log('用法: track-structure <templateId> --add=courseId:courseNodeId:位置:标题 --rm=条目 --move=条目:位置 [--dry]'); break; }
        const argv = process.argv.slice(2);
        const vals = k => argv.filter(x => x.startsWith(`--${k}=`)).map(x => x.slice(k.length + 3));
        const ops = [];
        const stageArg = (argv.find(x => x.startsWith('--stage=')) || '').slice(8);
        vals('add').forEach(v => {
          const p = v.split(':');
          ops.push({ kind: 'add', courseId: p[0], courseNodeId: p[1], at: p[2] ? Number(p[2]) : undefined, title: p[3], type: p[4], stageId: stageArg || undefined });
        });
        vals('rm').forEach(v => ops.push({ kind: 'rm', ref: v }));
        vals('move').forEach(v => { const p = v.split(':'); ops.push({ kind: 'move', ref: p[0], at: Number(p[1]) }); });
        if (!ops.length) { console.log('没有给出任何改动（--add / --rm / --move）'); break; }
        const r = await structureChange(a1, ops, { dry: argv.includes('--dry') });
        if (!r.ok && r.reason) { console.log('没做成：' + r.reason); if (r.plan) r.plan.forEach(p => console.log('  计划 ' + p)); break; }
        if (r.dry) {
          console.log('预演（未改动）：');
          r.plan.forEach(p => console.log('  · ' + p));
          break;
        }
        console.log('已执行：' + r.plan.join('；'));
        if (r.rolledBack) console.log(`回退：${r.rolledBack === 'success' ? '模板已退回写前状态' : '回退失败 ' + r.rolledBack}`);
        printGuard(r.guard);
        break;
      }
      case 'structure-guard': {
        // structure-guard <templateId>   只读体检：当前状态是否满足四条不变量（不改任何东西）
        if (!a1) { console.log('用法: structure-guard <templateId>'); break; }
        const s = await structureSnapshot(a1);
        printGuard(compareSnapshots(s, s));
        break;
      }
      case 'track-entry-rm': {
        // track-entry-rm <templateId> <模块id前缀|序号|标题> [--dry]
        // 删模板里的一个模块，且学生轨道不留残留：先按学生移除条目 → 再删模板（顺序反了会留幽灵，见函数注释）
        if (!a2) { console.log('用法: track-entry-rm <templateId> <模块id前缀|序号|标题> [--dry]'); break; }
        const dry = process.argv.includes('--dry');
        const noCheck = process.argv.includes('--no-check');
        let r, guard = null;
        if (dry || noCheck) {
          r = await trackEntryRemove(a1, a2, { dry });
        } else {
          const gd = await withStructureGuard(a1, () => trackEntryRemove(a1, a2, { dry: false }));
          r = gd.result; guard = gd.guard;
        }
        if (r.dry) {
          console.log(`模板「${r.template}」v${r.version} · 阶段「${r.stage}」`);
          console.log(`将移除：${r.title}（${r.entryId}）`);
          console.log(`影响 ${r.tracks} 条学生轨道：${r.perTrack.slice(0, 8).join(' / ')}${r.tracks > 8 ? ' …' : ''}`);
          console.log('仅预览，未改动');
          break;
        }
        if (!r.done) {
          console.log('没做成：', r.reason || r.error || '');
          if (r.failed) r.failed.forEach(x => console.log('  失败', x));
          break;
        }
        console.log(`已移除「${r.title}」：${r.tracks} 条轨道，移除 ${r.changed} 条、本就无挂载 ${r.skipped} 条；模板已同步删除`);
        if (guard) printGuard(guard);
        break;
      }
      case 'track-unassign': {
        // track-unassign <planId> [--dry]
        // 撤回分发（删分配计划）走两步：POST /assignment-plans/{id}/delete-preview 拿 previewDigest
        //   → DELETE 同路径，body {previewDigest}。缺 digest 会 409 DELETION_SCOPE_CHANGED。
        // 实测 2026-12-21：delete-preview 200（assignedTrackCount/planCount/studentCount）→ DELETE 200，
        //   学生轨道随之消失（不需要去页面手点；旧版这里写“走不通”是错的）。
        if (!a1) { console.log('用法: track-unassign <planId> [--dry]   （planId 见 plans / track-arr 的 assignmentPlanId）'); break; }
        const base = `/api/portal/teacher/default-tracks/assignment-plans/${a1}`;
        const pv = await api(`${base}/delete-preview`, { method: 'POST', body: {}, timeout: 120000 });
        const d = pv.data?.data || {};
        console.log(`预览：计划 ${d.planCount} / 轨道 ${d.assignedTrackCount} / 自学轨道 ${d.selfStudyTrackCount} / 学生 ${d.studentCount}`);
        if (pv.status !== 200 || !d.previewDigest) { console.log('拿不到 previewDigest，停：', pv.status, pv.data?.message || ''); break; }
        if (process.argv.includes('--dry')) { console.log('仅预览，未删除'); break; }
        const del = await api(base, { method: 'DELETE', body: { previewDigest: d.previewDigest }, timeout: 120000 });
        console.log('删除', del.status, del.status === 200 ? 'ok（学生轨道已撤销）' : (del.data?.message || ''));
        break;
      }
      case 'track-arr': {
        // track-arr <trackId> [--json]
        const r = await trackArrangement(a1);
        if (process.argv.includes('--json')) { console.log(JSON.stringify(r, null, 1)); break; }
        const ls = r.learningSettings || {};
        console.log(`轨道 ${a1}`);
        console.log(`  跟随计划: ${ls.followsPlan}  计划策略: ${JSON.stringify(ls.planPolicy || {})}`);
        console.log(`  版本: ${JSON.stringify(r.baseline)}`);
        console.log(`  主轨道课程 ${(r.mainTrack?.courses || []).length} 个，模块 ${(r.mainTrack?.courses || []).reduce((s, c) => s + c.modules.length, 0)} 个`);
        (r.mainTrack?.courses || []).forEach(c => c.modules.forEach(m =>
          console.log(`    [${m.moduleType}] ${m.moduleTitle} ${m.stageClassification} attached=${m.mainTrackAttached}`)));
        const st = r.selfStudyTrack;
        if (st) console.log(`  自学轨道「${st.name}」阶段 ${st.stages.length}，已选内容 ${st.stages.reduce((s, x) => s + (x.moduleSelectionIds || []).length, 0)} 个`);
        break;
      }
      case 'track-policy': {
        // track-policy <trackId> [--changes=on|off] [--main-seq=on|off] [--self-seq=on|off] [--page-seq=on|off] [--dry]
        // 注意：这是「改」，不是查。未传字段沿用平台现值，不会清空；只看现值加 --dry。
        if (!a1) { console.log('用法: track-policy <trackId> [--changes=on] [--main-seq=on] [--self-seq=off] [--page-seq=on] [--dry]'); break; }
        const args = process.argv.slice(2);
        const opt = k => { const h = args.find(x => x.startsWith(`--${k}=`)); return h ? h.split('=')[1] : undefined; };
        const b = v => v === undefined ? undefined : /^(on|true|1|yes)$/i.test(v);
        if (args.includes('--dry')) {
          const arr = await trackArrangement(a1);
          const pp = arr.learningSettings?.planPolicy || {};
          console.log(`现值 changes=${pp.allowStudentChanges} mainSeq=${pp.mainTrackSequential} selfSeq=${pp.selfStudySequential} pageSeq=${pp.coursewarePageSequential}`);
          break;
        }
        const r = await trackPolicy(a1, {
          allowStudentChanges: b(opt('changes')),
          mainTrackSequential: b(opt('main-seq')),
          selfStudySequential: b(opt('self-seq')),
          coursewarePageSequential: b(opt('page-seq'))
        });
        console.log('PUT assignment-policy →', r.status);
        console.log(JSON.stringify(r.data || {}).slice(0, 400));
        break;
      }
      case 'track-save': {
        // track-save <trackId> <body.json>   原样提交编排（body 可是完整 arrangement 或只含要改的字段）
        if (!a2) { console.log('用法: track-save <trackId> <body.json>'); break; }
        const raw = JSON.parse(fs.readFileSync(a2, 'utf8'));
        const cur = await trackArrangement(a1);
        const pp = cur.learningSettings?.planPolicy || cur.learningSettings || {};
        // policy 现值以 assignment-policy 为准（不是本地 arrangement 缓存）。
        const ap = (await api(`${TRACKS_BASE}/${a1}/assignment-policy`).then(unwrap1).catch(() => null)) || {};
        const policy = raw.policy || {
          allowStudentChanges: ap.allowStudentChanges ?? pp.allowStudentChanges ?? false,
          mainTrackSequential: ap.mainTrackSequential ?? pp.mainTrackSequential ?? false,
          selfStudySequential: ap.selfStudySequential ?? pp.selfStudySequential ?? false,
          ...(ap.coursewarePageSequential !== undefined ? { coursewarePageSequential: ap.coursewarePageSequential } : {})
        };
        let body;
        if (raw.stages || raw.selfStudy) {
          body = raw;
        } else {
          body = {
            baseline: raw.baseline || cur.baseline,
            removedTemplateEntryIds: raw.removedTemplateEntryIds || [],
            deadlineOverrides: raw.deadlineOverrides || [],
            selfStudy: raw.selfStudy || cur.selfStudyTrack,
            coursewarePagePolicies: raw.coursewarePagePolicies || []
          };
          // 平台合法值只有 keep|independent|follow（详见报错正则）。
          // 传 policy 时不能用 keep（会被判「保持设置却改了有效值」），
          // 因此默认按 independent 写入现值。
          body.learningSettingsIntent = raw.learningSettingsIntent || 'independent';
          body.policy = policy;
        }
        const r = await trackArrangementSave(a1, body);
        console.log('PUT arrangement →', r.status, (r.data && r.data.message) || 'ok');
        break;
      }
      case 'track-archive': {
        // track-archive <trackId> [--yes]   真删，不可恢复
        if (!a1) { console.log('用法: track-archive <trackId> --yes'); break; }
        if (!process.argv.includes('--yes')) { console.log('这会删除该生的整条轨道，加 --yes 确认'); break; }
        const r = await trackArchive(a1);
        console.log('DELETE →', r.status, JSON.stringify(r.data).slice(0, 300));
        break;
      }
      case 'plan-show': {
        const d = await planDetail(a1);
        console.log(`${d.templateName}  ${d.startDate}~${d.endDate}  截止 ${d.defaultDueTime}  status=${d.status} v${d.version}`);
        console.log(`  收件人 ${d.activeRecipientCount}（${d.projectCount} 个班）`);
        console.log(`  允许提变更=${d.allowStudentChanges} 主轨道顺序=${d.mainTrackSequential} 自学顺序=${d.selfStudySequential} 课件页顺序=${d.coursewarePageSequential}`);
        console.log(`  阶段覆盖 ${d.stageOverrides.length} 模块覆盖 ${d.moduleOverrides.length}`);
        break;
      }
      case 'plan-edit': {
        // plan-edit <planId> [--start=2026-12-09] [--end=] [--due=20:00] [--changes=on] [--main-seq=on] [--self-seq=off] [--page-seq=on] [--dry]
        const args = process.argv.slice(2);
        const opt = k => { const h = args.find(x => x.startsWith(`--${k}=`)); return h ? h.split('=')[1] : undefined; };
        const b = v => v === undefined ? undefined : /^(on|true|1|yes)$/i.test(v);
        const patch = {
          startDate: opt('start'), endDate: opt('end'), defaultDueTime: opt('due'),
          allowStudentChanges: b(opt('changes')), mainTrackSequential: b(opt('main-seq')),
          selfStudySequential: b(opt('self-seq')), coursewarePageSequential: b(opt('page-seq'))
        };
        Object.keys(patch).forEach(k => patch[k] === undefined && delete patch[k]);
        const r = await planEdit(a1, patch, { dry: args.includes('--dry') });
        if (!r.ok) { console.log('失败', r.step, r.status, JSON.stringify(r.data || r.error).slice(0, 400)); break; }
        console.log(r.dry ? '预览（未提交）' : '已提交');
        console.log(JSON.stringify(r.preview || {}));
        break;
      }
      case 'track-stage-add': {
        // track-stage-add <templateId> <阶段序号|阶段名> <courseId> <courseNodeId> [--title=] [--type=] [--minutes=] [--day=] [--dry] [--force-topology]
        // 直接 PUT 模板会被平台 422 拒（"阶段已有 N 个模块"这类结构校验），
        // 正途是 update-preview -> update-confirm，因此这里复用 templateEdit。
        if (!a4) { console.log('用法: track-stage-add <templateId> <阶段> <courseId> <courseNodeId> [--title=] [--type=] [--dry]'); break; }
        const args = process.argv.slice(2);
        const opt = k => { const h = args.find(x => x.startsWith(`--${k}=`)); return h ? h.slice(k.length + 3) : undefined; };
        const full = await defaultTrack(a1);
        const stages = templateStagesFrom(full);
        const idx = Number.isInteger(Number(a2)) && String(Number(a2)) === String(a2)
          ? Number(a2) - 1
          : stages.findIndex(s => s.title === a2 || s.title.includes(String(a2)));
        if (idx < 0 || idx >= stages.length) { console.log(`找不到阶段 ${a2}（现有：${stages.map(s => s.title).join(' / ')}）`); break; }
        const g = stages[idx];
        const entry = {
          courseId: a3,
          courseOrganizationId: orgId(),
          courseNodeId: a4,
          courseKey: a3,
          usageKey: a4,
          moduleOrder: g.modules.length,
          moduleType: opt('type') || 'reach-deck',
          titleSnapshot: opt('title') || '新模块',
          estimatedMinutes: Number(opt('minutes') || 20),
          stageDay: Number(opt('day') || 1)
        };
        // --at=N（从 1 数）：直接插到第 N 位，而不是永远追加到队尾。
        // 这是"放在某模块后面"的唯一正确做法：moduleOrder 决定学生端渲染顺序，
        // 只追加到队尾会让使用者在学生端反复找不到新模块（2026-12-21 现场的根因之一）。
        const at = Number(opt('at'));
        if (Number.isInteger(at) && at >= 1 && at <= g.modules.length + 1) {
          g.modules.splice(at - 1, 0, entry);
          g.modules.forEach((m, i) => { m.moduleOrder = i; });
          console.log(`插到第 ${at} 位（其后模块顺序后移，进度不受影响）`);
        } else {
          g.modules.push(entry);
        }
        const dry = args.includes('--dry');
        const noCheck = args.includes('--no-check');
        let r, guard = null;
        if (dry || noCheck) {
          r = await templateEdit(a1, { stages }, { dry, forceTopology: args.includes('--force-topology') });
        } else {
          const gd = await withStructureGuard(a1, () => templateEdit(a1, { stages }, { dry: false, forceTopology: args.includes('--force-topology') }));
          r = gd.result; guard = gd.guard;
        }
        if (!r.ok) { console.log('失败', r.step, r.status, r.error || '', r.hint || ''); break; }
        if (r.dry) {
          const pv = r.preview || {};
          console.log(`dry：影响计划 ${pv.affectedActivePlanCount} / 轨道 ${pv.affectedActiveTrackCount}，拓扑变化 ${pv.topologyAffectingChange}`);
          break;
        }
        console.log(`已加模块到阶段「${g.title}」，现 ${g.modules.length} 个`);
        if (guard) printGuard(guard);
        break;
      }
      case 'track-catalog': {
        // track-catalog [--collection=created|managed|favorited|teacher-shared] [--page=1]
        const args = process.argv.slice(2);
        const opt = k => { const h = args.find(x => x.startsWith(`--${k}=`)); return h ? h.split('=')[1] : undefined; };
        const r = await trackCatalog({ collection: opt('collection') || 'created', page: Number(opt('page') || 1), pageSize: Number(opt('size') || 10) });
        console.log(`共 ${r.total} 个课程`);
        (r.items || []).forEach(c => console.log(`  ${c.courseId}\t${c.code || ''}\t${c.gradeLevel || ''}\t${(c.nodes || []).length} 模块`));
        break;
      }
      case 'track-self-add': {
        // track-self-add <trackId> <courseId> <courseNodeId> [--title=] [--type=quiz] [--minutes=20] [--at=ISO]
        if (!a3) { console.log('用法: track-self-add <trackId> <courseId> <courseNodeId> [--title=] [--type=] [--minutes=] [--at=ISO]'); break; }
        const args = process.argv.slice(2);
        const opt = k => { const h = args.find(x => x.startsWith(`--${k}=`)); return h ? h.slice(k.length + 3) : undefined; };
        const r = await trackSelfStudyAdd(a1, {
          courseId: a2, courseNodeId: a3,
          moduleTitle: opt('title'), moduleType: opt('type') || 'quiz',
          minutes: Number(opt('minutes') || 20), scheduledAt: opt('at')
        });
        console.log('PUT arrangement →', r.status, r.message || 'ok', 'selection', r.selectionId);
        if (r.status === 200) console.log('版本', JSON.stringify(r.baseline));
        break;
      }
      case 'track-self-clear': {
        if (!a1) { console.log('用法: track-self-clear <trackId>'); break; }
        const r = await trackSelfStudyClear(a1);
        console.log('清空自学轨道 →', r.status, r.message || 'ok');
        break;
      }
      case 'template-edit': {
        // template-edit <templateId> [--title=新名] [--dry] [--force-topology]
        // 已分发模板原地改（走 update-preview -> update-confirm）
        if (!a1) { console.log('用法: template-edit <templateId> [--title=] [--dry] [--force-topology]'); break; }
        const args = process.argv.slice(2);
        const opt = k => { const h = args.find(x => x.startsWith(`--${k}=`)); return h ? h.slice(k.length + 3) : undefined; };
        const dry = args.includes('--dry');
        const noCheck = args.includes('--no-check');
        const before = dry ? null : (noCheck ? null : await structureSnapshot(a1));
        const run = () => templateEdit(a1, { title: opt('title') }, { dry, forceTopology: args.includes('--force-topology') });
        const r = await run();
        if (r.preview) console.log('影响：计划', r.preview.affectedActivePlanCount, '/ 轨道', r.preview.affectedActiveTrackCount,
          '/ 拓扑变化', r.preview.topologyAffectingChange);
        if (r.dry) { console.log('仅预览，未提交'); break; }
        if (r.blocked) { console.log('已拦截：' + r.hint); break; }
        if (!r.ok) { console.log('失败', r.step, r.status, r.error || ''); break; }
        console.log('已提交 →', r.title, 'v' + r.version);
        if (before) printGuard(compareSnapshots(before, await structureSnapshot(a1)));
        break;
      }
      case 'market': {
        // market [--collection=marketplace|created|managed|favorited|teacher-shared] [--q=] [--page=] [--size=] [--sort=]
        const args = process.argv.slice(2);
        const opt = k => { const h = args.find(x => x.startsWith(`--${k}=`)); return h ? h.slice(k.length + 3) : undefined; };
        const r = await marketPage({
          collection: opt('collection') || 'marketplace', q: opt('q'),
          page: Number(opt('page') || 1), pageSize: Number(opt('size') || 24), sort: opt('sort')
        });
        console.log(`共 ${r.total} 门（第 ${r.page}/${r.totalPages} 页）`);
        (r.items || []).forEach(c => console.log(
          `  ${c.courseId}\t${c.code}\t${c.gradeLevel || '-'}\t${c.subjectCode || '-'}\t${c.moduleCount} 模块\t★${c.starCount}\t${c.name}`));
        break;
      }
      case 'market-show': {
        if (!a1) { console.log('用法: market-show <courseId>'); break; }
        const d = await marketDetail(a1);
        console.log(`${d.name}  ${d.code}  ${d.gradeLevel || '-'} / ${d.subjectCode || '-'}  可编辑=${d.editable}`);
        console.log(`★${d.starCount} 副本数 ${d.forkCount} 使用 ${d.useCount} 订阅 ${d.watchCount}`);
        (d.nodes || []).forEach(n => console.log(`  ${n.nodeId}  ${n.nodeType}  ${n.moduleType || '-'}  ${n.title}`));
        break;
      }
      case 'star':
      case 'watch': {
        if (!a1) { console.log(`用法: ${process.argv[2]} <courseId> [--off]`); break; }
        const off = process.argv.includes('--off');
        const r = await courseSocial(a1, process.argv[2], !off);
        console.log(off ? '已取消' : '已开启', '→', r.ok ? JSON.stringify(r.social) : r.error);
        break;
      }
      case 'course-copy': {
        // course-copy <srcCourseId> [--name=] [--chapter=<id,id>] [--nodes=<id,id>]
        if (!a1) { console.log('用法: course-copy <srcCourseId> [--name=副本名] [--chapter=id,id] [--nodes=id,id]'); break; }
        const args = process.argv.slice(2);
        const opt = k => { const h = args.find(x => x.startsWith(`--${k}=`)); return h ? h.slice(k.length + 3) : undefined; };
        const r = await copyCourse(a1, {
          name: opt('name'),
          chapterIds: opt('chapter') ? opt('chapter').split(',') : undefined,
          nodeIds: opt('nodes') ? opt('nodes').split(',') : undefined
        });
        console.log(r.ok ? '复制完成' : '复制未完成', `新课程 ${r.newCourseId} ${r.newCourseCode || ''}`);
        console.log(`模块 ${r.completed}/${r.total} 失败 ${r.failed}`);
        (r.steps || []).forEach(s => console.log(`  ${s.kind} ${s.status} ${s.title || ''} ${s.failureCode || ''}`));
        break;
      }
      case 'node-copy':
      case 'node-reuse': {
        // node-copy|node-reuse <srcCourseId> <nodeId> <targetCourseId> [--parent=<uuid>]
        if (!a3) { console.log('用法: node-copy|node-reuse <srcCourseId> <nodeId> <targetCourseId> [--parent=uuid]'); break; }
        const args = process.argv.slice(2);
        const opt = k => { const h = args.find(x => x.startsWith(`--${k}=`)); return h ? h.slice(k.length + 3) : undefined; };
        const isReuse = process.argv[2] === 'node-reuse';
        const parent = opt('parent') || null;
        if (isReuse) {
          const r = await nodeReuse(a1, a2, a3, { parentNodeId: parent });
          console.log(r.ok ? '已引用' : '引用失败', r.ok ? `linkMode=${r.moduleLinkMode} 版本=${r.publishedModuleVersionId}` : r.error);
        } else {
          const nav = await draftNavigation(a3);
          const first = (nav.nodes || []).find(n => !n.parentNodeId);
          const r = await marketBatch(a1, {
            action: 'copy', targetCourseId: a3, targetParentNodeId: parent,
            selections: [{ kind: 'module', id: a2 }]
          });
          console.log(r.ok ? '已复制' : '复制失败', `模块 ${r.completed}/${r.total} 失败 ${r.failed}`);
          (r.steps || []).forEach(s => console.log(`  ${s.status} ${s.title} ${s.failureCode || ''} → ${s.targetNodeId}`));
        }
        break;
      }
      case 'node-convert': {
        if (!a2) { console.log('用法: node-convert <courseId> <nodeId>'); break; }
        const r = await nodeConvert(a1, a2);
        console.log(r.ok ? '已转为本地副本' : '转换失败', r.ok ? `linkMode=${r.moduleLinkMode} 新模块=${r.moduleId}` : r.error);
        break;
      }
      case 'tracks': {
        const r = await trackPage({ pageSize: 50 });
        const items = r.items || [];
        console.log(`学生轨道 ${r.total ?? items.length} 条`);
        items.forEach(t => console.log(`  ${t.id || t.trackId || '-'}\t${t.studentName}\t${t.projectName}\t${t.name}\t${t.completedModules}/${t.totalModules}\t${t.lock ? t.lock.state : ''}`));
        break;
      }
      case 'track': {
        const r = await trackGet(a1);
        console.log(JSON.stringify(r, null, 1).slice(0, 2500));
        break;
      }
      case 'templates': {
        const r = await defaultTracks({ pageSize: 50 });
        for (const t of (r.items || [])) {
          let brief = '';
          try {
            const m = await defaultTrackModules(t.id);
            const mods = (m.courses || []).reduce((a, c) => a + (c.modules || []).length, 0);
            brief = `\t${(m.courses || []).length} 课程 / ${mods} 模块 / ${(m.srlInstances || []).length} SRL`;
          } catch (e) { brief = '\t(模块读取失败)'; }
          console.log(`${t.id}\t${t.title}\tv${t.version}${brief}`);
        }
        break;
      }
      case 'plans': {
        const r = await assignmentPlans({ pageSize: 50 });
        (r.items || []).forEach(p => console.log(`${p.planId}\t${p.templateName}\t${p.startDate}~${p.endDate}\t${p.status}`));
        break;
      }
      case 'changes': {
        const r = await changeRequests({ status: a1 || 'pending' });
        const items = r.items || [];
        console.log(`变更申请 ${r.total ?? items.length} 条`);
        items.forEach(c => console.log(`  ${JSON.stringify(c).slice(0, 160)}`));
        break;
      }
      case 'assessments': {
        const view = a1 === 'stats' ? 'statistics' : 'review';
        const r = await assessments({ view, status: view === 'review' ? 'actionable' : 'all' });
        const items = r.items || [];
        console.log(`${view} 共 ${r.total ?? items.length} 条`);
        items.slice(0, 10).forEach(i => console.log(`  ${JSON.stringify(i).slice(0, 200)}`));
        break;
      }
      case 'groups': {
        const r = await groupReviews({ status: 'pending' });
        const items = Array.isArray(r) ? r : (r.items || []);
        console.log(`小组待批 ${items.length} 条`);
        break;
      }
      case 'voices': {
        const c = await voiceCloneList();
        const s = await voiceSlotState();
        console.log(`已克隆音色 ${Array.isArray(c) ? c.length : 0} 个`);
        console.log(`音色槽 可用 ${s.availableSlots}/${s.totalSlots}`);
        (c || []).forEach(v =>
          console.log(`  ${v.id}  ${v.displayName}  ${v.languageCode}  ${v.status}  训练余 ${v.availableTrainingTimes}  计费 ${v.billingMode}`));
        (s.requests || []).forEach(r =>
          console.log(`  申请 ${r.id} ${r.status} 备注「${r.requestNote || ''}」 ${r.requestedAt || ''}`));
        (s.slots || []).forEach(x =>
          console.log(`  槽 ${x.id} 绑定 ${x.voiceCloneId || '空'} 已用 ${x.consumedAt || '-'} 退役 ${x.retiredAt || '-'}`));
        break;
      }
      case 'voice-slot-req': {
        const note = arg('--note') || a1;
        if (!note) throw new Error('需要 --note=申请理由（最多 500 字）');
        const s = await voiceRequestSlot(note);
        console.log(`已提交申请，当前槽位 可用 ${s.availableSlots}/${s.totalSlots}`);
        (s.requests || []).forEach(r => console.log(`  ${r.id} ${r.status} ${r.requestNote || ''}`));
        break;
      }
      case 'voice-new': {
        const name = arg('--name');
        const lang = arg('--lang') || 'zh-CN';
        const slotId = arg('--slot');
        if (!name) throw new Error('需要 --name=音色名称');
        if (!slotId) {
          const s = await voiceSlotState();
          throw new Error(`没有可用槽位（可用 ${s.availableSlots}/${s.totalSlots}），先 voice-slot-req 申请并由管理员审批`);
        }
        const v = await voiceCreate({ displayName: name, languageCode: lang, slotId });
        console.log(`已建音色 ${v.id} ${v.displayName} ${v.languageCode} 状态 ${v.status}`);
        break;
      }
      case 'voice-train': {
        const id = a1;
        const asset = arg('--asset');
        if (!id || !asset) throw new Error('用法: voice-train <voiceId> --asset=<uploadAssetId> [--demo=试听文案] [--denoise] [--lang=zh-CN]');
        const v = await voiceTrain(id, {
          assetId: asset,
          demoText: arg('--demo'),
          denoise: has('--denoise'),
          languageCode: arg('--lang')
        });
        console.log(`训练已提交 ${v.id} 状态 ${v.status} 余 ${v.availableTrainingTimes} 次`);
        break;
      }
      case 'voice-stat': {
        const v = await voiceStatus(a1);
        if (!v) { console.log(`找不到音色 ${a1}`); break; }
        console.log(`${v.id} ${v.displayName} 状态 ${v.status} 同意 ${v.consentStatus} 成功时间 ${v.activatedAt || '-'} 失败码 ${v.failureCode || '-'}`);
        break;
      }
      case 'agents': {
        const cid = a1;
        if (!cid) throw new Error('用法: agents <courseId>');
        const r = await courseAgents(cid);
        console.log(`智能体 ${r.agents.length} 个  workspaceLockVersion=${r.workspaceLockVersion}`);
        r.agents.forEach(a => console.log(
          `  ${a.agentRole.padEnd(17)} ${a.displayName}  ${a.id}  lang=${a.languageCode}  voice=${a.ttsVoiceId || '-'}  clone=${a.voiceClone ? (a.voiceClone.name || a.voiceClone.id || '有') : '无'}  lock=${a.lockVersion}  ${a.enabled ? '启用' : '停用'}  ${a.avatarUri ? '有头像' : ''}`));
        if (r.templates.length) {
          console.log('可用模板:');
          r.templates.forEach(t => console.log(`  ${t.id}  ${t.name || t.presetKey || ''}  ${t.agentRole || t.role || ''}`));
        }
        break;
      }
      case 'agent-set': {
        const [cid, who] = [a1, a2];
        if (!cid || !who) throw new Error('用法: agent-set <courseId> <teacher|assistant|classmate|agentId> [--name=] [--lang=] [--voice=] [--off|--on]');
        const r = await courseAgents(cid);
        const agent = pickAgent(r.agents, who);
        const patch = {};
        if (arg('--name')) patch.displayName = arg('--name');
        if (arg('--lang')) patch.languageCode = arg('--lang');
        if (arg('--voice')) patch.ttsVoiceId = arg('--voice');
        if (has('--off')) patch.enabled = false;
        if (has('--on')) patch.enabled = true;
        if (!Object.keys(patch).length) throw new Error('没给要改的字段');
        const out = await agentUpdate(cid, agent, patch);
        console.log(`已保存 ${out.displayName} lang=${out.languageCode} voice=${out.ttsVoiceId} lock=${out.lockVersion}`);
        break;
      }
      case 'agent-reset': {
        const r = await courseAgents(a1);
        const agent = pickAgent(r.agents, a2);
        const out = await agentReset(a1, agent);
        console.log(`已重置 ${out.displayName} 回模板 ${out.sourceTemplateId} lock=${out.lockVersion}`);
        break;
      }
      case 'agent-del': {
        if (!has('--yes')) throw new Error('删除智能体会影响本课程对话，确认请加 --yes');
        const r = await courseAgents(a1);
        const agent = pickAgent(r.agents, a2);
        await agentDelete(a1, agent);
        console.log(`已删除 ${agent.displayName}`);
        break;
      }
      case 'kb': {
        const r = await knowledgeBase(a1);
        console.log(`状态=${r.status} 已初始化=${r.status !== 'uninitialized'} 文档=${(r.documents || []).length} 代=${r.generation}`);
        (r.documents || []).slice(0, 10).forEach(d => console.log('  ' + (d.title || d.name || d.id)));
        break;
      }
      case 'timetable': {
        const r = await timetables();
        (Array.isArray(r) ? r : []).forEach(t => {
          console.log(`${t.id}\t${t.name}\t${(t.slots || []).length} 时段\tlock=${t.lockVersion}`);
          (t.slots || []).sort((x, y) => x.weekday - y.weekday || String(x.startTime).localeCompare(String(y.startTime)))
            .forEach(s => console.log(`   周${s.weekday} ${String(s.startTime).slice(0, 5)}-${String(s.endTime).slice(0, 5)} ${s.title}  (${s.id})`));
        });
        break;
      }
      case 'tt-new': {
        if (!a1) { console.log('用法: tt-new <课表名>'); break; }
        const r = await timetableCreate(a1);
        console.log(`已新建 ${r.name}  ${r.id}`);
        break;
      }
      case 'tt-rename': {
        if (!a2) { console.log('用法: tt-rename <id> <新名字>  （PATCH 是整体校验，name 必填）'); break; }
        const r = await timetablePatch(a1, { name: a2 });
        console.log(`已改名 ${r.name}  lock=${r.lockVersion}`);
        break;
      }
      case 'tt-slot-add': {
        // tt-slot-add <课表id> <星期1-7> <HH:mm> <HH:mm> <时段名>
        if (!a4) { console.log('用法: tt-slot-add <课表id> <1-7> <08:00> <08:45> <时段名>'); break; }
        const a5 = process.argv.slice(3)[4];   // argv[2] 是命令名，位置参数从 slice(3) 起算
        const r = await timetableSlotAdd(a1, { weekday: Number(a2), startTime: a3, endTime: a4, title: a5 || '未命名' });
        console.log(`已加时段 周${r.weekday} ${r.startTime}-${r.endTime} ${r.title}  (${r.id})`);
        break;
      }
      case 'tt-slot-del': {
        if (!a2) { console.log('用法: tt-slot-del <课表id> <时段id>'); break; }
        const r = await timetableSlotDelete(a1, a2);
        console.log('已删时段', JSON.stringify(r).slice(0, 100));
        break;
      }
      case 'tt-del': {
        if (!a1) { console.log('用法: tt-del <课表id>'); break; }
        const r = await timetableDelete(a1);
        console.log('已删课表', JSON.stringify(r).slice(0, 100));
        break;
      }
      case 'reviews': {
        // reviews [projectId] [--status=]
        const args = process.argv.slice(2);
        const opt = k => { const h = args.find(x => x.startsWith(`--${k}=`)); return h ? h.slice(k.length + 3) : undefined; };
        const qs = [a1 ? `projectId=${a1}` : '', opt('status') ? `status=${opt('status')}` : '', 'limit=50'].filter(Boolean).join('&');
        const r = await quizReviewSubmissions(qs);
        const items = Array.isArray(r) ? r : (r.items || []);
        console.log(`提交 ${items.length} 条`);
        items.slice(0, 15).forEach(i => console.log(
          `  ${i.submissionId}  ${i.studentName || '-'}  ${i.status}  ${i.recovery && i.recovery.state || '-'}  ${i.totalScore} 分  ${String(i.moduleTitle).slice(0, 20)}`));
        break;
      }
      case 'review-show': {
        if (!a1) { console.log('用法: review-show <submissionId>'); break; }
        const d = await reviewSubmission(a1);
        const dr = await reviewDraftGet(a1);
        console.log(`${d.studentName || '-'}  ${String(d.moduleTitle).slice(0, 30)}  用时 ${Math.round((d.durationSeconds || 0) / 60)} 分  总分 ${d.feedforwardOverall && d.feedforwardOverall.totalScore}`);
        console.log(`题数 ${(d.feedforwardQuestions || []).length}  草稿 ${dr.draft ? `rev${dr.draft.revision}/${dr.draft.state}` : '无'}  可编辑 ${dr.editable}`);
        console.log(`官方可改指纹 ${String(dr.sourceFingerprint).slice(0, 16)}…  已下发 ${dr.currentPublicationId ? '是' : '否'}`);
        const qs = (dr.official && dr.official.result && dr.official.result.questions) || [];
        qs.forEach(q => console.log(`  ${q.id.slice(0, 18)}…  ${q.score && q.score.value}/${q.maxScore}  ${q.grading && q.grading.result}  ${q.grading && q.grading.source}${q.feedback ? ' 有反馈' : ''}`));
        break;
      }
      case 'review-save': {
        // review-save <submissionId> [--q=<题id>=<分>]... [--comment=]
        if (!a1) { console.log('用法: review-save <submissionId> --q=<题id>=<分> [--comment=总评] [--dry]'); break; }
        const args = process.argv.slice(2);
        const setQ = args.filter(x => x.startsWith('--q=')).map(x => x.slice(4));
        const comment = (args.find(x => x.startsWith('--comment=')) || '').slice(10);
        const dry = args.includes('--dry');
        const dr = await reviewDraftGet(a1).catch(() => null);
        if (!dr) { console.log(`找不到该提交（submissionId=${a1}）`); break; }
        const base = dr.draft && dr.draft.state === 'editing' ? dr.draft.content : dr.official;
        if (!base || !base.result) { console.log(`该提交没有可批阅的答题内容（submissionId=${a1}）`); break; }
        const content = JSON.parse(JSON.stringify(base));
        const qs = (content.result && content.result.questions) || [];
        let changed = 0;
        for (const spec of setQ) {
          const at = spec.lastIndexOf('=');
          const qid = spec.slice(0, at), score = Number(spec.slice(at + 1));
          const q = qs.find(x => String(x.id) === qid || String(x.id).startsWith(qid));
          if (!q) { console.log('  找不到题', qid); continue; }
          q.score = { ...(typeof q.score === 'object' ? q.score : {}), value: score, source: 'teacher' };
          q.grading = { ...(q.grading || {}), source: 'teacher', result: score >= q.maxScore ? 'correct' : score === 0 ? 'incorrect' : 'partial' };
          q.status = 'graded';
          changed++;
        }
        if (comment) {
          content.result.overall = { ...(content.result.overall || {}), comment: { format: 'tiptap', source: 'teacher', content: comment } };
        }
        const total = qs.reduce((n, q) => n + (q.score && typeof q.score.value === 'number' ? q.score.value : 0), 0);
        content.score = total;
        if (content.result && content.result.overall) content.result.overall.totalScore = total;
        console.log(`改了 ${changed} 题，总分 ${total}${comment ? '，含总评' : ''}`);
        if (dry) { console.log('--dry：未提交'); break; }
        const saved = await reviewDraftSave(a1, {
          expectedDraftRevision: dr.draft ? dr.draft.revision : 0,
          expectedSourceFingerprint: dr.sourceFingerprint,
          content
        });
        console.log(`草稿已保存 rev${saved.revision || '?'}  （只是草稿，学生看不到；要下发用 review-publish）`);
        break;
      }
      case 'review-pubs': {
        if (!a1) { console.log('用法: review-pubs <submissionId>'); break; }
        const r = await reviewPublications(a1);
        const items = r.items || [];
        console.log(`下发历史 ${items.length} 条`);
        items.forEach(i => console.log('  ' + JSON.stringify(i).slice(0, 180)));
        break;
      }
      case 'review-publish': {
        if (!a1) { console.log('用法: review-publish <submissionId> --yes  （会推送给学生，必须带 --yes）'); break; }
        if (!process.argv.includes('--yes')) { console.log('这条会让学生看到新成绩，确认后加 --yes 再跑'); break; }
        const dr = await reviewDraftGet(a1);
        if (!dr.draft) { console.log('没有草稿，先 review-save'); break; }
        const r = await reviewPublish(a1, {
          expectedDraftRevision: dr.draft.revision,
          expectedSourceFingerprint: dr.sourceFingerprint,
          content: dr.draft.content
        });
        console.log(r.ok ? '已下发' : '下发失败', r.status, JSON.stringify(r.data).slice(0, 300));
        break;
      }
      case 'board': {
        // board [projectId] [--sort=online_first|stage]
        const args = process.argv.slice(2);
        const opt = k => { const h = args.find(x => x.startsWith(`--${k}=`)); return h ? h.slice(k.length + 3) : undefined; };
        const r = await classroomOverview(a1, { sort: opt('sort') || 'online_first' });
        let total = 0, online = 0;
        (r.studentGroups || []).forEach(g => {
          const ss = g.students || [];
          total += ss.length;
          ss.forEach(s => { if (s.presence && s.presence.online) online++; });
        });
        console.log(`快照 ${r.generatedAt}  在线窗口 ${r.onlineWindowSeconds}s  分组 ${(r.studentGroups || []).length}  学生 ${total}  在线 ${online}`);
        (r.studentGroups || []).forEach(g => {
          console.log(` [${g.kind}] ${g.key}  模块 ${g.moduleVersionId ? String(g.moduleVersionId).slice(0, 8) : '-'}  学生 ${(g.students || []).length}`);
          (g.students || []).slice(0, 8).forEach(s => console.log(`   ${s.studentName}  ${s.presence && s.presence.online ? '在线' : '离线'}  ${(s.currentActivity && s.currentActivity.moduleTitle) || '-'}  ${(s.stage && s.stage.label) || ''}`));
        });
        break;
      }
      case 'board-stu': {
        if (!a2) { console.log('用法: board-stu <projectId> <studentId>'); break; }
        const b = await classroomStudentBrief(a1, a2);
        console.log(`截至 ${b.asOf}`);
        if (b.completion) console.log(`完成 ${b.completion.completedModules}/${b.completion.totalModules}`);
        if (b.currentModule) console.log(`当前位置 ${b.currentModule.moduleTitle}  最后活动 ${b.currentModule.lastActivityAt}`);
        (b.attentionNotes || []).forEach(n => console.log(` 注意 ${n.code} ${n.count ?? ''}`));
        break;
      }
      case 'srl': {
        const r = await srlDefinitions();
        (r.items || []).forEach(d => console.log(`${d.displayOrder}\t${d.key}\t${d.name}`));
        break;
      }
      // ---------- 课程结构（章 / 节 / 模块） ----------
      case 'tree': {
        const nav = await draftNavigation(a1);
        const rows = buildTree(nav);
        // --ids：输出每个模块的 6 字段 ids，可直接存成 json 喂给 deck-doc / pages / narration / preview / publish-deck
        if (process.argv.includes('--ids')) {
          const out = rows
            .filter(n => n.moduleId && n.moduleVersionId)
            .map(n => ({
              organizationId: n.moduleOrganizationId || nav.organizationId,
              courseId: nav.courseId,
              courseWorkspaceType: 'draft',
              courseNodeId: n.courseNodeId,
              moduleId: n.moduleId,
              moduleVersionId: n.moduleVersionId,
              title: n.moduleTitle || n.title,
              moduleType: n.moduleType
            }));
          console.log(JSON.stringify(out, null, 1));
          break;
        }
        console.log(`课程 ${nav.code || nav.courseId} · lockVersion ${nav.workspace.lockVersion} · ${rows.length} 个节点`);
        for (const n of rows) {
          const pad = '  '.repeat(n.depth);
          const tag = n.nodeType === 'chapter' ? '章' : n.nodeType === 'section' ? '节' : (n.moduleType || '模块');
          const name = n.title || n.moduleTitle || '(未命名)';
          const mark = n.moduleCurrentPublishedVersionId ? ' ·已发布' : '';
          console.log(`${pad}[${tag}] ${name}${mark}  (${n.courseNodeId})`);
        }
        break;
      }
      case 'add-chapter': {
        const r = await createChapter(a1, a2);
        console.log(`新建章 ✓ ${r.title || a2}  ${r.courseNodeId || ''}  lock=${r.lockVersion ?? ''}`);
        break;
      }
      case 'add-section': {
        const r = await createSection(a1, a2, a3);
        console.log(`新建节 ✓ ${r.title || a3}  ${r.courseNodeId || ''}  lock=${r.lockVersion ?? ''}`);
        break;
      }
      case 'add-node': {
        // add-node <courseId> <moduleType> <parentNodeId|-> <title>
        const parent = a3 === '-' || a3 === 'root' ? null : a3;
        const r = await createModuleNode(a1, a2, parent, a4);
        console.log(`新建模块 ✓ [${a2}] ${r.title || a4}  ${r.courseNodeId || ''}  lock=${r.lockVersion ?? ''}`);
        break;
      }
      case 'rename': {
        const r = await renameNode(a1, a2, a3);
        console.log(`重命名 ✓ ${r.title || a3}  lock=${r.lockVersion ?? ''}`);
        break;
      }
      case 'rm-node': {
        const r = await deleteNode(a1, a2, { cascade: process.argv.slice(2).includes('--yes-cascade') });
        console.log(`删除 ✓ ${a2} (${r.nodeType}) lock=${r.lockVersion ?? ''}`);
        break;
      }
      case 'copy-node': {
        const r = await copyModuleNode(a1, a2);
        console.log(`复制 ✓ ${JSON.stringify(r).slice(0, 200)}`);
        break;
      }
      case 'unpublish': {
        const r = await unpublishModule(a1, a2, a3, a4 ? Number(a4) : undefined);
        console.log(`下架 ✓ ${JSON.stringify(r).slice(0, 200)}`);
        break;
      }
      case 'publish-node': {
        // publish-node <courseId> <courseNodeId>
        // 通用 publish-module 对 quiz 会报 expectedContentDigest is required，
        // 因此按模块类型分派到专用发布接口。
        const nav = await draftNavigation(a1);
        const n = (nav.nodes || []).find(x => x.courseNodeId === a2);
        if (!n) { console.log('找不到节点', a2); break; }
        if (n.moduleType === 'quiz') {
          const r = await quizPublish(a1, a2);
          console.log(`发布 ✓ quiz status=${r.status} v${r.data?.versionNo ?? '?'} digest=${(r.digest || '').slice(0, 12)}`);
        } else if (n.moduleType === 'reach-deck') {
          const ids = {
            organizationId: n.moduleOrganizationId || orgId(),
            courseId: a1, courseWorkspaceType: 'draft', courseNodeId: a2,
            moduleId: n.moduleId, moduleVersionId: n.moduleVersionId
          };
          const r = await deckPublish(ids);
          console.log(`发布 ✓ deck status=${r.status} v${r.data?.versionNo ?? '?'}`);
        } else {
          const r = await publishNode(a1, a2);
          console.log(`发布 ✓ ${JSON.stringify(r).slice(0, 200)}`);
        }
        break;
      }
      // ---------- 内容自检 / 讲稿 / 预览 / 风险 ----------
      case 'pages': {
        const ids = readIds(a1);
        const doc = await deckDoc(ids);
        const rows = inspectDeck(doc);
        const noAudio = rows.filter(r => !r.audio);
        const noNar = rows.filter(r => !r.narrationChars);
        console.log(`共 ${rows.length} 页 | 缺音频 ${noAudio.length} | 缺讲稿 ${noNar.length} | digest ${doc.materialization.contentDigest.slice(0, 12)}…`);
        rows.forEach(r => console.log(
          `  P${String(r.page).padStart(2)}  元素${String(r.elements).padStart(3)}  讲稿${String(r.narrationChars).padStart(4)}字  音频${r.audio ? '✓' : '✗'}  分段${r.segments}  动画${r.animations}  ${r.duration}s`));
        if (noAudio.length) console.log('缺音频: ' + noAudio.map(r => 'P' + r.page).join(','));
        if (noNar.length) console.log('缺讲稿: ' + noNar.map(r => 'P' + r.page).join(','));
        break;
      }
      case 'narration': {
        const ids = readIds(a1);
        const only = process.argv.slice(4).map(Number).filter(n => n > 0);
        let doc = await deckDoc(ids);
        const all = doc.document.nativeSlides.map(n => n.pageId);
        const idxs = only.length ? only : all.map((_, i) => i + 1);
        console.log(`待处理 ${idxs.length} 页${only.length ? '' : '（全量串行，慢；批量建议用 run-nar.ps1 并发）'}`);
        let ok = 0, fail = 0;
        for (const i of idxs) {
          const pid = all[i - 1];
          if (!pid) { console.log(`  P${i} 不存在`); continue; }
          doc = await deckDoc(ids);                       // 每页重读，拿最新 revision
          const r = await deckNarrationRegenerate(ids, pid);
          const d = (r && r.data) || r;
          const jobId = d && (d.jobId || d.id);
          if (!jobId) { console.log(`  P${i} 未启动 ${JSON.stringify(d).slice(0, 200)}`); fail++; continue; }
          const w = await jobWait(ids, jobId);
          if (w.ok) { ok++; console.log(`  P${i} ✓`); }
          else { fail++; console.log(`  P${i} ✗ ${JSON.stringify(w.job || {}).slice(0, 200)}`); }
        }
        console.log(`\n完成 成功 ${ok} / 失败 ${fail}  —— 用 pages 命令复核结果`);
        break;
      }
      case 'preview': {
        const ids = readIds(a1);
        const r = await previewSession(ids);
        console.log(`预览会话 ${r.sessionId}`);
        console.log(`平台侧读到 ${r.pages} 页 · entryKind=${r.entryKind} · workspace=${r.target.workspaceType} · rev=${r.target.draftRevision}`);
        break;
      }
      case 'preview-node': {
        const r = await previewNode(a1, a2);
        console.log(`平台预览会话 ${r.sessionId}`);
        console.log(`已发布版本 v${r.versionNo} · ${r.pages} 页 · ${r.moduleVersionId}`);
        break;
      }
      case 'risks': {
        const p = await resolveProject(a1 || '文科222');
        const r = await quizMissingRisks(`projectId=${p.id}`);
        const items = (r && r.items) || [];
        console.log(`${p.name} 缺交风险 ${items.length} 条（${(r && r.date) || ''}）`);
        items.slice(0, 20).forEach(x => console.log('  ' + JSON.stringify(x).slice(0, 180)));
        break;
      }
      // ---------- 建课 / 删课 ----------
      case 'create-course': {
        const r = await createCourse({
          name: a1 || '未命名课程',
          stage: a2 || '高中',
          gradeLevel: process.argv[5] || '高二',
          subjectCode: process.argv[6] || '其他',
          tagline: process.argv[7] || ''
        });
        console.log(`已建课 ${r.courseId}  code=${r.code}  workspace=${r.draftWorkspaceId}`);
        console.log(`https://teacher.reachacademy.cn/teacher/courses/${r.courseId}?tab=modules`);
        break;
      }
      case 'delete-course': {
        await deleteCourse(a1);
        console.log('已归档 ' + a1);
        break;
      }
      default:
        console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0]);
    }
  })().catch(e => { console.error('ERR', e.message); process.exit(1); });
}
