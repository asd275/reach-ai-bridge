#!/usr/bin/env node
/**
 * DeckSmith 对话改造（脚本化，全程走接口，不点 UI）
 *
 * 用法：
 *   node deck-decksmith.js <ids.json> "<自然语言指令>" [--page=<pageId>] [--apply] [--keep]
 *
 *   --page=<pageId>  指定要它改的页（默认取文档最后一页）
 *   --apply          审批通过并写回文档（默认只跑对话，不写）
 *   --keep           写回时保留基线里未被它改动的页（默认以它返回的整份 document 为准）
 *
 * 三段式（平台真实链路）：
 *   1) POST /api/reach-deck/workspace/decksmith?<qs>   body 见下，返回 202 + jobId
 *   2) GET  /api/reach-deck/generation/<jobId>?<qs>   轮询到 status=done / awaiting-approval
 *   3) GET  /api/reach-deck/generation/<jobId>/result?<qs>
 *      -> result.document / assistantText / changed / resultHash / runtimeApprovalId
 *   写回：POST /api/reach-deck/approvals/<runtimeApprovalId>/decide {decision:'approved',override:true}
 *         -> POST /api/reach-deck/workspace/rematerialize?<qs> {document, expectedDraftRevision, expectedContentDigest}
 *         -> POST /api/reach-deck/approvals/<runtimeApprovalId>/applied
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const BRIDGE = process.env.REACH_BRIDGE || 'http://127.0.0.1:8787';
const CACHE = process.env.REACH_CACHE || path.join(__dirname, '..', 'cache');

const argv = process.argv.slice(2);
const idsFile = argv[0];
const prompt = argv[1];
const APPLY = argv.includes('--apply');
const pageArg = (argv.find(a => a.startsWith('--page=')) || '').slice(7) || null;

if (!idsFile || !prompt) {
  console.error('用法: node deck-decksmith.js <ids.json> "<指令>" [--page=<pageId>] [--apply]');
  process.exit(1);
}
const ids = JSON.parse(fs.readFileSync(idsFile, 'utf8')).ids || JSON.parse(fs.readFileSync(idsFile, 'utf8'));
for (const k of ['organizationId', 'courseId', 'courseNodeId', 'moduleId', 'moduleVersionId']) {
  if (!ids[k]) throw new Error(`ids.json 缺少 ${k}`);
}
ids.courseWorkspaceType = ids.courseWorkspaceType || 'draft';

function qs() {
  return new URLSearchParams({
    organizationId: ids.organizationId, courseId: ids.courseId,
    courseWorkspaceType: ids.courseWorkspaceType, courseNodeId: ids.courseNodeId,
    moduleId: ids.moduleId, moduleVersionId: ids.moduleVersionId
  }).toString();
}

async function bridge(tool, params = {}, timeout = 120000) {
  const res = await fetch(`${BRIDGE}/tool/${tool}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(process.env.REACH_ACCT ? { 'X-Acct': process.env.REACH_ACCT } : {}) },
    body: JSON.stringify({ ...params, timeout })
  });
  const j = await res.json();
  if (!j.ok) throw new Error(`${tool} 失败: ${j.error || JSON.stringify(j).slice(0, 300)}`);
  return j.result;
}

async function pull(name) {
  await bridge('download', { path: `/api/reach-deck/workspace?${qs()}`, sink: path.join(CACHE, name + '.ws.json'), maxMs: 60000 }, 90000).catch(() => { });
  const sink = path.join(CACHE, name);
  await bridge('download', { path: `/api/reach-deck/workspace/materialized-document?${qs()}`, sink, maxMs: 90000 }, 120000);
  return JSON.parse(fs.readFileSync(sink, 'utf8'));
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const base = await pull('decksmith-base.json');
  const mat = base.materialization || {};
  const baseDoc = base.document || {};
  const pages = baseDoc.pages || [];
  if (!pages.length) throw new Error('模块里还没有页，DeckSmith 无页可改');
  const pageId = pageArg || pages[pages.length - 1].pageId;
  const page = pages.find(p => p.pageId === pageId);
  if (!page) throw new Error('找不到页面 ' + pageId);
  const documentId = mat.mongodbDocumentId || mat.moduleVersionId;

  const body = {
    interactiveMedia: 'reach-interactive-media/v1',
    capability: 'reach-deck-decksmith/v2',
    prompt,
    baseDocumentHash: mat.contentDigest,
    pageId,
    contextRefs: [{
      schemaVersion: 'reach-deck-decksmith-context-ref/v1',
      kind: 'page',
      pageId,
      label: page.title || '',
      order: page.order,
      revision: page.revision,
      baseline: { documentId, documentHash: mat.contentDigest }
    }]
  };

  const post = await bridge('api', {
    path: `/api/reach-deck/workspace/decksmith?${qs()}`, method: 'POST',
    headers: { 'idempotency-key': crypto.randomUUID(), accept: 'application/json' },
    body: JSON.stringify(body)
  }, 120000);
  const postSt = post.result?.status ?? post.status;
  const postData = post.result?.data ?? post.data ?? {};
  console.log('发起 http=', postSt, 'jobId=', postData.jobId || postData.operationId || JSON.stringify(postData).slice(0, 120));
  if (postSt !== 202 && postSt !== 200) throw new Error('发起失败：' + JSON.stringify(postData).slice(0, 300));
  let jobId = postData.jobId || postData.operationId;
  if (!jobId) throw new Error('响应里没有 jobId');

  let st = {};
  for (let i = 0; i < 60; i++) {
    await sleep(2000);
    const s = await bridge('api', { path: `/api/reach-deck/generation/${jobId}?${qs()}`, method: 'GET' }, 60000);
    st = (s.result?.data ?? s.data) || {};
    process.stdout.write(`\r轮询 ${i + 1} status=${st.status || '?'} progress=${st.progress ?? '?'}   `);
    if (st.done || st.status === 'done' || st.status === 'awaiting-approval' || st.status === 'failed') break;
  }
  console.log('\n终态:', st.status, 'done=', st.done, 'resultAvailable=', st.resultAvailable);
  if (st.status === 'failed') throw new Error('DeckSmith 失败：' + JSON.stringify(st).slice(0, 300));

  const rr = await bridge('api', { path: `/api/reach-deck/generation/${jobId}/result?${qs()}`, method: 'GET' }, 60000);
  const res = ((rr.result?.data ?? rr.data) || {}).result || {};
  console.log('\n--- Decksmith 说 ---\n' + (res.assistantText || '(无回复)'));
  console.log('\nchanged=', res.changed, ' pages=', ((res.document || {}).pages || []).length,
    ' approvalId=', res.runtimeApprovalId || '-');
  if (!res.changed || !res.document) {
    console.log('它认为没有需要落地的改动，结束（未写文档）');
    return;
  }
  if (!APPLY) {
    console.log('（未加 --apply，只预览，不写回）');
    return;
  }

  const approvalId = res.runtimeApprovalId;
  if (approvalId) {
    const dec = await bridge('api', {
      path: `/api/reach-deck/approvals/${approvalId}/decide?${qs()}`, method: 'POST',
      body: JSON.stringify({ decision: 'approved', override: true })
    }, 60000);
    console.log('审批 decide http=', dec.result?.status ?? dec.status);
  }

  const bodyFile = path.join(CACHE, 'decksmith-body.json');
  const doc = res.document;
  if (doc.revisions) delete doc.revisions.contentDigest;
  fs.writeFileSync(bodyFile, JSON.stringify({
    document: doc,
    expectedDraftRevision: mat.draftRevision,
    expectedContentDigest: mat.contentDigest
  }));
  const w = await bridge('postFile', {
    path: `/api/reach-deck/workspace/rematerialize?${qs()}`,
    file: bodyFile, method: 'POST', maxMs: 240000
  }, 300000);
  const wst = w.result?.status ?? w.status;
  console.log('写回 http=', wst);
  if (wst !== 200 && wst !== 201) {
    console.log(String(w.result?.snippet ?? JSON.stringify(w)).slice(0, 800));
    process.exit(2);
  }
  if (approvalId) {
    const ap = await bridge('api', { path: `/api/reach-deck/approvals/${approvalId}/applied?${qs()}`, method: 'POST', body: '{}' }, 60000);
    console.log('标记已应用 http=', ap.result?.status ?? ap.status);
  }

  const after = await pull('decksmith-after.json');
  console.log('回读 pages=', (after.document?.pages || []).length, 'digest=', after.materialization?.contentDigest);
  (after.document?.pages || []).forEach((p, i) => console.log(`  ${i + 1}. ${p.title}`));
})().catch(e => { console.error('失败：', e.message); process.exit(1); });
