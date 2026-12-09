const pc = require('./platform-client');

const courseId = process.argv[2];
const nodeId = process.argv[3];

(async () => {
  const nav = await pc.draftNavigation(courseId);
  const n = (nav.nodes || []).find(x => x.courseNodeId === nodeId);
  if (!n) throw new Error('节点不存在');
  console.log('节点', n.moduleTitle || n.title, '| 生命周期', n.moduleLifecycleStatus, '| 版本', n.moduleVersionStatus);
  const ids = {
    organizationId: n.moduleOrganizationId,
    courseId,
    courseWorkspaceType: 'draft',
    courseNodeId: nodeId,
    moduleId: n.moduleId,
    moduleVersionId: n.moduleVersionId
  };
  const doc = await pc.deckDoc(ids);
  console.log('页数', doc.document.nativeSlides.length, '| digest', doc.materialization.contentDigest.slice(0, 12));
  const r = await pc.deckPublish(ids);
  console.log('发布结果', JSON.stringify(r).slice(0, 260));
})().catch(e => { console.error('ERR', e.message); process.exit(1); });