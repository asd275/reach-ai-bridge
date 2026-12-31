#!/usr/bin/env node
/**
 * 批量把本地 HTML 变成平台「GenUI 互动页」
 *
 * 用法：
 *   node genui-upload.js <ids.json> <a.html> [b.html ...] [--dry]
 *   node genui-upload.js <ids.json> <目录>            # 目录下所有 .html 按文件名排序
 *
 * ids.json  六字段：organizationId / courseId / courseWorkspaceType /
 *           courseNodeId / moduleId / moduleVersionId（platform-client tree <cid> --ids 可产出）
 *
 * 做的事（每一步都有对应的实测依据，见 docs/GenUI互动页编写规范.md §12）：
 *   1. 先 GET /api/reach-deck/workspace 激活会话，再读整份 document
 *   2. 给每个 HTML 建一个占位互动页（一次 rematerialize 写回），并回读确认页数
 *   3. 逐个 preflight → 用 preflight 给的 sourceDigest/candidateDigest/targetIdentity 调 apply
 *   4. apply 的回包经常长时间不回（服务端已落库但响应体不结束），所以不靠回包判成功，
 *      改为轮询 document，直到该页 documentHtml 字节数等于 preflight 声明的字节数
 *
 * 平台硬门槛：单文件 ≤ 512 KiB；multipart 必须有 pageId 且 Idempotency-Key 头；
 * apply 必须带 sourceDigest + candidateDigest + targetContentDigest + targetDraftRevision。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const pc = require('../pipeline/platform-client.js');

const argv = process.argv.slice(2);
if (argv.length < 2) {
  console.error('用法: node genui-upload.js <ids.json> <html 文件或目录> [...] [--dry]');
  process.exit(1);
}
const DRY = argv.includes('--dry');
const idsFile = argv[0];
const VALUED = ['--into'];
const inputs = [];
for (let i = 1; i < argv.length; i++) {
  const a = argv[i];
  if (VALUED.includes(a)) { i++; continue; }
  if (a.startsWith('--')) continue;
  inputs.push(a);
}
const ids = JSON.parse(fs.readFileSync(idsFile, 'utf8')).ids || JSON.parse(fs.readFileSync(idsFile, 'utf8'));
for (const k of ['organizationId', 'courseId', 'courseNodeId', 'moduleId', 'moduleVersionId']) {
  if (!ids[k]) throw new Error(`ids.json 缺少 ${k}`);
}
ids.courseWorkspaceType = ids.courseWorkspaceType || 'draft';
const QS = pc.deckQS(ids);
const PUBLISH = argv.includes('--publish');
const LIMIT = 512 * 1024;
const u8 = s => Buffer.byteLength(s, 'utf8');
const uid = () => crypto.randomUUID();
const sleep = ms => new Promise(r => setTimeout(r, ms));

function collect() {
  const out = [];
  for (const inp of inputs) {
    const st = fs.statSync(inp);
    if (st.isDirectory()) {
      for (const f of fs.readdirSync(inp).filter(n => /\.html?$/i.test(n)).sort()) out.push(path.join(inp, f));
    } else out.push(inp);
  }
  return out;
}

function titleOf(file, html) {
  const t = html.match(/<title[^>]*>([^<]*)<\/title>/i);
  if (t && t[1].trim()) return t[1].trim().slice(0, 80);
  const h = html.match(/<h1[^>]*>([^<]*)<\/h1>/i);
  if (h && h[1].trim()) return h[1].trim().slice(0, 80);
  return path.basename(file, path.extname(file)).slice(0, 80);
}

/** 多段 multipart，字段顺序无关，但 pageId 只能有一个 */
function multipart(fields, fileBuf, filename) {
  const b = '----ReachGenUI' + crypto.randomBytes(8).toString('hex');
  const parts = [];
  for (const [k, v] of Object.entries(fields)) {
    parts.push(Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`, 'utf8'));
  }
  parts.push(Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: text/html\r\n\r\n`, 'utf8'));
  parts.push(fileBuf, Buffer.from(`\r\n--${b}--\r\n`, 'utf8'));
  return { boundary: b, body: Buffer.concat(parts) };
}

/**
 * 三种投递方式（按包大小自动选，都是实测出来的）：
 *  - 小包（≤40 KiB）走扩展的 upload（base64 塞进脚本参数），秒回，回包是完整 JSON
 *  - 大包走 download：请求体从本机文件读（扩展新加的 bodyFile），响应边读边落到本机文件，
 *    两个方向都不经过插件消息通道，所以不受「参数/回包」体积上限影响；能拿到完整 JSON
 *  - 兜底 postFile：只回 1500 字摘要，用 loose() 正则抠字段
 * 为什么不用 upload 传大包：实测 374 KiB 的页在 upload 通道 240 s 等不到回包。
 */
const SMALL = 40 * 1024;
function loose(snippet) {
  if (!snippet) return {};
  try { return JSON.parse(snippet); } catch (e) { }
  const pick = (re) => { const m = String(snippet).match(re); return m ? m[1] : undefined; };
  return {
    canApply: pick(/"canApply":(true|false)/) === 'true',
    applicationId: pick(/"applicationId":"([^"]+)"/),
    sourceDigest: pick(/"sourceDigest":"(sha256:[0-9a-f]+)"/),
    candidateDigest: pick(/"candidateDigest":"(sha256:[0-9a-f]+)"/),
    documentHtmlUtf8Bytes: Number(pick(/"documentHtmlUtf8Bytes":(\d+)/) || 0),
    targetContentDigest: pick(/"targetIdentity":\{"contentDigest":"([0-9a-f]+)"/),
    targetDraftRevision: Number(pick(/"targetIdentity":[\s\S]*?"draftRevision":(\d+)/) || 0),
    diagnostics: [...String(snippet).matchAll(/"code":"([^"]+)","severity":"([^"]+)"/g)].map(m => ({ code: m[1], severity: m[2] }))
  };
}

const TMP = process.env.TEMP || process.env.TMPDIR || '/tmp';
function tmpName(tag) { return path.join(TMP, `genui-${tag}-${uid()}.bin`); }

const upload = async (ep, fields, buf, filename, timeout) => {
  const f = multipart(fields, buf, filename);
  const apiUrl = `/api/reach-deck/imports/interactive-html/${ep}?${QS}`;
  if (f.body.length <= SMALL) {
    return pc.call('upload', {
      path: apiUrl, method: 'POST', contentType: `multipart/form-data; boundary=${f.boundary}`,
      bodyBase64: f.body.toString('base64'), headers: { 'Idempotency-Key': uid() }
    }, timeout);   // {ok,status,data,length}
  }
  const bodyTmp = tmpName('mp');
  const resTmp = tmpName('res');
  fs.writeFileSync(bodyTmp, f.body);
  try {
    let w;
    try {
      w = await pc.call('download', {
        path: apiUrl, sink: resTmp, method: 'POST', bodyFile: bodyTmp, maxMs: timeout, chunkChars: 40000,
        headers: { 'Content-Type': `multipart/form-data; boundary=${f.boundary}`, 'Idempotency-Key': uid() }
      }, timeout + 30000);
    } catch (e) {
      if (e.message && /等待插件超时/.test(e.message)) throw e;
      // download 被 maxMs 掐断时也可能已经落了一部分，下面统一从文件里解析
      w = { status: 0, bytes: fs.existsSync(resTmp) ? fs.statSync(resTmp).size : 0, error: e.message };
    }
    const raw = fs.existsSync(resTmp) ? fs.readFileSync(resTmp, 'utf8') : '';
    let data = {};
    try { data = raw ? JSON.parse(raw) : {}; } catch (e) { data = loose(raw); }
    return { status: w.status || (data && data.ok ? 200 : 0), data, length: raw.length, via: 'download', raw };
  } finally { try { fs.unlinkSync(bodyTmp); } catch (e) { } }
};

const pull = async () => {
  try { await pc.api(`/api/reach-deck/workspace?${QS}`, { timeout: 20000 }); } catch (e) { /* 激活失败不致命 */ }
  return pc.deckDoc(ids);
};

async function main() {
  const files = collect();
  if (!files.length) throw new Error('没找到 HTML 文件');
  const INTO = (() => {
    const i = argv.indexOf('--into');
    if (i < 0) return [];
    const v = (argv[i + 1] || '').split(',').map(s => s.trim()).filter(Boolean);
    if (!v.length) throw new Error('--into 后面要跟 pageId 列表（逗号分隔，按文件顺序）');
    return v;
  })();
  const jobs = [];
  for (const f of files) {
    const html = fs.readFileSync(f, 'utf8');
    const bytes = u8(html);
    if (bytes > LIMIT) { console.log(`跳过 ${path.basename(f)}：${(bytes / 1024).toFixed(0)} KiB > 512 KiB 上限`); continue; }
    jobs.push({ file: f, html, buf: Buffer.from(html, 'utf8'), bytes, title: titleOf(f, html), pageId: 'page-' + uid() });
  }
  if (INTO.length && INTO.length !== jobs.length) throw new Error(`--into 给了 ${INTO.length} 个 pageId，但要传 ${jobs.length} 份文件`);
  jobs.forEach((j, i) => { if (INTO.length) j.pageId = INTO[i]; });
  console.log(`目标模块 ${ids.courseId}/${ids.moduleId}，待上传 ${jobs.length} 份 HTML${INTO.length ? '（覆盖既有页）' : ''}`);

  const base = await pull();
  const doc = JSON.parse(JSON.stringify(base.document));
  const mat = base.materialization;
  const maxOrder = doc.pages.reduce((m, p) => Math.max(m, Number(p.order) || 0), 0);

  if (INTO.length) {
    const gone = jobs.filter(j => !doc.pages.some(p => p.pageId === j.pageId));
    if (gone.length) throw new Error(`--into 里有 ${gone.length} 个页在草稿里不存在：${gone.map(g => g.pageId).join(', ')}`);
    console.log('覆盖既有页：跳过建页');
  } else {
  // 占位页：apply 之前页必须先存在（对不存在的 pageId 做 preflight 会 409）
  jobs.forEach((j, i) => {
    doc.pages.push({
      pageId: j.pageId, title: j.title, order: maxOrder + i + 1, revision: 1, sceneType: 'interactive',
      scene: {
        schemaVersion: 'reach-interactive-scene/v2', id: j.pageId, title: j.title, sceneType: 'interactive',
        documentHtml: '<!doctype html><html><head><meta charset="utf-8"><title>占位</title></head><body><p>占位页</p></body></html>',
        bridgeVersion: 'reach-interactive-bridge/v1', runtimeDependencies: [],
        runtimePolicy: { completionMode: 'none', allowReset: true, maximumDurationSeconds: null },
        eventManifest: { schemaVersion: 'reach-interactive-event-manifest/v1', events: [] }
      }
    });
  });
  console.log(`建页：${base.document.pages.length} → ${doc.pages.length} 页`);
  if (DRY) { jobs.forEach(j => console.log(`  [dry] ${path.basename(j.file)} → ${j.pageId} 《${j.title}》 ${j.bytes} B`)); return; }

  const bodyFile = path.join(process.env.TEMP || '/tmp', `genui-body-${Date.now()}.json`);
  fs.writeFileSync(bodyFile, JSON.stringify({ document: doc, expectedDraftRevision: mat.draftRevision, expectedContentDigest: mat.contentDigest }));
  const tWrite = Date.now();
  const w = await pc.call('postFile', { path: `/api/reach-deck/workspace/rematerialize?${QS}`, file: bodyFile, method: 'POST', maxMs: 240000 }, 300000);
  const st = (w || {}).status;
  console.log(`建页写回 http=${st} 用时 ${Date.now() - tWrite}ms`);
  if (st !== 200 && st !== 201) throw new Error('建页写回失败：' + JSON.stringify(w).slice(0, 300));

  const afterCreate = await pull();
  const missing = jobs.filter(j => !afterCreate.document.pages.some(p => p.pageId === j.pageId));
  if (missing.length) throw new Error(`建页回读失败，缺 ${missing.length} 页：${missing.map(m => path.basename(m.file)).join(', ')}`);
  console.log('建页回读确认：全部页已在平台');
  }

  const results = [];
  for (const j of jobs) {
    const t0 = Date.now();
    let pf;
    try {
      pf = await upload('preflight', { pageId: j.pageId }, j.buf, path.basename(j.file), 120000);
    } catch (e) { results.push({ j, ok: false, why: 'preflight 失败：' + e.message }); continue; }
    const pd = pf.data || {};
    const candDigest = (pd.candidate && pd.candidate.candidateDigest) || pd.candidateDigest;
    const tgtContent = (pd.targetIdentity && pd.targetIdentity.contentDigest) || pd.targetContentDigest;
    const tgtRev = pd.targetIdentity ? pd.targetIdentity.draftRevision : pd.targetDraftRevision;
    const expectBytes = (pd.candidate && pd.candidate.documentHtmlUtf8Bytes) || pd.documentHtmlUtf8Bytes;
    const codes = (pd.diagnostics || []).map(d => `${d.code}/${d.severity}`).join(', ');
    if (pf.status !== 200 || !pd.canApply || !candDigest || !tgtContent) {
      results.push({ j, ok: false, why: `preflight http=${pf.status} canApply=${pd.canApply} ${codes}` });
      console.log(`✗ ${path.basename(j.file)} preflight 拦下：${codes || JSON.stringify(pd).slice(0, 120)}`);
      continue;
    }

    const fields = {
      pageId: j.pageId, sourceDigest: pd.sourceDigest, candidateDigest: candDigest,
      targetContentDigest: tgtContent, targetDraftRevision: tgtRev
    };
    let apStatus = 'unknown';
    try {
      const ap = await upload('apply', fields, j.buf, path.basename(j.file), 40000);
      apStatus = ap.status;
      if (ap.status === 400 || ap.status === 409) {
        results.push({ j, ok: false, why: `apply http=${ap.status} ${JSON.stringify(ap.data).slice(0, 160)}` });
        console.log(`✗ ${path.basename(j.file)} apply 被拒 http=${ap.status} ${JSON.stringify(ap.data).slice(0, 120)}`);
        continue;
      }
    } catch (e) {
      // 回包不来是常态（服务端已落库但响应体不结束），靠轮询判定
      apStatus = 'no-response';
    }

    const expect = expectBytes;
    let ok = false, gotBytes = 0, waited = 0;
    while (waited < 90000) {
      await sleep(2000); waited += 2000;
      const d = await pull();
      const p = d.document.pages.find(x => x.pageId === j.pageId);
      const html = ((p && p.scene) || {}).documentHtml || '';
      gotBytes = u8(html);
      if (gotBytes === expect && !html.includes('占位页')) { ok = true; break; }
    }
    results.push({ j, ok, why: ok ? `apply http=${apStatus} → 轮询 ${waited}ms 确认` : `等 ${waited}ms 未变（现 ${gotBytes} B / 应 ${expect} B）` });
    console.log(`${ok ? '✓' : '✗'} ${path.basename(j.file)} 《${j.title}》 ${(j.bytes / 1024).toFixed(1)} KiB ${ok ? `已落地（${Date.now() - t0}ms）` : '未确认'}`);
  }

  const good = results.filter(r => r.ok).length;
  console.log(`\n合计 ${results.length} 份：成功 ${good}，失败 ${results.length - good}`);
  for (const r of results.filter(x => !x.ok)) console.log(`  失败 ${path.basename(r.j.file)}：${r.why}`);

  // 学生端看到的是已发布版本，草稿落地不等于学生能看到
  if (PUBLISH && good) {
    const pub = await pc.deckPublish(ids);
    console.log(`发布模块 http=${pub.status} digest=${String(pub.data && pub.data.contentDigest).slice(0, 12)}`);
  }

  if (good !== results.length) process.exit(2);
}

main().catch(e => { console.error('失败：', e.message); process.exit(1); });

