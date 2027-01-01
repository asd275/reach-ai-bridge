#!/usr/bin/env node
/**
 * 无垠学堂 · 测验题目 Word 批量导入（全链路实测版，2026-12-08）
 *
 * 官方通道（不是模拟点击）：
 *   1) POST /api/teacher/word-import/upload?courseId&courseNodeId&filename   —— 传 .docx
 *   2) POST /api/ai-runtime/word-import/runs                                 —— 启动解析
 *   3) GET  /api/ai-runtime/word-import/runs/{runId}                         —— 轮询
 *   4) POST /api/portal/teacher/courses/{c}/nodes/{n}/quiz/word-import/apply —— 落库
 *   5) PUT  /api/teacher/quiz/courses/{c}/nodes/{n}/draft                    —— 直接改草稿 / 回滚
 *
 * 三个硬门槛（踩过的坑，别再来一遍）：
 *   A. runs 必须带 paperIdentityContract:"quiz-paper-identity/v1"，否则 409 target-unavailable。
 *   B. paperId 用草稿里的真 uuid（GET draft → data.content.paper_id），"primary" 只是首存默认值。
 *   C. questions 每道必须带 points，否则 400 missing-points。apply 还会核验 run.paperId === 草稿 paperId。
 *
 * 读大响应一律走 download（api 收 289KB 会堵死通道）。apply 会跑超 110 秒，
 * 桥侧报超时也**必须回读草稿确认**，不要重放。
 *
 * 用法：
 *   node quiz-import.js draft   <courseId> <courseNodeId> [输出文件]
 *   node quiz-import.js upload  <courseId> <courseNodeId> <文件.docx>
 *   node quiz-import.js start   <courseId> <courseNodeId> <sourceAssetId> <sourceSha256> [fast|smart]
 *   node quiz-import.js wait    <runId> [输出文件]
 *   node quiz-import.js apply   <courseId> <courseNodeId> <run结果.json>
 *   node quiz-import.js revert  <courseId> <courseNodeId> <草稿快照.json>
 *   node quiz-import.js count   <courseId> <courseNodeId>
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const BRIDGE = 'http://127.0.0.1:8787';
const CACHE = path.join(path.resolve(__dirname, '..'), 'cache');
fs.mkdirSync(CACHE, { recursive: true });
const CONTRACT = 'quiz-paper-identity/v1';
const STRIP = new Set(['wordImportItemId', 'sourceAnswer', 'diagnostics', 'fieldDiagnostics',
  'sourceRanges', 'sourceExcerpts', 'unresolvedItems', 'diagnosticVersion', 'diagnosticsTruncated',
  'parse_error', 'parse_error_desc']);

async function bridge(tool, params) {
  const res = await fetch(`${BRIDGE}/tool/${tool}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(process.env.REACH_ACCT ? { 'X-Acct': process.env.REACH_ACCT } : {}) },
    body: JSON.stringify(params || {})
  });
  const j = await res.json();
  if (!j.ok) throw new Error(`${tool} 失败：${j.error}`);
  return j.result;
}

const decode = v => {
  if (typeof v === 'string' && v) { try { return JSON.parse(v); } catch (e) { } }
  return v;
};

async function api(pathname, method = 'GET', body, headers, timeout = 120000) {
  const r = await bridge('api', { path: pathname, method, body, headers, timeout });
  return { status: r.status, data: decode(r.data) };
}

/** 大响应落盘（apply 之外的读一律用它） */
async function download(pathname, sink, maxMs = 120000) {
  const r = await bridge('download', { path: pathname, sink, maxMs, timeout: maxMs + 60000 });
  return { bytes: r.bytes, status: r.status, sink };
}

async function readDraft(courseId, courseNodeId, sink) {
  sink = sink || path.join(CACHE, `quiz-draft-${courseNodeId.slice(0, 8)}.json`);
  await download(`/api/teacher/quiz/courses/${courseId}/nodes/${courseNodeId}/draft`, sink);
  const raw = JSON.parse(fs.readFileSync(sink, 'utf8'));
  const d = raw.data || raw;
  return {
    sink,
    paperId: d.content?.paper_id,
    contract: d.content?.paper_identity_contract || CONTRACT,
    digest: d.contentDigest,
    questions: d.content?.questions || [],
    content: d.content
  };
}

async function upload(courseId, courseNodeId, file) {
  const buf = fs.readFileSync(file);
  if (!buf.length) throw new Error('文件是空的');
  if (buf.length > 0x1900000) throw new Error('文件超过 25MB，平台上限');
  const qs = new URLSearchParams({ courseId, courseNodeId, filename: path.basename(file) });
  const r = await bridge('upload', {
    path: `/api/teacher/word-import/upload?${qs.toString()}`,
    method: 'POST',
    contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    headers: { 'idempotency-key': crypto.randomUUID() },
    bodyBase64: buf.toString('base64'),
    timeout: 240000
  });
  return { status: r.status, data: decode(r.data), bytes: buf.length };
}

async function startRun(courseId, courseNodeId, sourceAssetId, sourceSha256, mode, meta) {
  const body = {
    kind: 'word-import', message: '',
    parserVersion: 'word-import/v1',
    diagnosticVersion: 'word-import-diagnostics/v1',
    mode: mode || 'fast',
    sourceAssetId, sourceSha256,
    courseId, courseNodeId,
    moduleId: meta.moduleId, moduleVersionId: meta.moduleVersionId,
    paperId: meta.paperId,
    paperIdentityContract: meta.contract || CONTRACT
  };
  return await api('/api/ai-runtime/word-import/runs', 'POST', body,
    { 'idempotency-key': crypto.randomUUID() }, 90000);
}

async function waitRun(runId, sink) {
  sink = sink || path.join(CACHE, 'quiz-run.json');
  for (let i = 0; i < 60; i++) {
    await download(`/api/ai-runtime/word-import/runs/${encodeURIComponent(runId)}`, sink, 60000);
    const raw = JSON.parse(fs.readFileSync(sink, 'utf8'));
    const st = (raw.run || raw.data?.run || {}).status;
    if (['completed', 'failed', 'cancelled'].includes(st)) return { status: st, sink };
    if (i === 0) console.log(`  状态：${st}`);
    await new Promise(x => setTimeout(x, 4000));
  }
  throw new Error('解析超时');
}

/** 按 1493 chunk 的真实契约清洗：剔除 source* 字段，递归 */
function clean(v) {
  if (Array.isArray(v)) return v.map(clean);
  if (!v || typeof v !== 'object') return v;
  const out = {};
  for (const [k, val] of Object.entries(v)) if (!STRIP.has(k)) out[k] = clean(val);
  return out;
}

async function apply(courseId, courseNodeId, runFile) {
  const run = JSON.parse(fs.readFileSync(runFile, 'utf8'));
  const r = run.run || run.data?.run;
  const preview = run.preview || run.data?.preview;
  const previewId = run.previewId || run.data?.previewId;
  const previewSha256 = run.previewSha256 || run.data?.previewSha256;

  const draft = await readDraft(courseId, courseNodeId);
  if (!r || !preview) throw new Error('run 文件里没有 run/preview');
  if (r.paperId !== draft.paperId) throw new Error(`paperId 不一致：run=${r.paperId} 草稿=${draft.paperId}`);

  const questions = clean(preview.questions).map(q => ({ points: 5, ...q }));
  const body = {
    runId: r.runId,
    sourceAssetId: r.sourceAssetId,
    previewId, previewSha256,
    paperId: r.paperId,
    paperIdentityContract: r.paperIdentityContract || CONTRACT,
    expectedContentDigest: draft.digest,
    questions
  };

  console.log(`准备落库 ${questions.length} 题（草稿现有 ${draft.questions.length} 题）…`);
  const t0 = Date.now();
  let res;
  try {
    res = await api(`/api/portal/teacher/courses/${courseId}/nodes/${courseNodeId}/quiz/word-import/apply`,
      'POST', body, { 'idempotency-key': crypto.randomUUID() }, 300000);
  } catch (e) {
    console.log(`⚠ 桥报错/超时（${Math.round((Date.now() - t0) / 1000)}s）：${e.message}`);
    res = null;
  }

  const after = await readDraft(courseId, courseNodeId);
  const added = after.questions.length - draft.questions.length;
  console.log(`回读草稿：${after.questions.length} 题（${added >= 0 ? '+' : ''}${added}），digest=${after.digest.slice(0, 12)}…`);
  if (res) console.log(`HTTP ${res.status}`);
  if (added <= 0 && !(res && res.status < 300)) {
    console.log('未生效，可安全重试。');
    if (res) console.log(JSON.stringify(res.data).slice(0, 600));
  } else {
    console.log('已落库。要撤回请用 revert 子命令。');
    console.log(`回滚快照：${draft.sink}`);
  }
  return after;
}

async function revert(courseId, courseNodeId, snapshotFile) {
  const snap = JSON.parse(fs.readFileSync(snapshotFile, 'utf8'));
  const content = snap.data ? snap.data.content : snap.content;
  const draft = await readDraft(courseId, courseNodeId);
  const r = await api(`/api/teacher/quiz/courses/${courseId}/nodes/${courseNodeId}/draft`, 'PUT',
    { content, expectedContentDigest: draft.digest }, {}, 300000);
  const digest = r.data?.data?.contentDigest || r.data?.contentDigest;
  console.log(`HTTP ${r.status} 新 digest=${(digest || '').slice(0, 12)}…`);
  return r;
}

/* ---------------- CLI ---------------- */

async function main() {
  const [cmd, ...a] = process.argv.slice(2);

  if (cmd === 'draft' || cmd === 'count') {
    const [courseId, courseNodeId, sink] = a;
    const d = await readDraft(courseId, courseNodeId, sink);
    console.log(`题数=${d.questions.length} paper_id=${d.paperId}`);
    console.log(`digest=${d.digest}`);
    if (cmd === 'draft') {
      const byType = {};
      d.questions.forEach(q => byType[q.question_type] = (byType[q.question_type] || 0) + 1);
      console.log('题型：' + JSON.stringify(byType));
      console.log('文件：' + d.sink);
    }
    return;
  }

  if (cmd === 'upload') {
    const [courseId, courseNodeId, file] = a;
    if (!file) throw new Error('用法：upload <courseId> <courseNodeId> <文件.docx>');
    console.log(`上传 ${path.basename(file)} …`);
    const r = await upload(courseId, courseNodeId, file);
    console.log(`HTTP ${r.status}（${r.bytes} 字节）`);
    console.log(JSON.stringify(r.data, null, 2).slice(0, 1200));
    return;
  }

  if (cmd === 'start') {
    const [courseId, courseNodeId, assetId, sha, mode] = a;
    if (!sha) throw new Error('用法：start <courseId> <courseNodeId> <sourceAssetId> <sourceSha256> [fast|smart]');
    const draft = await readDraft(courseId, courseNodeId);
    const nav = await api(`/teacher/courses/${courseId}/draft-navigation`);
    const node = (nav.data?.result?.nodes || []).find(n => n.courseNodeId === courseNodeId);
    if (!node) throw new Error('draft-navigation 里找不到这个节点');
    const r = await startRun(courseId, courseNodeId, assetId, sha, mode, {
      moduleId: node.moduleId, moduleVersionId: node.moduleVersionId,
      paperId: draft.paperId, contract: draft.contract
    });
    console.log(`HTTP ${r.status}`);
    console.log(JSON.stringify(r.data).slice(0, 800));
    return;
  }

  if (cmd === 'wait') {
    const r = await waitRun(a[0], a[1]);
    console.log(`状态=${r.status} 文件=${r.sink}`);
    return;
  }

  if (cmd === 'apply') {
    const [courseId, courseNodeId, runFile] = a;
    if (!runFile) throw new Error('用法：apply <courseId> <courseNodeId> <run结果.json>');
    await apply(courseId, courseNodeId, runFile);
    return;
  }

  if (cmd === 'revert') {
    const [courseId, courseNodeId, snap] = a;
    if (!snap) throw new Error('用法：revert <courseId> <courseNodeId> <草稿快照.json>');
    await revert(courseId, courseNodeId, snap);
    return;
  }

  console.log('命令：draft | count | upload | start | wait | apply | revert');
}

main().catch(e => { console.error('\n出错了：' + e.message); process.exit(1); });