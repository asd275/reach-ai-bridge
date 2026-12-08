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
const { figures } = require(path.join(__dirname, '..', 'styles', 'free-canvas', 'figures.js'));
const P = T.palette, TINT = T.tints, TY = T.type, TW = T.typeWeight, LH = T.lineHeightFactor;
const S = T.canvas.safe;
const STROKE = T.stroke.card;
const RADIUS = T.radius.card;
const PAD = T.space.pad;
const GAP = T.space.gap;
// 每页可用的底边：有「一句话」条的页面要给它让出位置
let BOT = S.bottom;
const SUM_H = 56;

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
// 一张卡 = 圆角底 + （可选）图元 + 顶部色条 + 标签 chip + 正文
function card(id, x, y, w, block, opts = {}) {
  const color = block.color && (P[block.color] || P.blue) ? block.color : 'blue';
  const accent = P[color] || P.blue;
  const tint = TINT[color] || TINT.blue;

  const innerW = w - PAD * 2;
  // 图区：跟着卡片内容宽度走，太高的卡片不会被图占满
  const figName = block.fig || opts.fig;
  const figH = figName ? Math.min(Math.round(innerW * 0.44), 130) : 0;
  const figW = figName ? Math.min(innerW, Math.round(figH * 1.5)) : 0;
  const tagH = block.tag ? Math.ceil(TY.tag * 1.3) + 12 : 0;
  const titleH = block.title ? estTextH(block.title, innerW, TY.cardTitle, LH.cardTitle) : 0;
  const bodyH = block.body ? estTextH(block.body, innerW, TY.body, LH.body) : 0;
  const chipW = block.tag ? Math.min(innerW, Math.ceil(block.tag.length * TY.tag * 1.05) + 34) : 0;

  const h = PAD + (figH ? figH + T.space.tagGap : 0) + tagH
    + (block.title ? titleH + 8 : 0)
    + (block.tag ? T.space.tagGap : 0) + bodyH + PAD;
  const h2 = Math.max(h, opts.minH ?? 0);
  // 卡片被撑高时，内容整体垂直居中，否则全挤在上沿、下面一片空
  const off = opts.centerV === false ? 0 : Math.max(0, Math.round((h2 - h) / 2));

  const els = [];
  els.push(shape(id, x, y, w, h2, P.card, P.ink, STROKE, 2));
  // 顶部色条（圆角内缩，避免盖住描边）
  if (opts.bar !== false) {
    els.push(shape(id + '-bar', x + STROKE, y + STROKE, w - STROKE * 2, 10, accent, null, 0, 3));
  }
  let cy = y + PAD + off + (opts.bar === false ? 0 : 4);
  if (figName) {
    const fx = x + PAD + Math.round((innerW - figW) / 2);
    els.push(...figures(figName, fx, cy, figW, figH, id, 4));
    cy += figH + T.space.tagGap;
  }
  if (block.tag) {
    els.push(shape(id + '-chip', x + PAD, cy, chipW, tagH, tint, null, 0, 3));
    els.push(tf(id + '-tag', x + PAD + 14, cy + 6, chipW - 28, tagH - 12,
      [block.tag], { size: TY.tag, weight: TW.tag, color: P.ink, lh: Math.ceil(TY.tag * 1.3), z: 6 }));
    cy += tagH + T.space.tagGap;
  }
  if (block.title) {
    els.push(tf(id + '-title', x + PAD, cy, innerW, titleH + 4, [block.title],
      { size: TY.cardTitle, weight: TW.cardTitle, color: P.ink, lh: Math.round(TY.cardTitle * LH.cardTitle), z: 6 }));
    cy += titleH + 8;
  }
  if (block.body) {
    els.push(tf(id + '-body', x + PAD, cy, innerW, bodyH + 6, [block.body],
      { size: TY.body, weight: TW.body, color: P.muted, lh: Math.round(TY.body * LH.body), z: 6 }));
  }
  return { els, h: h2, accent };
}

/* ---------------- 跨页底部的「一句话」条 ---------------- */
function summaryBar(page, idx) {
  if (!page.summary) return [];
  const s = typeof page.summary === 'string' ? { text: page.summary } : page.summary;
  const tag = s.tag || '一句话';
  const y = S.bottom - SUM_H;
  const els = [];
  els.push(shape(`p${idx}-sum`, S.left, y, S.right - S.left, SUM_H, TINT.yellow, P.ink, STROKE, 4));
  const tagW = Math.ceil(tag.length * TY.tag * 1.05) + 30;
  // 一行放不下就缩字号，别让文字冲出条外
  const availW = S.right - S.left - tagW - 64;
  let sz = TY.sub;
  while (sz > 19 && s.text.length * sz * 1.02 > availW) sz--;
  els.push(shape(`p${idx}-sum-chip`, S.left + 20, y + (SUM_H - 34) / 2, tagW, 34, P.card, null, 0, 5));
  els.push(tf(`p${idx}-sum-tag`, S.left + 20 + 14, y + (SUM_H - 34) / 2 + 7, tagW - 28, 22,
    [tag], { size: TY.tag, weight: TW.tag, color: P.ink, lh: 20, z: 6 }));
  els.push(tf(`p${idx}-sum-t`, S.left + 20 + tagW + 20, y + Math.round((SUM_H - sz * 1.3) / 2), availW, Math.ceil(sz * 1.4),
    [s.text], { size: sz, weight: TW.body, color: P.ink, lh: Math.round(sz * 1.3), z: 6 }));
  return els;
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

/* ---------------- 七种骨架 ---------------- */
const LAYOUTS = ['hero', 'split', 'stack', 'grid', 'compare', 'center', 'timeline'];

// 认知任务 → 骨架。选骨架的依据是「这一页让学生做什么」，不是顺序轮换。
const INTENT_LAYOUT = {
  scene: 'hero', cause: 'timeline', parallel: 'stack',
  many: 'grid', compare: 'compare', focus: 'center', turn: 'hero', side: 'split'
};

// 没写 intent 时的保守推断：只认确定性高的信号，其余按块数给最稳的版式
function guessLayout(page) {
  const bs = page.blocks || [];
  const n = bs.length;
  const yearRe = /(1[0-9]{3}|20[0-9]{2})/;
  const timed = bs.filter(b => yearRe.test(b.tag || '') || yearRe.test(b.body || '')).length;
  if (timed >= 2) return 'timeline';
  if (n <= 1) return 'hero';
  if (n === 2) return 'split';
  if (n === 3) return 'stack';
  return 'grid';
}

function layoutHero(page, idx, base) {
  const els = [...base.els];
  let y = base.bottom + 30;
  els.push(line(`p${idx}-rule`, S.left, y, 360, 6, 0, 0, 360, 0, P.ink, T.stroke.rule, 3));
  y += 46;
  const blocks = page.blocks || [];
  const w = blocks.length > 1 ? Math.floor((S.right - S.left - GAP * (blocks.length - 1)) / blocks.length) : (S.right - S.left);
  // 开篇页内容本来就少，卡片不硬撑到页底（撑了内部会空一片），改成整块垂直居中
  let need = 0;
  blocks.forEach(b => { need = Math.max(need, card('probe', 0, 0, w, b, {}).h); });
  const avail = BOT - y;
  const top = y + Math.max(0, Math.round((avail - need) / 2));
  blocks.forEach((b, i) => {
    const x = S.left + i * (w + GAP);
    const c = card(`p${idx}-c${i + 1}`, x, top, w, b, { minH: need });
    els.push(...c.els);
  });
  return els;
}

// 主 + 辅：左侧主卡撑满高度，右侧其余卡片竖排
function layoutSplit(page, idx, base) {
  const els = [...base.els];
  const blocks = page.blocks || [];
  if (!blocks.length) return els;
  const y = Math.max(base.bottom + 24, 460);
  const h = BOT - y;
  const totalW = S.right - S.left;
  const leftW = Math.floor(totalW * 0.42);
  const rightW = totalW - leftW - GAP;
  const c0 = card(`p${idx}-c1`, S.left, y, leftW, blocks[0], { minH: h });
  els.push(...c0.els);
  // 右侧按剩余高度均分，撑满对齐
  const rest = blocks.slice(1);
  const eachH = rest.length ? Math.floor((h - GAP * (rest.length - 1)) / rest.length) : 0;
  let ry = y;
  rest.forEach((b, i) => {
    const probe = card(`p${idx}-c${i + 2}`, 0, 0, rightW, b, {});
    if (probe.h > eachH) {
      warnings.push(`第 ${idx} 页右侧卡片内容超出分配高度 ${probe.h - eachH}px，可能压边`);
    }
    const cc = card(`p${idx}-c${i + 2}`, S.left + leftW + GAP, ry, rightW, b, { minH: eachH });
    els.push(...cc.els);
    ry += eachH + GAP;
  });
  return els;
}

function layoutStack(page, idx, base) {
  const els = [...base.els];
  const blocks = (page.blocks || []).slice(0, 4);
  const y = Math.max(base.bottom + 26, 405);
  const totalW = S.right - S.left;
  const n = Math.max(1, blocks.length);
  const w = Math.floor((totalW - GAP * (n - 1)) / n);
  const hNeed = Math.min(BOT - y, 420);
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
  const totalH = BOT - y0;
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

// 对称对比：左右等宽、等高，中间一条竖线。非对称的一律走 split。
function layoutCompare(page, idx, base) {
  const els = [...base.els];
  const blocks = page.blocks || [];
  if (blocks.length > 2) warnings.push(`第 ${idx} 页 compare 只比两样东西，多出的 ${blocks.length - 2} 块被忽略`);
  const y = Math.max(base.bottom + 30, 470);
  const avail = BOT - y;
  const totalW = S.right - S.left;
  const w = Math.floor((totalW - GAP * 2) / 2);
  const two = blocks.slice(0, 2);
  // 等高按内容较高的一方定，不足整屏就别硬拉满——留白比空卡片好看
  let need = 0;
  two.forEach(b => { need = Math.max(need, card('probe', 0, 0, w, b, {}).h); });
  const hh = Math.min(need, avail);
  if (need > avail) warnings.push(`第 ${idx} 页对比卡片需要 ${need}px，只有 ${Math.round(avail)}px，文字会被截`);
  two.forEach((b, i) => {
    const x = S.left + i * (w + GAP * 2);
    const c = card(`p${idx}-c${i + 1}`, x, y, w, b, { minH: avail });
    els.push(...c.els);
  });
  els.push(line(`p${idx}-mid`, S.left + w + GAP, y + 30, 2, Math.max(2, hh - 60),
    0, 0, 2, Math.max(2, hh - 60), P.ink, 3, 3));
  return els;
}

function layoutCenter(page, idx, base) {
  const els = [...base.els];
  const blocks = page.blocks || [];
  const main = blocks[0] || { tag: '核心', body: '这里放这一页要讲清的那个点' };
  const sides = blocks.slice(1, 5);
  const cx = 500, cy = Math.max(base.bottom + 30, 400);
  const cw = 600, chNeed = BOT - cy;
  const c = card(`p${idx}-c1`, cx, cy, cw, main, { minH: chNeed });
  els.push(...c.els);
  // 左右两侧标签卡：按边均分剩余高度，确保上下对齐、不留半截空
  const leftN = sides.filter((_, i) => i % 2 === 0).length;
  const rightN = sides.length - leftN;
  const slotL = leftN ? Math.floor((BOT - cy - 18 * (leftN - 1)) / leftN) : 0;
  const slotR = rightN ? Math.floor((BOT - cy - 18 * (rightN - 1)) / rightN) : 0;
  let leftY = cy, rightY = cy;
  sides.forEach((b, i) => {
    const isLeft = i % 2 === 0;
    const w = 320;
    const x = isLeft ? S.left : S.right - w;
    const yy = isLeft ? leftY : rightY;
    const cc = card(`p${idx}-c${i + 2}`, x, yy, w, b, { minH: isLeft ? slotL : slotR, bar: false });
    if (yy + cc.h > BOT) return;
    els.push(...cc.els);
    if (isLeft) leftY = yy + slotL + 18; else rightY = yy + slotR + 18;
    // 连线（不承载文字，可绝对定位）
    const lx = isLeft ? x + w : cx + cw;
    const ly = yy + Math.round((isLeft ? slotL : slotR) / 2);
    const tx = isLeft ? cx : S.left + 320;
    els.push(line(`p${idx}-ln${i + 1}`, Math.min(lx, tx), ly - 1, Math.abs(tx - lx) || 1, 3,
      0, 0, Math.abs(tx - lx) || 1, 0, P.ink, 3, 3));
  });
  return els;
}

function layoutTimeline(page, idx, base) {
  const els = [...base.els];
  const blocks = (page.blocks || []).slice(0, 4);
  // 轴放在顶部，卡片一律向下齐排：交错排布在固定画布上总会有一侧放不下
  const axisY = Math.max(base.bottom + 34, 400);
  els.push(line(`p${idx}-axis`, S.left, axisY, S.right - S.left, 6, 0, 0, S.right - S.left, 0, P.ink, T.stroke.rule, 3));
  const n = Math.max(1, blocks.length);
  const step = (S.right - S.left) / n;
  const w = Math.min(320, Math.floor(step - 30));
  const cardY = axisY + 40;
  const room = BOT - cardY;
  blocks.forEach((b, i) => {
    const cx = S.left + step * i + step / 2;
    const probe = card(`p${idx}-c${i + 1}`, 0, 0, w, b, { bar: false });
    if (probe.h > room) {
      warnings.push(`第 ${idx} 页时间轴放不下「${b.tag || i + 1}」这张卡（需 ${probe.h}px，只有 ${Math.round(room)}px），砍字或拆页`);
    }
    els.push(shape(`p${idx}-dot${i + 1}`, cx - 9, axisY - 6, 18, 18, P[colorOf(b)] || P.blue, P.ink, 3, 4));
    const c = card(`p${idx}-c${i + 1}`, cx - w / 2, cardY, w, b, { minH: room, bar: false });
    els.push(...c.els);
  });
  return els;
}

function colorOf(b) {
  return b && P[b.color] ? b.color : 'blue';
}

const RENDER = {
  hero: layoutHero, split: layoutSplit, stack: layoutStack,
  grid: layoutGrid, compare: layoutCompare, center: layoutCenter, timeline: layoutTimeline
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
  // 选骨架的顺序：手写 layout > intent > 按内容推断。没有轮换。
  let layout = page.layout;
  if (!layout && page.intent) {
    layout = INTENT_LAYOUT[page.intent];
    if (!layout) warnings.push(`第 ${idx} 页 intent "${page.intent}" 不认识，退回到按内容推断`);
  }
  if (!layout) layout = guessLayout(page);
  if (!RENDER[layout]) {
    warnings.push(`第 ${idx} 页骨架 "${layout}" 不存在，退回 stack`);
    layout = 'stack';
  }
  // 相邻同骨架只提示不强制改：内容真需要连续两页同结构时，硬换反而破坏逻辑
  if (prevLayout === layout) {
    warnings.push(`第 ${idx} 页和上一页同为 ${layout}；若想有变化可以换 intent，若内容本就该同构请忽略`);
  }
  prevLayout = layout;

  // 学生视角自检里能被机器判定的部分
  const bs = page.blocks || [];
  // center 是「一主卡 + 周边注解」，注解本来就该多，不算塞太多
  const cap = layout === 'center' ? 6 : 4;
  if (bs.length > cap) warnings.push(`第 ${idx} 页 ${bs.length} 块内容，一页塞太多，学生记不住，考虑拆页`);
  if ((page.t || '').length > 26) warnings.push(`第 ${idx} 页标题 ${page.t.length} 字，一眼读不完，砍到 15 字以内`);
  bs.forEach((b, j) => {
    if ((b.body || '').length > 56) warnings.push(`第 ${idx} 页第 ${j + 1} 块正文 ${b.body.length} 字，学生得回读，拆短或者只留半句`);
    if (!b.tag) warnings.push(`第 ${idx} 页第 ${j + 1} 块没有 tag，学生抓不到这块的抓手`);
  });

  // 有「一句话」条的页面，正文区要给条让出位置，否则卡片会压在条上
  BOT = page.summary ? S.bottom - SUM_H - 18 : S.bottom;
  const base = head(page, idx, { lesson: src.lesson });
  const els = RENDER[layout](page, idx, base);
  els.push(...summaryBar(page, idx));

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