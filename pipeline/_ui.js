const call = async (p, b = {}) => {
  const r = await fetch('http://127.0.0.1:8787/tool/' + p, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b)
  });
  return await r.json();
};
const fs = require('fs');

function mpBody(csvText) {
  const b = '----ReachUp' + Math.random().toString(36).slice(2);
  const mp = Buffer.from([
    `--${b}`,
    'Content-Disposition: form-data; name="file"; filename="students.csv"',
    'Content-Type: text/csv',
    '',
    csvText,
    `--${b}--`,
    ''
  ].join('\r\n'), 'utf8');
  return { contentType: `multipart/form-data; boundary=${b}`, b64: mp.toString('base64') };
}

const PID = 'ed91822c-8e13-40da-8123-2679da340771'; // 221，只做预览，不加人
(async () => {
  const csv = fs.readFileSync('E:\\插件\\cache\\import-test.csv', 'utf8');
  const { contentType, b64 } = mpBody(csv);
  const r = await call('upload', {
    path: `/api/portal/teacher/me/projects/${PID}/student-imports/preview`,
    method: 'POST',
    contentType,
    bodyBase64: b64
  });
  console.log(JSON.stringify(r).slice(0, 2500));
})();