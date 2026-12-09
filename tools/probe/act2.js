#!/usr/bin/env node
/** 第二批：Deck 工作台 + 测验编辑器里的只读/安全操作 */
const fs = require('fs');
const BRIDGE = 'http://127.0.0.1:8787';
const FLOWS = 'E:/插件/cache/mitm/flows.mitm';
const LOG = 'E:/插件/cache/mitm/actions2.log';
const C = '2c577015-030a-4688-8d63-7c8680456bde';
const H1 = 'c5dd6865-012b-4e67-8136-41f003d12995';
const Q1 = '63af909d-67f5-4160-911d-e9f828dbfec6';

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function bridge(tool, p = {}, t = 90000) {
  const r = await fetch(`${BRIDGE}/tool/${tool}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...p, timeout: t })
  });
  return await r.json();
}
const size = () => { try { return fs.statSync(FLOWS).size; } catch { return 0; } };
const log = l => { const row = `${new Date().toISOString()}\t${size()}\t${l}`; fs.appendFileSync(LOG, row + '\n', 'utf8'); console.log(row); };
const click = async (tab, sel, val) => (await bridge('dom', { op: 'clickText', selector: sel, value: val, tabId: tab })).result === 'clicked';
const txt = async (tab, sel = 'body') => (await bridge('dom', { op: 'text', selector: sel, tabId: tab })).result || '';

async function openReady(url, need) {
  const o = await bridge('open', { url, silent: false });
  const tab = o.result?.id;
  for (let i = 0; i < 15; i++) {
    await sleep(3000);
    const t = await txt(tab);
    if (t.includes(need)) return tab;
  }
  return tab;
}

(async () => {
  fs.writeFileSync(LOG, '', 'utf8');

  // ===== A. 课件工作台 =====
  log('open 课件工作台 h1');
  let tab = await openReady(`https://teacher.reachacademy.cn/teacher/courses/${C}/modules/${H1}/reach-deck`, '发布');
  log(`tab=${tab} 就绪=${(await txt(tab)).length}`);

  for (const label of ['保存', '生成任务状态', '试学']) {
    log(`act: 点「${label}」`);
    const ok = await click(tab, 'button', label);
    log(`  → ${ok}`);
    await sleep(4000);
  }

  log('act: 切到「讲稿」面板');
  const okN = await click(tab, 'button', '讲稿');
  log('  → ' + okN);
  await sleep(3000);
  const panel = await txt(tab);
  log('  面板含关键词: ' + ['仅保存草稿', '保存讲稿并生成音频与动画', '试听'].filter(k => panel.includes(k)).join(','));

  for (const label of ['仅保存草稿', '试听']) {
    log(`act: 点「${label}」`);
    const ok = await click(tab, 'button', label);
    log(`  → ${ok}`);
    await sleep(5000);
  }

  log('act: 点「发布」');
  const okPub = await click(tab, 'button', '发布');
  log('  → ' + okPub);
  await sleep(8000);
  await bridge('close', { tabId: tab });
  log('close 课件工作台');

  // ===== B. 测验编辑器 =====
  log('open 测验编辑器 h1');
  tab = await openReady(`https://teacher.reachacademy.cn/teacher/courses/${C}/modules/${Q1}/quiz`, '发布');
  log(`tab=${tab} 就绪=${(await txt(tab)).length}`);

  for (const label of ['测验设置', '题目编辑', '保存草稿', '分配分值', '添加题目']) {
    log(`act: 点「${label}」`);
    const ok = await click(tab, 'button', label);
    log(`  → ${ok}`);
    await sleep(3500);
  }

  log('act: 点「发布」（测验）');
  const okQ = await click(tab, 'button', '发布');
  log('  → ' + okQ);
  await sleep(7000);
  await bridge('close', { tabId: tab });
  log('END');
})().catch(e => { console.error('FATAL', e.message); process.exit(1); });