// 把备课 run / 课件 document 转成可编辑的 .pptx（16:9，1600x900 像素坐标 → 幻灯片）
// 用法：node deck-pptx.js <run.json 或 deck.json> <out.pptx> [--deck]
const fs = require('fs');
const path = require('path');

function loadPptx() {
  const cands = [
    'pptxgenjs',
    path.join(process.env.TEMP || '', 'pptxprobe', 'node_modules', 'pptxgenjs')
  ];
  for (const c of cands) { try { return require(c); } catch (e) { } }
  throw new Error('找不到 pptxgenjs，先在 %TEMP%\\pptxprobe 里 npm i pptxgenjs');
}

const pptxgen = loadPptx();
const src = process.argv[2];
const out = process.argv[3] || src.replace(/\.json$/, '.pptx');
const isDeck = process.argv.includes('--deck');
const j = JSON.parse(fs.readFileSync(src, 'utf8'));

const W = 13.333, H = 7.5;          // 英寸
const PX = W / 1600;                 // 1px 对应的英寸
const PT = 72 / 120;                 // 1px 对应的 pt(=0.6)

function hex(c, theme) {
  let v = null;
  if (!c) return null;
  if (c.kind === 'theme') v = theme[c.token];
  else v = c.hex || c.value || null;
  return v ? String(v).replace('#', '').toUpperCase() : null;
}

function collect() {
  if (isDeck) {
    const doc = j.document || j.data?.document || j;
    return { title: doc.title || '课件', decks: [{ name: doc.title || '课件', doc }] };
  }
  const pv = j.preview || j.data?.preview || j;
  const lesson = (pv.lessons || [])[0] || {};
  const decks = (lesson.modules || []).filter(m => (m.content?.pages || []).length)
    .map(m => ({ name: m.title, doc: m.content }));
  return { title: lesson.title || '备课预览', objective: lesson.objective, decks };
}

const { title, objective, decks } = collect();
const pptx = new pptxgen();
pptx.defineLayout({ name: 'REACH', width: W, height: H });
pptx.layout = 'REACH';
pptx.author = 'reach-bridge';
pptx.title = title;

// 封面
{
  const s = pptx.addSlide();
  s.background = { color: '0F172A' };
  s.addText('备课产物 · 幻灯片', { x: 1.2, y: 1.3, w: 10, h: 0.6, fontSize: 16, color: '94A3B8', charSpacing: 3 });
  s.addText(title, { x: 1.2, y: 1.9, w: 11, h: 1.6, fontSize: 44, bold: true, color: 'FFFFFF' });
  if (objective) s.addText(objective, { x: 1.2, y: 3.6, w: 10.5, h: 1.6, fontSize: 16, color: 'CBD5E1', lineSpacingMultiple: 1.4 });
  s.addText(`${decks.length} 个课件 · ${decks.reduce((n, d) => n + (d.doc.pages || []).length, 0)} 页`,
    { x: 1.2, y: 5.6, w: 6, h: 0.5, fontSize: 14, color: '64748B' });
}

let pageCount = 0;
for (const d of decks) {
  const doc = d.doc;
  const theme = doc.theme || {};
  const slides = new Map((doc.nativeSlides || []).map(x => [x.pageId, x.slide]));

  // 分节页
  {
    const s = pptx.addSlide();
    s.background = { color: '0F172A' };
    s.addText(d.name, { x: 1.2, y: 3.0, w: 11, h: 1.2, fontSize: 32, bold: true, color: 'FFFFFF' });
  }

  for (const p of doc.pages || []) {
    const sl = slides.get(p.pageId) || {};
    const s = pptx.addSlide();
    const bg = sl.background?.color ? hex(sl.background.color, theme) : hex({ kind: 'theme', token: 'background' }, theme);
    s.background = { color: bg || 'FFFFFF' };

    const els = (sl.elements || []).slice().sort((a, b) => (a.zIndex || 0) - (b.zIndex || 0));
    for (const el of els) {
      const t = el.transform || {};
      const box = { x: t.x * PX, y: t.y * PX, w: t.width * PX, h: t.height * PX };
      if (el.type === 'shape') {
        const fill = hex(el.style?.fill?.color, theme) || 'FFFFFF';
        const preset = el.geometry?.preset;
        const type = preset === 'ellipse' ? pptx.ShapeType.ellipse
          : preset === 'roundRect' ? pptx.ShapeType.roundRect
            : pptx.ShapeType.rect;
        s.addShape(type, { ...box, fill: { color: fill }, line: { color: fill, width: 0 }, rectRadius: 0.06 });
      } else if (el.type === 'textFrame') {
        const docEl = el.text?.doc || el.text || {};
        const runs = [];
        (docEl.content || []).forEach((par, pi) => {
          const lh = par.attrs?.lineHeightPx;
          const al = par.attrs?.align;
          const parts = (par.content || []);
          if (!parts.length) { runs.push({ text: '', options: { breakLine: true } }); return; }
          parts.forEach((r, ri) => {
            const st = (r.marks || []).find(m => m.type === 'textStyle')?.attrs || {};
            runs.push({
              text: r.text || '',
              options: {
                fontSize: st.fontSize ? parseFloat(st.fontSize) * PT : 16,
                color: (st.color || '#172024').replace('#', '').toUpperCase(),
                bold: st.fontWeight === 'bold' || Number(st.fontWeight) >= 600,
                italic: st.fontStyle === 'italic',
                fontFace: 'Source Han Sans SC',
                align: al || 'left',
                breakLine: ri === parts.length - 1,
                ...(lh ? { lineSpacingMultiple: Math.min(2, Math.max(0.8, (lh * PT) / (parseFloat(st.fontSize || '24') * PT || 24))) } : {})
              }
            });
          });
        });
        if (!runs.length) continue;
        const va = el.text?.verticalAlignment === 'middle' ? 'middle'
          : el.text?.verticalAlignment === 'bottom' ? 'bottom' : 'top';
        s.addText(runs, { ...box, valign: va, margin: 0 });
      }
    }
    pageCount++;
  }
}

pptx.writeFile({ fileName: out }).then(f => {
  console.log('已生成 ' + f + '（' + decks.length + ' 个课件 / ' + pageCount + ' 页）');
}).catch(e => { console.error('失败：' + e.message); process.exit(1); });