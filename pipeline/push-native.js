#!/usr/bin/env node
/**
 * 把自由画布生成的 native slide 推送进平台课程草稿
 * 流程：读 materialized-document → 换 pages/nativeSlides（并附讲稿 notes）→ rematerialize → 回读校验
 * 用法：node push-native.js <nativeSlide.json> [course-ids.json]
 *   course-ids.json 不给则用同目录的 course-ids.json
 */
const fs = require('fs');
const path = require('path');

const BRIDGE = process.env.REACH_BRIDGE || 'http://127.0.0.1:8787';
const CACHE = process.env.REACH_CACHE || path.join(__dirname, '..', 'cache');
const idsFile = process.argv[3] || path.join(__dirname, 'course-ids.json');
const ids = JSON.parse(fs.readFileSync(idsFile, 'utf8')).ids;

function qs(withTitle) {
  const p = new URLSearchParams({
    organizationId: ids.organizationId,
    courseId: ids.courseId,
    courseWorkspaceType: ids.courseWorkspaceType,
    courseNodeId: ids.courseNodeId,
    moduleId: ids.moduleId,
    moduleVersionId: ids.moduleVersionId
  });
  if (withTitle && ids.moduleTitle) p.set('moduleTitle', ids.moduleTitle);
  return p.toString();
}

async function bridge(tool, params = {}, timeout = 120000) {
  const res = await fetch(`${BRIDGE}/tool/${tool}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...params, timeout })
  });
  return await res.json();
}

async function pull(name) {
  // 有些课程（如正式课）必须先 GET workspace 激活会话，否则文档接口报
  // "resource scope does not match the authorized course"
  try {
    await bridge('download', {
      path: `/api/reach-deck/workspace?${qs(true)}`,
      sink: path.join(CACHE, 'nn-ws.json'), maxMs: 60000
    }, 90000);
  } catch (e) { /* 激活失败不影响后续，真读不到会在下面抛错 */ }
  const sink = path.join(CACHE, name);
  const d = await bridge('download', {
    path: `/api/reach-deck/workspace/materialized-document?${qs(true)}`, sink, maxMs: 90000
  }, 120000);
  if (!d.ok) throw new Error('download: ' + JSON.stringify(d).slice(0, 300));
  return JSON.parse(fs.readFileSync(sink, 'utf8'));
}

(async () => {
  const srcFile = process.argv[2];
  if (!srcFile) { console.error('用法: node push-native.js <nativeSlides.json>'); process.exit(1); }
  const src = JSON.parse(fs.readFileSync(srcFile, 'utf8'));

  let base = await pull('nn-base.json');

  // 新建模块在前端从未打开过时没有编辑工作区，materialized 为 false，
  // 此时读不到基线 rev/digest，必须先 blank 建一份空白文档。
  if (!base.materialized) {
    console.log('模块还没有编辑工作区，先 blank 初始化…');
    const b = await bridge('api', {
      path: `/api/reach-deck/workspace/blank?${qs(true)}`, method: 'POST', body: {}
    }, 90000);
    const bst = b.result?.status ?? b.status;
    console.log('blank http=%s', bst);
    if (bst !== 200 && bst !== 201 && bst !== 409) {
      throw new Error('blank 初始化失败：' + JSON.stringify(b).slice(0, 400));
    }
    base = await pull('nn-base.json');
  }

  const mat = base.materialization;
  if (!mat) throw new Error('基线仍无 materialization，模块状态异常：' + JSON.stringify(base).slice(0, 200));
  console.log('基线 draftRevision=%s digest=%s', mat.draftRevision, mat.contentDigest);

  const pages = src.nativeSlides.map((n, i) => ({
    pageId: `nn-${String(i + 1).padStart(2, '0')}`,
    title: n.slide.title || `第 ${i + 1} 页`,
    elements: n.slide.elements,
    animations: n.slide.animations || []
  }));

  // 讲稿（可选）：同目录 <stem>.lecture.json 存在时，按页写成 slide.notes.doc
  // 平台要求 notes 是对象且必须带 doc（富文本），每步一个自然段
  const lecFile = path.join(path.dirname(srcFile),
    path.basename(srcFile, '.json') + '.lecture.json');
  let notesByPage = null;
  if (fs.existsSync(lecFile)) {
    const lec = JSON.parse(fs.readFileSync(lecFile, 'utf8'));
    notesByPage = {};
    lec.steps.forEach(s => {
      const m = /^p(\d+)_(\d+)$/.exec(s.key);
      if (m) (notesByPage[Number(m[1])] = notesByPage[Number(m[1])] || []).push(s.text);
    });
    console.log('讲稿：%s  段数 %d', path.basename(lecFile), lec.steps.length);
  }

  const doc = {
    ...base.document,
    pages: pages.map((p, i) => ({
      pageId: p.pageId, title: p.title, order: i + 1, revision: 1, sceneType: 'slide'
    })),
    nativeSlides: pages.map((p, i) => ({
      pageId: p.pageId,
      slide: {
        schemaVersion: 'reach-deck-slide/v2',
        textCompatibility: 'native',
        id: 'ns-free-' + p.pageId,
        title: p.title,
        background: { kind: 'solid', color: { kind: 'srgb', value: '#F7F3EA' } },
        elements: p.elements,
        animations: p.animations,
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
  doc.metadata = { ...(doc.metadata || {}), source: 'api', language: 'zh-CN', generatedAt: new Date().toISOString() };
  // pages 里的旧 nativeSlideId 之类残留一并去掉
  doc.pages.forEach(p => { ['nativeSlideId', 'contentDigest'].forEach(k => delete p[k]); });

  const bodyFile = path.join(CACHE, 'nn-body.json');
  fs.writeFileSync(bodyFile, JSON.stringify({
    document: doc,
    expectedDraftRevision: mat.draftRevision,
    expectedContentDigest: mat.contentDigest
  }));
  console.log('body KB=', Math.round(fs.statSync(bodyFile).size / 1024), ' pages=', doc.pages.length);

  const w = await bridge('postFile', {
    path: `/api/reach-deck/workspace/rematerialize?${qs(true)}`,
    file: bodyFile, method: 'POST', maxMs: 240000
  }, 280000);
  const st = w.result?.status ?? w.status;
  console.log('WRITE http=', st);
  if (st !== 200 && st !== 201) {
    console.log(String(w.result?.snippet ?? JSON.stringify(w)).slice(0, 1200));
    process.exit(2);
  }

  const v = await pull('nn-after.json');
  console.log('回读 pages=%d slides=%d digest=%s', v.document.pages.length,
    (v.document.nativeSlides || []).length, v.materialization?.contentDigest);
  (v.document.nativeSlides || []).forEach((n, i) => {
    const els = n.slide.elements || [];
    const types = {};
    els.forEach(e => { types[e.type] = (types[e.type] || 0) + 1; });
    console.log(`  P${i + 1} ${n.pageId} els=${els.length} ${JSON.stringify(types)}`);
  });
})().catch(e => { console.error('失败：', e.message); process.exit(1); });