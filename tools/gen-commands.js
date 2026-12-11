#!/usr/bin/env node
/**
 * 从 platform-client.js 源码推导 121 条命令的真实参数用法。
 * 不靠猜：每个 case 块里调用了哪个函数、传了 a1/a2/a3...，
 * 再去函数定义里取参数名，按位置映射回"参数名 + 顺序"。
 */
const fs = require('fs');
const path = require('path');

const SRC = path.resolve(__dirname, '..', 'pipeline', 'platform-client.js');
// 输出默认落在仓库内 tools/.generated/（已 gitignore），仓库本身不保存手册副本。
// 需要放到指定位置时：node tools/gen-commands.js --out <目录>
const outIdx = process.argv.indexOf('--out');
const outDir = outIdx > -1 && process.argv[outIdx + 1]
  ? path.resolve(process.argv[outIdx + 1])
  : path.resolve(__dirname, '.generated');
fs.mkdirSync(outDir, { recursive: true });

const src = fs.readFileSync(SRC, 'utf8');
const lines = src.split('\n');

/* ---------- 1. 收集函数定义签名 ---------- */
const sigs = {};
const sigRes = [
  // const name = (a, b) =>   /   const name = async (a, b) =>
  /^(?:const|let|var)\s+(\w+)\s*=\s*(?:async\s*)?\(([^)]*)\)\s*=>/,
  // const name = a =>   （单参数无括号，源码里大量这种）
  /^(?:const|let|var)\s+(\w+)\s*=\s*(?:async\s*)?([A-Za-z_$][\w$]*)\s*=>/,
  // async function name(a, b)
  /^(?:async\s+)?function\s+(\w+)\s*\(([^)]*)\)/,
];
for (const l of lines) {
  const t = l.trim();
  for (const re of sigRes) {
    const m = t.match(re);
    if (m) {
      const params = m[2].split(',').map(s => s.trim()).filter(Boolean);
      if (!sigs[m[1]]) sigs[m[1]] = params;
      break;
    }
  }
}

/* ---------- 2. 切出 switch(cmd) 里的 case 块 ---------- */
let swStart = -1;
for (let i = 0; i < lines.length; i++) {
  if (/switch\s*\(\s*cmd\s*\)/.test(lines[i])) { swStart = i; break; }
}
const rawCases = [];
let cur = null;
for (let i = swStart + 1; i < lines.length; i++) {
  const l = lines[i];
  if (/^\s*case\s+'([^']+)':/.test(l)) {
    cur = { cmd: l.match(/case\s+'([^']+)'/)[1], line: i + 1, body: [] };
    rawCases.push(cur);
    continue;
  }
  if (/^\s*default:/.test(l)) { cur = null; continue; }
  if (cur) cur.body.push(l);
}
// 同名 case（case 'star': case 'watch': 共享体）需要合并：若某 case 块体为空且紧邻下一个 case，则继承下一个
const byCmd = {};
for (let i = 0; i < rawCases.length; i++) {
  const c = rawCases[i];
  if (!byCmd[c.cmd]) byCmd[c.cmd] = c;
}
// 补全空体（case A: case B: {...} 这种）
for (let i = 0; i < rawCases.length; i++) {
  const c = rawCases[i];
  const hasCode = c.body.some(l => l.trim() && !l.trim().startsWith('//'));
  if (!hasCode) {
    let j = i + 1;
    while (j < rawCases.length && !rawCases[j].body.some(l => l.trim() && !l.trim().startsWith('//'))) j++;
    if (j < rawCases.length) byCmd[c.cmd] = rawCases[j];
  }
}

/* ---------- 3. 每个 case 里找第一处 await fn( ... ) ---------- */
function firstCall(body) {
  const text = body.join('\n');
  // 匹配 await 某个标识符(
  const m = text.match(/await\s+(\w+)\s*\(/);
  if (!m) return null;
  const fn = m[1];
  // 从 '(' 开始括号配对，取出参数串
  const open = m.index + m[0].length - 1;
  let depth = 0, end = -1;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')') { depth--; if (depth === 0) { end = i; break; } }
  }
  if (end < 0) return null;
  const argStr = text.slice(open + 1, end);
  // 顶层逗号切分
  const args = [];
  let d = 0, acc = '';
  for (const ch of argStr) {
    if ('([{'.includes(ch)) d++;
    else if (')]}'.includes(ch)) d--;
    if (ch === ',' && d === 0) { args.push(acc.trim()); acc = ''; } else acc += ch;
  }
  if (acc.trim()) args.push(acc.trim());
  return { fn, args };
}

/* ---------- 4. 参数位置归一化 ----------
 * 源码把第 n 个位置参数有 3 种等价写法，必须统一还原成同一个位号：
 *   aN            → 位 N        （const [cmd,a1,a2,a3,a4] = argv.slice(2)）
 *   process.argv[K] → 位 K-2     （argv[2]=cmd，所以 argv[3] 是第 1 位）
 *   常量 / 内部默认值 → 不占位
 */
const ARGV_BASE = 2;
function posOf(expr) {
  const a = expr.match(/\ba([1-9])\b/);
  if (a) return Number(a[1]);
  const g = expr.match(/(?:process\.)?argv\[(\d+)\]/);
  if (g) { const n = Number(g[1]) - ARGV_BASE; return n > 0 ? n : null; }
  return null;
}
/* 顶层逗号切分，用于拆对象字面量的键值对 */
function splitTop(s) {
  const out = []; let d = 0, acc = '';
  for (const ch of s) {
    if ('([{'.includes(ch)) d++;
    else if (')]}'.includes(ch)) d--;
    if (ch === ',' && d === 0) { out.push(acc.trim()); acc = ''; } else acc += ch;
  }
  if (acc.trim()) out.push(acc.trim());
  return out;
}

function describe(cmd) {
  const c = byCmd[cmd];
  if (!c) return { cmd, status: 'no-case' };
  const call = firstCall(c.body);
  const usageText = c.body.join('\n').match(/用法[:：]\s*([^'"`\n]+)/);
  if (!call) {
    // 无 await 调用的命令（如 track-unassign 只打印提示），用法只能取自注释
    const cmt = c.body.map(l => l.trim()).find(l => l.startsWith('//') && l.replace(/^\/\/\s*/, '').startsWith(cmd + ' '));
    const cmtUsage = cmt ? cmt.replace(/^\/\/\s*/, '') : '';
    return {
      cmd, line: c.line, status: 'no-call',
      usage: cmtUsage || (usageText ? usageText[1].trim() : `${cmd}（无实际参数，仅打印提示）`),
      commentUsage: cmtUsage,
      note: (c.body.map(l => l.trim()).find(l => l.startsWith('//')) || '').replace(/^\/\/\s*/, '')
    };
  }
  const params = sigs[call.fn] || [];
  const slots = [];
  const bodySrc = c.body.join('\n');
  call.args.forEach((arg, idx) => {
    const t = arg.trim();
    if (t.startsWith('{')) {
      // 对象字面量：键名比形参名更能说明语义，且值里能还原位置
      const close = t.lastIndexOf('}');
      const inner = splitTop(t.slice(1, close > 0 ? close : t.length));
      for (const kv of inner) {
        const m = kv.match(/^([\w$]+)\s*:\s*(.+)$/s);
        if (!m) continue;
        const pos = posOf(m[2]);
        if (pos) slots.push({ pos, name: m[1], isKey: true });
      }
    } else if (/^(?:process\.)?argv\[2\]$/.test(t)) {
      // argv[2] 是命令名本身，属于内部引用，不占用户参数位
      return;
    } else {
      const isPlain = posOf(t) || /^[A-Za-z_$][\w$]*$/.test(t);
      // 既不是位置参数、也不是变量透传（比如 `!off`、`'字面量'`）→ 属内部计算值，不占用户参数位
      if (!isPlain) return;
      // 纯变量若在本 case 内被赋值为字面量对象（const patch = {}），它是内部构造，不是用户参数
      if (!posOf(t)) {
        if (new RegExp(`(?:const|let)\\s+${t}\\s*=\\s*\\{`).test(bodySrc)) return;
        // `let mode, sel;` 之后 mode = 'all' / sel = {..}，同样属内部构造
        if (new RegExp(`\\b${t}\\s*=\\s*[{'"]`).test(bodySrc)) return;
      }
      const p = params[idx] || t;
      // 形参若带默认值（`patch = {}` / `kind = 'star'`），只取名字；默认值是对象/数组说明它是解构参数，不占位置
      const dm = p.match(/^([\w$]+)\s*=\s*(.*)$/s);
      if (dm && /^[\[{]/.test(dm[2].trim())) return;
      const pos = posOf(t) || (idx + 1);
      slots.push({ pos, name: dm ? dm[1] : p, isKey: false });
    }
  });
  slots.sort((x, y) => x.pos - y.pos);
  const seen = new Set(); const final = [];
  for (const s of slots) { if (!seen.has(s.pos)) { seen.add(s.pos); final.push(s); } }
  const positional = final;
  // 补：出现在 body 里、但不在调用实参中的位置参数（多为可选，如 `a1 ? 过滤 : 全部`）
  const bodyText = bodySrc;
  for (let n = 1; n <= 4; n++) {
    if (new RegExp(`\\ba${n}\\b`).test(bodyText) && !final.some(s => s.pos === n)) {
      final.push({ pos: n, name: `arg${n}`, optional: true });
    }
  }
  final.sort((a, b) => a.pos - b.pos);
  const fmtSlots = arr => arr.map(x => (x.optional ? `[${x.name}]` : `<${x.name}>`)).join(' ');
  // 第二来源：源码注释里作者自己写的用法，作为交叉校验
  const cmt = c.body
    .map(l => l.trim())
    .find(l => l.startsWith('//') && l.replace(/^\/\/\s*/, '').startsWith(cmd + ' '));
  const cmtUsage = cmt ? cmt.replace(/^\/\/\s*/, '').split(/\s+[—#]/)[0].trim() : '';
  // 注释版更完整时（含可选参数），以注释为准
  const cmtSlots = cmtUsage.match(/<[^>]+>|\[[^\]]+\]/g) || [];
  const useCmt = cmtSlots.length > 0 && cmtSlots.length >= positional.length;
  const usageText2 = usageText;
  return {
    cmd,
    line: c.line,
    fn: call.fn,
    params,
    args: call.args,
    usage: useCmt
      ? cmtUsage
      : (positional.length
        ? `${cmd} ` + fmtSlots(positional)
        : `${cmd}（无位置参数）`),
    commentUsage: cmtUsage,
    derivedUsage: positional.length ? `${cmd} ` + fmtSlots(positional) : '',
    named: positional,
    status: params.length ? 'derived' : 'derived-untyped',
    note: usageText ? usageText[1].trim().replace(/\$\{process\.argv\[2\]\}/g, cmd) : '',
    // 数据结构：参数签名对了不代表能用，文件型参数的内容格式必须一并给出
    dataShape: (() => {
      const bt = c.body.join('\n');
      const jn = bt.match(/\/\/\s*([\w./-]+\.json[^\n]*)/);
      const isIds = /readIds\s*\(/.test(bt);
      const isJson = /JSON\.parse\(\s*fs\.readFileSync/.test(bt);
      const isCsv = /writeFileSync[^\n]*csv|writeFileSync[^\n]*'\\uFEFF'/.test(bt);
      const parts = [];
      if (jn) parts.push(jn[1].trim());
      if (isIds) parts.push('参数是 JSON 文件路径，内容 {"ids":["<uuid>",...]}');
      else if (isJson && !jn) parts.push('参数是 JSON 文件路径');
      if (isCsv) parts.push('参数是输出 CSV 的本地路径');
      return parts.join('；');
    })()
  };
}

const allNames = Object.keys(byCmd);
const rows = allNames.map(describe);

/* ---------- 4.5 显式覆写表 ----------
 * 仅收录"机械推导拿不到真相"的少数命令，每条都必须有源码依据；
 * 这里不是猜测的场所，宁可留空让手册显示实参表达式。
 */
const OVERRIDES = {
  'quiz-draft': {
    usage: 'quiz-draft <courseId> <nodeId>',
    note: '读测验草稿：返回 moduleVersionId / exists / digest / 题数（只读）'
  },
  'structure': {
    usage: 'structure <courseId> <manifest.json>',
    note: '按 manifest.json 重排课程结构。manifest 必须列出**每一个 active 节点各一次**（缺一个报 400 "must include every active course node exactly once"），元素形如 {courseNodeId,nodeType,parentNodeId,title,moduleType,sortKey}，lockVersion 用 tree 打印的当前值'
  },
  'publish-course': {
    usage: 'publish-course <manifest.json>',
    note: '参数是 manifest **文件路径**（不是 courseId）；manifest 形如 {courseId,organizationId,nodes:[{courseNodeId,moduleType,moduleId,moduleVersionId,title}]}，内部按节点类型分别调 quiz/deck 发布'
  },
  'publish-deck': {
    usage: 'publish-deck <ids.json>',
    note: '参数是文件路径，文件内容必须是 {"ids":{organizationId,courseId,courseWorkspaceType,courseNodeId,moduleId,moduleVersionId}}（外层必须有 ids 键）。ids 可用 tree <courseId> --ids 生成'
  },
  'deck-doc': {
    usage: 'deck-doc <ids.json>',
    note: '同上：{"ids":{六字段}} 文件路径；deck 草稿无内容时 document 为空会报 nativeSlides 未定义'
  },
  'pages': {
    usage: 'pages <ids.json>',
    note: '同上：{"ids":{六字段}} 文件路径；自检每页元素/讲稿/音频/动画'
  },
  'narration': {
    usage: 'narration <ids.json> [页码...]',
    note: '同上：{"ids":{六字段}} 文件路径；不给页码=全量串行重新生成讲稿'
  },
  'preview': {
    usage: 'preview <ids.json>',
    note: '同上：{"ids":{六字段}} 文件路径；建平台侧预览会话'
  },
  'preview-node': {
    usage: 'preview-node <courseId> <courseNodeId>',
    note: '仅 reach-deck 模块有预览路径；对 quiz 节点 GET /teacher/courses/<c>/preview/<n> 返回 404'
  },
  'create-course': {
    usage: 'create-course <name> <stage> <gradeLevel> <subjectCode> <tagline>',
    note: '分类必须用平台枚举，否则 400 classification_invalid：stage=小学|小学（五四制）|初中|初中（五四制）|高中；gradeLevel=高一|高二|高三；subjectCode=语文|数学|英语|物理|化学|生物|道法|历史|地理|其他（必须是中文，不能写 physics 这类英文码）'
  },
  'track-save': {
    usage: 'track-save <trackId> <body.json>',
    note: 'body.json 给**要改的字段**即可（如 {"deadlineOverrides":[]}）。平台要求 policy 非空且 learningSettingsIntent 只能是 keep|independent|follow；keep+policy 会被判「保持设置却改了有效值」400，故默认按 independent 写入平台现值'
  },
  'track-policy': {
    usage: 'track-policy <trackId> [--changes=on|off] [--main-seq=on|off] [--self-seq=on|off] [--page-seq=on|off] [--dry]',
    note: '这是**写**命令（PUT assignment-policy）。未传字段沿用平台现值不会清空；只想看现值加 --dry'
  },
  'track-stage-add': {
    usage: 'track-stage-add <templateId> <阶段序号|阶段名> <courseId> <courseNodeId> [--title=] [--type=] [--minutes=] [--day=] [--dry] [--force-topology]',
    note: '走 update-preview → update-confirm（直接 PUT 模板会被平台 422 拒）；--dry 只看影响面'
  },
  'track-archive': {
    usage: 'track-archive <trackId> --yes',
    note: '平台路由拒绝 DELETE 已分配轨道，实测 405 portal_teacher_assigned_track_route_rejected，只能进平台手动取消'
  },
  'class-rm-student': {
    usage: 'class-rm-student <班级> <studentId>',
    note: '平台拒绝教师侧删除学生路径，实测 405 portal_teacher_self_project_route_rejected'
  },
  'class-import': {
    usage: 'class-import <班级> <file.csv> [--dry] [--force]',
    note: 'CSV 表头 username,display_name,email,student_no,grade_level；student_no 必须是纯数字（S121 会 400），--dry 只预览不写'
  },
};
for (const r of rows) {
  const o = OVERRIDES[r.cmd];
  if (o) { r.usage = o.usage; if (o.note) r.note = o.note; r.overridden = true; }
}

/* ---------- 5. 输出 ---------- */
fs.writeFileSync(path.join(outDir, 'commands-derived.json'), JSON.stringify(rows, null, 1), 'utf8');

const ok = rows.filter(r => r.status === 'derived').length;
const untyped = rows.filter(r => r.status === 'derived-untyped').length;
const noCall = rows.filter(r => r.status === 'no-call').length;
const noCase = rows.filter(r => r.status === 'no-case').length;

console.log(`命令总数: ${allNames.length}`);
console.log(`参数已推导(有签名): ${ok}`);
console.log(`有调用但函数无签名: ${untyped}`);
console.log(`块内无 await 调用: ${noCall}`);
console.log(`未找到 case: ${noCase}`);
console.log(`\n前 25 条:`);
for (const r of rows.slice(0, 25)) {
  console.log(`  ${r.cmd.padEnd(16)} ${(r.usage || '(无法推导)').padEnd(58)} ${r.fn || ''}`);
}

/* ---------- 6. 旗标提取（源码里共 8 种写法，逐一覆盖） ---------- */
function flagsOf(cmd) {
  const c = byCmd[cmd];
  if (!c) return [];
  const t = c.body.join('\n');
  const out = [];
  const add = s => { if (s && !out.includes(s)) out.push(s); };
  // 1) X.includes('--x') / has('--x')
  for (const m of t.matchAll(/(?:\.includes|has)\s*\(\s*'(--[\w-]+)'\s*\)/g)) add(m[1]);
  // 2) opt('x') / arg('x') → --x=（arg 的实参本身可能已带 --）
  for (const m of t.matchAll(/(?:opt|arg)\s*\(\s*'([\w-]+)'\s*\)/g)) {
    const k = m[1];
    add(k.startsWith('--') ? k + '=' : '--' + k + '=');
  }
  // 3) startsWith('--x=')
  for (const m of t.matchAll(/startsWith\s*\(\s*'(--[\w-]+)=?'\s*\)/g)) add(m[1].includes('=') ? m[1] : m[1] + '=');
  // 4) /^--x=/ .test 或 .find
  for (const m of t.matchAll(/\/(\^)?--([\w-]+)=/g)) add('--' + m[2] + '=');
  // 5) 多键正则 /^--(a|b|c)=/  → 展开每个键
  for (const m of t.matchAll(/--\(([\w|-]+)\)=/g)) {
    for (const k of m[1].split('|')) add('--' + k + '=');
  }
  // 6) arg === '--x' 布尔
  for (const m of t.matchAll(/===\s*'(--[\w-]+)'/g)) add(m[1]);
  return out;
}

const md = [];
md.push('# reach 平台 CLI 命令手册（121 条）');
md.push('');
md.push('> 本手册由 `tools/gen-commands.js` 从 `pipeline/platform-client.js` 源码推导生成，');
md.push('> 参数名取自被调用函数的**真实形参**，不是猜的。');
md.push('> 调用方式：MCP 工具 `reach_cli`，`cmd` 传命令名，`args` 传参数数组。');
md.push('');
md.push('---');
md.push('');

let lastFn = '';
for (const r of rows) {
  const flags = flagsOf(r.cmd);
  const hasPos = r.usage && !r.usage.includes('无位置参数');
  const sig = hasPos ? r.usage : `\`${r.cmd}\`（无位置参数）`;
  let line = `- **\`${r.cmd}\`** — ${sig}`;
  if (flags.includes('--yes')) line += ' **⚠️ 破坏性，必须带 `--yes`**';
  if (flags.length) {
    line += `  \n  旗标：${flags.map(f => '`' + f + '`').join(' ')}`;
  }
  if (r.note) line += `  \n  说明：${r.note}`;
  if (r.dataShape) line += `  \n  数据结构：${r.dataShape}`;
  md.push(line);
}
md.push('');
md.push('---');
md.push('');

/* ---------- 7. 题目 specs 契约（从 quizMakeQuestion 的形参默认值机械提取） ---------- */
const mkq = src.match(/function quizMakeQuestion\(\{([^}]*)\}/);
if (mkq) {
  md.push('## 题目规格 `specs.json` 契约');
  md.push('');
  md.push('> 由 `quizMakeQuestion` 的形参默认值提取。字段名写错会被服务端拒绝（`unexpected-options` 一类报错）。');
  md.push('');
  const fields = mkq[1].split(',').map(s => s.trim()).filter(Boolean);
  for (const f of fields) {
    const m = f.match(/^([\w$]+)(?:\s*=\s*(.*))?$/s);
    if (!m) continue;
    const name = m[1];
    const def = m[2] ? m[2].trim() : '无默认值（源码内有兜底，可缺省）';
    let hint = '';
    if (name === 'type') hint = '取值如 `single_choice` / `multiple_choice`；注意**不是** `single`';
    else if (name === 'answer') hint = '**必须是数组**，如 `["B"]`；填空题为答案文本数组';
    else if (name === 'options') hint = '选项**文本数组**，如 `["1","2","3","4"]`，自动配 A/B/C/D';
    else if (name === 'stem') hint = '题干纯文本（Markdown 可用）';
    else if (name === 'analysis') hint = '解析纯文本';
    md.push(`- \`${name}\` — 默认 \`${def}\`${hint ? '；' + hint : ''}`);
  }
  md.push('');
  md.push('正确示例：');
  md.push('');
  md.push('```json');
  md.push('[{"type":"single_choice","stem":"1+1=?","options":["1","2","3","4"],"answer":["B"],"points":5}]');
  md.push('```');
  md.push('');
  md.push('---');
  md.push('');
}
md.push('> 标注为「无位置参数」的，参数全部走旗标；');
md.push('> 需要文件的命令，先用绝对路径落盘再传路径。');

const mdText = md.join('\n');
fs.writeFileSync(path.join(outDir, 'commands-derived.md'), mdText, 'utf8');
console.log(`\n已生成 ${path.join(outDir, 'commands-derived.md')}  ${mdText.length} 字符`);
