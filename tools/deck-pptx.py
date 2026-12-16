#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""PPTX 底层导入（不经过编辑器 UI）

为什么不走桥：桥的 /tool/upload 直传 multipart 时，平台会在 apply 阶段回 409
"The target Reach Deck changed after PPTX preflight"（预检和应用无法配对）。
在页面上下文里用 fetch 发同样的两份表单，apply 直接 200 applied。
所以这里借 CDP 接管常驻宿主浏览器，在页面里发请求 —— 仍是纯接口调用，没有点击。

用法:
  python deck-pptx.py <ids.json> <file.pptx> [--mode insert-after|create] [--after <pageId>]

前置: 宿主浏览器带 --remote-debugging-port=9333 且已登录（host.py 已内置）
"""
import argparse, base64, json, sys, uuid, urllib.request

IDS_KEYS = ("organizationId", "courseId", "courseNodeId", "moduleId", "moduleVersionId")

JS_TEMPLATE = r"""
async ({b64, name, ids, key, mode, after}) => {
  const qs = new URLSearchParams({
    organizationId: ids.organizationId, courseId: ids.courseId,
    courseWorkspaceType: ids.courseWorkspaceType || 'draft', courseNodeId: ids.courseNodeId,
    moduleId: ids.moduleId, moduleVersionId: ids.moduleVersionId
  }).toString();
  const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
  const file = new File([bytes], name, { type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' });
  const mk = (fields) => { const f = new FormData(); f.append('file', file, name); for (const [k, v] of Object.entries(fields)) f.append(k, String(v)); return f; };
  const readNd = async (resp) => {
    const text = await resp.text();
    const lines = text.split('\n').map(s => s.trim()).filter(Boolean).map(s => { try { return JSON.parse(s); } catch { return null; } }).filter(Boolean);
    const r = lines.find(o => o.type === 'result');
    const e = lines.find(o => o.type === 'error');
    return { r: r && (r.result || r), e, raw: text.slice(0, 400) };
  };
  const req = { mode, ...(mode === 'insert-after' ? { afterPageId: after } : {}) };
  const p1 = await fetch(`/api/reach-deck/imports/pptx/preflight?${qs}`, {
    method: 'POST', headers: { 'idempotency-key': key, accept: 'application/json' }, body: mk(req)
  });
  const pr = await readNd(p1);
  if (!pr.r) return { stage: 'preflight', status: p1.status, raw: pr.raw };
  const pf = pr.r;
  const info = { canApply: pf.canApply, canApplyDegraded: pf.canApplyDegraded, summary: pf.summary,
                 diagnostics: (pf.capabilities && pf.capabilities.diagnostics || []).slice(0, 5) };
  if (!pf.canApply && !pf.canApplyDegraded) return { stage: 'preflight', status: p1.status, preflight: info, stop: '不可应用' };
  if (!pf.mapping) return { stage: 'preflight', status: p1.status, preflight: info, stop: '预检没有返回 mapping' };

  const fields = {
    ...req,
    sourceDigest: pf.sourceDigest,
    mappingSchemaVersion: pf.mapping.schemaVersion,
    mappingGeneratedAt: pf.mapping.generatedAt,
    profileDigest: pf.mapping.profileDigest,
    candidateDigest: pf.mapping.candidateDigest,
    mediaDigest: pf.mapping.mediaDigest
  };
  if (pf.targetIdentity) {
    fields.targetDraftRevision = pf.targetIdentity.draftRevision;
    fields.targetContentDigest = pf.targetIdentity.contentDigest;
  }
  if (!pf.canApply && pf.canApplyDegraded) fields.acceptDegraded = 1;

  const p2 = await fetch(`/api/reach-deck/imports/pptx/apply?${qs}`, {
    method: 'POST', headers: { 'idempotency-key': key, accept: 'application/json' }, body: mk(fields)
  });
  const ar = await readNd(p2);
  return { stage: 'apply', status: p2.status, preflight: info,
           result: ar.r && { status: ar.r.status, generation: ar.r.generation },
           error: ar.e || null, raw: ar.raw };
}
"""


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("ids")
    ap.add_argument("pptx")
    ap.add_argument("--mode", default="insert-after", choices=["insert-after", "create"])
    ap.add_argument("--after", default=None)
    ap.add_argument("--cdp", default="http://127.0.0.1:9333")
    a = ap.parse_args()

    ids = json.load(open(a.ids, encoding="utf-8")).get("ids") or json.load(open(a.ids, encoding="utf-8"))
    missing = [k for k in IDS_KEYS if k not in ids]
    if missing:
        sys.exit("ids.json 缺字段: " + ", ".join(missing))
    if a.mode == "insert-after" and not a.after:
        sys.exit("insert-after 必须给 --after <pageId>")

    # 只在宿主浏览器已经开着时才连，避免自起一个空会话
    try:
        urllib.request.urlopen(a.cdp + "/json/version", timeout=5).read()
    except Exception as e:
        sys.exit("CDP 不可用（宿主浏览器没带调试端口？）: %s" % e)

    from playwright.sync_api import sync_playwright
    b64 = base64.b64encode(open(a.pptx, "rb").read()).decode()
    with sync_playwright() as p:
        b = p.chromium.connect_over_cdp(a.cdp)
        pg = b.contexts[0].pages[0]
        pg.goto("https://teacher.reachacademy.cn/teacher", wait_until="domcontentloaded", timeout=60000)
        pg.wait_for_timeout(1200)
        out = pg.evaluate(JS_TEMPLATE, {"b64": b64, "name": a.pptx.split("\\")[-1], "ids": ids,
                                        "key": str(uuid.uuid4()), "mode": a.mode, "after": a.after})
    print(json.dumps(out, ensure_ascii=False)[:1500])
    if out.get("stage") == "apply" and out.get("status") == 200:
        sys.exit(0)
    sys.exit(2)


if __name__ == "__main__":
    main()
