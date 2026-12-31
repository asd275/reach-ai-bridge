#!/usr/bin/env node
/**
 * PDF 试卷 -> 平台测验模块（第一阶段样机）
 *
 * 实测约束（都撞过，别改顺序）：
 *   a. 内联 image 的 attrs.objectKey 必须是 canonical（uploads/...），tmp/ 直接 404
 *   b. 图片只有作为 kind:'image' 附件存进 draft，后端才在保存这一笔把 tmp 转存成 canonical
 *   c. 同题附件上限 10 张（"question attachments must contain at most 10 distinct files"）
 *   d. 一次 PUT 塞上百张附件，服务端转存要跑很久：桥会超时，且转存期间读草稿会一直被阻塞。
 *      所以必须**逐题推进**：每题分轮挂 ≤10 张 → 保存 → 回读 canonical → 换成内联节点 → 收尾。
 *
 * 用法:
 *   node pipeline/pdf-quiz-import.js <courseId> <parentNodeId> <specDir> [--title X] [--node N] [--dry] [--from N]
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const pc = require('./platform-client');

const CID = process.argv[2];
const PARENT = process.argv[3];
const SPEC_DIR = process.argv[4];
const argv = process.argv.slice(5);
const opt = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const DRY = argv.includes('--dry');
const FROM = Number(opt('--from', 0));
const SUBJECT = opt('--subject', '物理');   // 化学卷要传 --subject 化学，否则设置里的学科代号会被写成物理
const MAX_ATT = 10;

const spec = JSON.parse(fs.readFileSync(path.join(SPEC_DIR, 'spec.json'), 'utf8'));
const STATE_FILE = path.join(SPEC_DIR, 'import-state.json');
const state = fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) : { nodeId: null, done: {} };
const persist = () => fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 1), 'utf8');

const SMART_JOIN = (a, b) =>
  !a ? b : (/[A-Za-z0-9)%]$/.test(a) && /^[A-Za-z0-9(]/.test(b) ? a + ' ' + b : a + b);

/** spec blocks -> doc；第 k 张图 canon 有值就写内联 image，否则写占位文本 */
function render(blocks, st) {
  const paras = [];
  let cur = null;
  const flush = () => { if (cur && cur.content.length) paras.push(cur); cur = null; };
  for (const b of blocks) {
    if (b.t === 'text') {
      const v = String(b.v == null ? '' : b.v);
      if (!v) continue;
      if (!cur) cur = { type: 'paragraph', content: [] };
      const last = cur.content[cur.content.length - 1];
      if (last && last.type === 'text') last.text = SMART_JOIN(last.text, v);
      else cur.content.push({ type: 'text', text: v });
    } else if (b.t === 'math') {
      if (!cur) cur = { type: 'paragraph', content: [] };
      cur.content.push({ type: 'inlineMath', attrs: { latex: String(b.latex || '') } });
    } else if (b.t === 'break') {
      flush();
    } else if (b.t === 'table') {
      flush();
      paras.push(renderTable(b.rows, st));
    } else if (b.t === 'img') {
      const k = st.cursor++;
      if (!cur) cur = { type: 'paragraph', content: [] };
      const key = st.canon[k];
      if (key) cur.content.push({ type: 'image', attrs: { objectKey: key, width: b.w || 120, alt: '' } });
      else cur.content.push({ type: 'text', text: `[IMG:${k}]` });
    }
  }
  flush();
  if (!paras.length) paras.push({ type: 'paragraph', content: [] });
  return { type: 'doc', content: paras };
}

/** 表格块 -> ProseMirror table（首行用 tableHeader，含公式/图片按单元格各自渲染） */
function renderTable(rows, st) {
  return {
    type: 'table',
    content: rows.map((cells, ri) => ({
      type: 'tableRow',
      content: cells.map(cellBlocks => ({
        type: ri === 0 ? 'tableHeader' : 'tableCell',
        content: render(cellBlocks, st).content
      }))
    }))
  };
}

function renderQuestion(sq, idx, st, { withOptions = true } = {}) {
  st.cursor = 0;
  const stem = render(sq.stem, st);
  const options = withOptions ? (sq.options || []).map(o => ({ value: o.label, label: render(o.blocks, st) })) : [];
  const analysis = render(sq.analysis || [], st);
  const isChoice = sq.type === 'single_choice' || sq.type === 'multiple_choice';
  return {
    id: st.qid, question_type: isChoice ? sq.type : 'short_answer', question_index: idx + 1,
    points: sq.points, question: stem, ...(isChoice ? { options } : {}),
    unscored: false, has_answer: (sq.answer || []).length > 0,
    answer: isChoice ? (sq.answer || []) : [], analysis,
    analysis_attachments: [], question_attachments: [],
    answer_area_enabled: !isChoice,
    cognitive_schema: { type: 'doc', content: [{ type: 'paragraph' }] },
    sub_problems: []
  };
}

async function saveQuestions(base, questions) {
  // 全量替换是幂等的，写通道瞬时无响应可以直接重试；409/422 这类确定性错误不重试（在 writeRetry 里区分）
  return pc.writeRetry('保存草稿', () => pc.quizSaveContent(CID, state.nodeId, { ...base, questions }, null));
}

(async () => {
  const title = opt('--title', spec.title || 'PDF 导入');
  if (!state.nodeId) {
    if (opt('--node', null)) state.nodeId = opt('--node', null);
    else {
      const r = await pc.createModuleNode(CID, 'quiz', PARENT, title);
      state.nodeId = (r.data && (r.data.courseNodeId || r.data.nodeId)) || r.courseNodeId;
      if (!state.nodeId) throw new Error('建模块没拿到 nodeId: ' + JSON.stringify(r).slice(0, 200));
      persist();
    }
  }
  console.log(`模块 ${state.nodeId} | 共 ${spec.questions.length} 题`);
  if (DRY) { console.log('dry run'); return; }

  const o = await pc.quizOpenContent(CID, state.nodeId, { subjectCode: SUBJECT });
  const base0 = { ...o.content };
  delete base0.questions;
  const finalizeAll = () => Object.entries(state.done)
    .sort((a, b) => Number(a[0]) - Number(b[0]))
    .map(([, q]) => q);

  for (let i = FROM; i < spec.questions.length; i++) {
    const sq = spec.questions[i];
    const no = sq.no;
    const qT0 = Date.now();   // 逐题计时（缺这块时“一卷到底多久”只能靠猜）
    if (state.done[no]) { console.log(`题 ${no} 已完成，跳过`); continue; }
    const st = { qid: `q1-${crypto.randomBytes(4).toString('hex')}`, canon: [], cursor: 0 };
    const meta = [];   // 图片元信息（render 过程中自动收集）
    const collect = () => {
      const imgs = [];
      const walk = bs => (bs || []).forEach(b => { if (b.t === 'img') imgs.push(b); });
      walk(sq.stem); (sq.options || []).forEach(x => walk(x.blocks)); walk(sq.analysis);
      return imgs;
    };
    const imgs = collect();
    st.canon = new Array(imgs.length).fill(null);
    const nStem = sq.stem.filter(b => b.t === 'img').length + (sq.options || []).reduce((a, x) => a + x.blocks.filter(b => b.t === 'img').length, 0);

    // 上传
    const up = [];
    for (let k = 0; k < imgs.length; k++) {
      const surface = k < nStem ? 'question' : 'analysis';
      // 上传带幂等键，重试不会重复落资产
      const r = await pc.writeRetry(`上传图 ${k + 1}`, () => pc.mediaUpload(CID, state.nodeId,
        path.join(SPEC_DIR, imgs[k].file), { questionId: st.qid, surface, kind: 'image' }));
      up.push({ k, surface, ...r });
    }
    console.log(`题 ${no}: 上传 ${up.length} 张（题干 ${nStem} / 解析 ${up.length - nStem}）`);

    // 分轮转存
    for (let round = 1; ; round++) {
      const pendQ = up.filter(u => !st.canon[u.k] && u.surface === 'question').slice(0, MAX_ATT);
      const pendA = up.filter(u => !st.canon[u.k] && u.surface === 'analysis').slice(0, MAX_ATT);
      const pend = [...pendQ, ...pendA];
      if (!pend.length) break;
      const atts = pend.map(u => ({ assetId: u.assetId, contentType: u.contentType, kind: 'image',
        name: u.name, objectKey: u.objectKey, sizeBytes: u.sizeBytes, order: u.k, surface: u.surface }));
      const cur = renderQuestion(sq, i, st);
      cur.question_attachments = atts.filter(a => a.surface === 'question');
      cur.analysis_attachments = atts.filter(a => a.surface === 'analysis');
      await saveQuestions(base0, [...finalizeAll(), cur]);
      const d = await pc.quizDraft(CID, state.nodeId);
      const q = (d.content.questions || []).find(x => x.id === st.qid);
      if (!q) throw new Error(`题 ${no} 回读不到`);
      const got = [...(q.question_attachments || []), ...(q.analysis_attachments || [])].filter(a => a.kind === 'image');
      let hit = 0;
      for (const a of got) {
        const u = up.find(x => x.assetId === a.assetId);
        if (!u) continue;
        if (!/^uploads\//.test(a.objectKey)) throw new Error(`题 ${no} 图 ${u.k} 未转存: ${a.objectKey}`);
        st.canon[u.k] = a.objectKey; hit++;
      }
      if (!hit) throw new Error(`题 ${no} 第 ${round} 轮一张都没拿到 canonical`);
      console.log(`  轮 ${round}: 转存 ${hit} 张`);
    }

    // 收尾：内联 + 清空附件
    const fin = renderQuestion(sq, i, st);
    await saveQuestions(base0, [...finalizeAll(), fin]);
    state.done[no] = fin;
    state.timing = state.timing || {};
    state.timing[no] = Date.now() - qT0;
    persist();
    console.log(`题 ${no} 完成（内联 ${st.canon.filter(Boolean).length}/${imgs.length}）`);
  }

  // 收尾：把所有已完成的题一次性写回（断点续跑时也靠这一笔补齐）
  if (Object.keys(state.done).length) {
    await saveQuestions(base0, finalizeAll());
    console.log(`汇总保存：${Object.keys(state.done).length} 题`);
  }

  // 闸门（大卷保存后立即读会被后端转存阻塞，这里同样按写通道口径重试）
  const d = await pc.writeRetry('回读草稿', () => pc.quizDraft(CID, state.nodeId), { tries: 4, base: 5000 });
  const report = (d.content.questions || []).map((q, i) => {
    let imgs = 0, left = 0;
    const walk = n => { if (!n || typeof n !== 'object') return; if (n.type === 'image') imgs++;
      if (n.type === 'text' && /^\[IMG:\d+\]$/.test(n.text)) left++; (n.content || []).forEach(walk); };
    walk(q.question); (q.options || []).forEach(x => walk(x.label)); walk(q.analysis);
    return { 序号: i + 1, 类型: q.question_type, 选项: (q.options || []).length, 图: imgs, 残留占位: left,
      答案: (q.answer || []).join('') || '(无)', 附件: (q.question_attachments || []).length + (q.analysis_attachments || []).length };
  });
  console.log('\n=== 闸门 ===');
  console.table(report);
  const bad = report.filter(r => r.残留占位 > 0 || r.附件 > 0);
  if (report.length !== spec.questions.length) {
    console.log(`❌ 题数对不上：草稿 ${report.length}，spec ${spec.questions.length}`);
    process.exitCode = 1;
  } else if (bad.length) { console.log('❌', JSON.stringify(bad)); process.exitCode = 1; }
  else console.log(`✅ ${report.length} 题无残留占位、无滞留附件，digest=${d.contentDigest}`);
})();

