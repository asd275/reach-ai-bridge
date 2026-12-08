// 原生 slide 生成器：把 6 页内容转成 reach-deck-slide/v2 元素
// 纯矢量：所有图形用 geometry.kind="custom" 的 SVG path 或 preset/line

function rgb(hex) {
  const h = hex.replace('#', '');
  const n = parseInt(h.length === 3 ? h.split('').map(c => c + c).join('') : h, 16);
  return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
}
const FONT = 'Source Han Sans VF';

function docOf(lines, opts = {}) {
  const { size = 20, color = '#1E2B4A', weight = 400, lh = null, spacing = 0 } = opts;
  const lineHeight = lh ?? Math.round(size * 1.4);
  return {
    type: 'doc',
    content: lines.map(line => ({
      type: 'paragraph',
      attrs: { fontSize: size, lineHeightPx: lineHeight },
      content: typeof line === 'string'
        ? [{ type: 'text', text: line, marks: [{ type: 'textStyle', attrs: { color: rgb(color), fontFamily: FONT, fontSize: size + 'px', fontWeight: weight, lineHeightPx: lineHeight, letterSpacing: spacing } }] }]
        : line.map(seg => ({
          type: 'text', text: seg.t,
          marks: [{ type: 'textStyle', attrs: { color: rgb(seg.c || color), fontFamily: FONT, fontSize: size + 'px', fontWeight: seg.w ?? weight, lineHeightPx: lineHeight, letterSpacing: spacing } }]
        }))
    }))
  };
}

function tf(id, x, y, w, h, lines, opts = {}) {
  return {
    id, type: 'textFrame',
    transform: { x, y, width: w, height: h },
    zIndex: opts.z ?? 5,
    ariaLabel: typeof lines[0] === 'string' ? lines[0] : lines[0].map(s => s.t).join(''),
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

const solid = (hex) => ({ kind: 'solid', color: { kind: 'srgb', value: hex } });
const sfill = (hex) => ({ kind: 'srgb', value: hex });

function box(id, x, y, w, h, fill, stroke = null, sw = 0, z = 1) {
  const style = { fill: solid(fill) };
  if (stroke) style.stroke = { width: sw || 3, fill: sfill(stroke), dash: 'solid' };
  return {
    id, type: 'shape',
    transform: { x, y, width: w, height: h }, zIndex: z,
    geometry: { kind: 'preset', preset: 'rect' },
    style
  };
}

function path(id, x, y, w, h, d, vbw, vbh, fill, stroke, sw, z = 2, dash = 'solid') {
  const style = fill ? { fill: solid(fill) } : { fill: { kind: 'solid', color: { kind: 'srgb', value: '#FFFFFF' } } };
  if (stroke) style.stroke = { width: sw || 3, fill: sfill(stroke), dash };
  return {
    id, type: 'shape',
    transform: { x, y, width: w, height: h }, zIndex: z,
    geometry: { kind: 'custom', viewBox: { width: vbw, height: vbh }, path: d },
    style
  };
}

function line(id, x, y, w, h, sx, sy, ex, ey, color, sw, z = 3, dash = 'solid') {
  return {
    id, type: 'line',
    transform: { x, y, width: w, height: h }, zIndex: z,
    start: { x: sx, y: sy }, end: { x: ex, y: ey },
    routing: 'straight', connector: false,
    stroke: { width: sw, fill: sfill(color), dash }
  };
}

// ── 配色 ─────────────────────────────────────────────
const C = {
  bg: '#F7F3EA', ink: '#1E2B4A', muted: '#687189',
  cream: '#FFFDF7', paper: '#FFFFFF',
  yellow: '#FFE9A8', blue: '#DCE9F7', violet: '#E8E1F7',
  green: '#DDEBD5', orange: '#FFE0C7', red: '#E8604C',
  sea: '#DCEAF3', land: '#FFFDF7', line: '#2B2622',
  accent: '#315CA8', warm: '#E07A3F'
};

// ══════════════════════════════════════════════════════
// P1 先看一张旧地图
// ══════════════════════════════════════════════════════
function page1() {
  const els = [];

  els.push(tf('kicker', 80, 52, 1400, 38, ['第 6 课 · 全球航路的开辟'], { size: 22, color: C.muted, spacing: 2 }));
  els.push(tf('title', 80, 96, 1400, 84, ['先看一张旧地图'], { size: 54, weight: 700 }));
  els.push(tf('subtitle', 80, 186, 1400, 44, ['1500 年以前的欧洲人，脑子里装的是这样一个世界'], { size: 26, color: C.muted }));

  // 左卡
  els.push(box('card-a', 80, 258, 660, 578, C.paper, C.line, 3, 1));
  els.push(tf('tag-a', 112, 292, 300, 36, ['他们的世界'], { size: 19, color: C.muted, weight: 700, spacing: 1 }));

  // —— 扇形投影旧地图（全矢量）——
  const mx = 112, my = 344, mw = 596, mh = 380;
  els.push(box('map-sea', mx, my, mw, mh, C.sea, C.line, 3, 2));
  // 大洲轮廓（欧亚非连成一体，美洲缺失）
  els.push(path('map-land', mx, my, mw, mh,
    'M96,54 C150,26 250,20 330,34 C392,46 440,34 490,52 C522,64 534,96 526,128 ' +
    'C556,150 570,186 548,214 C528,240 496,246 470,272 C432,310 350,330 286,320 ' +
    'C214,308 156,272 128,224 C104,186 92,132 96,54 Z',
    mw, mh, C.land, null, 0, 3));
  // 地中海（切一道口，表示"内海"）
  els.push(path('map-med', mx, my, mw, mh,
    'M258,146 C300,138 352,142 400,150 C416,154 418,168 402,172 C354,180 300,178 262,168 C250,164 246,150 258,146 Z',
    mw, mh, C.sea, null, 0, 4));
  // 网格：经线
  els.push(path('map-grid-v', mx, my, mw, mh,
    'M164,40 L136,330 M268,26 L252,336 M380,30 L386,334 M492,54 L512,300',
    mw, mh, null, C.line, 1.6, 5, 'dash'));
  // 网格：纬线
  els.push(path('map-grid-h', mx, my, mw, mh,
    'M100,110 C220,96 420,96 522,112 M96,200 C230,190 430,192 540,206 M110,286 C240,278 430,282 520,292',
    mw, mh, null, C.line, 1.6, 5, 'dash'));
  // 未知之海：右侧一大块留白标"未画完"
  els.push(path('map-unknown', mx, my, mw, mh,
    'M470,214 C520,220 566,246 570,296 L570,340 L470,340 Z',
    mw, mh, '#EFF3EC', C.line, 2, 6, 'dash'));

  els.push(tf('map-unknown-label', mx + 440, my + 258, 150, 70,
    ['这里', '还是空白'], { size: 20, color: C.muted, weight: 700, valign: 'middle' }));

  els.push(tf('caption-a', 112, 740, 596, 82,
    ['1482 年德国乌尔姆印本，抄的是 2 世纪托勒密的说法。非洲只画到北岸，美洲根本不存在，印度洋被围成一圈内海。'],
    { size: 17, color: C.muted, lh: 24 }));

  // 右卡 1：现实问题
  els.push(box('card-b', 770, 258, 750, 276, C.yellow, null, 0, 1));
  els.push(tf('tag-b', 802, 288, 360, 34, ['一个现实问题'], { size: 18, color: '#8A6410', weight: 700, spacing: 1 }));
  els.push(tf('h-b', 802, 328, 686, 100, [
    [{ t: '厨房里离不开的胡椒，' }, { t: '得靠别人手里买', w: 700 }]
  ], { size: 30, weight: 700, lh: 42 }));
  els.push(tf('p-b', 802, 434, 686, 84,
    ['香料从印度、东南亚出发，经阿拉伯人和意大利商人层层转手，到欧洲已经贵得离谱。而这条路，在 15 世纪被卡住了。'],
    { size: 18, color: '#4A4536', lh: 27 }));

  // 右卡 2：于是有人想
  els.push(box('card-c', 770, 560, 750, 276, C.violet, null, 0, 1));
  els.push(tf('tag-c', 802, 590, 360, 34, ['于是有人想'], { size: 18, color: '#5B4A8A', weight: 700, spacing: 1 }));
  els.push(tf('h-c', 802, 630, 686, 96, [
    [{ t: '不买二手的，' }, { t: '自己绕过去' }]
  ], { size: 27, weight: 700, lh: 38 }));
  els.push(tf('p-c', 802, 726, 686, 84,
    ['往南绕非洲，或者干脆往西——反正不能再走那条被人捏着的路。'],
    { size: 18, color: '#4A4560', lh: 27 }));

  return {
    pageId: 'pg-history-01',
    title: '先看一张旧地图',
    elements: els
  };
}

// 圆心/圆点
function dot(id, x, y, d, fill, z = 4) {
  return {
    id, type: 'shape',
    transform: { x, y, width: d, height: d }, zIndex: z,
    geometry: { kind: 'preset', preset: 'ellipse' },
    style: { fill: solid(fill) }
  };
}

// ══════════════════════════════════════════════════════
// P2 为什么非走不可（四宫格）
// ══════════════════════════════════════════════════════
function page2() {
  const els = [];
  els.push(tf('kicker', 80, 44, 1400, 34, ['这件事不是谁一时兴起，是四股力量一起推的'], { size: 20, color: C.muted, spacing: 1 }));
  els.push(tf('title', 80, 78, 1400, 70, ['为什么非走不可'], { size: 44, weight: 700 }));

  const cards = [
    { id: 'c1', x: 80, y: 170, bg: C.green, tag: '经济的推力', h: '要黄金，也要市场', p: '商品经济发展、资本主义萌芽，欧洲急需更多贵金属当货币，也急需把货卖出去。' },
    { id: 'c2', x: 820, y: 170, bg: C.orange, tag: '传说的诱惑', h: '东方遍地是黄金', p: '《马可·波罗行纪》把东方写得富庶无比，一代代商人和冒险家就是抱着这本书出海的。' },
    { id: 'c3', x: 80, y: 490, bg: C.cream, tag: '最硬的一条', h: '老商路被掐断了', p: '奥斯曼帝国控制东西方传统商路，抽重税、层层加价——这就是"商业危机"。', stroke: C.red },
    { id: 'c4', x: 820, y: 490, bg: C.violet, tag: '精神的驱动', h: '去传教，也去冒险', p: '传播天主教的热情，加上人文主义鼓励人追求现世成就——出海既神圣又光荣。' }
  ];
  for (const c of cards) {
    els.push(box(c.id, c.x, c.y, 700, 300, c.bg, c.stroke || null, 4, 1));
    els.push(tf(c.id + '-tag', c.x + 30, c.y + 26, 400, 32, [c.tag], { size: 18, color: '#5A5648', weight: 700, spacing: 1 }));
    els.push(tf(c.id + '-h', c.x + 30, c.y + 66, 640, 84, [c.h], { size: 28, weight: 700, lh: 38 }));
    els.push(tf(c.id + '-p', c.x + 30, c.y + 160, 640, 110, [c.p], { size: 18, color: '#454236', lh: 26 }));
  }

  els.push(box('sum', 80, 810, 1440, 68, C.yellow, null, 0, 1));
  els.push(tf('sum-tag', 104, 828, 130, 34, ['抓住主线'], { size: 17, color: '#8A6410', weight: 700, valign: 'middle' }));
  els.push(tf('sum-p', 244, 826, 1250, 40, [
    [{ t: '四条里最根本的是' }, { t: '经济', w: 700 }, { t: '，最直接的是' }, { t: '商路断了', w: 700 }, { t: '。答"原因"类大题，这两条必须出现。' }]
  ], { size: 19, color: '#3E3A2C', valign: 'middle' }));

  return { pageId: 'pg-history-02', title: '为什么非走不可', elements: els };
}

// ══════════════════════════════════════════════════════
// P3 凭什么走得成（三列 + 矢量小图）
// ══════════════════════════════════════════════════════
function page3() {
  const els = [];
  els.push(tf('kicker', 80, 44, 1400, 34, ['想去是一回事，走不走得成是另一回事'], { size: 20, color: C.muted, spacing: 1 }));
  els.push(tf('title', 80, 78, 1400, 70, ['凭什么走得成'], { size: 44, weight: 700 }));

  const cols = [
    {
      id: 'k1', x: 80, tag: '船变了', h: '多桅帆船＋尾舵',
      p: '能逆风航行，能装更多粮食和货，敢往远洋去。',
      draw: [
        { d: 'M14,50 H106 L92,66 H28 Z', fill: '#C99A6E', stroke: C.line, sw: 3 },
        { d: 'M60,50 V8', fill: null, stroke: C.line, sw: 3 },
        { d: 'M60,10 Q86,16 86,32 H60 Z', fill: C.cream, stroke: C.line, sw: 3 }
      ]
    },
    {
      id: 'k2', x: 560, tag: '方向有了', h: '指南针＋星盘',
      p: '中国发明的指南针经阿拉伯人传入欧洲，海上不再只能贴着岸走。',
      draw: [
        { d: 'M60,10 A32,32 0 1,1 59.9,10 Z', fill: C.cream, stroke: C.line, sw: 3 },
        { d: 'M60,16 V26 M60,54 V64 M28,42 H38 M82,42 H92', fill: null, stroke: C.line, sw: 3 },
        { d: 'M60,42 L76,26', fill: null, stroke: C.red, sw: 4 }
      ]
    },
    {
      id: 'k3', x: 1040, tag: '胆子大了', h: '地圆说＋王室掏钱',
      p: '相信一直往西也能到东方；葡萄牙、西班牙王室出船出钱，还把航线当国家竞争。',
      draw: [
        { d: 'M60,12 A28,28 0 1,1 59.9,12 Z', fill: '#9BCDE6', stroke: C.line, sw: 3 },
        { d: 'M34,34 Q60,22 86,34', fill: null, stroke: C.line, sw: 3 },
        { d: 'M34,48 Q60,60 86,48', fill: null, stroke: C.line, sw: 3 },
        { d: 'M60,14 V66', fill: null, stroke: C.line, sw: 2, dash: 'dash' }
      ]
    }
  ];

  for (const c of cols) {
    els.push(box(c.id, c.x, 200, 460, 560, C.paper, C.line, 3, 1));
    // 图示区
    els.push(box(c.id + '-picbg', c.x + 20, 220, 420, 268, '#FBF8F0', null, 0, 2));
    for (let i = 0; i < c.draw.length; i++) {
      const g = c.draw[i];
      els.push(path(`${c.id}-g${i}`, c.x + 20, 220, 420, 268, g.d, 120, 80, g.fill, g.stroke, g.sw, 3, g.dash || 'solid'));
    }
    els.push(tf(c.id + '-tag', c.x + 24, 506, 400, 32, [c.tag], { size: 17, color: C.muted, weight: 700, spacing: 1 }));
    els.push(tf(c.id + '-h', c.x + 24, 544, 412, 80, [c.h], { size: 25, weight: 700, lh: 34 }));
    els.push(tf(c.id + '-p', c.x + 24, 632, 412, 110, [c.p], { size: 17, color: '#454236', lh: 25 }));
  }

  els.push(box('sum', 80, 790, 1440, 74, C.yellow, null, 0, 1));
  els.push(tf('sum-tag', 104, 810, 130, 34, ['一句话'], { size: 17, color: '#8A6410', weight: 700, valign: 'middle' }));
  els.push(tf('sum-p', 244, 808, 1250, 44, [
    [{ t: '技术、知识、钱，三样凑齐才出得了海。少一样，就只是"想过"。' }]
  ], { size: 20, color: '#3E3A2C', valign: 'middle' }));
  els.push(dot('k2-dot', 560 + 20 + 52, 220 + 36, 14, C.red, 4));

  return { pageId: 'pg-history-03', title: '凭什么走得成', elements: els };
}

// ══════════════════════════════════════════════════════
// P4 四条航线（全宽矢量海图）
// ══════════════════════════════════════════════════════
function page4() {
  const els = [];
  els.push(tf('kicker', 80, 40, 1400, 34, ['从 1487 到 1522，四条航线把海连成了一条路'], { size: 20, color: C.muted, spacing: 1 }));
  els.push(tf('title', 80, 74, 1400, 70, ['四条航线'], { size: 44, weight: 700 }));

  const GX = 80, GY = 160, GW = 1440, GH = 396, VBW = 1200, VBH = 330;

  // 海面
  els.push(path('sea', GX, GY, GW, GH, 'M26,6 H1174 V324 H26 Z', VBW, VBH, C.sea, C.line, 3, 1));

  // 四个大洲
  const lands = [
    { id: 'land-america', d: 'M70,70 H200 V260 H70 Z', name: '美洲' },
    { id: 'land-europe', d: 'M440,40 H536 V106 H440 Z', name: '欧洲' },
    { id: 'land-africa', d: 'M452,132 H568 V292 H452 Z', name: '非洲' },
    { id: 'land-asia', d: 'M720,26 H1100 V186 H720 Z', name: '亚洲' }
  ];
  for (const l of lands) {
    els.push(path(l.id, GX, GY, GW, GH, l.d, VBW, VBH, C.land, C.line, 3, 2));
    els.push(tf(l.id + '-t', GX + (l.id === 'land-america' ? 100 : l.id === 'land-europe' ? 450 : l.id === 'land-africa' ? 470 : 870) * 1.2,
      GY + (l.id === 'land-america' ? 158 : l.id === 'land-europe' ? 66 : l.id === 'land-africa' ? 206 : 100) * 1.2,
      240, 40, [l.name], { size: 20, weight: 700, z: 6 }));
  }

  // 四条航线
  const routes = [
    { id: 'r-colombo', d: 'M440,72 C360,74 260,88 202,108', color: '#E08A2E', label: '1492 哥伦布', lx: 60, ly: 34 },
    { id: 'r-dias', d: 'M462,110 C408,160 408,240 508,288', color: '#7C5BC4', label: '1487 迪亚士', lx: 236, ly: 208 },
    { id: 'r-gama', d: 'M510,290 C580,314 660,258 720,190', color: '#4F8A32', label: '1498 达·伽马 · 印度', lx: 700, ly: 200 },
    { id: 'r-magellan', d: 'M450,106 C340,130 182,182 142,266 C262,286 620,282 860,266 C1020,254 1092,226 1100,196', color: C.red, label: '1519—1522 麦哲伦船队 · 环球', lx: 470, ly: 300 }
  ];
  for (const r of routes) {
    els.push(path(r.id, GX, GY, GW, GH, r.d, VBW, VBH, null, r.color, 5, 3, r.id === 'r-magellan' ? 'dash' : 'solid'));
    els.push(tf(r.id + '-l', GX + r.lx * 1.2, GY + r.ly * 1.2, 420, 40, [r.label], { size: 19, color: r.color, weight: 700, z: 7 }));
  }
  // 终点
  els.push(dot('pt-colombo', GX + 202 * 1.2 - 8, GY + 108 * 1.2 - 8, 16, '#E08A2E', 5));
  els.push(dot('pt-dias', GX + 508 * 1.2 - 8, GY + 288 * 1.2 - 8, 16, '#7C5BC4', 5));
  els.push(dot('pt-gama', GX + 720 * 1.2 - 8, GY + 190 * 1.2 - 8, 16, '#4F8A32', 5));

  // 三张说明卡
  const notes = [
    { id: 'n1', x: 80, bg: C.violet, h: '葡萄牙向东', p: '迪亚士到好望角，达·伽马到印度——沿着非洲绕。' },
    { id: 'n2', x: 560, bg: C.orange, h: '西班牙向西', p: '哥伦布到美洲，麦哲伦船队绕地球一圈。' },
    { id: 'n3', x: 1040, bg: C.yellow, h: '记住一句话', p: '这几条航线不是几次探险，是世界从分散走向整体的起点。' }
  ];
  for (const n of notes) {
    const w = n.id === 'n3' ? 480 : 460;
    els.push(box(n.id, n.x, 586, w, 190, n.bg, null, 0, 1));
    els.push(tf(n.id + '-h', n.x + 26, 610, w - 52, 44, [n.h], { size: 24, weight: 700, z: 5 }));
    els.push(tf(n.id + '-p', n.x + 26, 664, w - 52, 96, [n.p], { size: 18, color: '#454236', lh: 26, z: 5 }));
  }

  return { pageId: 'pg-history-04', title: '四条航线', elements: els };
}

// ══════════════════════════════════════════════════════
// P5 世界被缝到一起
// ══════════════════════════════════════════════════════
function page5() {
  const els = [];
  els.push(tf('kicker', 80, 44, 1400, 34, ['船开出去之后，回来的不只是船'], { size: 20, color: C.muted, spacing: 1 }));
  els.push(tf('title', 80, 78, 1400, 70, ['世界被缝到一起'], { size: 44, weight: 700 }));

  els.push(box('main', 80, 190, 640, 610, C.orange, null, 0, 1));
  els.push(tf('main-tag', 112, 224, 400, 34, ['最根本的变化'], { size: 18, color: '#8A4A18', weight: 700, spacing: 1 }));
  els.push(tf('main-h', 112, 268, 576, 140, ['世界市场', '开始形成'], { size: 42, weight: 700, lh: 56 }));
  els.push(tf('main-p', 112, 428, 576, 180, ['各地原本各过各的，从此商品、白银、人口、作物开始在全球流动。这是"全球史"真正的开端。'], { size: 21, color: '#4A3B2E', lh: 32 }));
  els.push(tf('main-note', 112, 720, 576, 60, ['注意用词：是"开始形成"，不是"最终形成"。'], { size: 17, color: '#8A6A48' }));

  const chains = [
    { id: 'ch1', y: 190, tag: '商业革命', h: '贸易中心换了个地方', p: '从地中海转到大西洋沿岸，意大利城市衰落，里斯本、安特卫普、阿姆斯特丹起来了。', bg: C.green },
    { id: 'ch2', y: 412, tag: '价格革命', h: '银子多了，钱不值钱了', p: '美洲白银大量流入，物价飞涨。收固定地租的封建主变穷，做生意的资产阶级变富——阶级力量就此反转。', bg: C.paper },
    { id: 'ch3', y: 634, tag: '物种大交换', h: '玉米土豆来了，天花也来了', p: '美洲的玉米、马铃薯、番薯传入，中国人口因此大增；反过来，天花让美洲原住民人口锐减。', bg: C.violet }
  ];
  for (const c of chains) {
    const h = c.id === 'ch3' ? 166 : 200;
    els.push(box(c.id, 750, c.y, 770, h, c.bg, c.bg === C.paper ? C.line : null, 3, 1));
    els.push(tf(c.id + '-tag', 780, c.y + 22, 400, 32, [c.tag], { size: 17, color: '#5A5648', weight: 700, spacing: 1 }));
    els.push(tf(c.id + '-h', 780, c.y + 58, 710, 48, [c.h], { size: 23, weight: 700 }));
    els.push(tf(c.id + '-p', 780, c.y + 116, 710, 90, [c.p], { size: 16, color: '#454236', lh: 24 }));
  }

  return { pageId: 'pg-history-05', title: '世界被缝到一起', elements: els };
}

// ══════════════════════════════════════════════════════
// P6 郑和 vs 新航路
// ══════════════════════════════════════════════════════
function page6() {
  const els = [];
  els.push(tf('kicker', 80, 44, 1400, 34, ['同一片海上，八十年前中国人也去过'], { size: 20, color: C.muted, spacing: 1 }));
  els.push(tf('title', 80, 78, 1400, 70, ['常考对比：郑和与新航路'], { size: 44, weight: 700 }));

  // 左：郑和
  els.push(box('left', 80, 180, 660, 520, C.blue, null, 0, 1));
  els.push(tf('left-era', 110, 208, 400, 32, ['1405—1433'], { size: 18, color: '#2E5A86', weight: 700, spacing: 1 }));
  els.push(tf('left-h', 110, 246, 600, 56, ['郑和下西洋'], { size: 32, weight: 700 }));
  els.push(tf('left-p', 110, 318, 600, 350, [
    [{ t: '规模', w: 700 }, { t: '：船队两万余人，宝船巨大' }],
    [{ t: '目的', w: 700 }, { t: '：宣扬国威、朝贡贸易' }],
    [{ t: '性质', w: 700 }, { t: '：政治行为，厚往薄来' }],
    [{ t: '结果', w: 700 }, { t: '：国力不支而终止，未形成持续贸易' }]
  ], { size: 18, color: '#3A4A5E', lh: 28 }));

  // 右：新航路
  els.push(box('right', 840, 180, 660, 520, C.orange, null, 0, 1));
  els.push(tf('right-era', 870, 208, 400, 32, ['1487—1522'], { size: 18, color: '#8A4A18', weight: 700, spacing: 1 }));
  els.push(tf('right-h', 870, 246, 600, 56, ['新航路的开辟'], { size: 32, weight: 700 }));
  els.push(tf('right-p', 870, 318, 600, 350, [
    [{ t: '规模', w: 700 }, { t: '：船队几十到几百人，船小' }],
    [{ t: '目的', w: 700 }, { t: '：找黄金、找市场、绕开商路' }],
    [{ t: '性质', w: 700 }, { t: '：经济行为，资本主义扩张' }],
    [{ t: '结果', w: 700 }, { t: '：世界市场开始形成，殖民体系起步' }]
  ], { size: 18, color: '#5A3A22', lh: 28 }));

  // VS
  els.push(dot('vs', 760, 412, 60, C.line, 6));
  els.push(tf('vs-t', 760, 424, 60, 40, ['VS'], { size: 20, color: '#FFFDF7', weight: 700, z: 7 }));

  // 底条
  els.push(box('sum', 80, 726, 1440, 116, C.yellow, null, 0, 1));
  els.push(tf('sum-tag', 104, 754, 140, 36, ['答题要点'], { size: 18, color: '#8A6410', weight: 700, valign: 'middle' }));
  els.push(tf('sum-p', 254, 744, 1240, 90, [
    [{ t: '规模大不等于影响大。决定历史后果的不是船有多大，是' }, { t: '它背后有没有资本主义的生产方式在推动', w: 700 }, { t: '。' }]
  ], { size: 20, color: '#3E3A2C', lh: 30, valign: 'middle' }));

  return { pageId: 'pg-history-06', title: '常考对比', elements: els };
}

module.exports = { page1, page2, page3, page4, page5, page6, C, tf, box, path, line, dot, rgb, docOf };
