#!/usr/bin/env node
/**
 * 自由画布风格 · 平台 native slide 生成器
 *
 * 把「内容 JSON」排成六种预置骨架之一，输出可直接写入 reach-deck 的
 * nativeSlides 片段（含动画时间轴）。
 *
 * 用法：
 *   node deck-style.js <内容.json> <输出.json> [--no-round] [--gap=24]
 *
 * 设计规则见 styles/free-canvas/BRIEF-SLIDE.md，令牌见 tokens.json。
 * 核心约束：没有流式布局，卡片高度必须自己按字数算；圆角只能用 custom path 画。
 */
const fs = require('fs');
const path = require('path');

const T = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'styles', 'free-canvas', 'tokens.json'), 'utf8'));
const P = T.palette, TINT = T.tints, TY = T.type, TW = T.typeWeight, LH = T.lineHeightFactor;
const S = T.canvas.safe;
const STROKE = T.stroke.card;
const RADIUS = T.radius.card;
const PAD = T.space.pad;
const GAP = T.space.gap;

const argv = process.argv.slice(2);
const ROUND = !argv.includes('--no-round');
const [inFile, outFile] = argv.filter(a => !a.startsWith('--'));
if (!inFile) {
  console.error('用法: node deck-style.js <内容.json> <输出.json> [--no-round]');
  process.exit(1);
}

/* ---------------- 基础构造 ---------------- */
function rgb(hex) {
  const h = hex.replace('#', '');
  const n = parseInt(h.length === 3 ? h.split('').map(c => c + c).join('') : h, 16);
  return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
}
const FONT = 'Source Han Sans VF';
const solid = hex => ({ kind: 'solid', color: { kind: 'srgb', value: hex } });
const sfill = hex => ({ kind: 'srgb', value: hex });

function docOf(lines, opts = {}) {
  const { size = TY.body, color = P.ink, weight = 400, lh = null, spacing = 0 } = opts;
  const lineHeight = lh ?? Math.round(size * 1.45);
  return {
    type: 'doc',
    content: lines.map(line => ({
      type: 'paragraph',
      attrs: { fontSize: size, lineHeightPx: lineHeight },
      content: (typeof line === 'string'
        ? [{ t: line }]
        : line).map(seg => ({
          type: 'text',
          text: seg.t,
          marks: [{
            type: 'textStyle',
            attrs: {
              color: rgb(seg.c || color), fontFamily: FONT, fontSize: size + 'px',
              fontWeight: seg.w ?? weight, lineHeightPx: lineHeight, letterSpacing: spacing
            }
          }]
        }))
    }))
  };
}

function tf(id, x, y, w, h, lines, opts = {}) {
  return {
    id, type: 'textFrame',
    transform: { x, y, width: w, height: h },
    zIndex: opts.z ?? 6,
    ariaLabel: lines.map(l => (typeof l === 'string' ? l : l.map(s => s.t).join(''))).join(' '),
    text: {
      margins: { left: 0, right: 0, top: 0, bottom: 0 },
      verticalAlignment: opts.valign ?? 'top',
      wrap: true,
      autofit: { mode: 'none' },
      doc: docOf(lines, opts),
      fontSubstitutions: []
    }
  };
}

function roundRectPath(w, h, r) {
  r = Math.min(r, w / 2, h / 2);
  return `M ${r} 0 H ${w - r} Q ${w} 0 ${w} ${r} V ${h - r} Q ${w} ${h} ${w - r} ${h} H ${r} Q 0 ${h} 0 ${h - r} V ${r} Q 0 0 ${r} 0 Z`;
}

function shape(id, x, y, w, h, fill, stroke = null, sw = STROKE, z = 2) {
  const style = { fill: fill ? solid(fill) : solid(P.card) };
  // 注意：平台校验器不认识 stroke.dash，传了会整份文档 500，别加
  if (stroke) style.stroke = { width: sw, fill: sfill(stroke) };
  if (ROUND) {
    return {
      id, type: 'shape',
      transform: { x, y, width: w, height: h }, zIndex: z,
      geometry: { kind: 'custom', viewBox: { width: w, height: h }, path: roundRectPath(w, h, RADIUS) },
      style
    };
  }
  return {
    id, type: 'shape',
    transform: { x, y, width: w, height: h }, zIndex: z,
    geometry: { kind: 'preset', preset: 'rect' },
    style
  };
}

function line(id, x, y, w, h, sx, sy, ex, ey, color, sw, z = 3) {
  return {
    id, type: 'line',
    transform: { x, y, width: w, height: h }, zIndex: z,
    start: { x: sx, y: sy }, end: { x: ex, y: ey },
    routing: 'straight', connector: false,
    stroke: { width: sw, fill: sfill(color) }
  };
}

/* ---------------- 文字高度估算 ---------------- */
// 平台不会自动撑高，估低就是文字溢出。宁可估高。
function estTextH(text, w, size, lhf, padV = 0) {
  const perLine = Math.max(1, Math.floor(w / (size * 1.02)));
  const lines = Math.max(1, Math.ceil(String(text).length / perLine));
  return Math.ceil(lines * size * (lhf ?? 1.5)) + padV * 2;
}

/* ---------------- 卡片 ---------------- */
// 一张卡 = 圆角底 + 顶部色条 + 标签 chip + 正文
function card(id, x, y, w, block, opts = {}) {
  const color = block.color && (P[block.color] || P.blue) ? block.color : 'blue';
  const accent = P[color] || P.blue;
  const tint = TINT[color] || TINT.blue;

  const innerW = w - PAD * 2;
  const tagH = block.tag ? Math.ceil(TY.tag * 1.3) + 12 : 0;
  const bodyH = block.body ? estTextH(block.body, innerW, TY.body, LH.body) : 0;
  const chipW = block.tag ? Math.min(innerW, Math.ceil(block.tag.length * TY.tag * 1.05) + 34) : 0;

  const h = PAD + tagH + (block.tag ? T.space.tagGap : 0) + bodyH + PAD;
  const h2 = Math.max(h, opts.minH ?? 0);

  const els = [];
  els.push(shape(id, x, y, w, h2, P.card, P.ink, STROKE, 2));
  // 顶部色条（圆角内缩，避免盖住描边）
  if (opts.bar !== false) {
    els.push(shape(id + '-bar', x + STROKE, y + STROKE, w - STROKE * 2, 10, accent, null, 0, 3));
  }
  let cy = y + PAD + (opts.bar === false ? 0 : 4);
  if (block.tag) {
    els.push(shape(id + '-chip', x + PAD, cy, chipW, tagH, tint, null, 0, 3));
    els.push(tf(id + '-tag', x + PAD + 14, cy + 6, chipW - 28, tagH - 12,
      [block.tag], { size: TY.tag, weight: TW.tag, color: P.ink, lh: Math.ceil(TY.tag * 1.3), z: 6 }));
    cy += tagH + T.space.tagGap;
  }
  if (block.body) {
    els.push(tf(id + '-body', x + PAD, cy, innerW, bodyH + 6, [block.body],
      { size: TY.body, weight: TW.body, color: P.muted, lh: Math.round(TY.body * LH.body), z: 6 }));
  }
  return { els, h: h2, accent };
}

/* ---------------- 页头 ---------------- */
function head(page, idx, opts = {}) {
  const els = [];
  const x = S.left;
  const w = opts.w ?? (S.right - S.left);
  let y = S.top + 32;
  const kicker = page.kicker ?? (opts.lesson ?? '');
  if (kicker) {
    els.push(tf(`p${idx}-kicker`, x, y, w, 40, [kicker],
      { size: TY.kicker, weight: TW.kicker, color: P.muted, lh: Math.ceil(TY.kicker * 1.3), spacing: 2 }));
    y += 46;
  }
  els.push(tf(`p${idx}-title`, x, y, w, 92, [page.t],
    { size: TY.title, weight: TW.title, color: P.ink, lh: Math.round(TY.title * LH.title) }));
  y += 84;
  if (page.sub) {
    const hh = estTextH(page.sub, w, TY.sub, LH.sub);
    els.push(tf(`p${idx}-sub`, x, y, w, hh + 6, [page.sub],
      { size: TY.sub, weight: TW.sub, color: P.muted, lh: Math.round(TY.sub * LH.sub) }));
    y += hh + 12;
  }
  return { els, bottom: y };
}

/* ---------------- 六种骨架 ---------------- */
const LAYOUTS = ['hero', 'split', 'stack', 'grid', 'center', 'timeline'];

function layoutHero(page, idx, base) {
  const els = [...base.els];
  let y = base.bottom + 30;
  els.push(line(`p${idx}-rule`, S.left, y, 360, 6, 0, 0, 360, 0, P.ink, T.stroke.rule, 3));
  y += 46;
  const blocks = page.blocks || [];
  const w = blocks.length > 1 ? Math.floor((S.right - S.left - GAP * (blocks.length - 1)) / blocks.length) : (S.right - S.left);
  blocks.forEach((b, i) => {
    const x = S.left + i * (w + GAP);
    const c = card(`p${idx}-c${i + 1}`, x, y, w, b, { bar: i === 0 });
    els.push(...c.els);
  });
  return els;
}

function layoutSplit(page, idx, base) {
  const els = [...base.els];
  const blocks = page.blocks || [];
  const y = Math.max(base.bottom + 24, 500);
  const totalW = S.right - S.left;
  const leftW = Math.floor(totalW * 0.38);
  const rightW = totalW - leftW - GAP;
  const hNeed = S.bottom - y;
  blocks.forEach((b, i) => {
    const isLeft = i === 0;
    const x = isLeft ? S.left : S.left + leftW + GAP;
    const w = isLeft ? leftW : rightW - (i > 2 ? 0 : 0);
    const c = card(`p${idx}-c${i + 1}`, x, y + (i > 1 ? (i - 1) * 0 : 0), w, b, { minH: isLeft ? hNeed : 0 });
    els.push(...c.els);
  });
  return els;
}

function layoutStack(page, idx, base) {
  const els = [...base.els];
  const blocks = (page.blocks || []).slice(0, 3);
  const y = Math.max(base.bottom + 34, 420);
  const totalW = S.right - S.left;
  const n = Math.max(1, blocks.length);
  const w = Math.floor((totalW - GAP * (n - 1)) / n);
  const hNeed = Math.min(S.bottom - y, 420);
  blocks.forEach((b, i) => {
    const x = S.left + i * (w + GAP);
    const c = card(`p${idx}-c${i + 1}`, x, y, w, b, { minH: hNeed });
    els.push(...c.els);
  });
  return els;
}

function layoutGrid(page, idx, base) {
  const els = [...base.els];
  const blocks = (page.blocks || []).slice(0, 4);
  const cols = blocks.length <= 2 ? 2 : 2;
  const rows = Math.ceil(blocks.length / cols);
  const y0 = Math.max(base.bottom + 26, 440);
  const totalW = S.right - S.left;
  const totalH = S.bottom - y0;
  const w = Math.floor((totalW - GAP * (cols - 1)) / cols);
  const h = Math.floor((totalH - GAP * (rows - 1)) / rows);
  blocks.forEach((b, i) => {
    const r = Math.floor(i / cols), c2 = i % cols;
    const x = S.left + c2 * (w + GAP);
    const yy = y0 + r * (h + GAP);
    const c = card(`p${idx}-c${i + 1}`, x, yy, w, b, { minH: h });
    els.push(...c.els);
  });
  return els;
}

function layoutCenter(page, idx, base) {
  const els = [...base.els];
  const blocks = page.blocks || [];
  const main = blocks[0] || { tag: '核心', body: '这里放这一页要讲清的那个点' };
  const sides = blocks.slice(1, 5);
  const cx = 500, cy = Math.max(base.bottom + 30, 400);
  const cw = 600, chNeed = S.bottom - cy;
  const c = card(`p${idx}-c1`, cx, cy, cw, main, { minH: Math.min(chNeed, 380) });
  els.push(...c.els);
  // 左右两侧标签卡：按实际高度累加，不用固定行距，否则卡片一高就叠
  let leftY = cy, rightY = cy;
  sides.forEach((b, i) => {
    const isLeft = i % 2 === 0;
    const w = 320;
    const x = isLeft ? S.left : S.right - w;
    const yy = isLeft ? leftY : rightY;
    const cc = card(`p${idx}-c${i + 2}`, x, yy, w, b, { minH: 110, bar: false });
    if (yy + cc.h > S.bottom) return;
    els.push(...cc.els);
    if (isLeft) leftY = yy + cc.h + 18; else rightY = yy + cc.h + 18;
    // 连线（不承载文字，可绝对定位）
    const lx = isLeft ? x + w : cx + cw;
    const ly = yy + 55;
    const tx = isLeft ? cx : S.left + 320;
    els.push(line(`p${idx}-ln${i + 1}`, Math.min(lx, tx), ly - 1, Math.abs(tx - lx) || 1, 3,
      0, 0, Math.abs(tx - lx) || 1, 0, P.ink, 3, 3));
  });
  return els;
}

function layoutTimeline(page, idx, base) {
  const els = [...base.els];
  const blocks = (page.blocks || []).slice(0, 4);
  const y = Math.max(base.bottom + 40, 430);
  const axisY = y + 40;
  els.push(line(`p${idx}-axis`, S.left, axisY, S.right - S.left, 6, 0, 0, S.right - S.left, 0, P.ink, T.stroke.rule, 3));
  const n = Math.max(1, blocks.length);
  const step = (S.right - S.left) / n;
  const w = Math.min(320, Math.floor(step - 30));
  blocks.forEach((b, i) => {
    const cx = S.left + step * i + step / 2;
    const up = i % 2 === 0;
    // 节点圆点用矩形近似（椭圆预设也可，但矩形更稳）
    els.push(shape(`p${idx}-dot${i + 1}`, cx - 9, axisY - 6, 18, 18, P[colorOf(b)] || P.blue, P.ink, 3, 4));
    const cardY = up ? axisY - 40 - 150 : axisY + 40;
    const c = card(`p${idx}-c${i + 1}`, cx - w / 2, cardY, w, b, { minH: 140, bar: false });
    els.push(...c.els);
  });
  return els;
}

function colorOf(b) {
  return b && P[b.color] ? b.color : 'blue';
}

const RENDER = {
  hero: layoutHero, split: layoutSplit, stack: layoutStack,
  grid: layoutGrid, center: layoutCenter, timeline: layoutTimeline
};

/* ---------------- 动画 ---------------- */
function animsOf(page, idx, els) {
  const t = T.timing;
  const targets = els.filter(e => /^p\d+-(c\d+|kicker|title|sub|tag|body|chip|bar)/.test(e.id));
  const order = [];
  // 标题类先出，然后按卡片顺序
  ['kicker', 'title', 'sub'].forEach(k => {
    const el = els.find(e => e.id === `p${idx}-${k}`);
    if (el) order.push(el);
  });
  els.filter(e => /^p\d+-c\d+$/.test(e.id)).forEach(el => order.push(el));
  const out = [];
  order.forEach((el, i) => {
    out.push({
      id: `narration-entrance:${el.id}`,
      targetId: el.id,
      trigger: 'on-enter',
      effect: 'fade',
      start: +(t.firstBlockStart + i * t.blockInterval).toFixed(3),
      duration: t.duration,
      easing: t.easing,
      from: { opacity: 0, translateY: t.translateY },
      to: { opacity: 1, translateY: 0 }
    });
  });
  return out;
}

/* ---------------- 主流程 ---------------- */
const src = JSON.parse(fs.readFileSync(inFile, 'utf8'));
const pagesIn = src.pages || [];
if (!pagesIn.length) {
  console.error('内容 JSON 里没有 pages');
  process.exit(1);
}

let prevLayout = null;
const out = { pages: [], nativeSlides: [] };
const warnings = [];

pagesIn.forEach((page, i) => {
  const idx = i + 1;
  let layout = page.layout;
  if (!layout) {
    // 自动轮换：跳过和上一页相同的
    const cand = LAYOUTS.filter(l => l !== prevLayout);
    layout = cand[(i) % cand.length];
  }
  if (!RENDER[layout]) {
    warnings.push(`第 ${idx} 页骨架 "${layout}" 不存在，退回 stack`);
    layout = 'stack';
  }
  prevLayout = layout;

  const base = head(page, idx, { lesson: src.lesson });
  const els = RENDER[layout](page, idx, base);

  // 越界检查
  els.forEach(el => {
    const tr = el.transform || {};
    if (tr.x < 0 || (tr.x + tr.width) > T.canvas.width + 1 ||
        tr.y < 0 || (tr.y + tr.height) > T.canvas.height + 1) {
      warnings.push(`第 ${idx} 页元素 ${el.id} 越界: x=${tr.x} y=${tr.y} w=${tr.width} h=${tr.height}`);
    }
  });

  const slide = {
    schemaVersion: 'reach-deck-slide/v2',
    textCompatibility: 'native',
    id: `slide-p${idx}`,
    title: page.t || `第 ${idx} 页`,
    background: solid(P.paper),
    elements: els,
    animations: animsOf(page, idx, els),
    duration: 30
  };

  out.pages.push({
    pageId: `pg-style-${String(idx).padStart(2, '0')}`,
    title: page.t || `第 ${idx} 页`,
    order: idx,
    revision: 1,
    sceneType: 'slide'
  });
  out.nativeSlides.push({ pageId: `pg-style-${String(idx).padStart(2, '0')}`, slide });
});

if (outFile) {
  fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify(out, null, 1), 'utf8');
  console.log(`已生成 ${out.pages.length} 页 → ${outFile}`);
  console.log(`每页元素数: ${out.nativeSlides.map(n => n.slide.elements.length).join(' / ')}`);
  console.log(`动画条数: ${out.nativeSlides.map(n => n.slide.animations.length).join(' / ')}`);
} else {
  process.stdout.write(JSON.stringify(out, null, 1));
}
if (warnings.length) {
  console.log('\n警告:');
  warnings.forEach(w => console.log('  - ' + w));
}