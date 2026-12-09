#!/usr/bin/env node
/** 抓平台的按钮清单：每个页面上的按钮文本 / aria-label / 是否禁用 */
const fs = require('fs');
const BRIDGE = 'http://127.0.0.1:8787';
const OUT = 'E:/插件/cache/mitm/ui-map.md';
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
const txt = async (tab, sel = 'body') => (await bridge('dom', { op: 'text', selector: sel, tabId: tab })).result || '';
const html = async (tab, sel) => (await bridge('dom', { op: 'html', selector: sel, tabId: tab })).result || '';

/** 从 HTML 片段里抽按钮 */
function parseButtons(fragment) {
  const out = [];
  const re = /<button\b([^>]*)>([\s\S]*?)<\/button>/g;
  let m;
  while ((m = re.exec(fragment))) {
    const attrs = m[1];
    const inner = m[2];
    const label = (attrs.match(/aria-label="([^"]*)"/) || [])[1] || '';
    const text = inner.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    const disabled = /\bdisabled(=|\s|>)/.test(attrs);
    const cls = (attrs.match(/class="([^"]*)"/) || [])[1] || '';
    if (!label && !text) continue;
    out.push({ label, text: text.slice(0, 40), disabled, cls: cls.slice(0, 60) });
  }
  const seen = new Set();
  return out.filter(b => {
    const k = (b.label || b.text) + b.disabled;
    if (seen.has(k)) return false;
    seen.add(k); return true;
  });
}

(async () => {
  const lines = ['# 平台按钮清单（mitmproxy 抓包同期记录）', '', `生成于 ${new Date().toISOString()}`, ''];

  const pages = [
    ['课程页（?tab=modules）', `https://teacher.reachacademy.cn/teacher/courses/${C}?tab=modules`, '新建模块', '[data-course-module]'],
    ['课件工作台（Deck）', `https://teacher.reachacademy.cn/teacher/courses/${C}/modules/${H1}/reach-deck`, '发布', null],
    ['测验编辑器', `https://teacher.reachacademy.cn/teacher/courses/${C}/modules/${Q1}/quiz`, '发布', null]
  ];

  for (const [name, url, need, sub] of pages) {
    console.log('打开', name);
    const o = await bridge('open', { url: url + (url.includes('?') ? '&' : '?') + '_r=' + Date.now(), silent: false });
    const tab = o.result?.id;
    let ready = false;
    for (let i = 0; i < 15; i++) {
      await sleep(3000);
      if ((await txt(tab)).includes(need)) { ready = true; break; }
    }
    lines.push(`## ${name}`, '', `就绪=${ready}　URL: \`${url.replace('https://teacher.reachacademy.cn', '')}\``, '');

    // 整体按钮文本
    const texts = (await bridge('dom', { op: 'texts', selector: 'button', tabId: tab })).result || [];
    const named = [...new Set(texts.filter(t => t && t.trim()))];
    lines.push('**有文字的按钮**：', '', named.map(t => `- ${t.trim()}`).join('\n') || '-（无）', '');

    // 分块 html 解析（带 aria-label 的图标按钮）
    let frag = '';
    if (sub) {
      const n = (await bridge('dom', { op: 'count', selector: sub, tabId: tab })).result || 0;
      for (let i = 1; i <= Math.min(n, 3); i++) {
        frag += await html(tab, `${sub}:nth-of-type(${i})`);
      }
    }
    if (!frag) {
      for (const sel of ['header', '[role="toolbar"]', '[class*="toolbar"]', '[class*="Toolbar"]', 'nav']) {
        const f = await html(tab, sel);
        if (f && f.length > 50) { frag += f; break; }
      }
    }
    const btns = parseButtons(frag);
    if (btns.length) {
      lines.push('**带 aria-label / 状态的按钮**：', '', '| 文本 | aria-label | 禁用 | class |', '|---|---|---|---|');
      btns.slice(0, 40).forEach(b => lines.push(`| ${b.text || '—'} | ${b.label || '—'} | ${b.disabled ? '是' : '否'} | \`${b.cls}\` |`));
      lines.push('');
    }
    await bridge('close', { tabId: tab });
  }

  fs.writeFileSync(OUT, lines.join('\n'), 'utf8');
  console.log('\n已写', OUT, lines.join('\n').length, '字符');
})().catch(e => { console.error('FATAL', e.message); process.exit(1); });