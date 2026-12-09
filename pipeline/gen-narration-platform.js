#!/usr/bin/env node
/**
 * 用平台讲稿 + 平台 TTS 给 native 课件配音
 * 逐页调 pages/{pageId}/narration/regenerate：
 *   平台读页面元素 → 写讲稿 → 合成音频 → 生成逐字时间轴 → 补入场动画 → 定 duration
 * 用法：node gen-narration-platform.js <ids.json> [pageId...]
 *   不带 pageId 就处理全部页
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const BRIDGE = process.env.REACH_BRIDGE || 'http://127.0.0.1:8787';
const CACHE = process.env.REACH_CACHE || path.join(__dirname, '..', 'cache');
const sleep = ms => new Promise(r => setTimeout(r, ms));

const idsFile = process.argv[2] || path.join(__dirname, 'course-ids.json');
const ids = JSON.parse(fs.readFileSync(idsFile, 'utf8')).ids;
const only = process.argv.slice(3);

const qs = () => new URLSearchParams({
  organizationId: ids.organizationId, courseId: ids.courseId,
  courseWorkspaceType: ids.courseWorkspaceType || 'draft',
  courseNodeId: ids.courseNodeId, moduleId: ids.moduleId,
  moduleVersionId: ids.moduleVersionId
}).toString();

async function bridge(tool, p = {}, t = 120000) {
  const r = await fetch(`${BRIDGE}/tool/${tool}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...p, timeout: t })
  });
  return await r.json();
}

async function pull(name) {
  // 正式课需要先激活工作区
  await bridge('download', { path: `/api/reach-deck/workspace?${qs()}`, sink: path.join(CACHE, 'np-ws.json'), maxMs: 60000 }, 90000);
  const sink = path.join(CACHE, name);
  const d = await bridge('download', { path: `/api/reach-deck/workspace/materialized-document?${qs()}`, sink, maxMs: 90000 }, 120000);
  if (!d.ok) throw new Error('download ' + JSON.stringify(d).slice(0, 200));
  return JSON.parse(fs.readFileSync(sink, 'utf8'));
}

(async () => {
  const first = await pull('np-base.json');
  const all = first.document.nativeSlides.map(n => n.pageId);
  const targets = only.length ? all.filter(p => only.includes(p)) : all;
  console.log('待配音页', targets.length, '：', targets.join(','));

  for (const pid of targets) {
    const cur = await pull('np-cur.json');
    const r = await bridge('api', {
      path: `/api/reach-deck/workspace/pages/${pid}/narration/regenerate?${qs()}`,
      method: 'POST', headers: { 'idempotency-key': crypto.randomUUID() },
      body: JSON.stringify({ expectedDraftRevision: cur.materialization.draftRevision }), maxMs: 120000
    }, 150000);
    const d = r.result?.data ?? r.result;
    const jobId = d?.jobId || d?.id;
    if (!jobId) { console.log(pid, '未启动', JSON.stringify(d).slice(0, 240)); continue; }

    let ok = false;
    for (let k = 0; k < 120; k++) {
      const s = await bridge('api', { path: `/api/reach-deck/generation/${jobId}?${qs()}`, method: 'GET', maxMs: 45000 }, 60000);
      const j = s.result?.data ?? s.result;
      if (j?.done || j?.status === 'completed') { ok = true; break; }
      if (j?.status === 'failed') { console.log(pid, 'FAILED', JSON.stringify(j).slice(0, 300)); break; }
      await sleep(3000);
    }
    console.log(pid, ok ? 'ok' : 'timeout');
  }

  const f = await pull('np-final.json');
  console.log('=== 结果 ===');
  f.document.nativeSlides.forEach((n, i) => {
    const s = n.slide, na = s.narration || {};
    console.log(`P${i + 1} audio=${na.audioResourceId || '-'} seg=${(na.segments || []).length} 讲稿=${(na.markdown || '').length}字 anim=${(s.animations || []).length} dur=${s.duration}`);
  });
  console.log('media 数=', (f.document.resources.media || []).length);
})().catch(e => { console.error('FATAL', e.message); process.exit(1); });