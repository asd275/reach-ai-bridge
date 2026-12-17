# -*- coding: utf-8 -*-
"""
PDF 试卷 -> 平台测验 spec 解析器（第一版，只处理「文字层 + 公式为独立图片」的卷子）

输入：学生卷 PDF（题干/选项）、教师版 PDF（答案表 + 详解）
输出：JSON spec（题干/选项/解析都是 blocks 列表，图片另存为文件）+ 图片目录

blocks 原语：
  {"t":"text","v":"..."}                 文本
  {"t":"img","file":"p3_q1_s0.png","w":15,"h":15}   图片（w/h 是按 96dpi 折算的显示尺寸）
"""
import fitz, re, sys, os, json, argparse

FT = 96.0 / 72.0        # pt -> px
SKIP_TEXT = re.compile(r'^\s*第\s*\d+\s*页（共|^考试时间|^满分|^难度：|^学校:|^[一二三]、')

def blocks_of(page, pno, imgdir, src='student', drop_header_img=False):
    """把一页摊平成「按阅读顺序的 blocks」，图片直接落盘"""
    out = []
    for b in page.get_text("dict")["blocks"]:
        if b["type"] == 1:
            bb = b["bbox"]
            if bb[1] > 780:      # 页脚
                continue
            if drop_header_img and bb[1] < 70 and (bb[2] - bb[0]) < 40:
                continue         # 首页标题旁的小装饰
            pix = b.get("image")
            if not pix:
                continue
            ext = b.get("ext") or "png"
            name = f"p{pno}_{int(bb[1])}_{int(bb[0])}.{ext}"
            with open(os.path.join(imgdir, name), "wb") as f:
                f.write(pix)
            out.append({"t": "img", "file": name,
                        "w": round((bb[2] - bb[0]) * FT), "h": round((bb[3] - bb[1]) * FT),
                        "_p": pno, "_bbox": [round(v, 2) for v in bb], "_src": src})
            continue
        for ln in b["lines"]:
            txt = "".join(s["text"] for s in ln["spans"])
            if not txt.strip():
                continue
            if ln["bbox"][1] > 780 or SKIP_TEXT.match(txt):
                continue
            out.append({"t": "text", "v": txt, "_p": pno, "_bbox": [round(v, 2) for v in ln["bbox"]], "_src": src})
    return out

def crop_region(doc, pno, rect, out_path, zoom=2.0):
    page = doc[pno - 1]
    clip = fitz.Rect(rect)
    clip = clip + (-2, -2, 2, 2)          # 留 2pt 边，别切到字
    clip &= page.rect
    pix = page.get_pixmap(clip=clip, matrix=fitz.Matrix(zoom, zoom), alpha=False)
    pix.save(out_path)
    return {"t": "img", "file": os.path.basename(out_path),
            "w": round(clip.width * FT), "h": round(clip.height * FT),
            "_p": pno, "_bbox": [round(v, 2) for v in clip]}

def collapse(blocks, doc, pno_prefix, outdir, zoom=2.0):
    """把一段 block 序列换成按页合并的裁剪图（每页 1 张），用于图片数超平台限额的段"""
    by_page = {}
    for b in blocks:
        if "_p" not in b:
            continue
        by_page.setdefault(b["_p"], []).append(b["_bbox"])
    out = []
    for pno, rects in sorted(by_page.items()):
        x0 = min(r[0] for r in rects); y0 = min(r[1] for r in rects)
        x1 = max(r[2] for r in rects); y1 = max(r[3] for r in rects)
        out.append(crop_region(doc, pno, (x0, y0, x1, y1), os.path.join(outdir, f"crop_{pno_prefix}_p{pno}.png"), zoom))
    return out

def parse_student(path, imgdir):
    doc = fitz.open(path)
    stream = []
    for pno, page in enumerate(doc, 1):
        stream += blocks_of(page, pno, imgdir, 'student', drop_header_img=(pno == 1))
    qs, cur, target = [], None, None
    for it in stream:
        if it["t"] == "text":
            v = it["v"]
            m = re.match(r'^(\d+)．', v)
            if m and 1 <= int(m.group(1)) <= 99:
                no = int(m.group(1))
                if cur is None or no == cur["no"] + 1:
                    pts = re.search(r'（本题\s*(\d+)\s*分）', v)
                    cur = {"no": no, "points": int(pts.group(1)) if pts else 3,
                           "type_guess": None, "stem": [], "options": [], "answer": [], "analysis": [],
                           "source": ""}
                    qs.append(cur)
                    target = "stem"
                    v = re.sub(r'^' + str(no) + r'．', '', v)
                    v = re.sub(r'（本题\s*\d+\s*分）', '', v)
                    msrc = re.match(r'^（[^）]*·[^）]*）', v)
                    if msrc:
                        cur["source"] = msrc.group(0)[1:-1]
                        v = v[msrc.end():]
            if cur is None:
                continue
            mo = re.match(r'^([A-D])．', v)
            if mo:
                cur["options"].append({"label": mo.group(1), "blocks": []})
                target = "opt"
                v2 = v[2:]
                if v2.strip():
                    cur["options"][-1]["blocks"].append({"t": "text", "v": v2})
                continue
            if target == "stem":
                if v.strip() == "）":
                    cur["stem"].append({"t": "text", "v": "）"})
                    target = "opt_pending"
                    continue
                cur["stem"].append({"t": "text", "v": v})
            elif target == "opt":
                cur["options"][-1]["blocks"].append({"t": "text", "v": v})
            elif target == "opt_pending":
                cur["stem"].append({"t": "text", "v": v})
        else:
            if cur is None:
                continue
            if target == "stem" or target == "opt_pending":
                cur["stem"].append(it)
            elif target == "opt":
                cur["options"][-1]["blocks"].append(it)
    for q in qs:
        if len(q["options"]) >= 4:
            q["type_guess"] = "single_choice"
        elif not q["options"]:
            q["type_guess"] = "short_answer"
    return qs

def parse_teacher(path, imgdir):
    doc = fitz.open(path)
    answers, analyses = {}, {}
    ans_started = False
    cur_no = None
    field = None
    for pno, page in enumerate(doc, 1):
        stream = blocks_of(page, pno, imgdir, 'teacher')
        pending_nums = []
        i = 0
        while i < len(stream):
            it = stream[i]
            if it["t"] != "text":
                if cur_no and field == "detail":
                    analyses[cur_no]["detail"].append(it)
                elif cur_no and field == "answer":
                    analyses[cur_no]["answer_blocks"].append(it)
                i += 1
                continue
            v = it["v"].strip()
            if v == "题号":
                nums = []
                j = i + 1
                while j < len(stream) and stream[j]["t"] == "text" and re.fullmatch(r'\d+', stream[j]["v"].strip()):
                    nums.append(int(stream[j]["v"].strip()))
                    j += 1
                pending_nums = nums
                i = j
                continue
            if v == "答案" and pending_nums:
                vals = []
                j = i + 1
                while j < len(stream) and stream[j]["t"] == "text" and re.fullmatch(r'[A-D]+', stream[j]["v"].strip()):
                    vals.append(stream[j]["v"].strip())
                    j += 1
                for n, a in zip(pending_nums, vals):
                    answers[n] = list(a)
                pending_nums = []
                i = j
                continue
            m = re.match(r'^(\d+)．([A-D]+)$', v)
            if m:
                cur_no = int(m.group(1))
                answers.setdefault(cur_no, list(m.group(2)))
                analyses[cur_no] = {"knowledge": "", "detail": [], "answer_blocks": []}
                field = None
                i += 1
                continue
            m2 = re.match(r'^(\d+)．(.+)$', v)
            if m2 and 1 <= int(m2.group(1)) <= 99:
                cur_no = int(m2.group(1))
                analyses[cur_no] = {"knowledge": "", "detail": [],
                                    "answer_blocks": [{"t": "text", "v": m2.group(2).strip()}]}
                field = "answer"
                i += 1
                continue
            if cur_no:
                if v.startswith("【知识点】"):
                    analyses[cur_no]["knowledge"] = v.replace("【知识点】", "").strip()
                    field = "knowledge"
                elif v.startswith("【详解】"):
                    field = "detail"
                    rest = v.replace("【详解】", "").strip()
                    if rest:
                        analyses[cur_no]["detail"].append({"t": "text", "v": rest})
                elif v.startswith("【"):
                    field = None
                elif field == "detail":
                    analyses[cur_no]["detail"].append({"t": "text", "v": v})
                elif field == "answer":
                    analyses[cur_no]["answer_blocks"].append({"t": "text", "v": v})
            i += 1
    return answers, analyses

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--student", required=True)
    ap.add_argument("--teacher", required=True)
    ap.add_argument("--out", required=True, help="输出目录（JSON 与图片都放这里）")
    ap.add_argument("--mapping", default=None, help="公式对照目录（含 formula-index.json + mapping.json）")
    ap.add_argument("--no-collapse", action="store_true", help="不把超限段落裁成合并图（保留原始 block）")
    ap.add_argument("--tokens", default=None, help="正文字母/数字 token 映射表（json）")
    ap.add_argument("--title", default=None)
    a = ap.parse_args()
    os.makedirs(a.out, exist_ok=True)
    qs = parse_student(a.student, a.out)
    answers, analyses = parse_teacher(a.teacher, a.out)
    for q in qs:
        q["answer"] = answers.get(q["no"], [])
        if len(q["answer"]) > 1:
            q["type_guess"] = "multiple_choice"
        an = analyses.get(q["no"])
        if an:
            ab = an.get("answer_blocks") or []
            q["answer_blocks"] = ab
            q["analysis"] = ([{"t": "text", "v": "参考答案："}] + ab) if ab else []
            q["analysis"] += an["detail"]
            q["knowledge"] = an["knowledge"]
        else:
            q["answer_blocks"] = []
            q["analysis"] = []
            q["knowledge"] = ""
    # ---- 公式不再当图片：公式图按 mapping.json 转成 inlineMath ----
    if a.mapping:
        import hashlib
        idx = json.load(open(os.path.join(a.mapping, "formula-index.json"), encoding="utf8"))
        mp = json.load(open(os.path.join(a.mapping, "mapping.json"), encoding="utf8"))
        h2m = {it["hash"]: mp.get(str(it["i"])) for it in idx}
        FIG_H = 60

        def conv(blocks):
            out, hit = [], 0
            for b in blocks:
                if b.get("t") == "img" and (b.get("h") or 0) <= FIG_H:
                    pth = os.path.join(a.out, b["file"])
                    hh = hashlib.md5(open(pth, "rb").read()).hexdigest()[:10]
                    lx = h2m.get(hh)
                    if lx and lx != "FIG_ARC":
                        out.append({"t": "math", "latex": lx})
                        hit += 1
                        continue
                out.append(b)
            return out, hit

        n = 0
        for q in qs:
            q["stem"], h1 = conv(q["stem"])
            n += h1
            for o in q["options"]:
                o["blocks"], h2 = conv(o["blocks"])
                n += h2
            q["analysis"], h3 = conv(q["analysis"])
            n += h3
        print(f"公式转 LaTeX：{n} 处（残留公式图 {sum(1 for q in qs for b in q['stem'] if b.get('t')=='img' and (b.get('h') or 0)<=FIG_H)} 张）")

    # ---- 正文里的字母/数字一律转 inlineMath（tokenmap.json 逐 token 映射，缺一个就报错）
    if a.tokens:
        tok = json.load(open(a.tokens, encoding="utf8"))
        TOKRE = re.compile(r"[A-Za-z0-9][A-Za-z0-9.·×^/+\-=()%]*")
        missing = set()

        def split_text(b):
            v = b["v"]
            out, pos = [], 0
            for m in TOKRE.finditer(v):
                if m.start() > pos:
                    out.append({"t": "text", "v": v[pos:m.start()]})
                tk = m.group(0)
                lx = tok.get(tk)
                if lx is None:
                    missing.add(tk)
                    out.append({"t": "text", "v": tk})
                else:
                    out.append({"t": "math", "latex": lx})
                pos = m.end()
            if pos < len(v):
                out.append({"t": "text", "v": v[pos:]})
            return out

        def conv_tok(blocks):
            out = []
            for b in blocks:
                if b.get("t") == "text":
                    out.extend(split_text(b))
                else:
                    out.append(b)
            return out

        for q in qs:
            q["stem"] = conv_tok(q["stem"])
            for o in q["options"]:
                o["blocks"] = conv_tok(o["blocks"])
            q["analysis"] = conv_tok(q["analysis"])
        if missing:
            raise SystemExit("tokenmap 缺这些 token，先补映射再跑: " + " | ".join(sorted(missing)))
        print("正文字母/数字转公式：完成")

    # ---- 平台限额：单个字段（题干+选项 / 解析）最多 10 个独立媒体文件 ----
    # 超了就把该段整体裁成「按页合并的图片」，牺牲文本可选性换可存性
    LIMIT = 10
    sdoc = fitz.open(a.student)
    tdoc = fitz.open(a.teacher)
    for q in qs:
        qImgs = sum(1 for b in q["stem"] if b["t"] == "img") \
            + sum(1 for o in q["options"] for b in o["blocks"] if b["t"] == "img")
        aImgs = sum(1 for b in q["analysis"] if b["t"] == "img")
        if qImgs > LIMIT and not a.no_collapse:
            q["stem"] = collapse(q["stem"], sdoc, f"q{q['no']}", a.out)
            q["cropped_stem"] = True
            left = sum(1 for o in q["options"] for b in o["blocks"] if b["t"] == "img") + len(q["stem"])
            print(f"  ! 题{q['no']} 题干图 {qImgs} 超限，整段裁图 -> {len(q['stem'])} 张，题干+选项现 {left} 张")
        if aImgs > LIMIT and not a.no_collapse:
            q["analysis"] = collapse(q["analysis"], tdoc, f"q{q['no']}_ana", a.out)
            q["cropped_analysis"] = True
            print(f"  ! 题{q['no']} 解析图 {aImgs} 超限，整段裁图 -> {len(q['analysis'])} 张")

    med = fitz.open(a.student).metadata or {}
    spec = {
        "title": a.title or (med.get("title") or os.path.basename(a.student).rsplit(".", 1)[0]),
        "source": {"student": a.student, "teacher": a.teacher},
        "questions": [{
            "no": q["no"], "type": q["type_guess"], "points": q["points"],
            "stem": q["stem"], "options": q["options"],
            "answer": q["answer"], "answer_blocks": q.get("answer_blocks", []),
            "analysis": q["analysis"], "knowledge": q["knowledge"], "source_tag": q.get("source", "")
        } for q in qs]
    }
    p = os.path.join(a.out, "spec.json")
    with open(p, "w", encoding="utf-8") as f:
        json.dump(spec, f, ensure_ascii=False, indent=1)
    # 自检摘要
    print(f"题数 {len(spec['questions'])} -> {p}")
    for q in spec["questions"]:
        ni = sum(1 for b in q["stem"] if b["t"] == "img") + sum(1 for o in q["options"] for b in o["blocks"] if b["t"] == "img")
        txt = "".join(b["v"] for b in q["stem"] if b["t"] == "text")
        print(f"  #{q['no']} {q['type']} {q['points']}分 选项{len(q['options'])} 题干图{ni} 答案{q['answer']} 解析块{len(q['analysis'])} 题干前40字={txt[:40]!r}")

if __name__ == "__main__":
    main()




