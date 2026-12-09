const m = require('./platform-client.js');
const PID = '1e506e37-95db-4788-802e-6adc2f7bf0a5';
function mp() {
  const boundary = '----R' + Math.random().toString(36).slice(2);
  const csv = 'username,displayName,studentNo,gradeLevel\r\n'
    + 'tmp_imp_001,导入测试生一,20260002,高二\r\n';
  const body = [
    `--${boundary}`,
    'Content-Disposition: form-data; name="file"; filename="students.csv"',
    'Content-Type: text/csv', '', csv, `--${boundary}--`, ''
  ].join('\r\n');
  return { body, headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` } };
}
(async () => {
  const base = `/api/portal/teacher/me/projects/${PID}/student-imports`;
  const tries = [
    ['PUT', base],
    ['POST', base + '/previews'],
    ['POST', base + '/upload'],
    ['POST', base + '?mode=preview'],
    ['POST', base + '?action=preview']
  ];
  for (const [method, p] of tries) {
    const { body, headers } = mp();
    const r = await m.api(p, { method, body, headers, timeout: 90000 });
    console.log(method, p.split('/').pop(), '→', r.status, JSON.stringify(r.data).slice(0, 220));
  }
})();