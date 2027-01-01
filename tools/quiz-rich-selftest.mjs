#!/usr/bin/env node
/**
 * 测验富文本转换器自检（离线，不连平台、不写任何草稿）
 *
 * 跑法：node tools\quiz-rich-selftest.mjs
 *
 * 为什么要有这个文件：
 * 卷面要求「所有公式/字母/符号/数字走 inlineMath」「卷内表格必须是真表格」。
 * 这两件事一旦退化成裸文本或拍平段落，平台不会报错、保存照样成功，
 * 只有学生打开卷子才看得出来。所以把判定固化成可重跑的断言，改完转换器先跑它。
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { quizInline, quizRichBlocks, quizDoc, quizMakeQuestion, quizContentStats } =
  require('../pipeline/platform-client.js');

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${extra ? '  → ' + extra : ''}`); }
};
const walk = (n, fn) => {
  if (!n || typeof n !== 'object') return;
  if (Array.isArray(n)) return n.forEach(x => walk(x, fn));
  fn(n);
  for (const k of Object.keys(n)) if (k !== 'type') walk(n[k], fn);
};
const count = (obj, type) => { let c = 0; walk(obj, n => { if (n.type === type) c++; }); return c; };
const plain = d => {
  const w = n => !n ? '' : n.type === 'text' ? String(n.text || '')
    : n.type === 'inlineMath' ? '$' + (n.attrs?.latex || '') + '$'
    : (n.content || []).map(w).join('');
  return w(d);
};

console.log('1) 行内公式切分 $...$ → inlineMath');
{
  const nodes = quizInline(String.raw`浓度$0.1\ \mathrm{mol\cdot L^{-1}}$的$NaOH$溶液滴在$pH$试纸上`);
  ok('切成 7 段（3 个公式把文本分成 4 块）', nodes.length === 7, JSON.stringify(nodes.map(n => n.type)));
  ok('公式节点数是 3', nodes.filter(n => n.type === 'inlineMath').length === 3);
  ok('latex 原样保留', nodes[1].attrs.latex === String.raw`0.1\ \mathrm{mol\cdot L^{-1}}`, nodes[1].attrs.latex);
  ok('中文文字未被吞', plain({ content: nodes }).startsWith('浓度'));
}

console.log('2) Markdown 管道表 → 平台真表格');
{
  const stem = String.raw`下列实验能达到预期目的的是
| 编号 | 实验内容 | 实验目的 |
| --- | --- | --- |
| A | 用玻璃棒蘸取$0.1\ \mathrm{mol\cdot L^{-1}}$溶液滴在$pH$试纸上，试纸呈微红色 | 证明$NH_4^+$发生水解 |
| B | 向含有酚酞的$Na_2CO_3$溶液中加入少量$BaCl_2$固体 | 证明存在水解平衡 |`;
  const blocks = quizRichBlocks(stem);
  ok('产出 2 个块（引导语 + 表格）', blocks.length === 2, JSON.stringify(blocks.map(b => b.type)));
  ok('第一块是段落', blocks[0].type === 'paragraph');
  ok('第二块是 table', blocks[1]?.type === 'table');
  const t = blocks[1];
  ok('表格 3 行（表头 + 2 数据行）', t.content.length === 3, String(t.content.length));
  ok('表头是 3 个 tableHeader', t.content[0].content.every(c => c.type === 'tableHeader'));
  ok('数据行是 3 个 tableCell', t.content[1].content.every(c => c.type === 'tableCell'));
  ok('单元格里能嵌公式', count(t.content[1], 'inlineMath') >= 3, String(count(t.content[1], 'inlineMath')));
  ok('单元格结构合法（cell > paragraph > …）',
    t.content[1].content.every(c => c.content[0].type === 'paragraph'));
  ok('整表 0 个 text 裸拍平（每格都有 paragraph 包裹）',
    t.content.every(r => r.content.every(c => c.content[0].type === 'paragraph')));
}

console.log('3) 表格夹在正文中间');
{
  const blocks = quizRichBlocks(String.raw`相关数据如下表：
| 化学键 | $S=S$ | $H-H$ |
| --- | --- | --- |
| 键能 | $a$ | $436$ |
反应能自发进行的条件是____`);
  ok('产出 3 块（前文 + 表格 + 后文）', blocks.length === 3, JSON.stringify(blocks.map(b => b.type)));
  ok('中间是 table', blocks[1].type === 'table');
  ok('后面的小问还在', plain(blocks[2]).includes('反应能自发进行'));
}

console.log('4) 不误伤：普通正文 / 绝对值 / 空串');
{
  const a = quizRichBlocks(String.raw`当$|x|<1$时方程无解`);
  ok('绝对值不是表格', count(a, 'table') === 0);
  ok('但里面的公式被切出来了', count(a, 'inlineMath') === 1);
  const b = quizRichBlocks('甲、乙、丙三支试管分别加入 2 mL 溶液');
  ok('纯文本：1 段 1 个 text（行为与旧版一致）',
    b.length === 1 && b[0].content.length === 1 && b[0].content[0].type === 'text');
  const c = quizRichBlocks('');
  ok('空串：单段落含空 text（保持旧行为，平台对空 paragraph 的选项会整块不渲染）',
    c.length === 1 && c[0].content?.[0]?.text === '');
  const d = quizRichBlocks('a | b | c');
  ok('单行管道但不带分隔行 → 不当表格', count(d, 'table') === 0);
}

console.log('5) 端到端 quizMakeQuestion');
{
  const q = quizMakeQuestion({
    type: 'single_choice',
    stem: String.raw`下列实验能达到预期目的的是
| 编号 | 实验内容 | 实验目的 |
| --- | --- | --- |
| $A$ | 用玻璃棒蘸取$0.1\ \mathrm{mol\cdot L^{-1}}\ NH_4Fe(SO_4)_2$溶液 | 证明$NH_4^+$发生水解 |
| $B$ | 测定$0.1\ \mathrm{mol\cdot L^{-1}}\ NaClO$溶液的$pH$ | 比较$HClO$和$HF$酸性 |`,
    options: ['用玻璃棒蘸取溶液', '测定两种溶液 pH', '加 BaCl2 固体', '滴加 AgNO3'],
    answer: ['A'],
    points: 3,
    analysis: String.raw`【详解】$A$正确，$NH_4^+$水解呈酸性。`
  });
  ok('题干带 1 张真表格', count(q.question, 'table') === 1, String(count(q.question, 'table')));
  ok('题干表格是 3 行', q.question.content.find(b => b.type === 'table').content.length === 3);
  ok('4 个选项都在且有可见文字', (q.options || []).length === 4 && q.options.every(o => plain(o.label).trim()));
  ok('解析里的公式也切成 inlineMath', count(q.analysis, 'inlineMath') >= 2, String(count(q.analysis, 'inlineMath')));
  const stats = quizContentStats({ questions: [q] });
  ok('回执能报出表格/公式数', stats.表格 === 1 && stats.公式 >= 6, JSON.stringify(stats));
}

console.log('6) 化学期末卷1 的第13题原样复刻');
{
  const stem = String.raw`下列实验能达到预期目的的是
| 编号 | 实验内容 | 实验目的 |
| --- | --- | --- |
| $A$ | 用玻璃棒蘸取$0.1\ \mathrm{mol\cdot L^{-1}}\ NH_4Fe(SO_4)_2$溶液滴在$pH$试纸上，试纸呈微红色 | 证明$NH_4^+$发生水解 |
| $B$ | 室温下，用$pH$试纸分别测定浓度为$0.1\ \mathrm{mol\cdot L^{-1}}\ NaClO$溶液和$0.1\ \mathrm{mol\cdot L^{-1}}\ NaF$溶液的$pH$ | 比较$HClO$和$HF$溶液的酸性 |
| $C$ | 向含有酚酞的$Na_2CO_3$溶液中加入少量$BaCl_2$固体，溶液红色变浅 | 证明$Na_2CO_3$溶液中存在水解平衡 |
| $D$ | 取$2\ \mathrm{mL}$ $0.1\ \mathrm{mol\cdot L^{-1}}\ AgNO_3$溶液，先后滴加$3$滴$0.1\ \mathrm{mol\cdot L^{-1}}\ NaCl$溶液和$5$滴$0.1\ \mathrm{mol\cdot L^{-1}}\ KI$溶液，观察沉淀情况 | 比较$K_{sp}(AgCl)$、$K_{sp}(AgI)$的大小 |`;
  const blocks = quizRichBlocks(stem);
  const t = blocks.find(b => b.type === 'table');
  ok('表头 = 编号/实验内容/实验目的', t.content[0].content.map(c => plain(c)).join('|') === '编号|实验内容|实验目的');
  ok('4 个数据行（A~D）', t.content.length === 5, String(t.content.length));
  ok('D 行首格是 A? 不是 → 应为 $D$', plain(t.content[4].content[0]) === '$D$', plain(t.content[4].content[0]));
  ok('公式总数 ≥ 20', count(t, 'inlineMath') >= 20, String(count(t, 'inlineMath')));
  ok('没有任何一格是裸拍平的 text 串', t.content.every(r => r.content.length === 3));
}

console.log(`\n${fail === 0 ? '全部通过' : '有失败'}：${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
