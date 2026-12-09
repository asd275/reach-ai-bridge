const path = require('path');
// 本地预览：把 native slide 按平台规则渲染成 SVG，用于自查布局/图元
// 注意：这不是平台渲染器，文字换行是估算的，只看结构对不对
const fs = require('fs');
const out = JSON.parse(fs.readFileSync(process.env.IN || path.join(__dirname, '..', 'cache', 'style-out.json'), 'utf8'));
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function textLines(doc, width) {
  const rows = [];
  (doc.content || []).forEach(p => {
    const size = (p.attrs && p.attrs.fontSize) || 24;
    const lh = (p.attrs && p.attrs.lineHeightPx) || Math.round(size * 1.5);
    let cur = '', curW = 0;
    const flush = () => { if (cur) { rows.push({ text: cur, size, lh, color: '#2B2622', weight: 400 }); cur = ''; curW = 0; } };
    (p.content || []).forEach(seg => {
      const a = (seg.marks && seg.marks[0] && seg.marks[0].attrs) || {};
      const sz = parseInt(a.fontSize) || size;
      const col = a.color || '#2B2622';
      const wt = a.fontWeight || 400;
      for (const ch of (seg.text || '')) {
        const cw = sz * 1.0;
        if (curW + cw > width) { flush(); }
        if (!cur) { rows.push && null; }
        cur += ch; curW += cw;
        rows.push && null;
        // 记录当前行样式
        if (rows.length === 0 || rows[rows.length - 1].done) { }
      }
      // 段落末尾统一样式
      flush();
    });
  });
  return rows;
}

// 上面简版会丢样式，这里改用逐段处理
function renderText(el) {
  const tf = el.text, t = el.transform;
  const out = [];
  let y = t.y;
  (tf.doc.content || []).forEach(p => {
    const pa = p.attrs || {};
    const size = pa.fontSize || 24;
    const lh = pa.lineHeightPx || Math.round(size * 1.5);
    // 逐段记录样式：原来只存整段一个 color，导致「高亮段之后的所有字」都染成高亮色。
    let full = '';
    const segs = [];
    (p.content || []).forEach(seg => {
      const a = (seg.marks && seg.marks[0] && seg.marks[0].attrs) || {};
      const s = seg.text || '';
      segs.push({ start: full.length, len: s.length, col: a.color || '#2B2622',
                  wt: parseInt(a.fontWeight) || 400, bg: a.backgroundColor || null,
                  size: parseInt(a.fontSize) || size });
      full += s;
    });
    const cw = size * 1.02;
    const perLine = Math.max(1, Math.floor(t.width / cw));
    const starts = [];
    for (let i = 0; i < full.length; i += perLine) starts.push(i);
    starts.forEach((start, li) => {
      const useY = y + lh * (li + 1) - (lh - size) / 2 - 2;
      const end = Math.min(full.length, start + perLine);
      const runs = [];
      for (const sg of segs) {
        const a = Math.max(start, sg.start), b = Math.min(end, sg.start + sg.len);
        if (b > a) runs.push({ s: a, e: b, col: sg.col, wt: sg.wt, bg: sg.bg, size: sg.size });
      }
      // 荧光笔底色
      runs.filter(r => r.bg).forEach(r => {
        out.push(`<rect x="${(t.x + (r.s - start) * cw - 2).toFixed(1)}" y="${(useY - r.size * 0.9).toFixed(1)}" width="${((r.e - r.s) * cw + 4).toFixed(1)}" height="${(r.size * 1.15).toFixed(1)}" fill="${r.bg}" rx="2"/>`);
      });
      // 文字按样式分段
      runs.forEach(r => {
        out.push(`<text x="${(t.x + (r.s - start) * cw).toFixed(1)}" y="${useY.toFixed(1)}" font-size="${r.size}" fill="${r.col}" font-weight="${r.wt}" font-family="Microsoft YaHei,sans-serif">${esc(full.slice(r.s, r.e))}</text>`);
      });
    });
    y += lh * starts.length;
  });
  return out.join('');
}

const W = process.env.PAGE ? 1600 : 800, H = process.env.PAGE ? 900 : 450;

function renderSlide(slide, idx) {
  const bg = (slide.background && slide.background.color && slide.background.color.value) || '#F7F3EA';
  const parts = [`<rect width="1600" height="900" fill="${bg}"/>`];
  const els = [...slide.elements].sort((a, b) => (a.zIndex || 0) - (b.zIndex || 0));
  els.forEach(el => {
    const t = el.transform || {};
    if (el.type === 'shape') {
      const st = el.style || {};
      const fill = st.fill && st.fill.color ? st.fill.color.value : 'none';
      const stroke = st.stroke && st.stroke.fill ? st.stroke.fill.value : 'none';
      const sw = st.stroke ? st.stroke.width : 0;
      if (el.geometry.kind === 'preset' && el.geometry.preset === 'ellipse') {
        parts.push(`<ellipse cx="${t.x + t.width / 2}" cy="${t.y + t.height / 2}" rx="${t.width / 2}" ry="${t.height / 2}" fill="${fill}" stroke="${stroke}" stroke-width="${sw}"/>`);
      } else if (el.geometry.kind === 'preset') {
        parts.push(`<rect x="${t.x}" y="${t.y}" width="${t.width}" height="${t.height}" fill="${fill}" stroke="${stroke}" stroke-width="${sw}"/>`);
      } else {
        const vb = el.geometry.viewBox || { width: t.width, height: t.height };
        const sx = (t.width / vb.width).toFixed(4), sy = (t.height / vb.height).toFixed(4);
        parts.push(`<path d="${el.geometry.path}" transform="translate(${t.x},${t.y}) scale(${sx},${sy})" fill="${fill}" stroke="${stroke}" stroke-width="${sw}"/>`);
      }
    } else if (el.type === 'line') {
      const s = el.start, e = el.end;
      parts.push(`<line x1="${t.x + s.x}" y1="${t.y + s.y}" x2="${t.x + e.x}" y2="${t.y + e.y}" stroke="${el.stroke.fill.value}" stroke-width="${el.stroke.width}"/>`);
    } else if (el.type === 'textFrame') {
      parts.push(renderText(el));
    }
  });
  return `<div style="position:relative;width:${W}px;height:${H}px;border:1px solid #888">
  <svg viewBox="0 0 1600 900" width="${W}" height="${H}">${parts.join('')}</svg>
  <div style="position:absolute;left:6px;top:4px;background:#000;color:#fff;font:12px sans-serif;padding:2px 6px">P${idx}</div></div>`;
}

const PAGE = parseInt(process.env.PAGE || '0', 10);
const slides = PAGE ? out.nativeSlides.filter((_, i) => i + 1 === PAGE) : out.nativeSlides;
const html = `<!doctype html><meta charset="utf-8"><body style="margin:0;background:#333;display:grid;grid-template-columns:repeat(${PAGE ? 1 : 2},${W}px);gap:14px;padding:${PAGE ? 0 : 14}px">${
  slides.map((n, i) => renderSlide(n.slide, PAGE || i + 1)).join('')
}</body>`;
const OUT = process.env.OUT || path.join(__dirname, '..', 'cache', 'preview.html');
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, html, 'utf8');
console.log(OUT + ' 已生成，页数', slides.length);