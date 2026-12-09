const m = require('./platform-client.js');
const crypto = require('crypto');
const CID = '2c577015-030a-4688-8d63-7c8680456bde';
const h = () => ({ 'Idempotency-Key': crypto.randomUUID() });
(async () => {
  const body = { name: 'x', tagline: 'y' };
  const tries = [
    ['POST', `/api/portal/teacher/courses/${CID}`, body],
    ['PATCH', `/api/portal/teacher/courses/${CID}`, body],
    ['POST', `/teacher/courses/${CID}`, body],
    ['PATCH', `/teacher/courses/${CID}`, body],
    ['POST', `/api/portal/teacher/courses/${CID}/cards`, body]
  ];
  for (const [method, p, b] of tries) {
    try {
      const r = await m.api(p, { method, body: b, headers: h(), timeout: 45000 });
      console.log(method, p.split('/').slice(-2).join('/'), '→', r.status, JSON.stringify(r.data).slice(0, 180));
    } catch (e) {
      console.log(method, p.split('/').slice(-2).join('/'), '→ ERR', String(e).slice(0, 80));
    }
  }
})();