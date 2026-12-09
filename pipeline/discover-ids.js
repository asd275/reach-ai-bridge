#!/usr/bin/env node
/**
 * 自动发现某门课的六个 ID，生成 course-ids-<ver8>.json
 * 用法：node discover-ids.js <courseId> [--write]
 *   不带 --write 只打印清单（安全预览）
 *
 * 原理：课程页的 Next.js RSC 数据里带全部节点（courseNodeId/moduleId/moduleVersionId/moduleTitle/nodeType/sortKey）
 * 和 organizationId；只要把这些 script 抓下来反转义，正则抽出每个节点对象即可。
 */
const fs = require('fs');
const path = require('path');

const BRIDGE = process.env.REACH_BRIDGE || 'http://127.0.0.1:8787';
const OUT = path.join(__dirname);

const courseId = process.argv[2];
const WRITE = process.argv.includes('--write');
const pickIdx = process.argv.indexOf('--pick');
const PICK = pickIdx > 0 ? Number(process.argv[pickIdx + 1]) : 0;
if (!courseId) { console.error('用法: node discover-ids.js <courseId> [--write] [--pick <序号>]'); process.exit(1); }

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function bridge(tool, p = {}, t = 90000) {
  const r = await fetch(`${BRIDGE}/tool/${tool}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...p, timeout: t })
  });
  return await r.json();
}

(async () => {
  const url = `https://teacher.reachacademy.cn/teacher/courses/${courseId}?tab=modules&_r=${Date.now()}`;
  const o = await bridge('open', { url, silent: false });
  const tabId = o.result?.id;
  if (!tabId) throw new Error('打不开课程页: ' + JSON.stringify(o).slice(0, 160));

  let ready = false;
  for (let i = 0; i < 15; i++) {
    await sleep(3000);
    const t = await bridge('dom', { op: 'text', selector: 'body', tabId });
    if ((t.result || '').includes('新建模块')) { ready = true; break; }
  }
  if (!ready) throw new Error('课程页未就绪（检查登录态）');

  // 逐个 nth-of-type 试，捞出所有带 courseNodeId 的 script
  let blob = '';
  for (let i = 1; i <= 30; i++) {
    const r = await bridge('dom', { op: 'text', selector: `script:nth-of-type(${i})`, tabId });
    const s = r.result || '';
    if (s.includes('courseNodeId')) blob += s;
  }
  if (!blob) throw new Error('没抓到含 courseNodeId 的脚本（页面结构可能变了）');

  const u = blob.split('\\"').join('"').split('\\\\').join('\\');
  const org = (u.match(/"organizationId":"([0-9a-f-]{36})"/) || [])[1];
  if (!org) throw new Error('没找到 organizationId');
  const lockVersion = Number((u.match(/"lockVersion":(\d+)/) || [])[1] || 0);

  const objs = [];
  const re = /\{[^{}]*"courseNodeId"[^{}]*\}/g;
  let m;
  while ((m = re.exec(u))) {
    try { objs.push(JSON.parse(m[0])); } catch (e) { /* 跳过残片 */ }
  }
  const seen = new Set();
  const nodes = [];
  for (const n of objs) {
    if (seen.has(n.courseNodeId)) continue;
    seen.add(n.courseNodeId);
    nodes.push({
      title: n.moduleTitle || n.title || '(未命名)',
      nodeType: n.nodeType,
      moduleType: n.moduleType || null,
      courseNodeId: n.courseNodeId,
      moduleId: n.moduleId || n.courseNodeId,   // quiz 模块的 moduleId 就等于 courseNodeId
      moduleVersionId: n.moduleVersionId || null,
      sortKey: n.sortKey,
      status: n.moduleVersionStatus || null
    });
  }
  nodes.sort((a, b) => a.sortKey - b.sortKey);

  console.log(`courseId = ${courseId}`);
  console.log(`organizationId = ${org}`);
  console.log(`节点 ${nodes.length} 个：`);
  nodes.forEach((n, i) => {
    console.log(`${String(i + 1).padStart(2)}. [${n.moduleType || '-'}] ${n.title}`);
    console.log(`     node=${n.courseNodeId}  mod=${n.moduleId}  ver=${n.moduleVersionId}  ${n.status || ''}`);
  });

  if (!WRITE && !PICK) { console.log('\n（预览模式，加 --write 才会落盘，或用 --pick <序号> 直接指定出课目标）'); await bridge('close', { tabId }); return; }

  const written = [];
  for (const n of nodes) {
    if (!n.moduleVersionId) continue;
    const slug = n.moduleVersionId.slice(0, 8);
    const payload = {
      ids: {
        organizationId: org,
        courseId,
        courseWorkspaceType: 'draft',
        courseNodeId: n.courseNodeId,
        moduleId: n.moduleId,
        moduleVersionId: n.moduleVersionId
      }
    };
    const file = path.join(OUT, `course-ids-${slug}.json`);
    fs.writeFileSync(file, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    written.push({ t: n.title, f: `course-ids-${slug}.json` });
  }
  fs.writeFileSync(path.join(OUT, 'ids-manifest.json'),
    JSON.stringify({ courseId, organizationId: org, lockVersion, nodes }, null, 2) + '\n', 'utf8');

  console.log(`\n已写 ${written.length} 个 ids 文件 + ids-manifest.json`);
  written.forEach(w => console.log(`  ${w.f}  ←  ${w.t}`));

  // --pick <序号>：把这个模块直接写成 course-ids.json，省掉手工填六个 id
  if (PICK) {
    const n = nodes[PICK - 1];
    if (!n) throw new Error(`序号越界：只有 ${nodes.length} 个节点`);
    if (!n.moduleVersionId) throw new Error(`第 ${PICK} 个节点没有草稿版本，换一个`);
    const payload = {
      ids: {
        organizationId: org,
        courseId,
        courseWorkspaceType: 'draft',
        courseNodeId: n.courseNodeId,
        moduleId: n.moduleId,
        moduleVersionId: n.moduleVersionId,
        moduleTitle: n.title
      }
    };
    fs.writeFileSync(path.join(OUT, 'course-ids.json'),
      JSON.stringify(payload, null, 2) + '\n', 'utf8');
    console.log(`\n已写成 course-ids.json ← 第 ${PICK} 个：${n.title}`);
  }

  await bridge('close', { tabId });
})().catch(e => { console.error('FATAL', e.message); process.exit(1); });