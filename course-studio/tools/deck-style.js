#!/usr/bin/env node
/**
 * 自由画布风格 · 平台 native slide 生成器（无骨架版）
 *
 * 分工照抄原生 free-canvas-style：
 *   render.py 只做「把内容拼进模板 + 结构校验」
 *   gate.py   只做「量几何，抓越界/重叠/出框」
 * 这里同理——本文件只做四件事：
 *   1. 执行每页的元素指令（坐标由内容决定）
 *   2. 提供零件：卡片 / 胶囊 / 文字 / 图元 / 线 / 色块 / 一句话条
 *   3. 套令牌（颜色、字号、描边、圆角）
 *   4. 量几何，有问题就报警
 *
 * 它不选骨架、不推断布局、不按块数决定版式。哪一页长什么样，写在内容 JSON 里。
 *
 * 用法：
 *   node deck-style.js <内容.json> <输出.json> [--no-round]
 *
 * 内容格式：
 * {
 *   "course": "课名", "lesson": "第 6 课 · xxx",
 *   "pages": [
 *     { "t": "页标题", "sub": "副标题", "kicker": "可省略",
 *       "head": true,               // 默认画页头，给 false 就自己用 els 画
 *       "dots": true,               // 默认铺点阵纸底
 *       "els": [
 *         {"k":"card","x":100,"y":340,"w":560,"tag":"…","body":"…","fig":"ship","color":"blue","h":380},
 *         {"k":"text","x":100,"y":760,"w":600,"text":"…","size":30,"weight":700},
 *         {"k":"chip","x":120,"y":300,"tag":"标注"},
 *         {"k":"fig","name":"globe","x":300,"y":400,"w":200},
 *         {"k":"line","x":100,"y":420,"to":[1500,420],"w":3},
 *         {"k":"rect","x":100,"y":340,"w":400,"h":200,"fill":"#F4A259"},
 *         {"k":"bar","text":"…","tag":"一句话"}      // 自动贴底，并把可用底边让出来
 *       ] }
 *   ]
 * }
 */
const fs = require('fs');
const path = require('path');

const T = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'styles', 'free-canvas', 'tokens.json'), 'utf8'));
const { figures } = require(path.join(__dirname, '..', 'styles', 'free-canvas', 'figures.js'));
const P = T.palette, TINT = T.tints, TY = T.type, TW = T.typeWeight, LH = T.lineHeightFactor;
const S = T.canvas.safe;
const STROKE = T.stroke.card;
const RADIUS = T.radius.card;

const argv = process.argv.slice(2);
const ROUND = !argv.includes('--no-round');
const [inFile, outFile] = argv.filter(a => !a.startsWith('--'));
if (!inFile || !outFile) {
  console.error('用法: node deck-style.js <内容.json> <输出.json> [--no-round]');
  process.exit(1);
}

const warnings = [];
const warn = (idx, msg) => warnings.push(`第 ${idx} 页：${msg}`);

/* ================= 基础构造 ================= */
function rgb(hex) {
  const h = hex.replace('#', '');
  const n = parseInt(h.length === 3 ? h.split('').map(c => c + c).join('') : h, 16);
  return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
}
const FONT = 'Source Han Sans VF';
const solid = hex => ({ kind: 'solid', color: { kind: 'srgb', value: hex } });
const sfill = hex => ({ kind: 'srgb', value: hex });
const col = c => (c && (P[c] || c.startsWith('#'))) ? (P[c] || c) : P.ink;
const tintOf = c => TINT[c] || TINT.blue;

// 荧光笔：把 "文本**高亮**文本" 解析成 run 片段，高亮段带底色（平台原生支持 backgroundColor）
function hl(text, opts = {}) {
  const s = String(text);
  if (s.indexOf('**') === -1) return [{ t: s }];
  const bg = opts.hlBg ?? P.yellow;
  const c = opts.hlColor ?? P.red;
  return s.split('**').map((t, i) => (i % 2 === 1 ? { t, bg, c } : { t })).filter(x => x.t !== '');
}
const plain = s => String(s).replace(/\*\*/g, '');

function docOf(lines, opts = {}) {
  const { size = TY.body, color = P.ink, weight = 400, lh = null, spacing = 0 } = opts;
  const lineHeight = lh ?? Math.round(size * 1.45);
  return {
    type: 'doc',
    content: lines.map(line => ({
      type: 'paragraph',
      attrs: { fontSize: size, lineHeightPx: lineHeight },
      content: (typeof line === 'string' ? [{ t: line }] : line).map(seg => {
        const attrs = {
          color: rgb(seg.c || color), fontFamily: FONT, fontSize: size + 'px',
          fontWeight: seg.w ?? weight, lineHeightPx: lineHeight, letterSpacing: spacing
        };
        if (seg.bg) attrs.backgroundColor = seg.bg;
        return { type: 'text', text: seg.t, marks: [{ type: 'textStyle', attrs }] };
      })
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

function shape(id, x, y, w, h, fill, stroke = null, sw = STROKE, z = 2, radius = RADIUS) {
  const style = { fill: solid(fill || P.card) };
  if (stroke) style.stroke = { width: sw, fill: sfill(stroke) };
  if (ROUND) {
    return {
      id, type: 'shape',
      transform: { x, y, width: w, height: h }, zIndex: z,
      geometry: { kind: 'custom', viewBox: { width: w, height: h }, path: roundRectPath(w, h, radius) },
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

function lineEl(id, x, y, x2, y2, color, sw, z = 3) {
  return {
    id, type: 'line',
    transform: { x: Math.min(x, x2), y: Math.min(y, y2), width: Math.abs(x2 - x) || 1, height: Math.abs(y2 - y) || 1 },
    zIndex: z,
    start: { x: x - Math.min(x, x2), y: y - Math.min(y, y2) },
    end: { x: x2 - Math.min(x, x2), y: y2 - Math.min(y, y2) },
    routing: 'straight', connector: false,
    stroke: { width: sw, fill: sfill(color) }
  };
}

// 平台不会自动撑高，估低就是文字溢出。宁可估高。
function estTextH(text, w, size, lhf) {
  const perLine = Math.max(1, Math.floor(w / (size * 1.02)));
  const lines = Math.max(1, Math.ceil(String(text).length / perLine));
  return Math.ceil(lines * size * (lhf ?? 1.45));
}

/* ================= 零件 ================= */
// 每页收集两个清单：卡片矩形（判重叠）、文字框（判出卡）
function makeCtx(idx) {
  return { els: [], cards: [], texts: [], idx };
}

// 卡片：给 h 就固定高度并把内容垂直居中；不给就按内容自撑
function partCard(ctx, o) {
  const id = `p${ctx.idx}-k${ctx.els.length}`;
  const color = o.color || 'blue';
  const accent = P[color] || P.blue;
  const PD = o.pad ?? T.space.pad;
  const innerW = o.w - PD * 2;

  const figName = o.fig;
  const figH = figName ? Math.min(Math.round(innerW * 0.44), o.figMax ?? 130) : 0;
  const figW = figName ? Math.min(innerW, Math.round(figH * 1.5)) : 0;
  let tagSize = o.tagSize ?? TY.tag;
  // 卡片里的胶囊也只容一行：宽不够就缩字号，别折行
  if (o.tag) while (tagSize > 16 && estTextW(o.tag, tagSize) + 48 > innerW) tagSize -= 1;
  const tagH = o.tag ? Math.ceil(tagSize * 1.3) + 12 : 0;
  const titleH = o.title ? estTextH(o.title, innerW, o.titleSize ?? TY.cardTitle, LH.cardTitle) : 0;
  const bodyH = o.body ? estTextH(o.body, innerW, o.bodySize ?? TY.body, LH.body) : 0;
  const chipW = o.tag ? Math.min(innerW, Math.ceil(estTextW(o.tag, tagSize)) + 48) : 0;

  // +10 是标题/正文文本框各自比估算多留的 4px、6px，不加就会压到卡底
  const need = PD + (figH ? figH + T.space.tagGap : 0) + tagH
    + (o.title ? titleH + 8 : 0) + (o.tag ? T.space.tagGap : 0) + bodyH + PD + 10;
  // 给了写死高度也不能小于内容所需：宁可撑高，也不能让文字溢到卡外
  const h = Math.max(o.h ?? 0, need);
  const off = o.valign === 'top' ? 0 : Math.max(0, Math.round((h - need) / 2));

  ctx.els.push(shape(id, o.x, o.y, o.w, h, o.solid ? tintOf(color) : P.card, o.stroke ?? P.ink, o.strokeW ?? STROKE, 2, o.radius ?? RADIUS));
  if (!o.solid && o.bar !== false) {
    ctx.els.push(shape(id + 'b', o.x + STROKE, o.y + STROKE, o.w - STROKE * 2, 10, accent, null, 0, 3));
  }
  ctx.cards.push({ id, x: o.x, y: o.y, w: o.w, h });

  let cy = o.y + PD + off + (o.solid || o.bar === false ? 0 : 4);
  if (figName) {
    ctx.els.push(...figures(figName, o.x + PD + Math.round((innerW - figW) / 2), cy, figW, figH, id, 4));
    cy += figH + T.space.tagGap;
  }
  if (o.tag) {
    ctx.els.push(shape(id + 'c', o.x + PD, cy, chipW, tagH, P.card, P.ink, 3, 3, Math.min(tagH / 2, RADIUS)));
    const t = tf(id + 't', o.x + PD + 16, cy + 7, chipW - 32, tagH - 14, [o.tag],
      { size: tagSize, weight: TW.tag, color: P.ink, lh: Math.ceil(tagSize * 1.3) });
    ctx.els.push(t); ctx.texts.push(t.transform);
    cy += tagH + T.space.tagGap;
  }
  // 字号必须与上面 need 的算法一致：量的时候用 bodySize，画的时候也用 bodySize，
  // 否则量 22px 画 25px，文字必然溢出卡外（这个不一致曾经让每页都漏水）。
  const titleSize = o.titleSize ?? TY.cardTitle;
  const bodySize = o.bodySize ?? TY.body;
  if (o.title) {
    const t = tf(id + 'h', o.x + PD, cy, innerW, titleH + 4, [o.title],
      { size: titleSize, weight: TW.cardTitle, color: P.ink, lh: Math.round(titleSize * LH.cardTitle) });
    ctx.els.push(t); ctx.texts.push(t.transform);
    cy += titleH + 8;
  }
  if (o.body) {
    const t = tf(id + 'p', o.x + PD, cy, innerW, bodyH + 6, [o.body],
      { size: bodySize, weight: TW.body, color: P.muted, lh: Math.round(bodySize * LH.body) });
    ctx.els.push(t); ctx.texts.push(t.transform);
  }
  return { id, h };
}

// 粗估文字宽度：中文按 1 个字宽，西文标点按 0.56
function estTextW(text, size) {
  let w = 0;
  for (const ch of String(text)) {
    if (/[\u4e00-\u9fa5\u3000-\u303f\uff00-\uffef]/.test(ch)) w += size;
    else if (ch === ' ') w += size * 0.30;
    else w += size * 0.56;
  }
  return w;
}

function partText(ctx, o) {
  let size = o.size ?? TY.body;
  // 标题级文字不允许折行：宁可缩字号，也不能把"黄金"拆成两行
  if (size >= 34) {
    const t0 = plain(o.text);
    while (size > 30 && estTextW(t0, size) > o.w) size -= 2;
  }
  const h = o.h ?? estTextH(plain(o.text), o.w, size, o.lhf ?? 1.45);
  const x = Math.min(Math.max(o.x, S.left), Math.max(S.left, S.right - o.w));
  const t = tf(`p${ctx.idx}-k${ctx.els.length}`, x, o.y, o.w, h, [hl(o.text, o)],
    { size, weight: o.weight ?? 400, color: col(o.color), lh: o.lh, spacing: o.spacing ?? 0, valign: o.valign });
  ctx.els.push(t); ctx.texts.push(t.transform);
  return t;
}

function partChip(ctx, o) {
  let size = o.size ?? T.tag ?? TY.tag;
  // 胶囊只允许一行：先按实际字宽定宽，宽过安全区就缩字号，绝不让它折行
  const maxW = S.right - S.left;
  while (size > 16 && estTextW(o.tag, size) + 48 > maxW) size -= 1;
  const h = Math.ceil(size * 1.3) + 12;
  const w = Math.min(maxW, Math.ceil(estTextW(o.tag, size)) + 48);
  // 小标签越界时自动收进安全区，不必让模型为几像素重画整页
  const x = Math.min(Math.max(o.x, S.left), Math.max(S.left, S.right - w));
  ctx.els.push(shape(`p${ctx.idx}-k${ctx.els.length}`, x, o.y, w, h, o.fill ? col(o.fill) : P.card, o.stroke === false ? null : P.ink, 3, 3, Math.min(h / 2, RADIUS)));
  const t = tf(`p${ctx.idx}-k${ctx.els.length}t`, x + 16, o.y + 7, w - 32, h - 14, [o.tag],
    { size, weight: TW.tag, color: col(o.color) });
  ctx.els.push(t); ctx.texts.push(t.transform);
  return { w, h };
}

function partFig(ctx, o) {
  const w = o.w ?? 200;
  const h = o.h ?? Math.round(w / 1.5);
  ctx.els.push(...figures(o.name, o.x, o.y, w, h, `p${ctx.idx}-k${ctx.els.length}`, 4));
}

function partLine(ctx, o) {
  const [x2, y2] = o.to;
  ctx.els.push(lineEl(`p${ctx.idx}-k${ctx.els.length}`, o.x, o.y, x2, y2, col(o.color ?? 'ink'), o.w ?? 3, 3));
}

function partRect(ctx, o) {
  ctx.els.push(shape(`p${ctx.idx}-k${ctx.els.length}`, o.x, o.y, o.w, o.h,
    o.fill ? col(o.fill) : P.card, o.stroke ? col(o.stroke) : null, o.strokeW ?? STROKE, 2, o.radius ?? RADIUS));
  if (o.card !== false) ctx.cards.push({ id: `p${ctx.idx}-k${ctx.els.length}`, x: o.x, y: o.y, w: o.w, h: o.h });
}

// 圆 / 椭圆：自己拼 custom path，不依赖 preset
function partRound(ctx, o) {
  const id = `p${ctx.idx}-k${ctx.els.length}`;
  const w = o.w, h = o.h ?? o.w;
  const rx = w / 2, ry = h / 2;
  const d = `M0,${ry} a${rx},${ry} 0 1,0 ${w},0 a${rx},${ry} 0 1,0 ${-w},0`;
  const style = {};
  if (o.fill !== false && o.fill != null) style.fill = solid(col(o.fill));
  else if (o.fill == null) style.fill = solid(P.card);
  if (o.stroke !== false) style.stroke = { width: o.sw ?? STROKE, fill: sfill(col(o.strokeColor ?? 'ink')) };
  ctx.els.push({
    id, type: 'shape', transform: { x: o.x, y: o.y, width: w, height: h }, zIndex: o.z ?? 2,
    geometry: { kind: 'custom', viewBox: { width: w, height: h }, path: d }, style
  });
}

// 手绘插画：一组自定义路径共用一个 viewBox，整体缩放到 w×h
function partSvg(ctx, o) {
  const vb = o.viewBox || [400, 400];
  const w = o.w;
  const h = o.h ?? Math.round(w * vb[1] / vb[0]);
  const paths = o.paths || [];
  paths.forEach((p, i) => {
    if (!p || typeof p.d !== 'string' || !/^[Mm]/.test(p.d.trim())) {
      warn(ctx.idx, `svg 第 ${i} 条路径不是合法 path（必须以 M/m 开头），已跳过`);
      return;
    }
    const style = {};
    if (p.fill != null && p.fill !== false) style.fill = solid(col(p.fill));
    if (p.stroke != null && p.stroke !== false) style.stroke = { width: p.sw ?? 4, fill: sfill(col(p.stroke)) };
    if (!style.fill && !style.stroke) style.stroke = { width: 4, fill: sfill(P.ink) };
    ctx.els.push({
      id: `p${ctx.idx}-k${ctx.els.length}s${i}`, type: 'shape',
      transform: { x: o.x, y: o.y, width: w, height: h }, zIndex: o.z ?? 2,
      geometry: { kind: 'custom', viewBox: { width: vb[0], height: vb[1] }, path: p.d }, style
    });
  });
}

// 一句话条：永远贴底，宽度撑满安全区，字号按长度自适应、允许两行
const SUM_H = 68;
function partBar(ctx, o, hasBar) {
  const y = S.bottom - SUM_H;
  const totalW = S.right - S.left;
  ctx.els.push(shape(`p${ctx.idx}-sum`, S.left, y, totalW, SUM_H, TINT.yellow, P.ink, STROKE, 4));
  const tag = o.tag || '一句话';
  const tagW = Math.ceil(tag.length * TY.tag * 1.05) + 30;
  ctx.els.push(shape(`p${ctx.idx}-sumc`, S.left + 20, y + (SUM_H - 34) / 2, tagW, 34, P.card, null, 0, 5));
  ctx.els.push(tf(`p${ctx.idx}-sumt`, S.left + 34, y + (SUM_H - 34) / 2 + 7, tagW - 28, 22,
    [tag], { size: TY.tag, weight: TW.tag, color: P.ink }));
  const availW = totalW - tagW - 64;
  let sz = TY.sub;
  while (sz > 23 && o.text.length * sz * 1.02 > availW * 2) sz--;
  const lines = Math.min(2, Math.max(1, Math.ceil(o.text.length * sz * 1.02 / availW)));
  const t = tf(`p${ctx.idx}-sumb`, S.left + 20 + tagW + 20, y + Math.round((SUM_H - sz * 1.35 * lines) / 2),
    availW, Math.ceil(sz * 1.35 * lines) + 6, [o.text],
    { size: sz, weight: TW.body, color: P.ink, lh: Math.round(sz * 1.35) });
  ctx.els.push(t); ctx.texts.push(t.transform);
}

// 点阵纸底：平台背景只收纯色，几百个小方块合成一条 path，只占一个元素
function dotGrid(idx) {
  const step = 48, r = 2;
  const d = [];
  for (let y = step / 2; y < T.canvas.height; y += step) {
    for (let x = step / 2; x < T.canvas.width; x += step) {
      d.push(`M${x - r} ${y}h${r * 2}v${r * 2}h${-r * 2}z`);
    }
  }
  return {
    id: `p${idx}-dots`, type: 'shape',
    transform: { x: 0, y: 0, width: T.canvas.width, height: T.canvas.height },
    zIndex: 0,
    geometry: { kind: 'custom', viewBox: { width: T.canvas.width, height: T.canvas.height }, path: d.join('') },
    style: { fill: solid('#E8DFCC') }
  };
}

// 页头：kicker / 标题 / 副题。给 head:false 就完全不画
function head(ctx, page) {
  if (page.head === false) return;
  const x = S.left;
  let y = S.top + 32;
  const kicker = page.kicker ?? page.lesson ?? '';
  if (kicker) {
    const t = tf(`p${ctx.idx}-kick`, x, y, S.right - S.left, 40, [kicker],
      { size: TY.kicker, weight: TW.kicker, color: P.muted, spacing: 2 });
    ctx.els.push(t); ctx.texts.push(t.transform);
    y += 46;
  }
  const t = tf(`p${ctx.idx}-title`, x, y, S.right - S.left, 92, [page.t],
    { size: TY.title, weight: TW.title, color: P.ink, lh: Math.round(TY.title * LH.title) });
  ctx.els.push(t); ctx.texts.push(t.transform);
  y += 84;
  if (page.sub) {
    const hh = estTextH(page.sub, S.right - S.left, TY.sub, LH.sub);
    const s = tf(`p${ctx.idx}-sub`, x, y, S.right - S.left, hh + 6, [page.sub],
      { size: TY.sub, weight: TW.sub, color: P.muted, lh: Math.round(TY.sub * LH.sub) });
    ctx.els.push(s); ctx.texts.push(s.transform);
  }
}

/* ================= 几何门 ================= */
// 只报客观事实，不评价美丑。和 gate.py 一样：越界、重叠、出框、无主卡。
const TOL = 4;
function gate(ctx, hasBar) {
  const idx = ctx.idx;
  const bot = hasBar ? S.bottom - SUM_H - 12 : S.bottom;

  // 1. 越出安全区
  ctx.els.forEach(e => {
    if (e.zIndex === 0 || /-sum/.test(e.id)) return;
    const t = e.transform;
    if (!t) return;
    if (t.x < S.left - TOL || t.y < S.top - TOL || t.x + t.width > S.right + TOL || t.y + t.height > bot + TOL) {
      warn(idx, `元素 ${e.id} 越出安全区（x${t.x} y${t.y} w${t.width} h${t.height}）`);
    }
  });

  // 2. 卡片两两重叠
  const cs = ctx.cards;
  for (let i = 0; i < cs.length; i++) {
    for (let j = i + 1; j < cs.length; j++) {
      const a = cs[i], b = cs[j];
      const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
      const oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
      if (ox > TOL && oy > TOL) warn(idx, `卡片 ${a.id} 与 ${b.id} 重叠 ${ox}×${oy}px`);
    }
  }

  // 3. 文字跑出所属卡片（中心点落在哪张卡里，就按哪张卡判）
  ctx.texts.forEach(t => {
    const cx = t.x + t.width / 2, cy = t.y + t.height / 2;
    const host = cs.find(c => cx >= c.x && cx <= c.x + c.w && cy >= c.y && cy <= c.y + c.h);
    if (!host) return;
    if (t.x < host.x - TOL || t.y < host.y - TOL ||
      t.x + t.width > host.x + host.w + TOL || t.y + t.height > host.y + host.h + TOL) {
      warn(idx, `文字框越出卡片 ${host.id}（文字 y${Math.round(t.y)} 高${Math.round(t.height)}，卡底 ${Math.round(host.y + host.h)}）`);
    }
  });

  // 4. 整页没有主卡，等于开局空白
  if (!cs.length) warn(idx, '整页没有卡片，学生第一眼没有落点');
}

/* ================= 动画 ================= */
function animsOf(ctx) {
  const t = T.timing;
  const out = [];
  const cards = ctx.els.filter(e => ctx.cards.some(c => c.id === e.id));
  const heads = ['kick', 'title', 'sub'].map(k => ctx.els.find(e => e.id === `p${ctx.idx}-${k}`)).filter(Boolean);
  const order = [...heads, ...cards];
  order.forEach((el, i) => {
    out.push({
      id: `narration-entrance:${el.id}`,
      targetId: el.id,
      trigger: 'on-enter',
      effect: 'fade',
      start: Math.round((t.firstBlockStart + i * t.blockInterval) * 10) / 10,
      duration: t.duration,
      easing: 'ease-out',
      from: { opacity: 0, translateY: t.translateY },
      to: { opacity: 1, translateY: 0 }
    });
  });
  return out;
}

/* ================= 主流程 ================= */
const input = JSON.parse(fs.readFileSync(inFile, 'utf8'));
const pagesIn = input.pages || [];
const outSlides = [];

pagesIn.forEach((page, i) => {
  const idx = i + 1;
  const ctx = makeCtx(idx);
  const els = page.els || [];
  const hasBar = els.some(e => e.k === 'bar');

  head(ctx, { ...page, lesson: page.lesson ?? input.lesson });

  els.forEach(o => {
    switch (o.k) {
      case 'card': partCard(ctx, o); break;
      case 'text': partText(ctx, o); break;
      case 'chip': partChip(ctx, o); break;
      case 'fig': partFig(ctx, o); break;
      case 'line': partLine(ctx, o); break;
      case 'rect': partRect(ctx, o); break;
      case 'round': partRound(ctx, o); break;
      case 'svg': partSvg(ctx, o); break;
      case 'bar': partBar(ctx, o, hasBar); break;
      default: warn(idx, `不认识的零件 "${o.k}"，已跳过`);
    }
  });

  if (page.dots !== false) ctx.els.unshift(dotGrid(idx));
  gate(ctx, hasBar);

  outSlides.push({
    pageId: `page-${String(idx).padStart(2, '0')}`,
    slide: {
      schemaVersion: 'reach-deck-slide/v2',
      textCompatibility: 'native',
      id: `slide-${String(idx).padStart(2, '0')}`,
      title: page.t || `第 ${idx} 页`,
      background: { kind: 'solid', color: { kind: 'srgb', value: T.palette.paper || '#F7F3EA' } },
      elements: ctx.els,
      animations: animsOf(ctx),
      duration: 0
    }
  });
});

const out = {
  title: input.course || '未命名',
  nativeSlides: outSlides,
  pages: outSlides.map((s, i) => ({
    pageId: s.pageId, title: s.slide.title, order: i, revision: 0, sceneType: 'native-slide'
  }))
};

fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, JSON.stringify(out, null, 2), 'utf8');

console.log(`已生成 ${outSlides.length} 页 → ${outFile}`);
console.log('每页元素数:', outSlides.map(s => s.slide.elements.length).join(' / '));
console.log('动画条数:', outSlides.map(s => s.slide.animations.length).join(' / '));
if (warnings.length) {
  console.log('\n几何门报警:');
  warnings.forEach(w => console.log('  - ' + w));
} else {
  console.log('\n几何门：无报警');
}