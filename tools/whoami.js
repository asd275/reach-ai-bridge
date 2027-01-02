#!/usr/bin/env node
/**
 * 问「现在是哪个老师、哪个机构」，并可把身份钉住。
 *
 * 用法：
 *   node tools/whoami.js           只查
 *   node tools/whoami.js --pin     把当前身份写进 config/expect.json
 *   node tools/whoami.js --clear   取消钉住
 *
 * 为什么要钉：桥靠浏览器登录态干活，同一个浏览器被换了账号、或者换了台机器，
 * 桥自己不会知道。钉住之后 /health?deep=1 会直接报 identityMatch: mismatch，
 * 不用等做错事才发现用错了人。
 *
 * 注意：只钉 teacherId 与 organizationId。前端那个 scopeHash 是会话级的（重登就变），
 * 拿它当身份指纹会导致每次重登都误判换人。
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const EXPECT_PATH = path.join(ROOT, 'config', 'expect.json');

function getJson(pathname) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: 8787, path: pathname, timeout: 25000 }, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => {
        try { resolve(JSON.parse(d)); } catch (e) { reject(new Error('解析桥返回失败: ' + d.slice(0, 200))); }
      });
    }).on('error', e => reject(new Error('连不上本机桥（bridge/server.js 没启动？）：' + e.message)));
  });
}

(async () => {
  const arg = process.argv[2] || '';

  if (arg === '--clear') {
    try { fs.unlinkSync(EXPECT_PATH); } catch (e) { }
    console.log('已取消钉住：' + EXPECT_PATH);
    return;
  }

  const j = await getJson('/whoami');
  if (!j.ok) { console.error('取身份失败：' + (j.error || 'unknown')); process.exit(1); }

  const id = j.identity || {};
  console.log(JSON.stringify({
    登录的教师: id.teacherId,
    机构: id.organizationId,
    机构名: id.orgName,
    当前页面: id.url,
    会话标识: (id.scopeHash || '').slice(0, 8),
    是否钉住: j.identityMatch,
    不一致项: j.diffs,
    说明: j.note
  }, null, 2));

  if (arg === '--pin') {
    const body = { teacherId: id.teacherId || '', organizationId: id.organizationId || '' };
    fs.mkdirSync(path.dirname(EXPECT_PATH), { recursive: true });
    fs.writeFileSync(EXPECT_PATH, JSON.stringify(body, null, 2));
    console.log('已钉住：' + EXPECT_PATH + ' → ' + JSON.stringify(body));
  }
})().catch(e => { console.error('错误：' + e.message); process.exit(1); });
