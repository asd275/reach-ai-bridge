# -*- coding: utf-8 -*-
"""PDF 试卷/讲义 -> 平台测验 spec：视觉模型在环的统一入口

分工：
  probe / pages / draft   机器做（判型、出页图、出题稿骨架）
  填 draft.json           视觉模型做（多模态模型读页图，写 $...$ 与 [[IMG:...]]）
  build                   机器做（编译 spec、裁真配图、按硬规则体检）

用法：
  python pdf_quiz_pack.py probe  <pdf>                      判型（A 文字层 / B 公式位图 / C 整页扫描）
  python pdf_quiz_pack.py pages  <pdf> --out <dir> [--zoom 2]   渲染页图 + pages.json
  python pdf_quiz_pack.py draft  <pdf> --out <dir>           生成 draft.json 骨架与填写说明
  python pdf_quiz_pack.py build  <draft.json> --out <dir> [--strict]  编译 spec.json + 裁图 + 体检查

题稿语法（draft.json 的 stem / options / analysis 里）：
  $...$                        行内公式，原样进 inlineMath
  [[IMG:名字.png:p3:100,200,300,360]]   从第 3 页裁真配图（页号可省，默认用本题 _p）
硬规则（build 会体检并报告，--strict 下不达标直接退出）：
  1. 题干/选项/解析里不许有图片，只有真配图才用 [[IMG]]
  2. 正文出现的拉丁字母与数字必须已经在 $...$ 里
"""
import argparse, json, os, re, sys
import fitz

FT = 96.0 / 72.0                      # pt -> px，只用于给平台一个初始显示宽度
MARK = re.compile(r'\$([^$]+)\$|\[\[IMG:([^\]]+)\]\]')
BARE = re.compile(r'[A-Za-z0-9×÷≤≥±]')


# ---------------- 判型 ----------------

def page_stats(page):
    raw = page.get_text("text")
    chars = len(re.sub(r'\s', '', raw))
    cjk = len(re.findall(r'[\u4e00-\u9fff]', raw))
    info = page.get_image_info()
    small = sum(1 for it in info
                if (it['bbox'][2] - it['bbox'][0]) <= 40 and (it['bbox'][3] - it['bbox'][1]) <= 40)
    return {"p": page.number + 1, "chars": chars, "cjk": cjk, "imgs": len(info),
            "small_imgs": small, "draws": len(page.get_drawings())}


def classify(stats):
    """判型三条硬依据，全部来自实测：
      1) 每页字数 < 40  -> 整页扫描/拍平，没有可用文字层
      2) 中文占全部字符 < 5% -> 伪文字层（匿名子集字体吐出的字形编号），对抄题贡献为零
      3) 小图（<=40pt）每份 >= 5 张 -> 公式是独立位图
    """
    chars = sum(s['chars'] for s in stats)
    cjk = sum(s['cjk'] for s in stats)
    small = sum(s['small_imgs'] for s in stats)
    ratio = cjk / chars if chars else 0
    if chars < 40 * len(stats):
        return "C", f"整页扫描/拍平：文字层几乎为 0（中文占比 {ratio:.1%}），公式是排版图形，只能视觉转写"
    if ratio < 0.05:
        return "C", f"伪文字层：抽出 {chars} 字符但中文只占 {ratio:.1%}，是字形编号不是字，按无文字层处理"
    if small >= 5:
        return "B", f"文字层有洞：中文占比 {ratio:.1%}，公式是独立小图（小图 {small} 张），可裁图或转写"
    return "A", f"文字层可用：中文占比 {ratio:.1%}，符号是文本，可规则化转 LaTeX"


def cmd_probe(a):
    doc = fitz.open(a.pdf)
    stats = [page_stats(p) for p in doc]
    kind, why = classify(stats)
    out = {"pdf": os.path.abspath(a.pdf), "pages": len(stats), "class": kind, "reason": why,
           "detail": stats}
    print(json.dumps({k: v for k, v in out.items() if k != "detail"}, ensure_ascii=False, indent=1))
    print(f"{'页':>3} {'字数':>6} {'中文':>5} {'图':>4} {'小图':>4} {'矢量':>5}")
    for s in stats:
        print(f"{s['p']:>3} {s['chars']:>6} {s['cjk']:>5} {s['imgs']:>4} {s['small_imgs']:>4} {s['draws']:>5}")
    if a.out:
        os.makedirs(os.path.dirname(a.out) or ".", exist_ok=True)
        json.dump(out, open(a.out, "w", encoding="utf8"), ensure_ascii=False, indent=1)


# ---------------- 渲染页图 ----------------

def cmd_pages(a):
    doc = fitz.open(a.pdf)
    pdir = os.path.join(a.out, "pages")
    os.makedirs(pdir, exist_ok=True)
    rows = []
    for p in doc:
        name = f"p{p.number + 1}.png"
        p.get_pixmap(matrix=fitz.Matrix(a.zoom, a.zoom), alpha=False).save(os.path.join(pdir, name))
        rows.append({"p": p.number + 1, "png": f"pages/{name}",
                     "w": round(p.rect.width, 2), "h": round(p.rect.height, 2),
                     "chars": len(re.sub(r'\s', '', p.get_text("text")))})
    json.dump(rows, open(os.path.join(a.out, "pages.json"), "w", encoding="utf8"),
              ensure_ascii=False, indent=1)
    print(f"渲染 {len(rows)} 页 -> {pdir}（{a.zoom}x）")


# ---------------- 出题稿骨架 ----------------

HELP = """填法：
1. questions 里每题给 no(题号) / type(single_choice|multiple_choice|fill_in_the_blank|short_answer)
   / _p(本题在第几页，裁图默认页) / stem / options(数组，每项形如 "A．内容") / answer(数组) / analysis
2. 一切公式、字母、数字都写进 $...$，例如 抛物线 $y^2=2px$ 的焦点 $F$ 到准线距离为 $p/2$
3. 只有真正需要看图才能做的内容才用 [[IMG:名字.png:p3:x0,y0,x1,y1]]，坐标是 PDF 里的 pt（页左上为原点）
4. 选项文字不要图片，符号不要图片；中文标点、普通汉字留在 $...$ 外面
"""


def cmd_draft(a):
    doc = fitz.open(a.pdf)
    pages = [{"p": p.number + 1, "png": f"pages/p{p.number + 1}.png",
              "w": round(p.rect.width, 2), "h": round(p.rect.height, 2),
              "chars": len(re.sub(r'\s', '', p.get_text("text")))} for p in doc]
    draft = {"title": os.path.splitext(os.path.basename(a.pdf))[0],
             "pdf": os.path.abspath(a.pdf),
             "_help": HELP, "pages": pages,
             "questions": [{"no": 1, "type": "single_choice", "_p": 1,
                            "stem": "", "options": ["A．", "B．", "C．", "D．"],
                            "answer": [], "analysis": ""}]}
    path = os.path.join(a.out, "draft.json")
    os.makedirs(a.out, exist_ok=True)
    json.dump(draft, open(path, "w", encoding="utf8"), ensure_ascii=False, indent=1)
    print(f"题稿骨架 -> {path}（{len(pages)} 页，供视觉模型填写）")


# ---------------- 编译 ----------------

def compile_blocks(markup, q, doc, outdir):
    out, pos = [], 0
    for m in MARK.finditer(markup):
        if m.start() > pos:
            out.append({"t": "text", "v": markup[pos:m.start()]})
        if m.group(1) is not None:
            out.append({"t": "math", "latex": m.group(1).strip()})
        else:
            parts = m.group(2).split(":")
            name, tail = parts[0], ":".join(parts[1:])
            nums = [v for v in re.split(r'[:,]', tail) if v.strip()]
            pno = q.get("_p", 1)
            if len(nums) == 5 and re.fullmatch(r'p?\d+', nums[0].strip()):
                pno = int(nums.pop(0).lstrip("p"))
            x0, y0, x1, y1 = (float(v) for v in nums)
            page = doc[pno - 1]
            rect = fitz.Rect(x0, y0, x1, y1) & page.rect
            png = os.path.join(outdir, name)
            page.get_pixmap(clip=rect, matrix=fitz.Matrix(3, 3), alpha=False).save(png)
            out.append({"t": "img", "file": name,
                        "w": round(rect.width * FT), "h": round(rect.height * FT)})
        pos = m.end()
    if pos < len(markup):
        out.append({"t": "text", "v": markup[pos:]})
    return out


def cmd_build(a):
    data = json.load(open(a.draft, encoding="utf8"))
    pdf = a.pdf or data.get("pdf")
    if not pdf:
        sys.exit("题稿缺 pdf 字段，请加 --pdf <原PDF>")
    doc = fitz.open(pdf)
    os.makedirs(a.out, exist_ok=True)
    qs, issues, imgs, maths, solve = [], [], 0, 0, []

    for q in data["questions"]:
        stem = compile_blocks(q.get("stem", ""), q, doc, a.out)
        opts = [{"label": o[0], "blocks": compile_blocks(o[1:].lstrip("．.、 "), q, doc, a.out)}
                for o in q.get("options") or []]
        ana = compile_blocks(q.get("analysis", ""), q, doc, a.out)
        typ = q.get("type") or ("single_choice" if len(opts) == 4 else
                               "multiple_choice" if len(opts) > 4 else "short_answer")
        qs.append({"no": q["no"], "type": typ, "points": q.get("points", 5),
                   "stem": stem, "options": opts, "answer": q.get("answer", []), "analysis": ana})
        for where, blks in [("题干", stem), ("解析", ana)] + [(f"选项{o['label']}", o["blocks"]) for o in opts]:
            for b in blks:
                if b["t"] == "math":
                    maths += 1
                    if not b["latex"]:
                        issues.append(f"题{q['no']} {where}: 空 latex")
                    if BARE.search(b["latex"]) is None and re.search(r'(?<!\\)[A-Za-z]', b["latex"]) is None:
                        pass
                if b["t"] == "img":
                    imgs += 1
                if b["t"] == "text":
                    probe = re.sub(r'[（(]\s*\d+\s*[）)]', '', b["v"])   # 小问编号（1）（2）不是数学
                    if BARE.search(probe):
                        issues.append(f"题{q['no']} {where}: 正文残留裸字母/数字 -> {BARE.search(probe).group()}")
        if not q.get("answer"):
            issues.append(f"题{q['no']}: 没有答案")
        # 答案来源必须声明：paper=抄自卷面/参考答案页，solve=自行求解（必须双解互校后再上）
        src = q.get("ansrc")
        if not src:
            issues.append(f"题{q['no']}: 缺 ansrc（paper=卷面答案 / solve=自解）")
        elif str(src).startswith("solve"):
            solve.append(q["no"])

    spec = {"title": data["title"], "source": {"student": pdf, "teacher": pdf},
            "questions": qs}
    path = os.path.join(a.out, "spec.json")
    json.dump(spec, open(path, "w", encoding="utf8"), ensure_ascii=False, indent=1)
    print(f"编译 {len(qs)} 题 -> {path} | 公式 {maths} | 配图 {imgs} | 体检查出 {len(issues)} 条")
    for i in issues[:15]:
        print("  -", i)
    if solve:
        print(f"自解答案待双解互校：{len(solve)} 题 -> {', '.join('题%d' % n for n in solve)}")
    if a.strict and issues:
        sys.exit(1)


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    p1 = sub.add_parser("probe"); p1.add_argument("pdf"); p1.add_argument("--out")
    p2 = sub.add_parser("pages"); p2.add_argument("pdf"); p2.add_argument("--out", required=True)
    p2.add_argument("--zoom", type=float, default=2.0)
    p3 = sub.add_parser("draft"); p3.add_argument("pdf"); p3.add_argument("--out", required=True)
    p4 = sub.add_parser("build"); p4.add_argument("draft"); p4.add_argument("--out", required=True); p4.add_argument("--pdf")
    p4.add_argument("--strict", action="store_true")
    a = ap.parse_args()
    {"probe": cmd_probe, "pages": cmd_pages, "draft": cmd_draft, "build": cmd_build}[a.cmd](a)


if __name__ == "__main__":
    main()

