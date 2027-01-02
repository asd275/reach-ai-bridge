// MCP 服务：给 Codex / 豆包 用。stdio 调这里，这里转发本机桥或本地工具脚本。
// v0.2：去掉跑不了的 reach_eval（站点 CSP 禁 unsafe-eval），换成 dom 读 + 备课级高层动作。
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const NODE = process.execPath;
// 仓库根目录 = 本文件上一级，换机器不用改路径
const ROOT = path.resolve(__dirname, '..');
const TOOLS_DIR = path.join(ROOT, 'tools');
// 平台 CLI 本体在 pipeline/（tools/ 只放 deck-*、structure.js 等子脚本），
// 早先把 reach_cli 指向 tools/ 导致 121 条子命令全部 ENOENT，这里按真实布局解析。
const CLI_DIR = fs.existsSync(path.join(ROOT, 'pipeline', 'platform-client.js'))
  ? path.join(ROOT, 'pipeline')
  : TOOLS_DIR;
const CACHE = path.join(ROOT, 'cache');
fs.mkdirSync(CACHE, { recursive: true });
const CONTRACT = 'quiz-paper-identity/v1';

const TOOLS = [
  {
    name: 'reach_whoami',
    description: '确认当前登录的是哪个老师、哪个机构。返回 teacherId / teacherName / organizationId / orgName 与 identityMatch（match / mismatch / unpinned），以及 warns（软判据提醒）/ judgedBy（哪些字段参与了硬判定）。凡是「换账号、换了台机器」之后要先调这个，别靠页面文字猜。注意：老师在界面上切机构不算换人（机构是软判据），只有换账号或换机器才会判 mismatch。',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'reach_cli',
    description:
      '平台 CLI 全量命令入口（121 条子命令），覆盖班级/课程/课件/测验/课堂/成绩/广场/智能体等全部业务动作，适合复杂、多步任务。'
      + '用法：cmd 传命令名，args 传参数数组（和命令行一致，支持 --yes/--dry/--json 这类旗标）。'
      + '常用命令：courses（我的课程）、course <courseId>（课程详情）、structure <courseId> <manifest.json>（重排骨架）、'
      + 'create-course <名称> <学段> <年级> <学科>、delete-course <courseId>、publish-deck <ids.json>、publish-quiz <courseId> <nodeId>、'
      + 'quiz-draft <courseId> <nodeId>、deck-doc <ids.json>、classes/class-create/class-add-student、board/board-stu（课堂）、'
      + 'gc/gc-publish（课程广场）、assessments（测评）、agents/agent-set（智能体）、changes（变更记录）。'
      + '不确定有哪些命令时，cmd 传 help 会返回完整命令表（从文件头注释输出）。',
    inputSchema: {
      type: 'object',
      properties: {
        cmd: { type: 'string', description: '子命令名，如 courses / course / create-course；传 help 看全部' },
        args: {
          type: 'array',
          items: { type: 'string' },
          description: '位置参数与旗标，按命令行顺序，如 ["<courseId>","--yes"]'
        }
      },
      required: ['cmd']
    }
  },
  {
    name: 'reach_api',
    description: '带登录态调 teacher.reachacademy.cn 接口。小接口用它；响应超过约 80KB 会堵死通道，改用它下面的专用工具。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '如 /api/teacher/messages/unread-count' },
        method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] },
        body: { type: 'object' },
        headers: { type: 'object' }
      },
      required: ['path']
    }
  },
  {
    name: 'reach_dom',
    description: '读教师端页面的可见文本 / HTML（只读，不执行 JS）。用于确认页面状态、找元素文案。',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '要读的页面地址；不填则用当前自动化窗口的标签页' },
        kind: { type: 'string', enum: ['text', 'html'], description: '默认 text' },
        maxChars: { type: 'number', description: '默认 20000' }
      }
    }
  },
  {
    name: 'reach_tree',
    description: '读整门课的章节树（章/节/模块），带 courseNodeId、moduleId、moduleVersionId、sortKey。',
    inputSchema: {
      type: 'object',
      properties: { courseId: { type: 'string' } },
      required: ['courseId']
    }
  },
  {
    name: 'reach_quiz_draft',
    description: '读某个测验节点的草稿摘要：题数、题型分布、paper_id、contentDigest，以及每道题的题干纯文本（默认不给全文，避免刷屏）。',
    inputSchema: {
      type: 'object',
      properties: {
        courseId: { type: 'string' },
        courseNodeId: { type: 'string' },
        withText: { type: 'boolean', description: 'true 时返回每道题题干文本，默认 false' }
      },
      required: ['courseId', 'courseNodeId']
    }
  },
  {
    name: 'reach_quiz_patch',
    description: '批量改测验题：按题号（从 1 开始）改题干/选项/答案/分值/解析，一次 PUT 落库。返回新 digest 和题数。',
    inputSchema: {
      type: 'object',
      properties: {
        courseId: { type: 'string' },
        courseNodeId: { type: 'string' },
        patches: {
          type: 'array',
          description: '每项 { index:1-based, question?:string, analysis?:string, answer?:string[], points?:number }',
          items: { type: 'object' }
        }
      },
      required: ['courseId', 'courseNodeId', 'patches']
    }
  },
  {
    name: 'reach_deck_texts',
    description: '列出某节课件里所有文字框（页码 + 文本），用于改之前先看清内容。',
    inputSchema: {
      type: 'object',
      properties: {
        courseId: { type: 'string' },
        courseNodeId: { type: 'string' },
        page: { type: 'number', description: '只看某一页，不填看全部' }
      },
      required: ['courseId', 'courseNodeId']
    }
  },
  {
    name: 'reach_deck_replace',
    description: '课件里批量替换文字（读全文 → 改 textFrame → rematerialize → 回读校验残留）。dry=true 只看命中不写。',
    inputSchema: {
      type: 'object',
      properties: {
        courseId: { type: 'string' },
        courseNodeId: { type: 'string' },
        find: { type: 'string' },
        replace: { type: 'string' },
        page: { type: 'number' },
        dry: { type: 'boolean' }
      },
      required: ['courseId', 'courseNodeId', 'find', 'replace']
    }
  },
  {
    name: 'reach_structure',
    description: '课程结构批处理：tree / add / del / cleanup。add 需要 courseId、父节点、标题。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['tree', 'add', 'del', 'cleanup'] },
        courseId: { type: 'string' },
        args: { type: 'array', items: { type: 'string' }, description: '透传给脚本的其余参数' }
      },
      required: ['action']
    }
  },
  {
    name: 'reach_node_op',
    description:
      '课程结构写操作（改名 / 建章建节建模块 / 删除 / 发布 / 下架）。这条走桥在进程内直调 authoring/ops，'
      + '不起子进程，比 reach_cli 快得多，改结构优先用它。'
      + 'action=rename 改节点标题；create-chapter 建章（只要 title）；create-section 建节（要 parentNodeId=所属章、title）；'
      + 'create-module 建模块（要 parentNodeId、moduleType=reach-deck/reach-quiz、title）；'
      + 'delete 删节点（章/节下有子节点时默认拒绝，确认要连子节点一起删才传 cascade:true）；'
      + 'publish / unpublish 发布或下架模块。改名和删除返回里的 lockVersion 可用于核对是否真的落库。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['rename', 'create-chapter', 'create-section', 'create-module', 'delete', 'publish', 'unpublish'],
          description: '要做的结构动作'
        },
        courseId: { type: 'string', description: '课程 id' },
        courseNodeId: { type: 'string', description: 'rename/delete/publish/unpublish 需要：目标节点 id' },
        title: { type: 'string', description: 'rename 的新标题，或 create-* 的标题' },
        parentNodeId: { type: 'string', description: 'create-section 填所属章 id；create-module 填父节点 id' },
        moduleType: { type: 'string', description: 'create-module 的模块类型，如 reach-deck / reach-quiz' },
        cascade: { type: 'boolean', description: 'delete 时是否连子节点一起删，默认 false（非空章/节会被拒绝）' }
      },
      required: ['action', 'courseId']
    }
  },
  {
    name: 'reach_prep_list',
    description: '列出一门课的「一键备课」历史运行（runId、状态、时间）。',
    inputSchema: {
      type: 'object',
      properties: { courseId: { type: 'string' } },
      required: ['courseId']
    }
  },
  {
    name: 'reach_prep_new',
    description: '新建一次「一键备课」：先在隔离缓存区建草稿，再启动 AI 生成整门课（课时计划 + 课件）。默认只跑生成、不写课程；生成结果要人工确认后才 apply。',
    inputSchema: {
      type: 'object',
      properties: {
        courseId: { type: 'string' },
        requirements: { type: 'string', description: '课程需求，例如「等比数列，3 课时，高一，重点讲通项与求和」' },
        objectives: { type: 'string', description: '学习目标，可空' },
        start: { type: 'boolean', description: '默认 true；false 时只建草稿不生成' }
      },
      required: ['courseId', 'requirements']
    }
  },
  {
    name: 'reach_prep_get',
    description: '读一次备课运行的状态和课时计划预览（每课标题/目标/模块标题）。不返回全文，避免刷屏。',
    inputSchema: {
      type: 'object',
      properties: {
        courseId: { type: 'string' },
        runId: { type: 'string' }
      },
      required: ['courseId', 'runId']
    }
  },
  {
    name: 'reach_prep_apply',
    description: '把已生成的备课草稿正式追加进课程（approve + apply）。**会改课程结构**，必须显式 confirm:true。',
    inputSchema: {
      type: 'object',
      properties: {
        courseId: { type: 'string' },
        runId: { type: 'string' },
        confirm: { type: 'boolean', description: '必须为 true，否则拒绝执行' }
      },
      required: ['courseId', 'runId', 'confirm']
    }
  },
  {
    name: 'reach_prep_delete',
    description: '删掉一次备课运行（含它的隔离工作区）。不动课程本身。',
    inputSchema: {
      type: 'object',
      properties: {
        courseId: { type: 'string' },
        runId: { type: 'string' }
      },
      required: ['courseId', 'runId']
    }
  }
];

// —— 多账号槽：先看有哪些账号，再决定用哪个
TOOLS.unshift({
  name: 'reach_accounts',
  description: '列本机桥上的账号槽：槽 id、账号名、所属机构、是否已登录、是否可删。一台机器可能同时登着多个教师账号，动手前先调它；只有一个槽时直接用默认槽即可，多个时其它工具要带 acct。',
  inputSchema: { type: 'object', properties: {}, required: [] }
});

// 除 reach_accounts / reach_cli 外，所有工具都接受可选 acct（槽 id 或账号名），不传走默认槽。
// 默认槽 = 已登录且最近接入的那个，所以单账号场景 AI 不用关心这个参数。
for (const t of TOOLS) {
  if (t.name === 'reach_accounts' || !t.inputSchema || !t.inputSchema.properties) continue;
  t.inputSchema.properties.acct = {
    type: 'string',
    description: '账号槽 id（如 c1）或账号名；不传用默认槽。多个老师账号同时在线时必须传，取值先调 reach_accounts。'
  };
  t.description = t.description + '（多账号环境用 acct 指定槽，先调 reach_accounts 看有哪些。）';
}

function bridgeGet(pathname) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: 8787, path: pathname, timeout: 25000 }, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => {
        try { resolve(JSON.parse(d)); } catch (e) { reject(new Error('解析桥返回失败: ' + d.slice(0, 200))); }
      });
    }).on('error', e => reject(new Error('连不上本机桥，先启动 bridge/server.js：' + e.message)));
  });
}

function callBridge(name, params, acct) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(params || {});
    const headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) };
    // 多账号槽：带 X-Acct 就路由到那个槽，不带走默认槽（已登录且最近接入）
    if (acct) headers['X-Acct'] = String(acct);
    const req = http.request(
      { host: '127.0.0.1', port: 8787, path: '/tool/' + name, method: 'POST', headers },
      res => {
        let d = '';
        res.on('data', c => d += c);
        res.on('end', () => {
          try {
            const j = JSON.parse(d);
            j.ok ? resolve(j.result) : reject(new Error(j.error || '桥返回失败'));
          } catch (e) { reject(new Error('解析桥返回失败: ' + d.slice(0, 200))); }
        });
      }
    );
    req.on('error', e => reject(new Error('连不上本机桥，先启动 bridge/server.js：' + e.message)));
    req.write(body);
    req.end();
  });
}

const decode = v => { if (typeof v === 'string' && v) { try { return JSON.parse(v); } catch (e) { } } return v; };

async function api(pathname, method = 'GET', body, headers, timeout = 90000, acct) {
  const r = await callBridge('api', { path: pathname, method, body, headers, timeout }, acct);
  const out = { status: r.status, data: decode(r.data) };
  // 桥会回 servicedBy/label：这是这次请求实际落在哪个账号槽、什么身份。
  // 多账号环境靠它自证没走错账号，别丢。
  if (r.servicedBy) out.servedBy = r.servicedBy;
  if (r.label) out.身份 = r.label;
  return out;
}

/** 读桥的账号槽列表（GET /accounts，不走 /tool/） */
function getAccounts() {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: 8787, path: '/accounts', method: 'GET' },
      res => {
        let d = '';
        res.on('data', c => d += c);
        res.on('end', () => {
          try { resolve(JSON.parse(d)); } catch (e) { reject(new Error('解析 /accounts 失败: ' + d.slice(0, 200))); }
        });
      });
    req.on('error', e => reject(new Error('连不上本机桥，先启动 bridge/server.js：' + e.message)));
    req.end();
  });
}

function runTool(script, args, acct) {
  return new Promise(resolve => {
    execFile(NODE, [path.join(TOOLS_DIR, script), ...args], {
      timeout: 300000, maxBuffer: 8 << 20,
      env: { ...process.env, ...(acct ? { REACH_ACCT: String(acct) } : {}) }
    },
      (err, stdout, stderr) => resolve({ ok: !err, out: (stdout || '').trim(), err: (stderr || '').trim() || (err ? err.message : '') }));
  });
}

/** 跑平台 CLI（121 条子命令）：platform-client.js <cmd> [...args] */
function runCli(cmd, args, acct) {
  if (cmd === 'help' || cmd === 'list') {
    const doc = [path.join(CLI_DIR, 'commands.md'), path.join(TOOLS_DIR, 'commands.md')].find(p => fs.existsSync(p));
    if (doc) {
      try { return Promise.resolve({ ok: true, cmd: 'help', doc: fs.readFileSync(doc, 'utf8') }); } catch (e) { }
    }
    // 手册文件不在就现扫源码里的 case，保证 help 至少能列出全部子命令
    try {
      const src = fs.readFileSync(path.join(CLI_DIR, 'platform-client.js'), 'utf8');
      const cmds = [...src.matchAll(/case\s+'([a-z][a-z0-9-]*)'\s*:/g)].map(m => m[1]);
      const uniq = [...new Set(cmds)].sort();
      return Promise.resolve({ ok: uniq.length > 0, cmd: 'help', count: uniq.length, commands: uniq, note: 'commands.md 缺失，按源码 case 生成' });
    } catch (e) {
      return Promise.resolve({ ok: false, cmd: 'help', err: '读不到 CLI 源码：' + path.join(CLI_DIR, 'platform-client.js') });
    }
  }
  const argv = [path.join(CLI_DIR, 'platform-client.js'), cmd, ...(Array.isArray(args) ? args : [])];
  return new Promise(resolve => {
    execFile(NODE, argv, {
      timeout: 300000,
      maxBuffer: 8 << 20,
      env: {
        ...process.env,
        REACH_BRIDGE: process.env.REACH_BRIDGE || 'http://127.0.0.1:8787',
        // CLI 侧靠这个环境变量把 X-Acct 带给桥；不指定就沿用进程已有的值
        ...(acct ? { REACH_ACCT: String(acct) } : {})
      }
    }, (err, stdout, stderr) => resolve({
      ok: !err,
      cmd,
      args: argv.slice(2),
      out: (stdout || '').trim(),
      err: (stderr || '').trim() || (err ? err.message : '')
    }));
  });
}

/* -------- 测验 -------- */

function richText(txt) {
  return { type: 'doc', content: [{ type: 'paragraph', content: txt ? [{ type: 'text', text: txt }] : [] }] };
}

function plainText(node) {
  if (!node) return '';
  if (Array.isArray(node)) return node.map(plainText).join('');
  if (typeof node !== 'object') return '';
  if (typeof node.text === 'string') return node.text;
  return plainText(node.content);
}

async function readDraft(courseId, courseNodeId, acct) {
  const sink = path.join(CACHE, 'mcp-quiz-draft.json');
  await callBridge('download', {
    path: `/api/teacher/quiz/courses/${courseId}/nodes/${courseNodeId}/draft`,
    sink, maxMs: 120000, timeout: 180000
  }, acct);
  const raw = JSON.parse(fs.readFileSync(sink, 'utf8'));
  const d = raw.data || raw;
  return { content: d.content, digest: d.contentDigest, questions: d.content?.questions || [] };
}

async function quizDraft({ courseId, courseNodeId, withText, acct }) {
  const d = await readDraft(courseId, courseNodeId, acct);
  const byType = {};
  d.questions.forEach(q => byType[q.question_type] = (byType[q.question_type] || 0) + 1);
  const out = {
    paperId: d.content?.paper_id,
    contract: d.content?.paper_identity_contract,
    contentDigest: d.digest,
    count: d.questions.length,
    byType
  };
  if (withText) {
    out.questions = d.questions.map((q, i) => ({
      index: i + 1, id: q.id, type: q.question_type, points: q.points,
      question: plainText(q.question),
      options: (q.options || []).map(o => o.value + '.' + plainText(o.label)),
      answer: q.answer
    }));
  }
  return out;
}

async function quizPatch({ courseId, courseNodeId, patches, acct }) {
  const d = await readDraft(courseId, courseNodeId, acct);
  const content = JSON.parse(JSON.stringify(d.content));
  const qs = content.questions || [];
  const applied = [];
  for (const p of patches || []) {
    const i = Number(p.index) - 1;
    const q = qs[i];
    if (!q) { applied.push({ index: p.index, error: '题号越界' }); continue; }
    if (p.question !== undefined) { q.question = richText(p.question); applied.push({ index: p.index, field: 'question' }); }
    if (p.analysis !== undefined) { q.analysis = richText(p.analysis); applied.push({ index: p.index, field: 'analysis' }); }
    if (Array.isArray(p.answer)) { q.answer = p.answer; q.has_answer = p.answer.length > 0; applied.push({ index: p.index, field: 'answer' }); }
    if (typeof p.points === 'number') { q.points = p.points; applied.push({ index: p.index, field: 'points' }); }
  }
  const r = await api(`/api/teacher/quiz/courses/${courseId}/nodes/${courseNodeId}/draft`, 'PUT',
    { content, expectedContentDigest: d.digest }, {}, 300000, acct);
  const after = await readDraft(courseId, courseNodeId, acct);
  return {
    status: r.status,
    applied,
    count: after.questions.length,
    contentDigest: after.digest,
    note: r.status === 200 ? '已落库（回读 digest 已变/不变见上）' : JSON.stringify(r.data).slice(0, 400)
  };
}

/* -------- 一键备课 -------- */

const PREP_INPUT = (req, obj) => ({
  teacherRequirements: req || '',
  learningObjectives: obj || '',
  promptOwnerAllowlistVersion: 'lesson-prep-prompt-owners/v1',
  ownerInstructions: {},
  sourceAssets: []
});

async function prepList({ courseId, acct }) {
  const r = await api(`/api/teacher/lesson-prep/runs?courseId=${courseId}`, 'GET', undefined, {}, 90000, acct);
  const runs = r.data?.data?.runs || r.data?.runs || [];
  return { count: runs.length, runs: runs.map(x => ({ runId: x.runId, status: x.status, updatedAt: x.updatedAt || x.createdAt })) };
}

async function prepNew({ courseId, requirements, objectives, start, acct }) {
  const runId = crypto.randomUUID();
  const input = PREP_INPUT(requirements, objectives);

  const draft = await api('/api/teacher/lesson-prep/runs', 'POST',
    { mode: 'create-draft', runId, courseId, input }, {}, 60000, acct);
  if (draft.status >= 300) return { step: 'create-draft', status: draft.status, data: draft.data };

  if (start === false) return { runId, started: false, status: draft.status };

  const r = await api('/api/teacher/lesson-prep/runs', 'POST',
    { runId, courseId, baseline: { expectedWorkspaceLockVersion: 0 }, input },
    { 'idempotency-key': crypto.randomUUID() }, 120000, acct);
  return { runId, started: r.status < 300, status: r.status, data: r.data };
}

async function prepGet({ courseId, runId, acct }) {
  const sink = path.join(CACHE, `prep-run-${runId.slice(0, 8)}.json`);
  await callBridge('download', {
    path: `/api/teacher/lesson-prep/runs/${runId}?courseId=${courseId}`,
    sink, maxMs: 90000, timeout: 150000
  }, acct);
  const j = JSON.parse(fs.readFileSync(sink, 'utf8'));
  const d = j.data || j;
  const pv = d.preview || {};
  const lessons = (pv.lessons || []).map(l => ({
    title: l.title, objective: l.objective,
    modules: (l.modules || []).map(m => m.title)
  }));
  return {
    status: d.run?.status,
    input: d.input,
    lessons,
    lessonCount: lessons.length,
    previewLocator: d.previewLocator || null,
    retryableSlots: d.retryableSlots || [],
    file: sink
  };
}

async function prepApply({ courseId, runId, confirm, acct }) {
  if (confirm !== true) return { refused: '需要 confirm:true 才会写课程' };
  const info = await prepGet({ courseId, runId, acct });
  const loc = info.previewLocator;
  if (!loc?.artifactId || !loc?.approvalId) return { error: '还没有可确认的预览（先等 status 到 waiting_approval）', status: info.status };

  const ap = await api(`/api/teacher/lesson-prep/runs/${runId}/approve?courseId=${courseId}`, 'POST',
    { artifactId: loc.artifactId, approvalId: loc.approvalId, contentSha256: loc.contentSha256 },
    {}, 120000, acct);
  if (ap.status >= 300) return { step: 'approve', status: ap.status, data: ap.data };

  const done = await api(`/api/teacher/lesson-prep/runs/${runId}/apply?courseId=${courseId}`, 'POST',
    { courseId, artifactId: loc.artifactId, approvalId: loc.approvalId, applyKey: crypto.randomUUID() },
    {}, 180000, acct);
  return { step: 'apply', status: done.status, data: done.data };
}

async function prepDelete({ courseId, runId, acct }) {
  const r = await api(`/api/teacher/lesson-prep/runs/${runId}?courseId=${courseId}`, 'DELETE', undefined, {}, 90000, acct);
  return { status: r.status, data: r.data };
}

/* -------- 课程结构写操作：进程内直调 authoring/ops，不起子进程 -------- */
// 平台写结构的唯一入口是 POST /teacher/courses/{id}/authoring/ops，且 Idempotency-Key 必须在 header
// （只放 body 会 400）；改名/删除章节还要带 draft-navigation 里的 expectedLockVersion，否则 409。
// 这里做的事和 CLI 的 rename/delete 完全一样，区别只是不再 spawn 一个 node 进程。

async function navOf(courseId, acct) {
  const r = await api(`/teacher/courses/${courseId}/draft-navigation`, 'GET', undefined, {}, 90000, acct);
  const res = (r.data && r.data.result) || {};
  return { lockVersion: res.workspace && res.workspace.lockVersion, nodes: res.nodes || [] };
}

async function structureOp(courseId, body, method, acct) {
  const r = await api(`/teacher/courses/${courseId}/authoring/ops`, method, body,
    { 'Idempotency-Key': crypto.randomUUID() }, 120000, acct);
  const d = r.data;
  if (!d || d.ok !== true) {
    const detail = (d && (d.error || d.errorKind)) || ('HTTP ' + r.status);
    const err = new Error(`${method} authoring/ops 失败: ${detail}`);
    err.payload = d;
    throw err;
  }
  return d.result || {};
}

async function nodeOp(a) {
  const action = a.action;
  const courseId = a.courseId;
  const acct = a.acct;
  if (!courseId) throw new Error('缺少 courseId');
  switch (action) {
    case 'rename': {
      if (!a.courseNodeId) throw new Error('rename 需要 courseNodeId');
      if (!a.title) throw new Error('rename 需要 title');
      const nav = await navOf(courseId, acct);
      const r = await structureOp(courseId,
        { action: 'rename-node', courseNodeId: a.courseNodeId, expectedLockVersion: nav.lockVersion, title: a.title },
        'POST', acct);
      // 回读自证：接口说成功不等于页面变了，顺手把新名字和 lockVersion 一起回给 AI
      const after = await navOf(courseId, acct);
      const n = after.nodes.find(x => x.courseNodeId === a.courseNodeId);
      return {
        ok: true, action, courseNodeId: a.courseNodeId,
        新名: n ? (n.title || n.moduleTitle) : null,
        改名生效: !!(n && (n.title || n.moduleTitle) === a.title),
        lockVersion: after.lockVersion, raw: r
      };
    }
    case 'create-chapter': {
      if (!a.title) throw new Error('create-chapter 需要 title');
      const r = await structureOp(courseId, { action: 'create-chapter', title: a.title }, 'POST', acct);
      return { ok: true, action, result: r };
    }
    case 'create-section': {
      if (!a.parentNodeId) throw new Error('create-section 需要 parentNodeId（所属章 id）');
      if (!a.title) throw new Error('create-section 需要 title');
      const r = await structureOp(courseId, { action: 'create-section', chapterId: a.parentNodeId, title: a.title }, 'POST', acct);
      return { ok: true, action, result: r };
    }
    case 'create-module': {
      if (!a.parentNodeId) throw new Error('create-module 需要 parentNodeId');
      if (!a.moduleType) throw new Error('create-module 需要 moduleType（如 reach-deck / reach-quiz）');
      if (!a.title) throw new Error('create-module 需要 title');
      const r = await structureOp(courseId,
        { action: 'create-module', moduleType: a.moduleType, parentNodeId: a.parentNodeId, title: a.title },
        'POST', acct);
      return { ok: true, action, result: r };
    }
    case 'delete': {
      if (!a.courseNodeId) throw new Error('delete 需要 courseNodeId');
      const nav = await navOf(courseId, acct);
      const n = nav.nodes.find(x => x.courseNodeId === a.courseNodeId);
      if (!n) throw new Error('找不到节点 ' + a.courseNodeId);
      if (n.nodeType === 'module') {
        const r = await structureOp(courseId, { action: 'remove-module', courseNodeId: a.courseNodeId }, 'POST', acct);
        return { ok: true, action: 'remove-module', courseNodeId: a.courseNodeId, raw: r };
      }
      // 平台对非空章/节不报 not_empty，而是静默级联删除整棵子树（实测 FAIL-005）。
      // 这里先数子树，非空就拒绝，必须显式 cascade:true 才放行。
      const children = [];
      const walk = id => nav.nodes.filter(x => (x.parentNodeId || null) === id)
        .forEach(c => { children.push(c); walk(c.courseNodeId); });
      walk(a.courseNodeId);
      if (children.length && a.cascade !== true) {
        return {
          ok: false,
          refused: `该${n.nodeType === 'chapter' ? '章' : '节'}下还有 ${children.length} 个节点，平台会静默级联删除`,
          courseNodeId: a.courseNodeId,
          title: n.title || n.moduleTitle,
          children: children.map(c => ({ courseNodeId: c.courseNodeId, type: c.nodeType, title: c.moduleTitle || c.title || '(无标题)' })),
          提示: '确认要连这些子节点一起删，再调一次并传 cascade:true'
        };
      }
      const r = await structureOp(courseId,
        { courseNodeId: a.courseNodeId, expectedLockVersion: nav.lockVersion }, 'DELETE', acct);
      return { ok: true, action: 'delete', courseNodeId: a.courseNodeId, deletedChildren: children.length, raw: r };
    }
    case 'publish': {
      if (!a.courseNodeId) throw new Error('publish 需要 courseNodeId');
      const r = await structureOp(courseId, { action: 'publish-module', courseNodeId: a.courseNodeId }, 'POST', acct);
      return { ok: true, action: 'publish-module', courseNodeId: a.courseNodeId, raw: r };
    }
    case 'unpublish': {
      if (!a.courseNodeId) throw new Error('unpublish 需要 courseNodeId');
      const nav = await navOf(courseId, acct);
      const n = nav.nodes.find(x => x.courseNodeId === a.courseNodeId);
      if (!n) throw new Error('找不到节点 ' + a.courseNodeId);
      const pub = n.moduleCurrentPublishedVersionId;
      if (!pub) throw new Error('该模块没有已发布版本，无需下架');
      const r = await structureOp(courseId, {
        action: 'unpublish-module', courseNodeId: a.courseNodeId,
        expectedPublishedVersionId: pub, expectedModuleLockVersion: n.moduleLockVersion
      }, 'POST', acct);
      return { ok: true, action: 'unpublish-module', courseNodeId: a.courseNodeId, raw: r };
    }
    default:
      throw new Error('没有这个 action：' + action);
  }
}

/* -------- 课件读写：进程内直调 download / postFile，不起子进程 -------- */
// 课件文档是几 MB 的大 JSON。桥用 download 落盘、postFile 上传文件来搬运，
// 正好绕开 stdio 单行消息的长度风险，所以这条路径比 reach_cli 更该走进程内。
// 逻辑与 tools/deck.js 一致，区别只是不再 spawn 那个脚本。

function deckQs(ids) {
  const p = new URLSearchParams({
    organizationId: ids.organizationId,
    courseId: ids.courseId,
    courseWorkspaceType: ids.courseWorkspaceType,
    courseNodeId: ids.courseNodeId,
    moduleId: ids.moduleId,
    moduleVersionId: ids.moduleVersionId
  });
  if (ids.moduleTitle) p.set('moduleTitle', ids.moduleTitle);
  return p.toString();
}

async function deckIds(courseId, courseNodeId, acct) {
  const nav = await navOf(courseId, acct);
  const n = nav.nodes.find(x => x.courseNodeId === courseNodeId);
  if (!n) throw new Error('课程里找不到节点 ' + courseNodeId);
  const ids = {
    organizationId: n.moduleOrganizationId,
    courseId,
    courseWorkspaceType: 'draft',
    courseNodeId,
    moduleId: n.moduleId,
    moduleVersionId: n.moduleVersionId,
    moduleTitle: n.title || n.moduleTitle || undefined
  };
  if (!ids.organizationId || !ids.moduleId || !ids.moduleVersionId) {
    throw new Error(`这个节点不是课件模块，没有 moduleId/moduleVersionId（nodeType=${n.nodeType} moduleType=${n.moduleType || '-'}）`);
  }
  return ids;
}

async function deckRead(ids, acct) {
  fs.mkdirSync(CACHE, { recursive: true });
  const sink = path.join(CACHE, `deck-${ids.courseNodeId}.json`);
  await callBridge('download', {
    path: `/api/reach-deck/workspace/materialized-document?${deckQs(ids)}`,
    sink,
    maxMs: 120000
  }, acct);
  const raw = fs.readFileSync(sink, 'utf8');
  const j = JSON.parse(raw);
  if (!j.document || j.document.schemaVersion !== 'reach-deck-document/v2') {
    throw new Error('拿到的不是 reach-deck-document/v2：' + raw.slice(0, 200));
  }
  return { json: j, file: sink, bytes: Buffer.byteLength(raw) };
}

const walkDeckText = (node, fn) => {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { node.forEach(n => walkDeckText(n, fn)); return; }
  if (node.type === 'text' && typeof node.text === 'string') fn(node);
  for (const k of Object.keys(node || {})) {
    if (k === 'text' && typeof node[k] === 'string') { if (node.type !== 'text') fn(node, k); continue; }
    walkDeckText(node[k], fn);
  }
};

function deckSlideBoxes(slide) {
  const out = [];
  for (const el of (slide && slide.elements) || []) {
    let buf = '';
    const walk = n => {
      if (!n || typeof n !== 'object') return;
      if (Array.isArray(n)) return n.forEach(walk);
      if (n.type === 'text' && typeof n.text === 'string') buf += n.text;
      for (const k of Object.keys(n)) walk(n[k]);
    };
    walk(el.text && el.text.doc);
    if (buf.trim()) out.push({ id: el.id, ariaLabel: el.ariaLabel || '', text: buf });
  }
  return out;
}

function deckCountLeft(doc, from) {
  let n = 0;
  for (const ns of doc.nativeSlides || []) {
    walkDeckText(ns.slide, x => { if (typeof x.text === 'string' && x.text.includes(from)) n++; });
  }
  return n;
}

async function deckWrite(ids, document, mat, acct) {
  fs.mkdirSync(CACHE, { recursive: true });
  const bodyFile = path.join(CACHE, `body-${ids.courseNodeId}.json`);
  fs.writeFileSync(bodyFile, JSON.stringify({
    document,
    expectedDraftRevision: mat.draftRevision,
    expectedContentDigest: mat.contentDigest
  }));
  return await callBridge('postFile', {
    path: `/api/reach-deck/workspace/rematerialize?${deckQs(ids)}`,
    file: bodyFile,
    method: 'POST',
    maxMs: 240000
  }, acct);
}

async function deckTexts(a) {
  if (!a.courseId || !a.courseNodeId) throw new Error('需要 courseId 和 courseNodeId');
  const ids = await deckIds(a.courseId, a.courseNodeId, a.acct);
  const { json, bytes } = await deckRead(ids, a.acct);
  const doc = json.document;
  const pages = [];
  doc.pages.forEach((p, i) => {
    const no = i + 1;
    if (a.page && no !== a.page) return;
    const ns = (doc.nativeSlides || []).find(s => s.pageId === p.pageId);
    pages.push({ page: no, title: p.title, pageId: p.pageId, boxes: ns ? deckSlideBoxes(ns.slide) : [] });
  });
  return {
    节点: ids.moduleTitle, moduleVersionId: ids.moduleVersionId, 文档字节: bytes,
    总页数: doc.pages.length, pages
  };
}

async function deckReplace(a) {
  if (!a.courseId || !a.courseNodeId) throw new Error('需要 courseId 和 courseNodeId');
  if (typeof a.find !== 'string' || !a.find) throw new Error('需要 find（要替换的旧文字）');
  if (typeof a.replace !== 'string') throw new Error('需要 replace（新文字，可空串=删除）');
  const ids = await deckIds(a.courseId, a.courseNodeId, a.acct);
  const { json } = await deckRead(ids, a.acct);
  const doc = json.document;
  const targets = a.page ? [doc.pages[a.page - 1]] : doc.pages;
  if (!targets.length || !targets[0]) throw new Error('页码超出范围：' + a.page);
  const targetIds = new Set(targets.map(p => p.pageId));

  let hits = 0;
  const pagesHit = new Set();
  for (const ns of doc.nativeSlides || []) {
    if (!targetIds.has(ns.pageId)) continue;
    walkDeckText(ns.slide, n => {
      if (typeof n.text === 'string' && n.text.includes(a.find)) {
        n.text = n.text.split(a.find).join(a.replace);
        hits++; pagesHit.add(ns.pageId);
      }
    });
  }
  if (!hits) return { ok: false, 命中: 0, 说明: '没有匹配到这段文字，未改动' };
  if (a.dry) return { ok: true, dry: true, 命中: hits, 涉及页: pagesHit.size, 说明: '只预览，没有写入' };

  const r = await deckWrite(ids, doc, json.materialization, a.acct);
  // 回读复核：确认替换真的落库、残留为 0
  const again = await deckRead(ids, a.acct);
  return {
    ok: true, 命中: hits, 涉及页: pagesHit.size,
    回写: { status: r.status, sentBytes: r.sentBytes },
    复核: {
      digest: String(again.json.materialization.contentDigest || '').slice(0, 12),
      残留: deckCountLeft(again.json.document, a.find)
    }
  };
}

/* -------- 分发 -------- */

async function call(name, a) {
  switch (name) {
    case 'reach_whoami':
      // 带 acct 就查那个槽的身份；不带就查默认槽
      return await bridgeGet('/whoami' + (a.acct ? '?acct=' + encodeURIComponent(a.acct) : ''));
    case 'reach_accounts': {
      const r = await getAccounts();
      const slots = r.conns || r.accounts || [];
      return {
        mode: r.mode,
        count: slots.length,
        accounts: slots.map(s => ({
          acct: s.id, 账号: s.label || s.name || '（未识别）', 机构: s.org || '',
          已登录: !!s.authed, 存活: !!s.alive, 可删: !!s.deletable
        })),
        用法: '只有一个已登录账号时不用管 acct，直接调其它工具；有多个已登录账号时，按老师说的账号名挑对应的 acct 填进去。老师没说清是哪个账号、又要写数据（发布/删除/导入），先问，别猜。不传 acct 走默认槽（已登录且最近接入的那个）。'
      };
    }
    case 'reach_cli':
      return await runCli(a.cmd, a.args, a.acct);
    case 'reach_api':
      return await api(a.path, a.method || 'GET', a.body, a.headers, 90000, a.acct);
    case 'reach_dom': {
      const p = { kind: a.kind || 'text', maxChars: a.maxChars || 20000, timeout: 60000 };
      if (a.url) Object.assign(p, { url: a.url });
      return await callBridge('dom', p, a.acct);
    }
    case 'reach_tree': {
      const r = await api(`/teacher/courses/${a.courseId}/draft-navigation`, 'GET', undefined, {}, 90000, a.acct);
      const res = r.data?.result || {};
      return {
        lockVersion: res.workspace?.lockVersion,
        nodes: (res.nodes || []).map(n => ({
          courseNodeId: n.courseNodeId, parent: n.parentNodeId, type: n.nodeType,
          title: n.title || n.moduleTitle, sortKey: n.sortKey,
          moduleId: n.moduleId, moduleVersionId: n.moduleVersionId, moduleType: n.moduleType
        }))
      };
    }
    case 'reach_quiz_draft':
      return await quizDraft(a);
    case 'reach_quiz_patch':
      return await quizPatch(a);
    case 'reach_deck_texts':
      return await deckTexts(a);
    case 'reach_deck_replace':
      return await deckReplace(a);
    case 'reach_structure': {
      const args = [a.action, ...(a.courseId ? [a.courseId] : []), ...(a.args || [])];
      return await runTool('structure.js', args, a.acct);
    }
    case 'reach_node_op':
      return await nodeOp(a);
    case 'reach_prep_list':
      return await prepList(a);
    case 'reach_prep_new':
      return await prepNew(a);
    case 'reach_prep_get':
      return await prepGet(a);
    case 'reach_prep_apply':
      return await prepApply(a);
    case 'reach_prep_delete':
      return await prepDelete(a);
    default:
      throw new Error('没有这个工具：' + name);
  }
}

/* -------- 写操作串行队列 -------- */
// 平台写结构是乐观锁（authoring/ops 要 expectedLockVersion），两条写请求同时飞进来，
// 后一条必然 "course structure was modified; reload and retry"。
// 客户端并行发 tools/call 很常见，所以写类工具在这里排队，读类不受影响。
const WRITE_TOOLS = new Set([
  'reach_node_op', 'reach_structure', 'reach_prep_apply', 'reach_quiz_patch', 'reach_deck_replace'
]);
let writeChain = Promise.resolve();
function serializeWrite(fn) {
  const next = writeChain.then(fn, fn);
  writeChain = next.catch(() => { });
  return next;
}

function reply(id, result, error) {
  const msg = error
    ? { jsonrpc: '2.0', id, error: { code: -32000, message: String(error.message || error) } }
    : { jsonrpc: '2.0', id, result };
  process.stdout.write(JSON.stringify(msg) + '\n');
}

async function dispatch(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    return reply(id, {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'reach-bridge', version: '0.2.0' }
    });
  }
  if (method === 'notifications/initialized' || method === 'initialized') return;
  if (method === 'ping') return reply(id, {});
  if (method === 'tools/list') return reply(id, { tools: TOOLS });
  if (method === 'tools/call') {
    const name = params && params.name;
    const args = (params && params.arguments) || {};
    try {
      const out = WRITE_TOOLS.has(name)
        ? await serializeWrite(() => call(name, args))
        : await call(name, args);
      return reply(id, { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] });
    } catch (e) {
      return reply(id, { content: [{ type: 'text', text: '调用失败: ' + String(e.message || e) }], isError: true });
    }
  }
  if (id !== undefined) reply(id, null, new Error('未知方法: ' + method));
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch (e) { continue; }
    dispatch(msg).catch(e => { if (msg && msg.id !== undefined) reply(msg.id, null, e); });
  }
});
