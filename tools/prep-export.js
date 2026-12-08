// 把一次「一键备课」run 的产物导出成可读教案（Markdown）
// 用法：node prep-export.js <runJson> [输出md]
const fs = require('fs');
const path = require('path');

const src = process.argv[2];
const out = process.argv[3] || src.replace(/\.json$/, '.md');
const j = JSON.parse(fs.readFileSync(src, 'utf8'));
const pv = j.preview || j.data?.preview || j;

// 从 ProseMirror 风格 doc 里取纯文字
function text(node) {
  if (!node) return '';
  if (Array.isArray(node)) return node.map(text).join('');
  if (typeof node === 'string') return node;
  if (typeof node !== 'object') return '';
  if (typeof node.text === 'string') return node.text;
  return text(node.content);
}

function slideText(slide) {
  const lines = [];
  for (const el of slide?.elements || []) {
    if (el.type === 'textFrame' || el.text) {
      const t = text(el.text?.doc ?? el.text).trim();
      if (t) lines.push(t);
    }
  }
  return lines;
}

const L = [];
const lesson = (pv.lessons || [])[0] || {};
L.push('# ' + (lesson.title || '备课结果'));
L.push('');
L.push('- 课程需求：' + (j.input?.teacherRequirements || ''));
L.push('- 学习目标：' + (lesson.objective || j.input?.learningObjectives || ''));
L.push('- 模块数：' + (lesson.modules || []).length);
L.push('');

let pageTotal = 0, quizTotal = 0;
for (const m of lesson.modules || []) {
  L.push('---');
  L.push('');
  L.push(`## ${m.slotId} · ${m.title}`);
  L.push('');
  L.push('`' + m.moduleType + '`');
  L.push('');

  if (m.moduleType === 'reach-deck' || (m.content?.pages || []).length) {
    const byPage = new Map((m.content.nativeSlides || []).map(s => [s.pageId, s.slide]));
    for (const p of m.content.pages || []) {
      pageTotal++;
      L.push(`### 第 ${p.order} 页 · ${p.title || '(无标题)'}`);
      const sl = byPage.get(p.pageId);
      const lines = sl ? slideText(sl) : [];
      if (!lines.length) L.push('> （这一页没有文字，可能是纯图形）');
      else lines.forEach(t => L.push('- ' + t.replace(/\n+/g, ' / ')));
      L.push('');
    }
  } else if (m.moduleType === 'quiz') {
    const qs = m.content?.questions || [];
    L.push(`共 ${qs.length} 题`);
    L.push('');
    qs.forEach((q, i) => {
      quizTotal++;
      L.push(`**${i + 1}. [${q.question_type}] ${text(q.question).trim() || '(题干为空)'}**`);
      (q.options || []).forEach(o => L.push(`   ${o.value}. ${text(o.label).trim()}`));
      if (Array.isArray(q.answer) && q.answer.length) L.push(`   > 答案：${q.answer.join(',')}`);
      const an = text(q.analysis).trim();
      if (an) L.push(`   > 解析：${an}`);
      L.push('');
    });
  } else {
    const qs = m.content?.questions || [];
    L.push(`共 ${qs.length} 项`);
    qs.forEach((q, i) => {
      const t = text(q.question || q.prompt || q.content || q).trim();
      L.push(`**${i + 1}.** ${t.slice(0, 300)}`);
    });
    if (m.content?.spaced_review) {
      L.push('');
      L.push('```json');
      L.push(JSON.stringify(m.content.spaced_review).slice(0, 800));
      L.push('```');
    }
    L.push('');
  }
}

L.push('---');
L.push('');
L.push(`统计：${pageTotal} 页课件、${quizTotal} 道题。`);

fs.writeFileSync(out, L.join('\n'), 'utf8');
console.log('已导出 ' + out + '（' + fs.statSync(out).size + ' 字节，' + pageTotal + ' 页 / ' + quizTotal + ' 题）');