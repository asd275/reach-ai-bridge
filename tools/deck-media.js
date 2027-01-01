// 底层媒体上传：把本地图片/音频/视频写进课件的 resources.media
// 用法: node deck-media.js <ids.json> <本地文件> [image|audio|video]
const fs = require('fs');
const path = require('path');

const BRIDGE = 'http://127.0.0.1:8787';
const idsPath = process.argv[2];
const filePath = process.argv[3];
const ids = JSON.parse(fs.readFileSync(idsPath, 'utf8')).ids || JSON.parse(fs.readFileSync(idsPath, 'utf8'));

const EXT_KIND = { '.png': 'image', '.jpg': 'image', '.jpeg': 'image', '.webp': 'image', '.gif': 'image',
  '.mp3': 'audio', '.wav': 'audio', '.m4a': 'audio', '.ogg': 'audio', '.aac': 'audio', '.flac': 'audio',
  '.mp4': 'video', '.mov': 'video', '.webm': 'video', '.m4v': 'video' };
const CT = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg', '.aac': 'audio/aac', '.flac': 'audio/flac',
  '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.m4v': 'video/mp4' };

const ext = path.extname(filePath).toLowerCase();
const kind = process.argv[4] || EXT_KIND[ext] || 'image';
const qs = new URLSearchParams({
  organizationId: ids.organizationId, courseId: ids.courseId,
  courseWorkspaceType: ids.courseWorkspaceType || 'draft',
  courseNodeId: ids.courseNodeId, moduleId: ids.moduleId,
  moduleVersionId: ids.moduleVersionId
}).toString();

(async () => {
  const buf = fs.readFileSync(filePath);
  const r = await fetch(`${BRIDGE}/tool/upload`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(process.env.REACH_ACCT ? { 'X-Acct': process.env.REACH_ACCT } : {}) },
    body: JSON.stringify({
      path: `/api/reach-deck/tools/authoring-media/upload?${qs}`,
      method: 'POST',
      contentType: CT[ext] || 'application/octet-stream',
      headers: {
        'x-reach-deck-file-name': path.basename(filePath),
        'x-reach-deck-file-size': String(buf.length),
        'x-reach-deck-media-kind': kind
      },
      bodyBase64: buf.toString('base64'),
      timeout: 180000
    })
  });
  const j = await r.json();
  const res = j.result || j;
  console.log('status', res.status, 'size', buf.length, 'kind', kind);
  const data = typeof res.data === 'string' ? res.data : JSON.stringify(res.data);
  console.log(String(data).slice(0, 800));
})();
