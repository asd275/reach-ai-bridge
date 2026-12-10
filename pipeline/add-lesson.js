#!/usr/bin/env node
/**
 * 在既有课程里新建一个 reach-deck 模块，并把本地 nativeSlides 全量推上去。
 *
 * 平台侧的坑（都实测过）：
 *  1. 模块 URL 里的那段 ID 其实是 courseNodeId，moduleId 与 moduleVersionId 另有其值，
 *     只能从课程页 RSC payload（body.innerHTML）里正则取。
 *  2. 新建模块后页面是客户端追加的，RSC 数据还没重取 → 必须 nav 重载一次才有新模块的 ID。
 *  3. 未初始化 workspace 直接 rematerialize 会 409「has not been materialized yet」，
 *     必须先 POST /api/reach-deck/workspace/blank 建空白文档。
 *  4. 如果进过平台的 01 教学需求 / 02 教学设计 / 03 分页大纲 流程，会留下
 *     「A Reach Deck create operation is already in progress」的锁，blank 永久 409。
 *     这种模块只能从课程里移除重建 —— 所以本脚本刻意不碰任何"生成"按钮。
 *
 * 用法：
 *   node add-lesson.js <courseId> <tabId> "<模块标题>" <nativeSlides.json>
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const BRIDGE = process.env.REACH_BRIDGE || 'http://127.0.0.1:8787';
const ORG = (() => {
  const v = process.env.REACH_ORG;
  if (!v) { console.error('缺少环境变量 REACH_ORG（组织 ID）'); process.exit(1); }
  return v;
})();
const [courseId, rawTabId, title, srcFile] = process.argv.slice(2);
const tabId = Number(rawTabId);
if (!courseId || !tabId || !title || !srcFile) {
  console.error('用法: node add-lesson.js <courseId> <tabId> "<模块标题>" <nativeSlides.json>');
  process.exit(1);
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function tool(name, body) {
  const r = await fetch(`${BRIDGE}/tool/${name}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const j = await r.json();
  if (!j.ok) throw new Error(`${name}: ${j.error}`);
  return j.result;
}

const dom = (op, extra) => tool('dom', Object.assign({ op, tabId }, extra));

function parseModules(h) {
  const out = [];
  const re = /courseNodeId\\":\\"([0-9a-f-]{36})/g;
  let m;
  while ((m = re.exec(h))) {
    const seg = h.slice(m.index, m.index + 1200);
    const mod = (seg.match(/\\"moduleId\\":\\"([0-9a-f-]{36})/) || [])[1];
    const ver = (seg.match(/\\"moduleVersionId\\":\\"([0-9a-f-]{36})/) || [])[1];
    const t = (seg.match(/\\"moduleTitle\\":\\"([^\\]*)/) || [])[1];
    if (mod && ver) out.push({ node: m[1], mod, ver, title: t || '' });
  }
  return out;
}

async function waitReady(timeoutMs = 40000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const tx = await dom('text', { selector: 'body' });
    if (tx.length > 150 && tx.includes('新建模块')) return tx;
    await sleep(1500);
  }
  throw new Error('课程页加载超时');
}

(async () => {
  const courseUrl = `https://teacher.reachacademy.cn/teacher/courses/${courseId}?tab=modules`;
  await tool('nav', { url: courseUrl, tabId });
  await sleep(3000);
  await waitReady();

  // 1. 新建模块
  await dom('clickText', { selector: 'button', value: '新建模块' });
  await sleep(1200);
  if ((await dom('count', { selector: '[role=dialog]' })) < 1) throw new Error('新建模块弹窗没出现');
  await dom('fill', { selector: '[role=dialog] input[name=title]', value: title });
  await dom('clickText', { selector: "form[aria-label='新建模块'] button", value: '创建' });
  await sleep(4000);
  console.log('模块已创建：%s', title);

  // 2. 重载拿 ID
  await tool('nav', { url: courseUrl, tabId });
  await sleep(3000);
  await waitReady();
  const html = await dom('html', { selector: 'body' });
  const list = parseModules(html);
  const hit = list.find(x => x.title.trim() === title.trim());
  if (!hit) {
    console.error('课程树里找到的模块：', list.map(x => x.title).join(' | '));
    throw new Error('没找到刚建的模块：' + title);
  }
  console.log('NODE=%s MOD=%s VER=%s', hit.node, hit.mod, hit.ver);

  // 3. blank 初始化
  const q = new URLSearchParams({
    organizationId: ORG, courseId,
    courseWorkspaceType: 'draft',
    courseNodeId: hit.node, moduleId: hit.mod, moduleVersionId: hit.ver
  });
  const b = await tool('api', { path: `/api/reach-deck/workspace/blank?${q}`, method: 'POST', body: {}, tabId });
  console.log('blank http=%s', b.status);
  if (b.status !== 201 && b.status !== 409) throw new Error('blank 失败：' + JSON.stringify(b.data).slice(0, 200));
  if (b.status === 409) throw new Error('workspace 被 create 锁占用，需先从课程里移除该模块重建');

  // 4. 全量推送（push-first 内部自行取基线 rev/digest）
  const idsFile = path.join(__dirname, `course-ids-${hit.ver.slice(0, 8)}.json`);
  fs.writeFileSync(idsFile, JSON.stringify({
    ids: {
      courseId, organizationId: ORG, moduleId: hit.mod,
      courseWorkspaceType: 'draft', courseNodeId: hit.node, moduleVersionId: hit.ver
    }
  }, null, 2));
  const out = execFileSync(process.execPath, [path.join(__dirname, 'push-first.js'), srcFile, idsFile], { encoding: 'utf8' });
  console.log(out.trim().split('\n').slice(-3).join('\n'));
  console.log('DONE %s', title);
})().catch(e => { console.error('失败：', e.message); process.exit(1); });