#!/usr/bin/env node
/**
 * pdf_batch 的 node 侧小工具：建模块 / 发布 / 回读统计。
 * 用法：
 *   node pdf-batch-node.js module  <courseId> <chapterNodeId> <title>
 *   node pdf-batch-node.js publish <courseId> <nodeId>
 *   node pdf-batch-node.js verify  <courseId> <nodeId>
 * 成功时向 stdout 打一行 JSON，失败时 exit 1 并把错误打到 stderr。
 */
const pc = require('./platform-client');

const [cmd, a, b, c] = process.argv.slice(2);

const out = o => { process.stdout.write(JSON.stringify(o) + '\n'); };

(async () => {
  try {
    if (cmd === 'module') {
      const r = await pc.writeRetry('建模块', () => pc.createModuleNode(a, 'quiz', b, c));
      const d = r.data || r;
      out({ courseNodeId: d.courseNodeId, moduleId: d.moduleId, title: d.moduleTitle });
      return;
    }
    if (cmd === 'publish') {
      const r = await pc.writeRetry('发布', () => pc.quizPublish(a, b));
      const d = r.data || r;
      out({ status: r.status, contentDigest: d.contentDigest, draftModuleVersionId: d.draftModuleVersionId });
      return;
    }
    if (cmd === 'verify') {
      const d = await pc.writeRetry('回读草稿', () => pc.quizDraft(a, b), { tries: 4 });
      const content = d.content || d;
      const s = JSON.stringify(content);
      out({
        questions: (content.questions || []).length,
        inlineMath: (s.match(/inlineMath/g) || []).length,
        image: (s.match(/"image"/g) || []).length,
        digest: d.contentDigest || d.digest || null,
      });
      return;
    }
    throw new Error(`未知子命令: ${cmd}`);
  } catch (e) {
    process.stderr.write(String(e.message || e) + '\n');
    process.exit(1);
  }
})();
