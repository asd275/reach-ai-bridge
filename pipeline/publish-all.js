#!/usr/bin/env node
/**
 * 整门课发布（走真实 publication 接口，不再点 UI）
 * 用法：node publish-all.js [manifest.json] [deck|quiz]
 *   默认读 pipeline/ids-manifest.json（由 discover-ids.js --write 生成）
 *
 * 旧版是逐个打开编辑器点「发布」按钮，12 个模块约 8 分钟；
 * 现在走 POST /api/reach-deck/publication/module 与
 * POST /api/teacher/quiz/.../publication，12 个模块约 20 秒。
 */
const fs = require('fs');
const path = require('path');
const { deckPublish, quizPublish } = require('./platform-client');

const manifestPath = process.argv.find(a => a.endsWith('.json')) || path.join(__dirname, 'ids-manifest.json');
const only = process.argv.find(a => a === 'deck' || a === 'quiz') || null;

(async () => {
  if (!fs.existsSync(manifestPath)) {
    console.error(`找不到 ${manifestPath}\n先跑：node discover-ids.js <courseId> --write`);
    process.exit(1);
  }
  const mf = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const courseId = mf.courseId;

  const targets = mf.nodes.filter(n =>
    !only || (only === 'quiz' ? n.moduleType === 'quiz' : n.moduleType !== 'quiz'));

  let ok = 0;
  const fail = [];
  for (const n of targets) {
    try {
      if (n.moduleType === 'quiz') {
        const r = await quizPublish(courseId, n.courseNodeId);
        console.log(`[quiz] ${n.title} → ${r.status} v${r.data?.versionNo ?? '?'}`);
      } else {
        const ids = {
          organizationId: mf.organizationId, courseId,
          courseWorkspaceType: 'draft',
          courseNodeId: n.courseNodeId, moduleId: n.moduleId, moduleVersionId: n.moduleVersionId
        };
        const r = await deckPublish(ids);
        console.log(`[deck] ${n.title} → ${r.status} v${r.data?.versionNo ?? '?'}`);
      }
      ok++;
    } catch (e) {
      fail.push(`${n.title}: ${e.message}`);
      console.log(`[FAIL] ${n.title} — ${e.message}`);
    }
  }
  console.log(`\n完成：成功 ${ok} / 失败 ${fail.length}`);
  if (fail.length) process.exitCode = 1;
})();