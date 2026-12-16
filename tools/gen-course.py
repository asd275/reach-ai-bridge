# -*- coding: utf-8 -*-
"""
3.5 从零生成课件的底层脚本（全程走接口，不点编辑器 UI）

链路（实抓自平台前端 v4 生成器）：
  1. POST /api/reach-deck/workspace?<qs>                {source, generationLanguage, systemLanguage, webSearch, acceptMaterialWarnings}
     （可选先 POST /tools/material-prepare 做素材预处理，返回 preparationId 再带进 body）
  2. POST /api/reach-deck/generation/lesson-plan?<qs>   {expectedDraftRevision}
     → 轮询 GET /api/reach-deck/generation/<jobId>?<qs>，完成后 GET .../result?<qs> 取 lesson-plan
  3. POST /api/reach-deck/workspace/adopt/lesson-plan?<qs>  {lessonPlan}     （3.5.2 核对教学设计后采纳）
  4. POST /api/reach-deck/generation/page-outline?<qs>   {expectedDraftRevision, enabledSceneTypes}
     → 轮询同上，结果落 GET /workspace/outline-draft（3.5.4 分页大纲）
  5. POST /api/reach-deck/workspace/outline-draft/operations?<qs>
     {operations:[{type:'update'|'delete'|'insert'|'move',...}], expectedJobId, expectedRunId}  （3.5.5 加页等）
  6. POST /api/reach-deck/workspace/adopt/page-outline?<qs> {source:'outline-draft', expectedDraftRevision, expectedOutlineDraftRevision}
  7. POST /api/reach-deck/workspace/materialize?<qs>     {expectedDraftRevision}
     → 平台自动起 page-generation + narration-generation，轮询 /workspace 的 jobs 直到空闲

用法：
  python gen-course.py <ids.json> "<教学需求>" [--pages 6] [--no-gen] [--web]
  python gen-course.py <ids.json> --status
所有 HTTP 都在浏览器页面上下文里发（带 cookie），不需要桥。
"""
import json
import sys
import time
import uuid

from playwright.sync_api import sync_playwright

CDP = "http://127.0.0.1:9333"
PLATFORM = "teacher.reachacademy.cn"
KEYS = ["organizationId", "courseId", "courseNodeId", "moduleId", "moduleVersionId"]

JS_GET = """async ([path, qs]) => {
  const r = await fetch(path + '?' + new URLSearchParams(qs).toString(), {credentials:'include', headers:{accept:'application/json'}});
  const t = await r.text();
  let j = null; try { j = JSON.parse(t); } catch (e) { j = {raw: t.slice(0,300)}; }
  return {status: r.status, json: j};
}"""

JS_POST = """async ([path, qs, body]) => {
  const r = await fetch(path + '?' + new URLSearchParams(qs).toString(), {method:'POST', credentials:'include',
    headers:{accept:'application/json','content-type':'application/json','idempotency-key': crypto.randomUUID()},
    body: JSON.stringify(body)});
  const t = await r.text();
  let j = null; try { j = JSON.parse(t); } catch (e) { j = {raw: t.slice(0,300)}; }
  return {status: r.status, json: j};
}"""

JS_PREPARE = """async ([path, qs, source, webSearch, lang]) => {
  const fd = new FormData();
  fd.set('source', source);
  fd.set('retainedAssetIds', '[]');
  fd.set('webSearch', String(webSearch));
  fd.set('generationLanguage', lang);
  fd.set('systemLanguage', 'zh-CN');
  const r = await fetch(path + '?' + new URLSearchParams(qs).toString(), {method:'POST', credentials:'include',
    headers:{accept:'application/json','idempotency-key': crypto.randomUUID()}, body: fd});
  const t = await r.text();
  let prepId = null, err = null;
  for (const line of t.split('\\n')) {
    if (!line.trim()) continue;
    try {
      const o = JSON.parse(line);
      if (o.type === 'result') {
        if (o.status >= 200 && o.status < 300) prepId = o.result && o.result.preparationId;
        else err = JSON.stringify(o).slice(0, 300);
      }
    } catch (e) {}
  }
  return {status: r.status, preparationId: prepId, error: err, raw: t.slice(0, 240)};
}"""


class Gen:
    def __init__(self, ids_path):
        raw = json.load(open(ids_path, encoding="utf-8"))
        self.ids = dict(raw.get("ids") or raw)
        self.ids.setdefault("courseWorkspaceType", "draft")
        for k in KEYS:
            if not self.ids.get(k):
                raise SystemExit("ids.json 缺 " + k)
        self.pw = sync_playwright().start()
        self.browser = self.pw.chromium.connect_over_cdp(CDP, timeout=60000)
        self.page = next((x for x in self.browser.contexts[0].pages if PLATFORM in (x.url or "")), None)
        if self.page is None:
            raise SystemExit("浏览器里没有 %s 的页面" % PLATFORM)

    def qs(self, extra=None):
        d = {k: self.ids[k] for k in KEYS}
        d["courseWorkspaceType"] = self.ids.get("courseWorkspaceType", "draft")
        if extra:
            d.update(extra)
        return d

    def get(self, path, extra=None):
        return self.page.evaluate(JS_GET, [path, self.qs(extra)])

    def post(self, path, body, extra=None):
        return self.page.evaluate(JS_POST, [path, self.qs(extra), body])

    def prepare(self, source, web_search=False, lang="follow-system"):
        return self.page.evaluate(JS_PREPARE,
                                  ["/api/reach-deck/tools/material-prepare", self.qs(),
                                   source, bool(web_search), lang])

    # ---------- 高层动作 ----------
    def workspace(self):
        return self.get("/api/reach-deck/workspace")["json"]

    def open_editor(self):
        """新模块必须先让编辑器页面把工作区建起来，平台才会认后续的 POST /workspace"""
        url = "https://%s/teacher/courses/%s/modules/%s/reach-deck" % (
            PLATFORM, self.ids["courseId"], self.ids["courseNodeId"])
        print("打开模块页初始化工作区…", flush=True)
        self.page.goto(url, wait_until="commit", timeout=60000)
        try:
            self.page.wait_for_load_state("domcontentloaded", timeout=45000)
        except Exception:
            pass
        time.sleep(10)

    def ensure_workspace(self):
        """只 GET。平台的工作区由第一次 POST /workspace 创建（201）；
        提前 POST /workspace/blank 会让后续 POST 报 identity conflict"""
        return self.workspace()

    def wait_job(self, job_id, label="任务", timeout=900):
        t0 = time.time()
        while time.time() - t0 < timeout:
            j = self.get("/api/reach-deck/generation/%s" % job_id)["json"]
            if j.get("done"):
                return j
            print("  …%s %s progress=%s" % (label, j.get("status"), j.get("progress")), flush=True)
            time.sleep(4)
        raise SystemExit("%s 超时" % label)

    def submit(self, prompt, web_search=False, lang="follow-system", with_prep=False):
        """3.5.1 提交教学需求；若已有完成的教学设计则直接复用（省一次生成）"""
        ws = self.ensure_workspace()
        done = [j for j in ws.get("jobs", []) if j.get("kind") == "lesson-plan" and j.get("status") == "completed"]
        if done:
            job = done[-1]["jobId"]
            res = self.get("/api/reach-deck/generation/%s/result" % job)["json"]
            plan = (res.get("result") or {}).get("candidate") or {}
            print("复用已有教学设计：%s（%s 分钟，%d 章节）" % (
                plan.get("title"), plan.get("durationMinutes"), len(plan.get("sections") or [])), flush=True)
            return plan
        body = {"source": prompt, "acceptMaterialWarnings": True, "generationLanguage": lang,
                "systemLanguage": "zh-CN", "webSearch": bool(web_search)}
        if with_prep or web_search:
            prep = self.prepare(prompt, web_search, lang)
            if prep.get("preparationId"):
                body["materialPreparationId"] = prep["preparationId"]
                print("素材预处理 ->", prep["preparationId"][:20], flush=True)
            elif prep.get("error"):
                print("素材预处理跳过：", prep["error"][:120], flush=True)
        r = self.post("/api/reach-deck/workspace", body)
        if r["status"] not in (200, 201, 409):
            raise SystemExit("写入需求失败 %s %s" % (r["status"], json.dumps(r["json"])[:300]))
        print("写入需求 HTTP", r["status"], flush=True)
        rev = self.workspace()["draftRevision"]
        lp = self.post("/api/reach-deck/generation/lesson-plan", {"expectedDraftRevision": rev})
        if lp["status"] not in (200, 201, 202):
            raise SystemExit("发起教学设计失败 %s %s" % (lp["status"], json.dumps(lp["json"])[:400]))
        job = lp["json"]["jobId"]
        print("教学设计任务", job, flush=True)
        self.wait_job(job)
        res = self.get("/api/reach-deck/generation/%s/result" % job)["json"]
        plan = (res.get("result") or {}).get("candidate") or (res.get("result") or {})
        print("教学设计：%s / %s 分钟 / 目标 %d 条 / 章节 %d 个" % (
            plan.get("title"), plan.get("durationMinutes"), len(plan.get("objectives") or []),
            len(plan.get("sections") or [])), flush=True)
        return plan

    def adopt_lesson(self, plan, rev):
        """3.5.2 核对后采纳教学设计（body 必须带 expectedDraftRevision）"""
        r = self.post("/api/reach-deck/workspace/adopt/lesson-plan",
                      {"lessonPlan": plan, "expectedDraftRevision": rev})
        if r["status"] not in (200, 201):
            raise SystemExit("adopt/lesson-plan 失败 %s %s" % (r["status"], json.dumps(r["json"])[:300]))
        return self.workspace()["draftRevision"]

    def start_outline(self, rev, scene_types=("slide", "quiz", "interactive"), regenerate=False):
        """3.5.4 生成分页大纲；regenerate=True 即 3.5.6 重新生成（body 加 regenerateNonce）"""
        body = {"expectedDraftRevision": rev, "enabledSceneTypes": list(scene_types)}
        if regenerate:
            body["regenerateNonce"] = str(uuid.uuid4())
            print("重新生成大纲（新 round）", flush=True)
        r = self.post("/api/reach-deck/generation/page-outline", body)
        if r["status"] not in (200, 201, 202):
            raise SystemExit("page-outline 失败 %s %s" % (r["status"], json.dumps(r["json"])[:400]))
        job = r["json"]["jobId"]
        print("大纲任务", job, flush=True)
        self.wait_job(job, "大纲")
        return job

    def regenerate_lesson_plan(self, rev):
        """3.5.3 重新生成教学设计（同样用 regenerateNonce 开新 round）"""
        r = self.post("/api/reach-deck/generation/lesson-plan",
                      {"expectedDraftRevision": rev, "regenerateNonce": str(uuid.uuid4())})
        if r["status"] not in (200, 201, 202):
            raise SystemExit("lesson-plan 重生成失败 %s %s" % (r["status"], json.dumps(r["json"])[:400]))
        job = r["json"]["jobId"]
        self.wait_job(job, "教学设计")
        res = self.get("/api/reach-deck/generation/%s/result" % job)["json"]
        return (res.get("result") or {}).get("candidate") or {}

    def job_status(self, job_id=None):
        """3.5.7 查生成任务状态（工作区 jobs 列表 + 单任务 detail 同源）"""
        ws = self.workspace()
        rows = []
        for j in ws.get("jobs", []):
            row = dict(j)
            if job_id and j.get("jobId") != job_id:
                continue
            row["detail"] = self.get("/api/reach-deck/generation/%s" % j["jobId"])["json"].get("status") \
                if j.get("status") in ("active", "queued") else j.get("status")
            rows.append(row)
        return ws.get("draftRevision"), rows

    def outline(self, job_id=None):
        ws = self.workspace()
        if job_id is None:
            jobs = [j for j in ws.get("jobs", []) if j.get("kind") == "page-outline"]
            job_id = jobs[-1]["jobId"] if jobs else None
        if job_id is None:
            raise SystemExit("没有大纲任务")
        d = self.get("/api/reach-deck/workspace/outline-draft",
                     {"knownOutlineDraftRevision": "0", "knownRunId": ws["workspace"]["runId"]})["json"]
        return d.get("outlineDraft") or {}, d.get("outlineDraftRevision")

    def draft_ops(self, ops, job_id, run_id):
        """3.5.5 / 3.5.6 大纲增删改（insert / delete / update / move）"""
        r = self.post("/api/reach-deck/workspace/outline-draft/operations",
                      {"operations": ops, "expectedJobId": job_id, "expectedRunId": run_id})
        if r["status"] not in (200, 201):
            raise SystemExit("大纲操作失败 %s %s" % (r["status"], json.dumps(r["json"])[:400]))
        return r["json"]

    def adopt_outline(self, draft_rev, outline_rev):
        r = self.post("/api/reach-deck/workspace/adopt/page-outline",
                      {"source": "outline-draft", "expectedDraftRevision": draft_rev,
                       "expectedOutlineDraftRevision": outline_rev})
        if r["status"] not in (200, 201):
            raise SystemExit("adopt/page-outline 失败 %s %s" % (r["status"], json.dumps(r["json"])[:400]))
        return r["json"]

    def materialize(self, draft_rev):
        r = self.post("/api/reach-deck/workspace/materialize", {"expectedDraftRevision": draft_rev})
        if r["status"] not in (200, 201):
            raise SystemExit("materialize 失败 %s %s" % (r["status"], json.dumps(r["json"])[:400]))
        return r["json"]

    def wait_document(self, timeout=1500):
        t0 = time.time()
        last = ""
        while time.time() - t0 < timeout:
            ws = self.workspace()
            kinds = {"%s:%s" % (j.get("kind"), j.get("status")) for j in ws.get("jobs", [])}
            doc = self.get("/api/reach-deck/workspace/materialized-document")["json"]
            pages = (doc.get("document") or {}).get("pages") or []
            cur = "%d 页 / 任务 %s" % (len(pages), sorted(kinds))
            if cur != last:
                print("  " + cur, flush=True)
                last = cur
            busy = any(k.endswith(":active") or k.endswith(":queued") for k in kinds)
            if pages and not busy:
                return doc
            time.sleep(12)
        return self.get("/api/reach-deck/workspace/materialized-document")["json"]


def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    flags = [a for a in sys.argv[1:] if a.startswith("--")]
    if len(args) < 1:
        raise SystemExit(__doc__)
    g = Gen(args[0])
    pages_limit = None
    for f in flags:
        if f.startswith("--pages="):
            pages_limit = int(f.split("=", 1)[1])

    if "--status" in flags or (len(args) < 2 and "--finalize" not in flags):
        ws = g.workspace()
        print("draftRevision", ws.get("draftRevision"))
        for j in ws.get("jobs", []):
            print(" job", j.get("kind"), j.get("status"), (j.get("jobId") or "")[:34])
        doc = g.get("/api/reach-deck/workspace/materialized-document")["json"]
        ps = (doc.get("document") or {}).get("pages") or []
        print("文档 %d 页，digest %s" % (len(ps), ((doc.get("materialization") or {}).get("contentDigest") or "")[:10]))
        for p in ps:
            print("  ", p.get("order"), p.get("sceneType"), p.get("title"))
        return

    if "--regen-lesson" in flags:
        rev, rows = g.job_status()
        plan = g.regenerate_lesson_plan(rev)
        print("新教学设计：%s（%s 分钟，%d 章节）" % (
            plan.get("title"), plan.get("durationMinutes"), len(plan.get("sections") or [])))
        return

    if "--regen-outline" in flags:
        rev, rows = g.job_status()
        job = g.start_outline(rev, regenerate=True)
        draft, drev = g.outline(job)
        pages = (draft.get("outline") or {}).get("pages") or []
        print("新大纲 round %s，%d 页（outlineRevision %s）" % (draft.get("round"), len(pages), drev))
        for p in pages[:12]:
            print("  ", p.get("order"), p.get("sceneType"), p.get("title"))
        return

    if "--finalize" in flags:
        # 只做 3.5.4 采纳大纲 + materialize + 等生成（配合手工 ops 之后用）
        draft, drev = g.outline()
        pages = (draft.get("outline") or {}).get("pages") or []
        print("当前大纲 %d 页（outlineRevision %s）" % (len(pages), drev), flush=True)
        for p in pages:
            print("  ", p.get("order"), p.get("sceneType"), p.get("title"))
        draft_rev = g.workspace()["draftRevision"]
        g.adopt_outline(draft_rev, drev)
        draft_rev = g.workspace()["draftRevision"]
        g.materialize(draft_rev)
        doc = g.wait_document()
        ps = (doc.get("document") or {}).get("pages") or []
        print("完成：%d 页，%d 张幻灯片，digest %s" % (
            len(ps), len((doc.get("document") or {}).get("nativeSlides") or []),
            ((doc.get("materialization") or {}).get("contentDigest") or "")[:12]))
        return

    prompt = args[1]
    plan = g.submit(prompt, web_search="--web" in flags)
    if "--no-gen" in flags:
        return
    rev = g.workspace()["draftRevision"]
    rev = g.adopt_lesson(plan, rev)
    print("已采纳教学设计，draftRevision", rev, flush=True)
    job = g.start_outline(rev)
    draft, drev = g.outline(job)
    pages = (draft.get("outline") or {}).get("pages") or []
    print("大纲 %d 页（outlineRevision %s）" % (len(pages), drev), flush=True)
    for p in pages[:12]:
        print("  ", p.get("order"), p.get("sceneType"), p.get("title"))

    if "--stop-outline" in flags:
        print("已停在大纲阶段（job %s / run %s，outlineRevision %s）" % (
            draft.get("jobId"), draft.get("runId"), drev), flush=True)
        return

    if pages_limit and len(pages) > pages_limit:
        ops = [{"type": "delete", "pageId": p["id"]} for p in pages[pages_limit:]]
        g.draft_ops(ops, draft["jobId"], draft["runId"])
        print("已裁到 %d 页" % pages_limit, flush=True)
        draft, drev = g.outline(job)
        pages = (draft.get("outline") or {}).get("pages") or []

    draft_rev = g.workspace()["draftRevision"]
    g.adopt_outline(draft_rev, drev)
    draft_rev = g.workspace()["draftRevision"]
    g.materialize(draft_rev)
    print("已采纳大纲并 materialize，等页面生成…", flush=True)
    doc = g.wait_document()
    ps = (doc.get("document") or {}).get("pages") or []
    print("完成：%d 页，%d 张幻灯片，digest %s" % (
        len(ps), len((doc.get("document") or {}).get("nativeSlides") or []),
        ((doc.get("materialization") or {}).get("contentDigest") or "")[:12]))


if __name__ == "__main__":
    main()
