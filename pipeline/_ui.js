const m = require('./platform-client.js');
const CID = 'b32afae7-310c-45fb-8d57-5c634eb7cf96';
const G = '606ac634-4020-475b-a5d8-01f1ae527ca2';
const base = `/api/teacher/group-collaboration/courses/${CID}/nodes/${G}`;
(async () => {
  const cur = await m.api(`${base}/draft`);
  const d = cur.data.data || cur.data;
  const r = await m.api(`${base}/publication?expectedContentDigest=${encodeURIComponent(d.contentDigest)}`, {
    method: 'POST', body: {}, timeout: 120000
  });
  console.log('发布 →', r.status, JSON.stringify(r.data).slice(0, 600));
})();