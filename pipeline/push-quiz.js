#!/usr/bin/env node
/**
 * 把本地出好的题目写进平台测验草稿（覆盖式）。
 *
 * 硬约束（踩过）：
 *  · PUT /api/teacher/quiz/courses/{c}/nodes/{n}/draft 会校验
 *    paper_identity_lineage_id 必须等于平台侧权威草稿的 lineage，自己造一个必定 409。
 *    所以必须先在平台页面上「保存草稿」一次（哪怕只填了一道空题），
 *    让平台自己建出 paper_id / lineage，再沿用这两个值覆盖。
 *  · 读草稿响应近 300KB，走 api 会堵死通道，必须 download 落盘。
 *
 * 用法：node push-quiz.js <courseId> <courseNodeId> <localPayload.json>
 *   localPayload.json = {"content": {...}}  由 gen_hist_quiz.py 生成
 */
const fs = require('fs');
const path = require('path');

const BRIDGE = process.env.REACH_BRIDGE || 'http://127.0.0.1:8787';
const CACHE = process.env.REACH_CACHE || 'E:/插件/cache';
const [courseId, nodeId, payloadFile] = process.argv.slice(2);
if (!courseId || !nodeId || !payloadFile) {
  console.error('用法: node push-quiz.js <courseId> <courseNodeId> <localPayload.json>');
  process.exit(1);
}
const TAB = Number(process.env.REACH_TAB || 0);

async function tool(name, params) {
  const r = await fetch(`${BRIDGE}/tool/${name}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params)
  });
  const j = await r.json();
  if (!j.ok) throw new Error(`${name}: ${j.error}`);
  return j.result;
}

(async () => {
  // 1. 读权威草稿
  const sink = path.join(CACHE, `quiz-${nodeId.slice(0, 8)}-base.json`);
  await tool('download', {
    path: `/api/teacher/quiz/courses/${courseId}/nodes/${nodeId}/draft`,
    sink, maxMs: 90000
  });
  const base = JSON.parse(fs.readFileSync(sink, 'utf8')).data || {};
  const bc = base.content || {};
  if (!base.exists || !bc.paper_id) {
    throw new Error('平台侧还没草稿：先在 /quiz 页面点一次「保存草稿」');
  }
  const digest = base.contentDigest;
  console.log('平台 paper=%s lineage=%s digest=%s',
    bc.paper_id.slice(0, 8), String(bc.paper_identity_lineage_id).slice(0, 8), String(digest).slice(0, 12));

  // 2. 本地题目沿用平台身份
  const local = JSON.parse(fs.readFileSync(payloadFile, 'utf8'));
  const content = local.content || local;
  content.paper_id = bc.paper_id;
  content.paper_identity_lineage_id = bc.paper_identity_lineage_id;
  content.paper_identity_contract = bc.paper_identity_contract || 'quiz-paper-identity/v1';
  content.settings = Object.assign({}, bc.settings, content.settings || {});

  // 3. 覆盖写入
  const res = await tool('api', {
    path: `/api/teacher/quiz/courses/${courseId}/nodes/${nodeId}/draft`,
    method: 'PUT',
    body: { content, expectedContentDigest: digest },
    tabId: TAB || undefined
  });
  console.log('PUT http=%s', res.status);
  if (res.status !== 200) throw new Error('写入失败：' + JSON.stringify(res.data).slice(0, 300));

  // 4. 回读核对
  const sink2 = path.join(CACHE, `quiz-${nodeId.slice(0, 8)}-after.json`);
  await tool('download', {
    path: `/api/teacher/quiz/courses/${courseId}/nodes/${nodeId}/draft`,
    sink: sink2, maxMs: 90000
  });
  const after = JSON.parse(fs.readFileSync(sink2, 'utf8')).data || {};
  const qs = (after.content || {}).questions || [];
  const types = qs.reduce((m, q) => (m[q.question_type] = (m[q.question_type] || 0) + 1, m), {});
  console.log('回读 题数=%d 题型=%s 总分=%d',
    qs.length, JSON.stringify(types), qs.reduce((s, q) => s + (q.points || 0), 0));
})().catch(e => { console.error('失败：', e.message); process.exit(1); });