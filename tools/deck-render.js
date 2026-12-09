// 把课件（reach-deck document / 备课 run）渲染成 1600x900 的幻灯片 HTML，可再用 Chrome 打印成 PDF
// 用法：
//   node deck-render.js run  <run.json>  <out.html>
//   node deck-render.js deck <deck.json> <out.html>     // deck.json 为 materialized-document 的 document
const fs = require('fs');

const mode = process.argv[2] || 'run';
const src = process.argv[3];
const out = process.argv[4];
const j = JSON.parse(fs.readFileSync(src, 'utf8'));

// 收集要渲染的「一叠幻灯片」
function collect() {
  const decks = [];
  if (mode === 'run') {
    const pv = j.preview || j.data?.preview || j;
    const lesson = (pv.lessons || [])[0] || {};
    for (const m of lesson.modules || []) {
      if ((m.content?.pages || []).length) decks.push({ name: m.title, doc: m.content });
    }
    return { title: lesson.title || '备课预览', objective: lesson.objective, decks };
  }
  const doc = j.document || j.data?.document || j;
  return { title: doc.title || '课件', objective: '', decks: [{ name: doc.title || '课件', doc }] };
}

const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function color(c, theme) {
  if (!c) return null;
  // 平台实际下发的填充是 {kind:'srgb', value:'#..'}，或被包在 {kind:'solid', color:{...}} 里
  if (c.kind === 'solid' && c.color) return color(c.color, theme);
  if (c.kind === 'theme') return theme[c.token] || '#000';
  if (c.value && typeof c.value === 'string') return c.value;
  if (c.kind === 'hex' || c.hex) return c.hex || c.value || '#000';
  return null;
}

function paraHtml(p) {
  const lh = p.attrs?.lineHeightPx ? `line-height:${p.attrs.lineHeightPx}px;` : '';
  const al = p.attrs?.align ? `text-align:${p.attrs.align};` : '';
  const runs = (p.content || []).map(r => {
    const st = (r.marks || []).find(m => m.type === 'textStyle')?.attrs || {};
    const css = [
      st.fontSize ? `font-size:${st.fontSize}` : '',
      st.color ? `color:${st.color}` : '',
      st.backgroundColor ? `background:${st.backgroundColor};box-decoration-break:clone;-webkit-box-decoration-break:clone;padding:0 2px;` : '',
      st.fontWeight ? `font-weight:${st.fontWeight}` : '',
      st.fontFamily ? `font-family:"${st.fontFamily}",sans-serif` : ''
    ].filter(Boolean).join(';');
    return `<span style="${css}">${esc(r.text || '')}</span>`;
  }).join('');
  return `<p style="${lh}${al}margin:0">${runs || '&nbsp;'}</p>`;
}

function elHtml(el, theme) {
  const t = el.transform || { x: 0, y: 0, width: 100, height: 100 };
  const base = `position:absolute;left:${t.x}px;top:${t.y}px;width:${t.width}px;height:${t.height}px;z-index:${el.zIndex ?? 0};`;
  if (el.type === 'shape') {
    const g = el.geometry || {};
    // 自定义路径：手绘插画全靠这条，不能退化成色块
    if (g.kind === 'custom' && typeof g.path === 'string') {
      const vb = g.viewBox || { width: t.width, height: t.height };
      const fill = color(el.style?.fill?.color, theme) || 'none';
      const strokeCol = el.style?.stroke?.fill || el.style?.stroke?.color;
      const stroke = strokeCol ? color(strokeCol, theme) : 'none';
      const sw = el.style?.stroke?.width || 0;
      return `<svg style="${base}" viewBox="0 0 ${vb.width} ${vb.height}" preserveAspectRatio="none" xmlns="http://www.w3.org/2000/svg">`
        + `<path d="${g.path}" fill="${fill}" stroke="${stroke}" stroke-width="${sw}" stroke-linejoin="round" stroke-linecap="round"/></svg>`;
    }
    const fill = color(el.style?.fill?.color, theme);
    const radius = g.preset === 'roundRect' ? 20 : g.preset === 'ellipse' ? '50%' : 0;
    const sc = el.style?.stroke?.fill || el.style?.stroke?.color;
    const stroke = sc ? `border:${el.style.stroke.width || 1}px solid ${color(sc, theme)};` : '';
    return `<div style="${base}background:${fill || 'transparent'};border-radius:${radius}px;${stroke}"></div>`;
  }
  if (el.type === 'line') {
    const s = el.start || { x: 0, y: 0 }, e = el.end || { x: t.width, y: t.height };
    const c = color(el.stroke?.fill?.color, theme) || '#2B2622';
    const sw = el.stroke?.width || 2;
    return `<svg style="${base}" viewBox="0 0 ${Math.max(1, t.width)} ${Math.max(1, t.height)}" preserveAspectRatio="none" xmlns="http://www.w3.org/2000/svg">`
      + `<line x1="${s.x}" y1="${s.y}" x2="${e.x}" y2="${e.y}" stroke="${c}" stroke-width="${sw}" stroke-linecap="round"/></svg>`;
  }
  if (el.type === 'textFrame') {
    const doc = el.text?.doc || el.text || {};
    const paras = (doc.content || []).map(paraHtml).join('');
    const va = el.text?.verticalAlignment === 'middle' ? 'center' : el.text?.verticalAlignment === 'bottom' ? 'flex-end' : 'flex-start';
    return `<div style="${base}display:flex;flex-direction:column;justify-content:${va};overflow:hidden;">${paras}</div>`;
  }
  if (el.type === 'image' || el.type === 'media') {
    return `<div style="${base}border:1px dashed #cbd5e1;display:flex;align-items:center;justify-content:center;color:#94a3b8;font-size:20px;">图片</div>`;
  }
  return '';
}

const { title, objective, decks } = collect();
const parts = [];

// 封面
parts.push(`<section class="pg cover">
  <div class="cv-k">备课产物 · 幻灯片预览</div>
  <h1>${esc(title)}</h1>
  ${objective ? `<p class="cv-o">${esc(objective)}</p>` : ''}
  <div class="cv-m">${decks.length} 个课件 · ${decks.reduce((n, d) => n + (d.doc.pages || []).length, 0)} 页</div>
</section>`);

let n = 0;
for (const d of decks) {
  const doc = d.doc;
  const theme = doc.theme || {};
  const slides = new Map((doc.nativeSlides || []).map(s => [s.pageId, s.slide]));
  parts.push(`<section class="pg divider"><div class="dv-n">${esc(d.name)}</div></section>`);
  for (const p of doc.pages || []) {
    n++;
    const sl = slides.get(p.pageId);
    const bg = sl?.background?.color ? color(sl.background.color, theme) : (theme.background || '#fff');
    const els = (sl?.elements || []).slice().sort((a, b) => (a.zIndex || 0) - (b.zIndex || 0)).map(e => elHtml(e, theme)).join('');
    parts.push(`<section class="pg" style="background:${bg}">
      ${els}
      <div class="ft">${esc(d.name)} · ${p.order}/${doc.pages.length}</div>
    </section>`);
  }
}

const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>${esc(title)}</title>
<style>
  @page { size: 1600px 900px; margin: 0; }
  * { box-sizing: border-box; }
  body { margin:0; background:#e5e7eb; font-family:"Source Han Sans VF","Microsoft YaHei",sans-serif; }
  .pg { width:1600px; height:900px; position:relative; overflow:hidden; page-break-after:always; break-after:page;
        margin:0 auto 24px; background:#fff; }
  @media print { body{background:#fff} .pg{margin:0} }
  .cover { background:linear-gradient(135deg,#0f172a,#1e3a8a); color:#fff; padding:120px 140px; display:flex; flex-direction:column; justify-content:center; }
  .cv-k { font-size:24px; letter-spacing:4px; opacity:.7; margin-bottom:36px; }
  .cover h1 { font-size:76px; margin:0 0 32px; line-height:1.2; }
  .cv-o { font-size:26px; line-height:1.7; opacity:.86; max-width:1100px; margin:0 0 40px; }
  .cv-m { font-size:22px; opacity:.6; }
  .divider { background:#0f172a; color:#fff; display:flex; align-items:center; padding:0 140px; }
  .dv-n { font-size:56px; font-weight:600; }
  .ft { position:absolute; right:36px; bottom:20px; font-size:18px; color:#94a3b8; }
</style></head><body>${parts.join('\n')}</body></html>`;

fs.writeFileSync(out, html, 'utf8');
console.log('已渲染 ' + out + '（' + decks.length + ' 个课件 / ' + n + ' 页幻灯片）');