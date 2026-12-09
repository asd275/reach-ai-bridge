#!/usr/bin/env node
/**
 * 按课时自动排序：第N课时 课件 → 第N课时 测验 → 第N+1课时 课件 → …
 * 用法：node reorder.js [manifest路径]
 *   默认读 pipeline/ids-manifest.json（由 discover-ids.js --write 生成）
 *   --dry 只打印将要写入的 sortKey，不发请求
 *
 * 关键：PATCH /nodes/{id} 改不动顺序，唯一入口是 PUT /courses/{id}/structure，
 * 必须带完整 nodes 数组 + expectedLockVersion（每次写成功 +1）。
 */
const fs = require('fs');
const path = require('path');

const BRIDGE = process.env.REACH_BRIDGE || 'http://127.0.0.1:8787';
const manifestPath = process.argv.find(a => a.endsWith('.json')) || path.join(__dirname, 'ids-manifest.json');
const DRY = process.argv.includes('--dry');

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function bridge(tool, p = {}, t = 90000) {
  const r = await fetch(`${BRIDGE}/tool/${tool}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...p, timeout: t })
  });
  return await r.json();
}

/** 从课程页重新抓一次 lockVersion（manifest 里的可能已过期） */
async function freshLockVersion(courseId) {
  const url = `https://teacher.reachacademy.cn/teacher/courses/${courseId}?tab=modules&_r=${Date.now()}`;
  const o = await bridge('open', { url, silent: false });
  const tabId = o.result?.id;
  if (!tabId) throw new Error('打不开课程页');
  let lv = 0, blob = '';
  for (let i = 0; i < 15; i++) {
    await sleep(3000);
    blob = '';
    for (let k = 1; k <= 30; k++) {
      const r = await bridge('dom', { op: 'text', selector: `script:nth-of-type(${k})`, tabId });
      const s = r.result || '';
      if (s.includes('courseNodeId')) blob += s;
    }
    if (blob) {
      const u = blob.split('\\"').join('"').split('\\\\').join('\\');
      lv = Number((u.match(/"lockVersion":(\d+)/) || [])[1] || 0);
      if (lv) break;
    }
  }
  await bridge('close', { tabId });
  return lv;
}

(async () => {
  const mf = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const courseId = mf.courseId;

  const order = mf.nodes.map(n => {
    const h = (n.title.match(/第\s*(\d+)\s*课时/) || [])[1];
    const isQuiz = n.moduleType === 'quiz' ? 1 : 0;
    return { ...n, hour: h ? Number(h) : 999, phase: isQuiz };
  }).sort((a, b) => (a.hour - b.hour) || (a.phase - b.phase) || (a.sortKey - b.sortKey));

  const nodes = order.map((n, i) => ({
    courseNodeId: n.courseNodeId, nodeType: n.nodeType,
    parentNodeId: n.parentNodeId === undefined ? null : n.parentNodeId,
    sortKey: (i + 1) * 1024
  }));

  console.log('目标顺序：');
  order.forEach((n, i) => console.log(`  ${(i + 1) * 1024}\t[${n.moduleType}] ${n.title}`));
  if (DRY) return console.log('\n（--dry，未写入）');

  let lv = mf.lockVersion || 0;
  for (let attempt = 1; attempt <= 3; attempt++) {
    lv = await freshLockVersion(courseId);
    console.log(`\nlockVersion = ${lv}（第 ${attempt} 次尝试）`);
    const r = await bridge('api', {
      path: `/api/portal/teacher/courses/${courseId}/structure`,
      method: 'PUT',
      body: JSON.stringify({ nodes, expectedLockVersion: lv }),
      maxMs: 60000
    }, 90000);
    const res = r.result || {};
    const code = res.status;
    if (code === 200) {
      console.log('写入成功，结构版本 →', res.data?.lockVersion);
      return;
    }
    console.log('写入失败:', code, JSON.stringify(res.data || res).slice(0, 160), '→ 重抓版本重试');
    await sleep(3000);
  }
  throw new Error('三次都失败，检查课程是否被别的页面锁住');
})().catch(e => { console.error('FATAL', e.message); process.exit(1); });