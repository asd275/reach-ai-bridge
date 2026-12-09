#!/usr/bin/env node
/**
 * 操作录制器：按脚本顺序点平台的 UI，每步记录 flows 文件大小与时间戳，
 * 便于事后把「操作」和「请求」对齐。
 */
const fs = require('fs');
const BRIDGE = 'http://127.0.0.1:8787';
const FLOWS = 'E:/插件/cache/mitm/flows.mitm';
const LOG = 'E:/插件/cache/mitm/actions.log';

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function bridge(tool, p = {}, t = 90000) {
  const r = await fetch(`${BRIDGE}/tool/${tool}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...p, timeout: t })
  });
  return await r.json();
}
const size = () => { try { return fs.statSync(FLOWS).size; } catch { return 0; } };
function log(line) {
  const row = `${new Date().toISOString()}\t${size()}\t${line}`;
  fs.appendFileSync(LOG, row + '\n', 'utf8');
  console.log(row);
}
const text = async (tabId) => (await bridge('dom', { op: 'text', selector: 'body', tabId })).result || '';
const click = async (tabId, sel, val) => {
  const r = await bridge('dom', { op: 'clickText', selector: sel, value: val, tabId });
  return r.result === 'clicked';
};

(async () => {
  const tabId = Number(fs.readFileSync('E:/插件/cache/mitm-tab.txt', 'utf8').trim());
  fs.writeFileSync(LOG, '', 'utf8');
  log(`START tab=${tabId}`);

  // ---- 区块 1：课程页弹窗类 ----
  log('act: 点开「新建模块」弹窗');
  await click(tabId, 'button', '新建模块');
  await sleep(2500);
  const b1 = await bridge('dom', { op: 'texts', selector: 'form[aria-label="新建模块"] *', tabId });
  log('弹窗内容: ' + JSON.stringify((b1.result || []).filter(Boolean).slice(0, 12)));
  await bridge('dom', { op: 'type_esc', selector: 'body', tabId }).catch(() => {});
  // 关闭弹窗（Esc）
  await bridge('dom', { op: 'key', selector: 'body', value: 'Escape', tabId }).catch(() => {});
  await sleep(1500);
  log('act: 关闭新建模块弹窗');

  // ---- 区块 2：章节/展开收起 ----
  for (const label of ['全部展开', '全部收起', '新建章']) {
    log(`act: 点「${label}」`);
    const ok = await click(tabId, 'button', label);
    log(`  → ${ok ? 'clicked' : '未命中'}`);
    await sleep(2000);
    if (label === '新建章') {
      await bridge('dom', { op: 'key', selector: 'body', value: 'Escape', tabId }).catch(() => {});
      log('  → 关闭新建章弹窗');
      await sleep(1200);
    }
  }

  // ---- 区块 3：行内重命名 ----
  log('act: 点第一行重命名');
  const rn = await bridge('dom', { op: 'click', selector: '[data-course-module] button[aria-label^="重命名"]', tabId });
  log('  → ' + JSON.stringify(rn).slice(0, 120));
  await sleep(2000);
  log('act: 取消重命名（Esc）');
  await bridge('dom', { op: 'key', selector: 'body', value: 'Escape', tabId }).catch(() => {});
  await sleep(1200);

  // ---- 区块 4：预览（第一个模块）----
  log('act: 点第一行「预览」');
  const pv = await click(tabId, '[data-course-module] button', '预览');
  log('  → ' + pv);
  await sleep(5000);

  log('END 区块结束');
})().catch(e => { console.error('FATAL', e.message); process.exit(1); });