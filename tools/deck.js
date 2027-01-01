#!/usr/bin/env node
/**
 * 无垠学堂 · 课件（reach-deck）批量读写
 *
 * 整条链路不碰页面、不碰鼠标，全部走接口：
 *   读  GET  /api/reach-deck/workspace/materialized-document  → 经扩展 download 落盘（1MB 级响应）
 *   写  POST /api/reach-deck/workspace/rematerialize           → 经扩展 postFile 发文件（大请求体）
 *
 * 用法：
 *   node deck.js read    <courseId> <courseNodeId>              // 拉一份到 cache/deck-<node>.json
 *   node deck.js texts   <courseId> <courseNodeId> [页码1起]     // 列出每页的文字，页码只影响打印范围
 *   node deck.js replace <courseId> <courseNodeId> "旧文字" "新文字" [--dry] [--page=N]
 *   node deck.js json    <courseId> <courseNodeId>              // 打印 materialization（rev / digest）
 *   node deck.js ids     <courseId> <courseNodeId> [输出路径]     // 生成 ids.json，喂给 bulk / decksmith / media / pptx
 *
 * 依赖：本机桥 http://127.0.0.1:8787 + Chrome 里的「无垠学堂 · AI 桥」扩展（0.3.1+）
 */

const fs = require('fs');
const path = require('path');

const BRIDGE = 'http://127.0.0.1:8787';
const CACHE = path.resolve(__dirname, '..', 'cache');

// 账号槽：从 REACH_ACCT 读（MCP/CLI 传下来的），带上 X-Acct 才会切到对的那个老师账号。
// 不带就会落到桥的默认槽，多账号环境下报 "course not found" —— 那不是课程没了，是走错了账号。
const ACCT = process.env.REACH_ACCT || '';

async function bridge(tool, params = {}, timeout = 120000) {
  const res = await fetch(`${BRIDGE}/tool/${tool}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(ACCT ? { 'X-Acct': ACCT } : {}) },
    body: JSON.stringify({ ...params, timeout })
  });
  const j = await res.json();
  if (!j.ok) throw new Error(`${tool} 失败：${j.error}`);
  return j.result;
}

async function api(pathname, method = 'GET', body, headers, timeout = 60000) {
  const r = await bridge('api', { path: pathname, method, body, headers }, timeout);
  let data = r.data;
  if (typeof data === 'string' && data) {
    try { data = JSON.parse(data); } catch (e) { /* 保留原文 */ }
  }
  return { status: r.status, data };
}

/* ---------- 1. 解析 workspace 参数 ---------- */

async function resolveIds(courseId, courseNodeId) {
  const r = await api(`/teacher/courses/${courseId}/draft-navigation`);
  const nodes = r.data?.result?.nodes || r.data?.data?.nodes || r.data?.nodes;
  if (!Array.isArray(nodes)) throw new Error('draft-navigation 没返回 nodes，原始响应：' + JSON.stringify(r.data).slice(0, 300));
  const n = nodes.find(x => x.courseNodeId === courseNodeId);
  if (!n) throw new Error('课程里找不到节点 ' + courseNodeId);
  return {
    organizationId: n.moduleOrganizationId,
    courseId,
    courseWorkspaceType: 'draft',
    courseNodeId,
    moduleId: n.moduleId,
    moduleVersionId: n.moduleVersionId,
    moduleTitle: n.title || n.moduleTitle || undefined
  };
}

function qs(ids) {
  const p = new URLSearchParams({
    organizationId: ids.organizationId,
    courseId: ids.courseId,
    courseWorkspaceType: ids.courseWorkspaceType,
    courseNodeId: ids.courseNodeId,
    moduleId: ids.moduleId,
    moduleVersionId: ids.moduleVersionId
  });
  if (ids.moduleTitle) p.set('moduleTitle', ids.moduleTitle);
  return p.toString();
}

/* ---------- 2. 读 ---------- */

async function readDoc(ids) {
  fs.mkdirSync(CACHE, { recursive: true });
  const sink = path.join(CACHE, `deck-${ids.courseNodeId}.json`);
  const r = await bridge('download', {
    path: `/api/reach-deck/workspace/materialized-document?${qs(ids)}`,
    sink,
    maxMs: 120000
  }, 180000);
  const raw = fs.readFileSync(sink, 'utf8');
  const j = JSON.parse(raw);
  if (!j.document || j.document.schemaVersion !== 'reach-deck-document/v2') {
    throw new Error('拿到的不是 reach-deck-document/v2，检查 ids：' + raw.slice(0, 200));
  }
  return { json: j, file: sink, bytes: r.bytes };
}

/* ---------- 3. 文字遍历 ---------- */

function walkText(node, fn) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { node.forEach(n => walkText(n, fn)); return; }
  if (node.type === 'text' && typeof node.text === 'string') fn(node);
  for (const k of Object.keys(node)) {
    if (k === 'text' && typeof node[k] === 'string') { if (node.type !== 'text') fn(node, k); continue; }
    walkText(node[k], fn);
  }
}

function slideTexts(slide) {
  const out = [];
  for (const el of slide.elements || []) {
    let buf = '';
    walkText(el.text?.doc, n => { buf += n.text || ''; });
    if (buf.trim()) out.push({ id: el.id, ariaLabel: el.ariaLabel || '', text: buf });
  }
  return out;
}

/* ---------- 4. 写 ---------- */

async function writeDoc(ids, document, expect) {
  fs.mkdirSync(CACHE, { recursive: true });
  const bodyFile = path.join(CACHE, `body-${ids.courseNodeId}.json`);
  const body = {
    document,
    expectedDraftRevision: expect.draftRevision,
    expectedContentDigest: expect.contentDigest
  };
  fs.writeFileSync(bodyFile, JSON.stringify(body));
  const r = await bridge('postFile', {
    path: `/api/reach-deck/workspace/rematerialize?${qs(ids)}`,
    file: bodyFile,
    method: 'POST',
    maxMs: 240000
  }, 280000);
  return { status: r.status, length: r.length, sentBytes: r.sentBytes, snippet: r.snippet };
}

/* ---------- CLI ---------- */

function parseArgs(argv) {
  const opts = {};
  const pos = [];
  for (const a of argv) {
    if (a === '--dry') opts.dry = true;
    else if (a.startsWith('--page=')) opts.page = Number(a.slice(7));
    else pos.push(a);
  }
  return { pos, opts };
}

async function main() {
  const { pos, opts } = parseArgs(process.argv.slice(2));
  const [cmd, courseId, courseNodeId] = pos;
  if (!cmd) {
    console.log('命令：read | texts | replace | json | ids');
    return;
  }
  if (!courseId || !courseNodeId) throw new Error('需要 <courseId> <courseNodeId>');

  const ids = await resolveIds(courseId, courseNodeId);
  console.log(`节点「${ids.moduleTitle || ''}」 moduleVersion=${ids.moduleVersionId}`);

  if (cmd === 'ids') {
    // 下游 deck-bulk / deck-decksmith / deck-media / deck-pptx 的第一个参数都是 ids.json，
    // 以前只能从 json 命令的打印里手工抄六件套。这里直接落盘，接上那条链。
    const out = pos[3] || path.join(CACHE, `ids-${courseNodeId}.json`);
    fs.mkdirSync(CACHE, { recursive: true });
    fs.writeFileSync(out, JSON.stringify(ids, null, 2));
    console.log(JSON.stringify(ids, null, 2));
    console.log(`\n已写入 ${out}（可直接作为 bulk/decksmith/media/pptx 的第一个参数）`);
    return;
  }

  if (cmd === 'json') {
    const { json } = await readDoc(ids);
    console.log(JSON.stringify({ materialization: json.materialization, pages: json.document.pages.length, slides: json.document.nativeSlides.length }, null, 2));
    return;
  }

  if (cmd === 'read') {
    const { json, file, bytes } = await readDoc(ids);
    console.log(`已保存 ${file}（${bytes} 字节）`);
    console.log(`draftRevision=${json.materialization.draftRevision} digest=${json.materialization.contentDigest}`);
    console.log(`pages=${json.document.pages.length} nativeSlides=${json.document.nativeSlides.length} media=${json.document.resources?.media?.length || 0}`);
    return;
  }

  if (cmd === 'texts') {
    const { json } = await readDoc(ids);
    const only = opts.page;
    json.document.pages.forEach((p, i) => {
      const no = i + 1;
      if (only && no !== only) return;
      console.log(`\n#${no} ${p.title}  (${p.pageId})`);
      const ns = json.document.nativeSlides.find(s => s.pageId === p.pageId);
      if (!ns) { console.log('   （无 nativeSlide）'); return; }
      for (const t of slideTexts(ns.slide)) {
        console.log(`   [${t.id}] ${t.text.replace(/\n/g, ' ⏎ ')}`);
      }
    });
    return;
  }

  if (cmd === 'replace') {
    const from = pos[3], to = pos[4];
    if (from === undefined || to === undefined) throw new Error('用法：replace <courseId> <courseNodeId> "旧文字" "新文字" [--dry] [--page=N]');
    const { json } = await readDoc(ids);
    const doc = json.document;
    const targets = opts.page ? [doc.pages[opts.page - 1]] : doc.pages;
    const targetIds = new Set(targets.map(p => p.pageId));

    let hits = 0, pagesHit = new Set();
    for (const ns of doc.nativeSlides) {
      if (!targetIds.has(ns.pageId)) continue;
      const before = JSON.stringify(ns.slide).length;
      walkText(ns.slide, n => {
        if (typeof n.text === 'string' && n.text.includes(from)) {
          n.text = n.text.split(from).join(to);
          hits++; pagesHit.add(ns.pageId);
        }
      });
      const after = JSON.stringify(ns.slide).length;
      if (before !== after) { /* 长度变化属正常 */ }
    }
    console.log(`命中 ${hits} 处文字，涉及 ${pagesHit.size} 页`);
    if (!hits) {
      console.log('没有匹配，未改动');
      return;
    }

    if (opts.dry) {
      console.log('--dry：只预览，没有写入。改动文件留在 ' + path.join(CACHE, `dry-${ids.courseNodeId}.json`));
      fs.writeFileSync(path.join(CACHE, `dry-${ids.courseNodeId}.json`), JSON.stringify(doc));
      return;
    }

    const r = await writeDoc(ids, doc, json.materialization);
    console.log(`回写 HTTP ${r.status}（发送 ${r.sentBytes} 字节，响应 ${r.length} 字节）`);

    const again = await readDoc(ids);
    const left = countLeft(again.json.document, from);
    console.log(`复核：新 digest=${again.json.materialization.contentDigest.slice(0, 12)}，残留 "${from}" ${left} 处`);
    return;
  }

  throw new Error('未知命令：' + cmd);
}

function countLeft(doc, from) {
  let n = 0;
  for (const ns of doc.nativeSlides) {
    walkText(ns.slide, x => { if (typeof x.text === 'string' && x.text.includes(from)) n++; });
  }
  return n;
}

main().catch(e => { console.error('\n出错了：' + e.message); process.exit(1); });