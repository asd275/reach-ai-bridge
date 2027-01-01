// 底层批量导入：PPTX -> 平台 reach-deck（preflight + apply，NDJSON 流）
// 用法: node deck-pptx.js <ids.json> <file.pptx> [--mode=insert-after|create] [--after=<pageId>] [--degraded]
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');

const BRIDGE = 'http://127.0.0.1:8787';
const idsPath = process.argv[2];
const filePath = process.argv[3];
const arg = k => (process.argv.find(a => a.startsWith(`--${k}=`)) || '').split('=')[1];
const MODE = arg('mode') || 'insert-after';
const AFTER = arg('after');

const ids = JSON.parse(fs.readFileSync(idsPath, 'utf8')).ids || JSON.parse(fs.readFileSync(idsPath, 'utf8'));
const qs = () => new URLSearchParams({
  organizationId: ids.organizationId, courseId: ids.courseId,
  courseWorkspaceType: ids.courseWorkspaceType || 'draft',
  courseNodeId: ids.courseNodeId, moduleId: ids.moduleId,
  moduleVersionId: ids.moduleVersionId
}).toString();

async function bridge(tool, params, timeout = 300000) {
  const r = await fetch(`${BRIDGE}/tool/${tool}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(process.env.REACH_ACCT ? { 'X-Acct': process.env.REACH_ACCT } : {}) },
    body: JSON.stringify({ ...params, timeout })
  });
  return await r.json();
}

function multipart(fields, file) {
  const boundary = '----reach' + Date.now().toString(36);
  // 与前端一致：file 先放，再放其余字段
  const filePart = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${path.basename(file.path)}"\r\nContent-Type: application/vnd.openxmlformats-officedocument.presentationml.presentation\r\n\r\n`, 'utf8');
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  let parts = [filePart, file.buf, Buffer.from('\r\n', 'utf8')];
  for (const [k, v] of Object.entries(fields)) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`, 'utf8'));
  }
  parts.push(tail);
  const buf = Buffer.concat(parts);
  return { contentType: `multipart/form-data; boundary=${boundary}`, bodyBase64: buf.toString('base64') };
}

// 桥返回形状：{ ok, result:{ ok, status, data, snippet } }，NDJSON 全文在 data（字符串）里
function extractRaw(resp) {
  const r = resp && resp.result ? resp.result : resp;
  if (typeof r === 'string') return r;
  if (r && typeof r.data === 'string' && r.data.trim()) return r.data;
  if (r && r.data && typeof r.data === 'object') return JSON.stringify(r.data);
  return (r && r.snippet) || '';
}

// NDJSON 流式响应解析：取 result 行
function parseNdjson(text) {
  const lines = String(text || '').split('\n').map(s => s.trim()).filter(Boolean);
  let result = null, lastError = null, progress = [];
  for (const line of lines) {
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (o.type === 'result') result = o;
    else if (o.type === 'error') lastError = o;
    else if (o.type === 'progress') progress.push(o);
  }
  return { result, lastError, progress };
}

(async () => {
  const buf = fs.readFileSync(filePath);
  const file = { buf, path: filePath };
  const KEY = crypto.randomUUID(); // 与前端一致：预检和应用共用同一次幂等键，服务端据此比对候选
  console.log(`PPTX ${(buf.length / 1024 / 1024).toFixed(2)}MB mode=${MODE}${AFTER ? ' after=' + AFTER : ''}`);

  const pre = await bridge('upload', {
    path: `/api/reach-deck/imports/pptx/preflight?${qs()}`, method: 'POST',
    ...multipart({ mode: MODE, ...(MODE === 'insert-after' ? { afterPageId: AFTER || '' } : {}) }, file),
    headers: { 'idempotency-key': KEY }
  });
  const raw = extractRaw(pre);
  const nd = parseNdjson(raw);
  const pf = nd.result && (nd.result.result || nd.result);
  if (!pf) {
    console.log('PREFLIGHT 失败:', raw.slice(0, 600));
    console.log('progress:', JSON.stringify(nd.progress).slice(0, 300));
    return;
  }
  console.log('PREFLIGHT ok:', JSON.stringify({
    applicationId: pf.applicationId, canApply: pf.canApply,
    canApplyDegraded: pf.canApplyDegraded,
    summary: pf.summary, capabilities: pf.capabilities && {
      schemaRepresentable: pf.capabilities.schemaRepresentable,
      canApply: pf.capabilities.canApply,
      diagnostics: (pf.capabilities.diagnostics || []).slice(0, 5)
    },
    mapping: pf.mapping && { schemaVersion: pf.mapping.schemaVersion, generatedAt: pf.mapping.generatedAt },
    targetIdentity: pf.targetIdentity
  }).slice(0, 1200));

  if (!pf.canApply && !pf.canApplyDegraded) { console.log('不可应用，停止'); return; }

  const applyFields = {
    mode: MODE,
    ...(MODE === 'insert-after' ? { afterPageId: AFTER || '' } : {}),
    sourceDigest: pf.sourceDigest,
    mappingSchemaVersion: pf.mapping.schemaVersion,
    mappingGeneratedAt: pf.mapping.generatedAt,
    profileDigest: pf.mapping.profileDigest,
    candidateDigest: pf.mapping.candidateDigest,
    mediaDigest: pf.mapping.mediaDigest
  };
  if (pf.targetIdentity) {
    applyFields.targetDraftRevision = String(pf.targetIdentity.draftRevision);
    applyFields.targetContentDigest = pf.targetIdentity.contentDigest;
  }
  if (!pf.canApply && pf.canApplyDegraded) applyFields.acceptDegraded = '1';

  // 应用前核对一次当前身份，避免“目标已变”这类服务端拒绝
  const cur = await bridge('api', { path: `/api/reach-deck/workspace?${qs()}`, method: 'GET' }, 60000);
  const curData = (cur.result && cur.result.data) || {};
  console.log('当前 draftRevision=', curData.draftRevision, 'contentDigest=', curData.contentDigest);
  console.log('预检 targetIdentity=', pf.targetIdentity && pf.targetIdentity.draftRevision, pf.targetIdentity && pf.targetIdentity.contentDigest);

  const ap = await bridge('upload', {
    path: `/api/reach-deck/imports/pptx/apply?${qs()}`, method: 'POST',
    ...multipart(applyFields, file),
    headers: { 'idempotency-key': KEY }
  }, 600000);
  const ab = extractRaw(ap);
  const and = parseNdjson(ab);
  console.log('APPLY result:', JSON.stringify(and.result && (and.result.result || and.result)).slice(0, 900));
  if (and.lastError) console.log('APPLY error:', JSON.stringify(and.lastError).slice(0, 600));
  if (!and.result && !and.lastError) console.log('APPLY 原始:', ab.slice(0, 800));
})();
