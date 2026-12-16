# -*- coding: utf-8 -*-
"""批量导入 会考 文件夹下所有 PPTX 到指定课件，逐文件计时。"""
import base64, glob, json, os, sys, time, uuid
from playwright.sync_api import sync_playwright

IDS = json.load(open(r"E:\插件\_run\batch-ids.json", encoding="utf-8"))["ids"]
DIR = r"C:\Users\Administrator\Desktop\会考"

JS = r"""
async ({b64, name, ids, key, mode, after}) => {
  const qs = new URLSearchParams({
    organizationId: ids.organizationId, courseId: ids.courseId,
    courseWorkspaceType: 'draft', courseNodeId: ids.courseNodeId,
    moduleId: ids.moduleId, moduleVersionId: ids.moduleVersionId
  }).toString();
  const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
  const file = new File([bytes], name, { type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' });
  const mk = (f) => { const fd = new FormData(); fd.append('file', file, name); for (const [k, v] of Object.entries(f)) fd.append(k, String(v)); return fd; };
  const readNd = async (resp) => {
    const text = await resp.text();
    const lines = text.split('\n').map(s => s.trim()).filter(Boolean).map(s => { try { return JSON.parse(s); } catch { return null; } }).filter(Boolean);
    const r = lines.find(o => o.type === 'result');
    const e = lines.find(o => o.type === 'error');
    return { r: r && (r.result || r), e, raw: text.slice(0, 200) };
  };
  const t = () => performance.now();
  const req = { mode, ...(mode === 'insert-after' ? { afterPageId: after } : {}) };

  const p0 = t();
  const p1 = await fetch(`/api/reach-deck/imports/pptx/preflight?${qs}`, {
    method: 'POST', headers: { 'idempotency-key': key, accept: 'application/json' }, body: mk(req)
  });
  const pr = await readNd(p1);
  const preMs = t() - p0;
  if (!pr.r) return { stage: 'preflight', status: p1.status, preMs, raw: pr.raw };
  const pf = pr.r;
  const info = { canApply: pf.canApply, canApplyDegraded: pf.canApplyDegraded, slideCount: pf.summary && pf.summary.slideCount,
                 assetCount: pf.summary && pf.summary.assetCount,
                 diagnostics: ((pf.capabilities && pf.capabilities.diagnostics) || []).map(d => d.code + ':' + d.severity).slice(0, 6) };

  const fields = { ...req, sourceDigest: pf.sourceDigest,
    mappingSchemaVersion: pf.mapping && pf.mapping.schemaVersion,
    mappingGeneratedAt: pf.mapping && pf.mapping.generatedAt,
    profileDigest: pf.mapping && pf.mapping.profileDigest,
    candidateDigest: pf.mapping && pf.mapping.candidateDigest,
    mediaDigest: pf.mapping && pf.mapping.mediaDigest };
  if (pf.targetIdentity) { fields.targetDraftRevision = pf.targetIdentity.draftRevision; fields.targetContentDigest = pf.targetIdentity.contentDigest; }
  if (!pf.canApply && pf.canApplyDegraded) fields.acceptDegraded = 1;

  const a0 = t();
  const p2 = await fetch(`/api/reach-deck/imports/pptx/apply?${qs}`, {
    method: 'POST', headers: { 'idempotency-key': key, accept: 'application/json' }, body: mk(fields)
  });
  const ar = await readNd(p2);
  const applyMs = t() - a0;
  const doc = ar.r && ar.r.document;
  return { stage: 'apply', status: p2.status, preMs, applyMs, preflight: info,
           result: ar.r && { status: ar.r.status, generation: ar.r.generation },
           pages: doc && doc.pages && doc.pages.length,
           lastPageId: doc && doc.pages && doc.pages[doc.pages.length - 1] && doc.pages[doc.pages.length - 1].pageId,
           error: ar.e || null, raw: ar.raw };
}
"""

files = sorted(glob.glob(os.path.join(DIR, "*.pptx")))
print(f"共 {len(files)} 个文件")

rows = []
with sync_playwright() as p:
    b = p.chromium.connect_over_cdp("http://127.0.0.1:9333")
    pg = b.contexts[0].pages[0]
    pg.goto("https://teacher.reachacademy.cn/teacher", wait_until="domcontentloaded", timeout=60000)
    pg.wait_for_timeout(1500)

    after = None
    for i, f in enumerate(files, 1):
        size_mb = os.path.getsize(f) / 1024 / 1024
        mode = "create" if after is None else "insert-after"
        b64 = base64.b64encode(open(f, "rb").read()).decode()
        t0 = time.time()
        try:
            out = pg.evaluate(JS, {"b64": b64, "name": os.path.basename(f), "ids": IDS,
                                   "key": str(uuid.uuid4()), "mode": mode, "after": after})
        except Exception as e:
            out = {"stage": "exception", "err": str(e)[:200]}
        wall = time.time() - t0
        ok = out.get("stage") == "apply" and out.get("status") == 200
        if ok and out.get("lastPageId"):
            after = out["lastPageId"]
        row = {"n": i, "file": os.path.basename(f), "mb": round(size_mb, 2), "mode": mode,
               "wall_s": round(wall, 2), "pre_ms": round(out.get("preMs", 0)), "apply_ms": round(out.get("applyMs", 0)),
               "slides": (out.get("preflight") or {}).get("slideCount"), "pages_after": out.get("pages"),
               "ok": ok, "err": None if ok else (out.get("error") or out.get("raw") or out.get("err"))}
        rows.append(row)
        print(f"[{i}/{len(files)}] {row['file'][:42]:42s} {row['mb']:5.2f}MB {row['wall_s']:6.2f}s "
              f"slides={row['slides']} pages={row['pages_after']} {'OK' if ok else 'FAIL: ' + str(row['err'])[:120]}")

json.dump(rows, open(r"E:\插件\_run\batch-result.json", "w", encoding="utf-8"), ensure_ascii=False, indent=1)
tot = sum(r["wall_s"] for r in rows)
print(f"\n合计 {tot:.1f}s，成功 {sum(1 for r in rows if r['ok'])}/{len(rows)}，最终页数 {rows[-1]['pages_after']}")
