#!/usr/bin/env node
/**
 * 一次性把一批课时测验建进课程：建 quiz 模块 → 打开 /quiz 页触发草稿 →
 * 保存草稿拿到平台权威 lineage → 用 push-quiz.js 覆盖成本地 15 题。
 *
 * 为什么非要打开页面保存一次：PUT draft 校验 paper_identity_lineage_id
 * 必须等于平台权威草稿的 lineage，自己造 uuid 必然 409。
 *
 * 用法：node add-quiz.js <courseId> <lessonId> "<模块标题>" <localPayload.json>
 *   lessonId 仅用于日志。
 */
const path = require('path');
const { execFileSync } = require('child_process');

const BRIDGE = process.env.REACH_BRIDGE || 'http://127.0.0.1:8787';
const sleep = ms => new Promise(r => setTimeout(r, ms));

const [courseId, lessonId, title, payloadFile] = process.argv.slice(2);
if (!courseId || !title || !payloadFile) {
  console.error('用法: node add-quiz.js <courseId> <lessonId> "<模块标题>" <localPayload.json>');
  process.exit(1);
}

async function tool(name, params) {
  const r = await fetch(`${BRIDGE}/tool/${name}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params)
  });
  const j = await r.json();
  if (!j.ok) throw new Error(`${name}: ${j.error}`);
  return j.result;
}
const dom = (tabId, op, extra) => tool('dom', Object.assign({ op, tabId }, extra));

async function openTab(url) {
  const r = await tool('open', { url, silent: false });
  return r.id;
}
async function closeTab(tabId) {
  try { await tool('close', { tabId }); } catch (e) { }
}
async function waitText(tabId, needle, timeoutMs = 40000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const tx = await dom(tabId, 'text', { selector: 'body' });
      if (tx && tx.length > 120 && (!needle || tx.includes(needle))) return tx;
    } catch (e) { }
    await sleep(1500);
  }
  return '';
}

(async () => {
  const courseUrl = `https://teacher.reachacademy.cn/teacher/courses/${courseId}?tab=modules`;
  let tab = await openTab(courseUrl);
  await waitText(tab, '新建模块');

  // 已存在同名模块就直接复用
  let nodeId = null;
  const rows = await dom(tab, 'count', { selector: '[data-course-module]' });
  const titles = (await dom(tab, 'texts', { selector: '.TeacherCourses_rowTitle__djLrQ' })) || [];
  for (let i = 0; i < rows; i++) {
    if ((titles[i] || '').trim() === title.trim()) {
      nodeId = await dom(tab, 'attr', { selector: '[data-course-module]', attr: 'data-course-module', index: i });
      break;
    }
  }

  if (!nodeId) {
    let opened = false;
    for (let attempt = 0; attempt < 3 && !opened; attempt++) {
      try {
        await dom(tab, 'clickText', { selector: 'button', value: '新建模块' });
      } catch (e) { }
      for (let k = 0; k < 8; k++) {
        await sleep(1000);
        const c = await dom(tab, 'count', { selector: '[role=dialog]' });
        if (c > 0) { opened = true; break; }
      }
    }
    if (!opened) throw new Error('新建模块弹窗没出现');
    await dom(tab, 'click', { selector: '[role=dialog] [data-module-type=quiz]' });
    await sleep(600);
    await dom(tab, 'fill', { selector: '[role=dialog] input[name=title]', value: title });
    await dom(tab, 'clickText', { selector: "form[aria-label='新建模块'] button", value: '创建' });
    await sleep(4000);
    await closeTab(tab);
    tab = await openTab(courseUrl);
    await waitText(tab, '新建模块');
    const n2 = await dom(tab, 'count', { selector: '[data-course-module]' });
    const t2 = (await dom(tab, 'texts', { selector: '.TeacherCourses_rowTitle__djLrQ' })) || [];
    for (let i = 0; i < n2; i++) {
      if ((t2[i] || '').trim() === title.trim()) {
        nodeId = await dom(tab, 'attr', { selector: '[data-course-module]', attr: 'data-course-module', index: i });
        break;
      }
    }
  }
  if (!nodeId) throw new Error('课程树里找不到模块：' + title);
  console.log('%s → node=%s', title, nodeId);

  // 打开 /quiz 页，填一句题干并保存，让平台建出权威草稿
  await closeTab(tab);
  tab = await openTab(`https://teacher.reachacademy.cn/teacher/courses/${courseId}/modules/${nodeId}/quiz`);
  const tx = await waitText(tab, '测验设置');
  if (!tx.includes('测验设置')) throw new Error('测验页没加载出来');
  await dom(tab, 'clickText', { selector: 'button', value: '下一步：题目编辑' });
  await sleep(3500);
  await dom(tab, 'type', { selector: 'div.tiptap', index: 1, value: '占位题干' });
  await sleep(600);
  await dom(tab, 'clickText', { selector: 'button', value: '保存草稿' });
  await sleep(7000);

  // 覆盖成本地题目
  const out = execFileSync(process.execPath, [path.join(__dirname, 'push-quiz.js'), courseId, nodeId, payloadFile],
    { encoding: 'utf8', env: Object.assign({}, process.env, { REACH_TAB: String(tab) }) });
  console.log(out.trim());
  await closeTab(tab);
  console.log('DONE %s', title);
})().catch(e => { console.error('失败：', e.message); process.exit(1); });