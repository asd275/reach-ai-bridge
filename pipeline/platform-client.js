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

async function call(tool, payload, timeout = 90000) {
  const r = await fetch(`${BRIDGE}/tool/${tool}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...payload, timeout })
  });
  const j = await r.json();
  if (!j.ok) throw new Error(`${tool} 失败: ${j.error || JSON.stringify(j).slice(0, 200)}`);
  return j.result;
}

/** 通用 API 调用：在页面上下文里 fetch */
async function api(reqPath, { method = 'GET', body, headers = {}, timeout = 90000 } = {}) {
  const payload = { path: reqPath, method, maxMs: timeout };
  if (body !== undefined) payload.body = typeof body === 'string' ? body : JSON.stringify(body);
  if (Object.keys(headers).length) payload.headers = headers;
  const res = await call('api', payload, timeout + 30000);
  return res;   // { status, data, ... }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- 课程 ----------
const courseGet = id => api(`/api/teacher/courses/${id}`);
const courseList = () => api('/api/teacher/courses');
const courseStructurePut = (courseId, nodes, expectedLockVersion) =>
  api(`/api/portal/teacher/courses/${courseId}/structure`, {
    method: 'PUT', body: { nodes, expectedLockVersion }
  });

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

module.exports = {
  api, courseGet, courseList, courseStructurePut,
  deckQS, deckDoc, deckPublish, deckNarrationRegenerate, jobWait,
  quizDraft, quizPublish
};

// ---------------- CLI ----------------
if (require.main === module) {
  const [cmd, a1, a2] = process.argv.slice(2);
  const readIds = f => JSON.parse(fs.readFileSync(f, 'utf8')).ids;
  (async () => {
    switch (cmd) {
      case 'course': {
        const r = await courseGet(a1);
        console.log(JSON.stringify(r.data || r, null, 1).slice(0, 3000));
        break;
      }
      case 'courses': {
        const r = await courseList();
        const list = (r.data && (r.data.items || r.data.courses || r.data)) || r;
        (Array.isArray(list) ? list : []).forEach(c =>
          console.log(`${c.id || c.courseId}\t${c.title || c.name}\t${c.subject || ''}`));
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
        const mf = JSON.parse(fs.readFileSync(a2, 'utf8'));
        const order = mf.nodes.map(n => {
          const h = (n.title.match(/第\s*(\d+)\s*课时/) || [])[1];
          return { ...n, hour: h ? +h : 999, phase: n.moduleType === 'quiz' ? 1 : 0 };
        }).sort((x, y) => (x.hour - y.hour) || (x.phase - y.phase) || (x.sortKey - y.sortKey));
        const nodes = order.map((n, i) => ({
          courseNodeId: n.courseNodeId, nodeType: n.nodeType,
          parentNodeId: null, sortKey: (i + 1) * 1024
        }));
        const r = await api(`/api/portal/teacher/courses/${a1}/structure`, {
          method: 'PUT', body: { nodes, expectedLockVersion: mf.lockVersion }
        });
        console.log(`status=${r.status} lockVersion→${r.data?.lockVersion}`);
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
      default:
        console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0]);
    }
  })().catch(e => { console.error('ERR', e.message); process.exit(1); });
}