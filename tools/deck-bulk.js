#!/usr/bin/env node
/**
 * 课件「底层批量写入」：一次 rematerialize 把整份 document 写进平台
 *
 * 不走编辑器 UI、不逐页点、不逐元素调接口。整份 doc 一次 POST，
 * 平台侧只做 schema 校验 + 落库，前端再打开时看到的就是这份。
 *
 * 用法：
 *   node deck-bulk.js <ids.json> <deck.json> [--dry] [--keep-pages]
 *
 * ids.json     six 字段：organizationId / courseId / courseWorkspaceType /
 *              courseNodeId / moduleId / moduleVersionId
 *              （`platform-client.js tree <courseId> --ids` 可直接产出）
 *
 * deck.json    支持三种形状，按以下顺序识别：
 *   1. { document: {...} }                完整文档
 *   2. { pages: [...], nativeSlides: [...] }  文档片段（合并进基线）
 *   3. [ {pageId, title, slide} ... ]     只有原生幻灯片，pages 自动补
 *
 * --dry        只打印将要写入的页数/元素统计，不发请求
 * --keep-pages 片段模式下保留基线里未在片段中出现的页（默认整份替换）
 */
const fs = require('fs');
const path = require('path');

const BRIDGE = process.env.REACH_BRIDGE || 'http://127.0.0.1:8787';
const CACHE = process.env.REACH_CACHE || path.join(__dirname, '..', 'cache');
const argv = process.argv.slice(2);
const idsFile = argv[0];
const deckFile = argv[1];
const DRY = argv.includes('--dry');
const KEEP = argv.includes('--keep-pages');

if (!idsFile || !deckFile) {
  console.error('用法: node deck-bulk.js <ids.json> <deck.json> [--dry] [--keep-pages]');
  process.exit(1);
}

const ids = JSON.parse(fs.readFileSync(idsFile, 'utf8')).ids
  || JSON.parse(fs.readFileSync(idsFile, 'utf8'));
for (const k of ['organizationId', 'courseId', 'courseNodeId', 'moduleId', 'moduleVersionId']) {
  if (!ids[k]) throw new Error(`ids.json 缺少 ${k}`);
}
ids.courseWorkspaceType = ids.courseWorkspaceType || 'draft';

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
    headers: { 'Content-Type': 'application/json', ...(process.env.REACH_ACCT ? { 'X-Acct': process.env.REACH_ACCT } : {}) },
    body: JSON.stringify({ ...params, timeout })
  });
  const j = await res.json();
  if (!j.ok) throw new Error(`${tool} 失败: ${j.error || JSON.stringify(j).slice(0, 300)}`);
  return j.result;
}

async function pull(name) {
  // 正式课必须先 GET workspace 激活会话，否则 materialized-document 会报
  // "resource scope does not match the authorized course"
  try {
    await bridge('download', { path: `/api/reach-deck/workspace?${qs(true)}`,
      sink: path.join(CACHE, name + '.ws.json'), maxMs: 60000 }, 90000);
  } catch (e) { /* 激活失败不致命，真读不到后面会抛 */ }
  const sink = path.join(CACHE, name);
  const d = await bridge('download', {
    path: `/api/reach-deck/workspace/materialized-document?${qs(true)}`, sink, maxMs: 90000
  }, 120000);
  return JSON.parse(fs.readFileSync(sink, 'utf8'));
}

async function blankInit() {
  const b = await bridge('api', { path: `/api/reach-deck/workspace/blank?${qs(true)}`,
    method: 'POST', body: {} }, 90000);
  const st = b.result?.status ?? b.status;
  if (st !== 200 && st !== 201 && st !== 409) {
    throw new Error('blank 初始化失败 HTTP ' + st + ' ' + String(b.result?.snippet ?? '').slice(0, 300));
  }
  console.log('模块此前没有编辑工作区，已 blank 初始化 HTTP', st);
}

/** 把本地 deck.json 归一成 {pages, nativeSlides, media} */
function loadDeck(file) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const doc = raw.document || raw;

  if (Array.isArray(raw)) {
    const nativeSlides = raw.map(x => x.slide ? x : { pageId: x.pageId, slide: x });
    return {
      pages: nativeSlides.map((n, i) => ({
        pageId: n.pageId, title: n.slide.title || `第 ${i + 1} 页`,
        order: i + 1, sceneType: 'slide'
      })),
      nativeSlides,
      media: []
    };
  }

  let pages = Array.isArray(doc.pages) ? doc.pages : [];
  let nativeSlides = Array.isArray(doc.nativeSlides) ? doc.nativeSlides : [];
  if (!nativeSlides.length && Array.isArray(doc.slides)) nativeSlides = doc.slides;
  const media = (doc.resources && Array.isArray(doc.resources.media)) ? doc.resources.media : [];

  if (!pages.length && nativeSlides.length) {
    pages = nativeSlides.map((n, i) => ({
      pageId: n.pageId, title: n.slide.title || `第 ${i + 1} 页`,
      order: i + 1, sceneType: 'slide'
    }));
  }
  return { pages, nativeSlides, media };
}

(async () => {
  const local = loadDeck(deckFile);
  if (!local.nativeSlides.length && !local.pages.length) throw new Error('本地 deck.json 里没有页');

  let base = await pull('bulk-base.json');
  if (!base.materialized) {
    if (DRY) { console.log('[dry] 模块未 materialize，真跑时会先 blank'); }
    else { await blankInit(); base = await pull('bulk-base.json'); }
  }
  const mat = base.materialization;
  if (!mat && !DRY) throw new Error('基线仍无 materialization：' + JSON.stringify(base).slice(0, 200));

  const baseDoc = base.document || {};
  const baseMedia = (baseDoc.resources && Array.isArray(baseDoc.resources.media)) ? baseDoc.resources.media : [];

  // 页与幻灯片按 pageId 对齐；片段模式且 --keep-pages 时保留基线里其余的页
  const basePages = new Map((baseDoc.pages || []).map(p => [p.pageId, p]));
  const baseSlides = new Map((baseDoc.nativeSlides || []).map(n => [n.pageId, n]));
  const localPageIds = new Set(local.pages.map(p => p.pageId));

  let pages = local.pages.map((p, i) => {
    const old = basePages.get(p.pageId) || {};
    const next = { ...old, ...p, order: p.order ?? i + 1 };
    // 平台硬要求：page.revision 必须是正整数（blank 出来的页没有这个字段）
    const rev = Number(p.revision ?? old.revision ?? 1);
    next.revision = Number.isInteger(rev) && rev > 0 ? rev : 1;
    ['nativeSlideId', 'contentDigest'].forEach(k => delete next[k]);
    return next;
  });
  let nativeSlides = local.nativeSlides.map(n => ({ ...(baseSlides.get(n.pageId) || {}), ...n }));

  if (KEEP) {
    // 按基线顺序重排：基线页被本地同名页替换，本地新增页追加到末尾
    const localById = new Map(pages.map(p => [p.pageId, p]));
    const order = [];
    (baseDoc.pages || []).forEach(bp => {
      if (localById.has(bp.pageId)) {
        order.push(localById.get(bp.pageId));
        localById.delete(bp.pageId);
      } else {
        const old = { ...bp };
        delete old.nativeSlideId; delete old.contentDigest;
        order.push(old);
      }
    });
    order.push(...localById.values());
    order.forEach((p, i) => { p.order = i + 1; });
    pages = order;

    const localSlideById = new Map(nativeSlides.map(n => [n.pageId, n]));
    nativeSlides = (baseDoc.nativeSlides || [])
      .filter(n => !localSlideById.has(n.pageId))
      .map(n => ({ ...n }))
      .concat(nativeSlides);
  }

  // media 合并去重（按 id）
  const mediaById = new Map(baseMedia.map(m => [m.id, m]));
  local.media.forEach(m => { if (m && m.id) mediaById.set(m.id, m); });
  const media = KEEP ? [...mediaById.values()] : [...mediaById.values()];

  const doc = {
    ...baseDoc,
    schemaVersion: baseDoc.schemaVersion || 'reach-deck-document/v2',
    pages,
    nativeSlides,
    resources: { ...(baseDoc.resources || {}), media },
    metadata: {
      ...(baseDoc.metadata || {}),
      source: baseDoc.metadata?.source || 'api',
      language: baseDoc.metadata?.language || 'zh-CN',
      generatedAt: new Date().toISOString()
    }
  };

  const stat = {
    pages: doc.pages.length,
    slides: doc.nativeSlides.length,
    quiz: doc.pages.filter(p => p.sceneType === 'quiz').length,
    media: media.length,
    byType: {}
  };
  doc.nativeSlides.forEach(n => (n.slide?.elements || []).forEach(e => {
    stat.byType[e.type] = (stat.byType[e.type] || 0) + 1;
  }));

  const bodyFile = path.join(CACHE, 'bulk-body.json');
  fs.writeFileSync(bodyFile, JSON.stringify({
    document: doc,
    expectedDraftRevision: mat?.draftRevision,
    expectedContentDigest: mat?.contentDigest
  }));
  const kb = Math.round(fs.statSync(bodyFile).size / 1024);

  console.log('待写入 pages=%d slides=%d quiz=%d media=%d body=%dKB',
    stat.pages, stat.slides, stat.quiz, stat.media, kb);
  console.log('元素统计', JSON.stringify(stat.byType));
  if (DRY) { console.log('[dry] 未发送'); return; }

  const w = await bridge('postFile', {
    path: `/api/reach-deck/workspace/rematerialize?${qs(true)}`,
    file: bodyFile, method: 'POST', maxMs: 240000
  }, 300000);
  const st = w.result?.status ?? w.status;
  console.log('WRITE http=', st);
  if (st !== 200 && st !== 201) {
    console.log(String(w.result?.snippet ?? JSON.stringify(w)).slice(0, 1200));
    process.exit(2);
  }

  const after = await pull('bulk-after.json');
  const okPages = after.document?.pages?.length === doc.pages.length;
  const okSlides = (after.document?.nativeSlides || []).length === doc.nativeSlides.length;
  console.log('回读 pages=%d slides=%d digest=%s  %s',
    after.document?.pages?.length, (after.document?.nativeSlides || []).length,
    after.materialization?.contentDigest,
    okPages && okSlides ? 'OK' : 'MISMATCH');
  if (!(okPages && okSlides)) process.exit(3);
})().catch(e => { console.error('失败：', e.message); process.exit(1); });
