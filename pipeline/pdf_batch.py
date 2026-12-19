#!/usr/bin/env python
"""
PDF 试卷 -> 平台测验模块 的批量编排器。

职责：目录进，模块出。每一步留痕、可断点续跑、失败隔离。

阶段（每卷独立推进，卷间串行）：
  PROBED      probe 判型（A 文字层 / B 文字层+公式位图 / C 扫描）
  PAGED       渲 2x 页图 + pages.json（给我读图用）
  WAIT_DRAFT  缺题稿，等我把 drafts/<卷名>.json 写出来
  BUILT       题稿编译成 spec.json，三道闸（裸字母数字 / ansrc / 图配额）通过
  MODULE      平台里建好测验模块，拿到 nodeId
  IMPORTED    逐题写入完成（含图片两笔转存）
  PUBLISHED   发布，拿到 contentDigest / draftModuleVersionId
  VERIFIED    回读统计（题数 / inlineMath / 图）+ KaTeX 严格校验
  FAILED      某一步失败，原因记入报告，不影响其他卷

用法：
  python pipeline/pdf_batch.py run <pdf目录> --course <课程id> --chapter <章节节点id>
         [--drafts <题稿目录>] [--workdir <工作目录>] [--only 卷名] [--dry]
  python pipeline/pdf_batch.py report <工作目录>
"""
import argparse
import json
import os
import shutil
import subprocess
import sys
import time

PIPE_DIR = os.path.dirname(os.path.abspath(__file__))
PACK = os.path.join(PIPE_DIR, "pdf_quiz_pack.py")
IMPORTER = os.path.join(PIPE_DIR, "pdf-quiz-import.js")
HELPER = os.path.join(PIPE_DIR, "pdf-batch-node.js")
NODE = os.environ.get("PDF_BATCH_NODE") or (
    r"C:\Users\Administrator\AppData\Local\Doubao\User Data\sandbox_runtime\bases"
    r"\ca52cca8393ceb2a8741a52854fa7fa0\node\node.exe"
)
KATEX_CHECK = os.environ.get("PDF_BATCH_KATEX")  # 可选：_run/check_draft_katex.js
# 跑 pdf_quiz_pack 的解释器（需要 fitz），与跑编排器的解释器可以不同
PACK_PY = os.environ.get("PDF_BATCH_PYTHON") or sys.executable

STAGES = ["PROBED", "PAGED", "WAIT_DRAFT", "BUILT", "MODULE",
          "IMPORTED", "PUBLISHED", "VERIFIED"]
DONE_STAGE = "VERIFIED"


def log(msg):
    print(msg, flush=True)


def child_env():
    e = dict(os.environ)
    e["PYTHONIOENCODING"] = "utf-8"
    e["ELECTRON_RUN_AS_NODE"] = "1"
    return e


def run(cmd, timeout=None):
    """跑一条命令，返回 (code, stdout, stderr, 秒数)。"""
    t0 = time.time()
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8",
                           errors="replace", timeout=timeout, env=child_env())
        return p.returncode, p.stdout or "", p.stderr or "", round(time.time() - t0, 2)
    except subprocess.TimeoutExpired:
        return 124, "", f"超时 {timeout}s", round(time.time() - t0, 2)
    except FileNotFoundError as ex:
        return 127, "", f"找不到可执行文件: {ex}", 0.0


def tail(text, n=400):
    t = " ".join((text or "").split())
    return t[-n:]


def load_json(path):
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def save_json(path, data):
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=1)


class Batch:
    def __init__(self, pdf_dir, course, chapter, drafts, workdir, dry=False):
        self.pdf_dir = os.path.abspath(pdf_dir)
        self.course = course
        self.chapter = chapter
        self.drafts = os.path.abspath(drafts)
        self.workdir = os.path.abspath(workdir)
        self.dry = dry
        self.manifest_path = os.path.join(self.workdir, "manifest.json")
        os.makedirs(self.workdir, exist_ok=True)
        self.manifest = load_json(self.manifest_path) if os.path.exists(self.manifest_path) else {
            "course": course, "chapter": chapter, "createdAt": time.strftime("%Y-%m-%d %H:%M:%S"),
            "items": {}}
        self.manifest["course"], self.manifest["chapter"] = course, chapter

    def save(self):
        save_json(self.manifest_path, self.manifest)

    def item(self, stem):
        return self.manifest["items"].setdefault(stem, {
            "pdf": None, "name": stem, "stage": None, "nodeId": None, "moduleId": None,
            "seconds": {}, "error": None})

    # ---- 阶段实现 ----
    def probe(self, stem, pdf, it):
        out = os.path.join(self.workdir, "probe", stem + ".json")
        code, so, se, dt = run([PACK_PY, PACK, "probe", pdf, "--out", out])
        it["seconds"]["probe"] = dt
        if code == 0 and os.path.exists(out):
            data = load_json(out)
            it["probe"] = {"class": data.get("class"), "reason": data.get("reason"),
                           "pages": data.get("pages")}
            it["stage"] = "PROBED"
            log(f"  probe {dt}s -> {data.get('class')} 类 | {data.get('pages')} 页 | {data.get('reason')}")
            return True
        it["error"] = "probe 失败: " + tail(se or so)
        it["stage"] = "FAILED"
        return False

    def pages(self, stem, pdf, it):
        out = os.path.join(self.workdir, "packs", stem)
        code, so, se, dt = run([PACK_PY, PACK, "pages", pdf, "--out", out])
        it["seconds"]["pages"] = dt
        pg = os.path.join(out, "pages.json")
        if code == 0 and os.path.exists(pg):
            it["pages"] = len(load_json(pg))
            it["packDir"] = out
            it["stage"] = "PAGED"
            log(f"  pages {dt}s -> {it['pages']} 页图")
            return True
        it["error"] = "pages 失败: " + tail(se or so)
        it["stage"] = "FAILED"
        return False

    def build(self, stem, pdf, it):
        draft = os.path.join(self.drafts, stem + ".json")
        if not os.path.exists(draft):
            it["stage"] = "WAIT_DRAFT"
            it["error"] = f"缺题稿 {draft}"
            log(f"  WAIT_DRAFT：没有 {stem}.json，跳过（不影响其他卷）")
            return False
        spec_dir = os.path.join(self.workdir, "specs", stem)
        code, so, se, dt = run([PACK_PY, PACK, "build", draft,
                                "--out", spec_dir, "--pdf", pdf, "--strict"])
        it["seconds"]["build"] = dt
        it["draft"] = draft
        it["specDir"] = spec_dir
        if code == 0:
            spec = load_json(os.path.join(spec_dir, "spec.json"))
            s = json.dumps(spec, ensure_ascii=False)
            it["spec"] = {"questions": len(spec.get("questions", [])),
                          "title": spec.get("title"),
                          "inlineMath": s.count('"t": "math"'),
                          "image": s.count('"t": "img"')}
            it["stage"] = "BUILT"
            it["error"] = None
            log(f"  build {dt}s -> {it['spec']['questions']} 题 / "
                f"{it['spec']['inlineMath']} 公式 / {it['spec']['image']} 图")
            return True
        it["error"] = "体检未过: " + tail(so + se, 500)
        it["stage"] = "FAILED"
        log(f"  build 失败（{dt}s）：{it['error']}")
        return False

    def module(self, stem, it):
        if it.get("nodeId"):
            log(f"  复用已建模块 {it['nodeId']}")
            return True
        if self.dry:
            log("  [dry] 跳过建模块")
            return False
        title = (it.get("spec") or {}).get("title") or it["name"]
        code, so, se, dt = run([NODE, HELPER, "module", self.course, self.chapter, title])
        it["seconds"]["module"] = dt
        if code == 0:
            d = json.loads(so.strip().splitlines()[-1])
            it["nodeId"] = d.get("courseNodeId")
            it["moduleId"] = d.get("moduleId")
            it["stage"] = "MODULE"
            log(f"  建模块 {dt}s -> nodeId={it['nodeId']} module={it['moduleId']}")
            return True
        it["error"] = "建模块失败: " + tail(se or so)
        it["stage"] = "FAILED"
        return False

    def do_import(self, stem, it):
        if self.dry:
            log("  [dry] 跳过写入")
            return False
        cmd = [NODE, IMPORTER, self.course, self.chapter, it["specDir"], "--node", it["nodeId"]]
        code, so, se, dt = run(cmd, timeout=3600)
        it["seconds"]["import"] = dt
        it["importLog"] = os.path.join(self.workdir, "logs", stem + ".import.log")
        os.makedirs(os.path.dirname(it["importLog"]), exist_ok=True)
        with open(it["importLog"], "w", encoding="utf-8") as f:
            f.write(so + "\n" + se)
        state_file = os.path.join(it["specDir"], "import-state.json")
        if os.path.exists(state_file):
            st = load_json(state_file)
            timings = st.get("timing") or {}
            it["timing"] = timings
            it["perQuestionAvg"] = round(sum(timings.values()) / len(timings) / 1000, 2) if timings else None
        if code == 0:
            it["stage"] = "IMPORTED"
            it["error"] = None
            log(f"  写入 {dt}s 完成（逐题日志 {it['importLog']}）")
            return True
        it["error"] = "写入失败: " + tail(so + se, 500)
        it["stage"] = "FAILED"
        log(f"  写入失败（{dt}s）：{it['error']}")
        return False

    def publish(self, it):
        code, so, se, dt = run([NODE, HELPER, "publish", self.course, it["nodeId"]])
        it["seconds"]["publish"] = dt
        if code == 0:
            d = json.loads(so.strip().splitlines()[-1])
            it["publish"] = d
            it["stage"] = "PUBLISHED"
            log(f"  发布 {dt}s -> digest={str(d.get('contentDigest'))[:12]}")
            return True
        it["error"] = "发布失败: " + tail(se or so)
        it["stage"] = "FAILED"
        return False

    def verify(self, it):
        code, so, se, dt = run([NODE, HELPER, "verify", self.course, it["nodeId"]])
        it["seconds"]["verify"] = dt
        if code != 0:
            it["error"] = "回读失败: " + tail(se or so)
            it["stage"] = "FAILED"
            return False
        d = json.loads(so.strip().splitlines()[-1])
        it["verify"] = d
        expect = it.get("spec") or {}
        ok = (d.get("questions") == expect.get("questions")
              and d.get("inlineMath") == expect.get("inlineMath"))
        it["verifyMatch"] = ok
        if KATEX_CHECK and os.path.exists(KATEX_CHECK):
            c2, o2, e2, dt2 = run([NODE, KATEX_CHECK, it["nodeId"], self.course])
            it["seconds"]["katex"] = dt2
            line = (o2 or e2).strip().splitlines()[-1] if (o2 or e2).strip() else ""
            it["katex"] = line
            log(f"  KaTeX：{line}")
        it["stage"] = "VERIFIED"
        log(f"  回读 {dt}s -> 题 {d.get('questions')} / inlineMath {d.get('inlineMath')} / "
            f"图 {d.get('image')} | 与 spec 一致={ok}")
        return True

    # ---- 主流程 ----
    def run_one(self, stem, pdf):
        it = self.item(stem)
        it["pdf"], it["name"] = pdf, stem
        log(f"\n[{stem}] 当前阶段 {it.get('stage')}")
        if it.get("stage") == DONE_STAGE:
            log("  已完成，跳过")
            return it
        t0 = time.time()
        if it.get("stage") in (None, "FAILED"):
            if it.get("stage") == "FAILED":
                # 上次失败：编译产物还在就跳过 probe/pages/build，直接重试写通道那一段
                spec_path = os.path.join(it.get("specDir") or "", "spec.json")
                if it.get("spec") and os.path.exists(spec_path):
                    log("  上次失败，编译产物仍在，直接重试写通道")
                    it["stage"] = "BUILT"
                    it["error"] = None
                else:
                    log("  上次失败，重新 probe")
            if it.get("stage") in (None, "FAILED"):
                if not self.probe(stem, pdf, it):
                    self.save(); return it
        if it.get("stage") == "PROBED":
            if not self.pages(stem, pdf, it):
                self.save(); return it
        if it.get("stage") in ("PAGED", "WAIT_DRAFT"):
            if not self.build(stem, pdf, it):
                self.save(); return it
        if it.get("stage") == "BUILT":
            if not self.module(stem, it): self.save(); return it
        if it.get("stage") == "MODULE":
            if not self.do_import(stem, it): self.save(); return it
        if it.get("stage") == "IMPORTED":
            if not self.publish(it): self.save(); return it
        if it.get("stage") == "PUBLISHED":
            self.verify(it)
        it["seconds"]["total"] = round(time.time() - t0, 1)
        self.save()
        return it

    def run(self, only=None):
        pdfs = sorted(f for f in os.listdir(self.pdf_dir) if f.lower().endswith(".pdf"))
        if not pdfs:
            log(f"{self.pdf_dir} 里没有 PDF")
            return
        log(f"发现 {len(pdfs)} 份 PDF | 课程 {self.course} | 章节 {self.chapter}")
        for f in pdfs:
            stem = os.path.splitext(f)[0]
            if only and only not in stem:
                continue
            self.run_one(stem, os.path.join(self.pdf_dir, f))
        self.save()
        self.report()

    def report(self):
        items = self.manifest["items"]
        rows = ["| 卷 | 判型 | 题 | 公式 | 图 | 写入 s | 总 s | 结果 | 说明 |",
                "|---|---|---|---|---|---|---|---|---|"]
        for stem, it in items.items():
            p = it.get("probe") or {}
            s = it.get("spec") or {}
            v = it.get("verify") or {}
            stage = it.get("stage")
            mark = {"VERIFIED": "✅ 完成", "WAIT_DRAFT": "⏳ 等题稿", "FAILED": "❌ 失败"}.get(stage, stage or "-")
            note = it.get("error") or (it.get("katex") or "")
            rows.append("| {} | {} | {} | {} | {} | {} | {} | {} | {} |".format(
                stem, p.get("class", "-"), v.get("questions", s.get("questions", "-")),
                v.get("inlineMath", s.get("inlineMath", "-")), v.get("image", s.get("image", "-")),
                it["seconds"].get("import", "-"), it["seconds"].get("total", "-"),
                mark, (note or "")[:60].replace("|", "/")))
        md = ("# PDF 批量入库报告\n\n"
              f"- 生成时间：{time.strftime('%Y-%m-%d %H:%M:%S')}\n"
              f"- 课程：`{self.manifest.get('course')}` / 章节：`{self.manifest.get('chapter')}`\n"
              f"- 工作目录：`{self.workdir}`\n\n" + "\n".join(rows) + "\n")
        path = os.path.join(self.workdir, "report.md")
        with open(path, "w", encoding="utf-8") as f:
            f.write(md)
        log("\n" + md)
        log(f"报告 -> {path}")


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("run")
    p.add_argument("pdf_dir")
    p.add_argument("--course", required=True)
    p.add_argument("--chapter", required=True)
    p.add_argument("--drafts", default=None)
    p.add_argument("--workdir", default=None)
    p.add_argument("--only", default=None)
    p.add_argument("--dry", action="store_true")
    r = sub.add_parser("report")
    r.add_argument("workdir")
    a = ap.parse_args()

    if a.cmd == "report":
        wd = os.path.abspath(a.workdir)
        m = load_json(os.path.join(wd, "manifest.json"))
        b = Batch.__new__(Batch)
        b.workdir, b.manifest = wd, m
        b.report()
        return

    pdf_dir = os.path.abspath(a.pdf_dir)
    workdir = os.path.abspath(a.workdir or os.path.join(pdf_dir, "_batch"))
    drafts = os.path.abspath(a.drafts or os.path.join(workdir, "drafts"))
    os.makedirs(drafts, exist_ok=True)
    b = Batch(pdf_dir, a.course, a.chapter, drafts, workdir, dry=a.dry)
    b.run(only=a.only)


if __name__ == "__main__":
    main()

