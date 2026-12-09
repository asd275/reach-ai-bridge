#!/usr/bin/env node
/**
 * 向「还没有编辑工作区」的 reach-deck 模块首次写入文档。
 *
 * push-native.js 是「读基线 → 换页 → 写回」的增量模式，要求模块已被编辑器打开过；
 * 新建模块在平台前端还没被打开时，GET workspace 返回
 * {"error":"Reach Deck authoring workspace not found"}，增量模式无从读取。
 * 本脚本走首次写入：直接构造 reach-deck-document/v2 全量文档并 rematerialize，
 * 用 draftRevision=0 + 全零 digest 作为「期望当前为空」的乐观锁。
 *
 * 用法：node push-first.js <nativeSlide.json> <course-ids.json>
 */
const fs = require('fs');
const path = require('path');

const BRIDGE = process.env.REACH_BRIDGE || 'http://127.0.0.1:8787';
const CACHE = process.env.REACH_CACHE || path.join(__dirname, '..', 'cache');
const srcFile = process.argv[2];
const idsFile = process.argv[3] || path.join(__dirname, 'course-ids.json');
if (!srcFile) { console.error('用法: node push-first.js <nativeSlides.json> <course-ids.json>'); process.exit(1); }
const ids = JSON.parse(fs.readFileSync(idsFile, 'utf8')).ids;
const src = JSON.parse(fs.readFileSync(srcFile, 'utf8'));

const p = new URLSearchParams({
  organizationId: ids.organizationId,
  courseId: ids.courseId,
  courseWorkspaceType: ids.courseWorkspaceType,
  courseNodeId: ids.courseNodeId,
  moduleId: ids.moduleId,
  moduleVersionId: ids.moduleVersionId
});
if (ids.moduleTitle) p.set('moduleTitle', ids.moduleTitle);

const title = src.title || ids.moduleTitle || '课件';

const pages = src.nativeSlides.map((n, i) => ({
  pageId: `nn-${String(i + 1).padStart(2, '0')}`,
  title: n.slide.title || `第 ${i + 1} 页`,
  elements: n.slide.elements,
  animations: n.slide.animations || []
}));

// 讲稿：与源文件同目录的 <stem>.lecture.json，按 p{n}_{step} 归并成每页 notes
const lecFile = path.join(path.dirname(srcFile), path.basename(srcFile, '.json') + '.lecture.json');
let notesByPage = null;
if (fs.existsSync(lecFile)) {
  const lec = JSON.parse(fs.readFileSync(lecFile, 'utf8'));
  notesByPage = {};
  lec.steps.forEach(s => {
    const m = /^p(\d+)_(\d+)$/.exec(s.key);
    if (m) (notesByPage[Number(m[1])] = notesByPage[Number(m[1])] || []).push(s.text);
  });
  console.log('讲稿：%s 段数 %d', path.basename(lecFile), lec.steps.length);
}

const doc = {
  schemaVersion: 'reach-deck-document/v2',
  id: ids.moduleVersionId,
  title,
  stage: { width: 1600, height: 900, aspectRatio: '16:9' },
  theme: {
    name: 'Reach', background: '#ffffff', surface: '#f8fafc', ink: '#172024', muted: '#647178',
    accent: '#2563eb', success: '#15803d', warning: '#b45309', fontDisplay: 'Inter', fontBody: 'Inter'
  },
  defaultThemeId: 'reach-default-theme',
  resources: {
    themes: [{
      id: 'reach-default-theme', name: 'Reach',
      colors: { background: '#ffffff', surface: '#f8fafc', ink: '#172024', muted: '#647178', accent: '#2563eb', success: '#15803d', warning: '#b45309' },
      fonts: { display: 'Inter', body: 'Inter' }
    }],
    masters: [], layouts: [], media: []
  },
  metadata: { source: 'editor', language: 'zh-CN', generatedAt: new Date().toISOString(), contentDigest: 'draft:blank:v2' },
  revisions: [],
  pages: pages.map((x, i) => ({
    pageId: `${ids.moduleVersionId}:page-${i + 1}`, title: x.title, order: i + 1, revision: 1, sceneType: 'slide'
  })),
  nativeSlides: pages.map((x, i) => ({
    pageId: `${ids.moduleVersionId}:page-${i + 1}`,
    slide: {
      schemaVersion: 'reach-deck-slide/v2',
      textCompatibility: 'native',
      id: `ns-free-${i + 1}`,
      title: x.title,
      background: { kind: 'solid', color: { kind: 'srgb', value: '#F7F3EA' } },
      elements: x.elements,
      animations: x.animations,
      duration: 30,
      ...(notesByPage && (notesByPage[i + 1] || []).length ? {
        notes: {
          doc: {
            type: 'doc',
            content: notesByPage[i + 1].map(t => ({
              type: 'paragraph',
              attrs: { fontSize: 20, lineHeightPx: 32 },
              content: [{ type: 'text', text: t }]
            }))
          }
        }
      } : {})
    }
  }))
};

const bodyFile = path.join(CACHE, 'first-body.json');

(async () => {
  // 先读基线：模块刚 /blank 初始化后 draftRevision 未必是 0，必须用服务端真实值做乐观锁
  const base = path.join(CACHE, 'first-base.json');
  await fetch(`${BRIDGE}/tool/download`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      path: `/api/reach-deck/workspace/materialized-document?${p.toString()}`,
      sink: base, maxMs: 90000
    })
  });
  const cur = JSON.parse(fs.readFileSync(base, 'utf8'));
  const mat = cur.materialization || {};
  if (!cur.materialized) { console.error('基线未 materialize，先调 /workspace/blank'); process.exit(3); }
  console.log('基线 rev=%s digest=%s', mat.draftRevision, String(mat.contentDigest).slice(0, 12));

  fs.writeFileSync(bodyFile, JSON.stringify({
    document: doc,
    expectedDraftRevision: mat.draftRevision,
    expectedContentDigest: mat.contentDigest
  }));
  console.log('body KB=%d pages=%d', Math.round(fs.statSync(bodyFile).size / 1024), doc.pages.length);

  const res = await fetch(`${BRIDGE}/tool/postFile`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      path: `/api/reach-deck/workspace/rematerialize?${p.toString()}`,
      file: bodyFile, method: 'POST', maxMs: 240000
    })
  });
  const w = await res.json();
  const st = w.result?.status ?? w.status;
  console.log('WRITE http=%s', st);
  console.log(String(w.result?.snippet ?? '').slice(0, 900) || JSON.stringify(w).slice(0, 600));
  if (st !== 200 && st !== 201) process.exit(2);

  // 回读校验
  const sink = path.join(CACHE, 'first-after.json');
  await fetch(`${BRIDGE}/tool/download`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      path: `/api/reach-deck/workspace/materialized-document?${p.toString()}`,
      sink, maxMs: 90000
    })
  });
  const v = JSON.parse(fs.readFileSync(sink, 'utf8'));
  const dv = v.document || {};
  console.log('回读 pages=%d slides=%d', (dv.pages || []).length, (dv.nativeSlides || []).length);
})().catch(e => { console.error('失败：', e.message); process.exit(1); });