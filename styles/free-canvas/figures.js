/**
 * 教学图元库 · 平台 native slide 版
 *
 * 每个图元是一组「形状」，在 120×80 的设计空间里画好，运行时缩放到目标尺寸。
 * 平台有两处限制决定了这里的写法：
 *   1. style.fill 省略 = 不填充，但写 "none" / "transparent" 会 500（要求 #RRGGBB）
 *   2. 一个 shape 只有一套 fill/stroke，所以多层图形必须拆成多个元素叠放
 * 圆角、曲线、多段线都能画，只有虚线不支持——虚线用分段短线模拟。
 */
const INK = '#2B2622';
const PAPER = '#FFFDF7';

/* ---------- path 缩放：先转绝对坐标，再乘比例 ---------- */
function scalePath(d, sx, sy) {
  const toks = String(d).match(/[a-zA-Z]|-?\d*\.?\d+/g) || [];
  let i = 0, cmd = '', cx = 0, cy = 0, sx0 = 0, sy0 = 0;
  const out = [];
  const num = () => parseFloat(toks[i++]);
  const X = v => +(v * sx).toFixed(2);
  const Y = v => +(v * sy).toFixed(2);

  while (i < toks.length) {
    if (/[a-zA-Z]/.test(toks[i])) cmd = toks[i++];
    else if (!cmd) { i++; continue; }
    const rel = cmd === cmd.toLowerCase();
    const C = cmd.toUpperCase();

    if (C === 'M') {
      let x = num(), y = num();
      if (rel) { x += cx; y += cy; }
      cx = x; cy = y; sx0 = x; sy0 = y;
      out.push(`M ${X(x)} ${Y(y)}`);
      cmd = rel ? 'l' : 'L';          // M 后面连续坐标按 lineto 处理
    } else if (C === 'L') {
      let x = num(), y = num();
      if (rel) { x += cx; y += cy; }
      cx = x; cy = y;
      out.push(`L ${X(x)} ${Y(y)}`);
    } else if (C === 'H') {
      let x = num(); if (rel) x += cx;
      cx = x; out.push(`L ${X(x)} ${Y(cy)}`);
    } else if (C === 'V') {
      let y = num(); if (rel) y += cy;
      cy = y; out.push(`L ${X(cx)} ${Y(y)}`);
    } else if (C === 'Q') {
      let x1 = num(), y1 = num(), x = num(), y = num();
      if (rel) { x1 += cx; y1 += cy; x += cx; y += cy; }
      out.push(`Q ${X(x1)} ${Y(y1)} ${X(x)} ${Y(y)}`);
      cx = x; cy = y;
    } else if (C === 'C') {
      let x1 = num(), y1 = num(), x2 = num(), y2 = num(), x = num(), y = num();
      if (rel) { x1 += cx; y1 += cy; x2 += cx; y2 += cy; x += cx; y += cy; }
      out.push(`C ${X(x1)} ${Y(y1)} ${X(x2)} ${Y(y2)} ${X(x)} ${Y(y)}`);
      cx = x; cy = y;
    } else if (C === 'Z') {
      out.push('Z'); cx = sx0; cy = sy0;
    } else {
      i++;
    }
  }
  return out.join(' ');
}

/* ---------- 图元定义 ---------- */
const FIGS = {
  // 多桅帆船：船体 + 桅杆 + 帆
  ship: { vb: [120, 80], parts: [
    { t: 'path', d: 'M18 58 h84 l-14 14 h-56 z', fill: '#A9744F', stroke: INK, sw: 3 },
    { t: 'path', d: 'M60 58 v-44', fill: null, stroke: INK, sw: 3 },
    { t: 'path', d: 'M60 16 q26 6 26 22 h-26 z', fill: PAPER, stroke: INK, sw: 3 }
  ]},

  // 罗盘：表盘 + 四向刻度 + 红色指针
  compass: { vb: [120, 80], parts: [
    { t: 'ellipse', cx: 60, cy: 42, rx: 30, ry: 30, fill: PAPER, stroke: INK, sw: 3 },
    { t: 'path', d: 'M60 16 v10 M60 58 v10 M34 42 h10 M76 42 h10', fill: null, stroke: INK, sw: 3 },
    { t: 'path', d: 'M60 42 l15 -15', fill: null, stroke: '#E8604C', sw: 4 },
    { t: 'ellipse', cx: 60, cy: 42, rx: 4, ry: 4, fill: '#E8604C', stroke: null, sw: 0 }
  ]},

  // 地球：球体 + 两条纬线 + 分段虚线经线
  globe: { vb: [120, 80], parts: [
    { t: 'ellipse', cx: 60, cy: 40, rx: 26, ry: 26, fill: '#7FC8E8', stroke: INK, sw: 3 },
    { t: 'path', d: 'M38 34 q22 -12 44 0', fill: null, stroke: INK, sw: 3 },
    { t: 'path', d: 'M38 48 q22 12 44 0', fill: null, stroke: INK, sw: 3 },
    { t: 'path', d: 'M60 14 v8 M60 27 v8 M60 40 v8 M60 53 v11', fill: null, stroke: INK, sw: 2.5 }
  ]},

  // 箭头：指向右
  arrow: { vb: [120, 80], parts: [
    { t: 'path', d: 'M16 40 h66', fill: null, stroke: INK, sw: 4 },
    { t: 'path', d: 'M70 22 l24 18 l-24 18', fill: null, stroke: INK, sw: 4 }
  ]},

  // 金币：一枚立起的钱币，中间一道切痕
  coin: { vb: [120, 80], parts: [
    { t: 'ellipse', cx: 60, cy: 40, rx: 22, ry: 28, fill: '#F2C14E', stroke: INK, sw: 3 },
    { t: 'path', d: 'M60 16 v48', fill: null, stroke: INK, sw: 2 },
    { t: 'path', d: 'M50 40 h20', fill: null, stroke: INK, sw: 2 }
  ]},

  // 断掉的商路：一条横线，中间被切断
  route: { vb: [120, 80], parts: [
    { t: 'path', d: 'M10 40 h38', fill: null, stroke: '#A9744F', sw: 4 },
    { t: 'path', d: 'M72 40 h38', fill: null, stroke: '#A9744F', sw: 4 },
    { t: 'path', d: 'M54 30 l12 20 M66 30 l-12 20', fill: null, stroke: '#E8604C', sw: 4 },
    { t: 'ellipse', cx: 10, cy: 40, rx: 5, ry: 5, fill: INK, stroke: null, sw: 0 },
    { t: 'ellipse', cx: 110, cy: 40, rx: 5, ry: 5, fill: INK, stroke: null, sw: 0 }
  ]},

  // 一摞书：马可·波罗行纪那类"传说来源"
  book: { vb: [120, 80], parts: [
    { t: 'path', d: 'M24 24 h72 v44 h-72 z', fill: PAPER, stroke: INK, sw: 3 },
    { t: 'path', d: 'M36 24 v44', fill: null, stroke: INK, sw: 3 },
    { t: 'path', d: 'M48 38 h36 M48 48 h36 M48 58 h24', fill: null, stroke: INK, sw: 2 }
  ]},

  // 王冠：王室出资
  crown: { vb: [120, 80], parts: [
    { t: 'path', d: 'M26 60 h68 v-10 h-68 z', fill: '#F2C14E', stroke: INK, sw: 3 },
    { t: 'path', d: 'M26 50 l6 -26 l16 16 l12 -20 l12 20 l16 -16 l6 26 z', fill: '#F2C14E', stroke: INK, sw: 3 }
  ]},

  // 天平：对比/权衡
  balance: { vb: [120, 80], parts: [
    { t: 'path', d: 'M60 16 v48', fill: null, stroke: INK, sw: 3 },
    { t: 'path', d: 'M18 26 h84', fill: null, stroke: INK, sw: 3 },
    { t: 'path', d: 'M18 26 l-8 14 h16 z', fill: '#7FC8E8', stroke: INK, sw: 2.5 },
    { t: 'path', d: 'M102 26 l-8 14 h16 z', fill: '#E8604C', stroke: INK, sw: 2.5 },
    { t: 'path', d: 'M46 70 h28', fill: null, stroke: INK, sw: 3 }
  ]}
};

/**
 * 生成图元元素
 * @param name 图元名
 * @param x,y  左上角
 * @param w,h  目标尺寸（按 120×80 比例缩放到这里）
 * @param id   元素 id 前缀
 * @param z0   起始 zIndex（卡片底是 2，文字是 6，图放中间）
 */
function figures(name, x, y, w, h, id, z0 = 3) {
  const fig = FIGS[name];
  if (!fig) return [];
  const [vw, vh] = fig.vb;
  const sx = w / vw, sy = h / vh;
  const els = [];

  fig.parts.forEach((p, i) => {
    const pid = `${id}-f${i + 1}`;
    if (p.t === 'ellipse') {
      els.push({
        id: pid, type: 'shape',
        transform: {
          x: +(x + (p.cx - p.rx) * sx).toFixed(2),
          y: +(y + (p.cy - p.ry) * sy).toFixed(2),
          width: +(p.rx * 2 * sx).toFixed(2),
          height: +(p.ry * 2 * sy).toFixed(2)
        },
        zIndex: z0 + i,
        geometry: { kind: 'preset', preset: 'ellipse' },
        style: styleOf(p)
      });
    } else {
      els.push({
        id: pid, type: 'shape',
        transform: { x, y, width: w, height: h },
        zIndex: z0 + i,
        geometry: {
          kind: 'custom',
          viewBox: { width: w, height: h },
          path: scalePath(p.d, sx, sy)
        },
        style: styleOf(p)
      });
    }
  });
  return els;
}

// fill 为 null 时整条省略；stroke 同理。写 "none" 会 500。
function styleOf(p) {
  const st = {};
  if (p.fill) st.fill = { kind: 'solid', color: { kind: 'srgb', value: p.fill } };
  if (p.stroke) st.stroke = { width: p.sw || 3, fill: { kind: 'srgb', value: p.stroke } };
  return st;
}

module.exports = { FIGS, figures, scalePath, INK, PAPER };