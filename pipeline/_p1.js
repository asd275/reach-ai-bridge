const m = require('./platform-client.js');
const PID = '1e506e37-95db-4788-802e-6adc2f7bf0a5';
function mp() {
  const boundary = '----R' + Math.random().toString(36).slice(2);
  const csv = 'username,displayName\r\ntmp_x,测试\r\n';
  const body = [`--${boundary}`, 'Content-Disposition: form-data; name="file"; filename="s.csv"', 'Content-Type: text/csv', '', csv, `--${boundary}--`, ''].join('\r\n');
  return { body, headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` } };
}
(async () => {
  // 1. GET 看现有导入记录结构
  const g = await m.api(`/api/portal/teacher/me/projects/${PID}/student-imports`, { timeout: 60000 });
  console.log('GET student-imports →', g.status, JSON.stringify(g.data).slice(0, 400));

  // 2. 试 teacher 级前缀
  for (const p of [
    `/api/portal/teacher/student-imports?projectId=${PID}`,
    `/api/portal/teacher/me/project-student-imports?projectId=${PID}`
  ]) {
    const { body, headers } = mp();
    const r = await m.api(p, { method: 'POST', body, headers, timeout: 90000 });
    console.log('POST', p.replace(PID, '<pid>'), '→', r.status, JSON.stringify(r.data).slice(0, 200));
  }
})();