#!/usr/bin/env node
/** 逐模块打开 Deck 工作台 → 点「发布」→ 校验 */
const BRIDGE = 'http://127.0.0.1:8787';
const C = '2c577015-030a-4688-8d63-7c8680456bde';
const BASE = 'https://teacher.reachacademy.cn';

const nodes = [
  ['第1课时 课件', 'c5dd6865-012b-4e67-8136-41f003d12995', 'reach-deck'],
  ['第1课时 测验', '63af909d-67f5-4160-911d-e9f828dbfec6', 'quiz'],
  ['第2课时 课件', '40e60a18-3b3a-4425-b589-553557c14a0e', 'reach-deck'],
  ['第2课时 测验', '896a897d-9fe2-481f-888a-722cc597b207', 'quiz'],
  ['第3课时 课件', '02858725-58cf-4d27-9091-cbf4f07922bc', 'reach-deck'],
  ['第3课时 测验', '2fc609fc-69d3-4957-a4f9-a2cbab4be541', 'quiz'],
  ['第4课时 课件', 'ae64e382-13af-4dae-b46b-2f390291c0f3', 'reach-deck'],
  ['第4课时 测验', '285133bf-ac85-4a94-bdaf-e43ce6ecf9c5', 'quiz'],
  ['第5课时 课件', '65640390-9a37-4a8d-9bcc-fb68d3497ee4', 'reach-deck'],
  ['第5课时 测验', 'f33492a8-5ed9-4dd0-9c15-0291878115a4', 'quiz'],
  ['第6课时 课件', 'ede7b2e1-bbf1-499c-8320-024b5128b65a', 'reach-deck'],
  ['第6课时 测验', '4b79407f-99f7-4332-8d3a-e5b060a5f1b8', 'quiz'],
];

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function bridge(tool, p = {}, t = 90000) {
  const r = await fetch(`${BRIDGE}/tool/${tool}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...p, timeout: t })
  });
  return await r.json();
}

(async () => {
  const only = process.argv[2] || null;   // 'quiz' / 'deck' / 空=全部
  for (const [title, node, type] of nodes) {
    if (only === 'quiz' && type !== 'quiz') continue;
    if (only === 'deck' && type !== 'reach-deck') continue;
    const url = `${BASE}/teacher/courses/${C}/modules/${node}/${type === 'quiz' ? 'quiz' : 'reach-deck'}`;
    const o = await bridge('open', { url, silent: false });
    const tabId = o.result?.id;
    if (!tabId) { console.log(title, '打不开', JSON.stringify(o).slice(0, 120)); continue; }

    let ready = false;
    for (let i = 0; i < 20; i++) {
      await sleep(2500);
      const t = await bridge('dom', { op: 'text', selector: 'body', tabId });
      const txt = t.result || '';
      if (txt.length > 300 && txt.includes('发布')) { ready = true; break; }
    }
    if (!ready) { console.log(title, '页面未就绪'); await bridge('close', { tabId }); continue; }

    const hit = await bridge('dom', { op: 'clickText', selector: 'button', value: '发布', tabId });
    const clicked = hit.result === 'clicked' || hit.ok;
    console.log(title, 'clicked=', clicked);
    await sleep(6000);

    // 读回按钮状态：已发布的模块「下架」可点
    const t2 = await bridge('dom', { op: 'text', selector: 'body', tabId });
    console.log('  body 片段:', (t2.result || '').slice(0, 60).replace(/\s+/g, ' '));
    await bridge('close', { tabId });
  }
  console.log('ALL DONE');
})().catch(e => { console.error('FATAL', e.message); process.exit(1); });