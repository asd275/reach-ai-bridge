const m = require('./platform-client.js');
const CID = 'b32afae7-310c-45fb-8d57-5c634eb7cf96';
const tries = [
  ['POST', `/teacher/courses/${CID}/favorite`, {}],
  ['PUT', `/teacher/courses/${CID}/favorite`, { active: true }],
  ['POST', `/teacher/marketplace/courses/${CID}/favorite`, { active: true }],
  ['POST', `/teacher/courses/${CID}/favorites`, {}],
  ['POST', `/teacher/marketplace/favorites`, { courseId: CID }]
];
(async () => {
  for (const [method, p, body] of tries) {
    try {
      const r = await m.api(p, { method, body, timeout: 45000, headers: { 'Idempotency-Key': crypto.randomUUID() } });
      const d = typeof r.data === 'string' ? `HTML(${r.data.length})` : JSON.stringify(r.data).slice(0, 200);
      console.log(`${method} ${p.replace(CID, '{id}')} → ${r.status} ${d}`);
    } catch (e) { console.log(`${method} ${p.replace(CID, '{id}')} → ERR ${String(e.message).slice(0, 70)}`); }
  }
})();