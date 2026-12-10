# -*- coding: utf-8 -*-
"""历史课 · 平台 native 课件生成器（v2：内容归模型，坐标归代码）

与上一版的差别：
  1. 模型不再输出 x/y/w 坐标，只输出「骨架 + 内容块」，坐标由 hist_deck.py 算；
  2. 每页独立调用，不背前面页面的历史（省输入 token，也避免它不断复制上一页版式）；
  3. 输出体积从 ~750 token/页降到 ~400，24 页一课时约 0.3 元。

用法：
  python hist_gen.py --lesson h1 --pages 24
  python hist_gen.py --all --pages 24
  python hist_gen.py --lesson h2 --pages 20 --from-outline   # 复用已存大纲
"""
import sys, os, json, time, argparse, subprocess, urllib.request, urllib.error

sys.stdout.reconfigure(encoding="utf-8")
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import hist_deck as D
from deepseek_gen import _parse
from generator import load_config

def _find_renderer():
    """渲染器定位：环境变量 → 同仓库 tools/ → 并列的 reach-ai-bridge（旧布局）。"""
    env = os.environ.get("DECK_STYLE")
    if env:
        return env
    for rel in (os.path.join(HERE, "..", "tools", "deck-style.js"),
                os.path.join(HERE, "..", "..", "reach-ai-bridge", "tools", "deck-style.js")):
        if os.path.exists(rel):
            return os.path.abspath(rel)
    return os.path.abspath(os.path.join(HERE, "..", "tools", "deck-style.js"))


RENDERER = _find_renderer()
OUTDIR = os.path.join(HERE, "static", "native")
LESSONS = os.path.join(HERE, "hist_lessons.json")

HIST_SYSTEM = (
    "你是资深高中历史教研，按统编版《中外历史纲要（上）》的史实规范出课，"
    "为新课标五大核心素养（唯物史观、时空观念、史料实证、历史解释、家国情怀）服务。"
    "只输出 JSON，不写解释、不加 markdown。"
)

HIST_METHOD = """【历史课怎么讲】
一、一页只回答一个历史问题，标题必须是判断而不是话题。
   反例「秦朝的政治制度」是话题；正例「**皇帝**一人决断，**郡县**替他管到县」是判断。
二、史料实证：有实物、文献、地图就先给材料，让学生从材料看出结论，最后才落结论。
   只能用教材真实出现的史实、文物、引文。一个字都不许编：不虚构年份、不虚构数字、
   不虚构古人原话、不把后世评价说成当时记载。
   实物名称要写准（元谋人门齿化石、殷墟刻辞龟甲、何尊及铭文中的「中国」、
   里耶秦简户籍簿、睡虎地秦墓竹简、西汉驷马安车）。
三、时空观念：年代写法统一（约公元前2070年 / 公元前356年 / 公元9年 / 184年）。
   讲制度、讲事件要给坐标：哪一年、哪个区域。
四、历史解释：把「发生了什么」与「后来怎么评价」分开。同一件事存在多种评价时
   （如秦始皇），要呈现「史实一致、评价不同」，这是训练历史解释最好的地方。
五、因果给链条：条件→选择→结果，不要只丢结论。
"""

SPEC_RULES = """【你输出的不是坐标，是内容结构。版面由程序自动排，你完全不用管 x/y/w。】
严格输出这个 JSON：
{"layout":"骨架名","kicker":"左上小标","title":"结论式标题","sub":"一句副标题",
 "tip":"页脚一句话","fig":"图元名","blocks":[{...}],"s":步数,"answer":"答案（仅练习页）"}

骨架（按本页内容挑；同一节课不许连着两页用同一种）：
· hero —— 导入页。大标题 + 右侧一张大图 + 下面最多 2 张要点卡。fig 必填。
· single —— 单栏纵向。2–3 张整宽卡，层层推进，讲因果或递进最合适。
· two-col —— 左图右说。左边一张材料图（fig 必填）+ 题注，右边 2–3 张解释卡。
· three-col —— 三列并列。必须正好 3 块：三个时段／三个方面／三种观点。
· grid2 —— 四宫格。必须正好 4 块：四项措施、四个特征。
· compare —— 左右对照。正好 2 块，每块 head 是一方，items 是 2–3 条短句。
· timeline —— 时间轴。4–5 块，tag 写年代，head 写事件，body 写一句。
· flow —— 流程。3–4 块，按先后推进。
· quote —— 史料引文。第 1 块 tag 写出处、body 写引文原文；第 2 块 head/body 写解读。
· map —— 地图。fig 必填（map_cn／river／wall），右侧 3 条注记。
· quiz —— 练习。**一页只放一道题**：第 1 块 tag 写题型（如「选择题」）、body 写题干（≤40 字）、items 正好 4 个选项；answer 一句话点明答案和理由（≤40 字），不要罗列多题答案。
· bignumber —— 大数字／大年份。第 1 块 tag 是大字（如「170万年」），head/body 是解读，后接最多 2 块陪衬。

block 字段：{"tag":"小标签","head":"小标题","body":"正文 15–40 字","color":"blue|green|orange|red|yellow|purple|brown","items":["短句"]}
同一页 color 不超过 3 种。

fig 可选：map_cn（中国轮廓）、oracle（龟甲）、ding（青铜鼎）、bamboo（竹简）、coin（布币）、person（人物）、scroll（卷轴）、wall（城墙）、river（水系）

【硬要求】
· title 必填、是判断句，**长度控制在 10–18 个汉字**（超了就会断行断在词中间，标题一散整页就散）。
· kicker（6–14 字，写时段或单元定位）、sub（一句 15–25 字）可留空，但导入页和概念页建议给。
· 标题里可以用 **两个字** 包住要强调的部分（会渲染成荧光笔），一页最多一处。
· 卡片 body 15–40 字，最多两行，不要把整段教材搬上来。
· s 取 2–5，按这页信息量定；练习页的答案一定放在最后一步。
· 每页正文里的年代、人名、地名、制度名必须真实准确。
· 图元要和这页说的东西对应：讲器物用 oracle/coin/bamboo/ding，讲城防疆域用 wall/map_cn，
  讲水系用 river，讲文献用 scroll，讲人物用 person。对不上就别放图。
"""

OUTLINE_SYSTEM = "你是资深高中历史教研，负责把一节课拆成课件页面大纲。只输出 JSON，不写解释。"

OUTLINE_RULES = """【任务】把下面的课时内容拆成一页一页的课件大纲。只做规划，不写页面正文。

输出：
{"meta":{"title":"整节课标题","subject":"历史","unit":"单元名","lesson":"课时名",
 "facts":["本课必须讲准的关键史实，8-14条，每条一句、含年代或专名"]},
 "outline":[
  {"id":1,"kind":"页面类型","layout":"建议骨架名","t":"结论式标题","sub":"一句副标题",
   "tip":"页脚一句话","s":本页步数,"goal":"本页目标","focus":"这页最容易被误解的一点",
   "doc":"本页用到的实物／文献／地图名称","points":["要点1","要点2","要点3"]}
 ]}

【kind】导入 / 史实 / 概念 / 地图 / 对比 / 过程 / 史料 / 练习 / 小结
【layout】hero / single / two-col / three-col / grid2 / compare / timeline / flow / quote / map / quiz / bignumber

【硬要求】
· 总页数必须正好 {pages} 页。
· 第 1 页导入：用一件具体的东西（文物、数字、当时人的一句话）把人拉进来，不要「本课我们将学习」这种开场。
· 最后 1 页小结：不是复述，而是把整节课收成一条线（几个环节怎么咬合）。
· 练习页至少 2 页且不连放：一页放中段（学完一个完整板块立刻练），一页放结尾前。
· 史料页至少 2 页；地图页至少 1 页（本单元每课都有现成地图可画）。
· 每一页都要有独立教学功能；两页讲同一件事就合并，不许为凑页数灌水。
· 相邻两页的 layout 不要相同。
· 每项必须完整包含 id、kind、layout、t、sub、tip、s、goal、focus、doc、points 十一个字段，
  一个都不能少、不能为 null（doc 可为空字符串）；s 为 2–5 的整数且各页不同。
· t 必须是判断句，不能是话题词。

只输出 JSON。"""

# ─────────────────────── 调用 ───────────────────────

CFG = None
TOK = {"in": 0, "out": 0, "calls": 0}


def chat(msgs, max_tokens=4096, temperature=0.85, retries=4):
    cfg = CFG
    url = cfg["base_url"].rstrip("/") + "/chat/completions"
    payload = {
        "model": cfg["model"], "messages": msgs,
        "temperature": temperature, "max_tokens": max_tokens,
        "response_format": {"type": "json_object"},
        "thinking": {"type": "disabled"},
    }
    data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        url, data=data,
        headers={"Authorization": "Bearer " + cfg["api_key"], "Content-Type": "application/json"},
        method="POST")
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    for att in range(retries + 1):
        try:
            with opener.open(req, timeout=300) as r:
                body = json.loads(r.read().decode("utf-8"))
            TOK["calls"] += 1
            msg = body["choices"][0]["message"]
            u = body.get("usage", {})
            TOK["in"] += u.get("prompt_tokens", 0)
            TOK["out"] += u.get("completion_tokens", 0)
            return (msg.get("content") or ""), u
        except urllib.error.HTTPError as e:
            detail = e.read().decode("utf-8", "replace")
            if e.code in (401, 402, 403):
                raise RuntimeError("账号／余额问题 HTTP %d：%s" % (e.code, detail[:300]))
            if e.code in (429, 500, 502, 503, 504) and att < retries:
                w = min(40.0, 3.0 * (2 ** att))
                print("  [重试] HTTP %d，%.0fs 后重试" % (e.code, w))
                time.sleep(w)
                continue
            raise RuntimeError("HTTP %d：%s" % (e.code, detail[:300]))
        except (urllib.error.URLError, TimeoutError, OSError) as e:
            if att < retries:
                w = min(20.0, 3.0 * (2 ** att))
                print("  [重试] 网络 %s，%.0fs 后重试" % (type(e).__name__, w))
                time.sleep(w)
                continue
            raise


def ask_json(msgs, max_tokens=4096, temperature=0.85, tag=""):
    content, u = chat(msgs, max_tokens=max_tokens, temperature=temperature)
    if not content.strip():
        raise RuntimeError("%s 返回空内容（usage=%s）" % (tag, u))
    return _parse(content)


def validate_spec(sp):
    """只兜底结构性错误。版面合法性由 hist_deck 保证。"""
    errs = []
    if not isinstance(sp, dict):
        return ["不是 JSON 对象"]
    if not (sp.get("title") or "").strip():
        errs.append("title 不能为空")
    lay = sp.get("layout")
    if lay not in D.LAYOUTS:
        errs.append("layout=%s 不在可选骨架里" % lay)
    bs = sp.get("blocks")
    if bs is not None and not isinstance(bs, list):
        errs.append("blocks 必须是数组")
    need = {"three-col": 3, "grid2": 4, "compare": 2, "map": 3}
    if lay in need and len(bs or []) < need[lay]:
        errs.append("%s 骨架需要 %d 个 block，现在只有 %d 个" % (lay, need[lay], len(bs or [])))
    if lay in ("hero", "two-col", "map") and not sp.get("fig"):
        sp["fig"] = {"hero": "scroll", "two-col": "oracle", "map": "map_cn"}[lay]
    if lay == "quiz":
        b0 = (bs or [{}])[0]
        if not (b0.get("body") or "").strip():
            errs.append("quiz 页第 1 块的 body 必须是题干")
        if len(b0.get("items") or []) != 4:
            errs.append("quiz 页必须正好 4 个选项")
        ans = (sp.get("answer") or "").strip()
        if not ans:
            errs.append("quiz 页必须给 answer")
        elif len(ans) > 40:
            errs.append("quiz 页 answer 超过 40 字（一页只讲一道题，答案一句话说完）")
        if len((b0.get("body") or "")) > 40:
            errs.append("quiz 题干超过 40 字（一页一道题，题干要短）")
    return errs


def plan(lesson, pages):
    print("──── 大纲：%s（%d 页）" % (lesson["lesson"], pages))
    msgs = [
        {"role": "system", "content": OUTLINE_SYSTEM},
        {"role": "user", "content": (
            "课时：%s\n教材出处：%s\n\n【教材原文要点，只能用它，不得增补】\n%s\n\n%s"
            % (lesson["lesson"], lesson["source"], lesson["material"],
               OUTLINE_RULES.replace("{pages}", str(pages))))},
    ]
    doc = ask_json(msgs, max_tokens=7000, temperature=0.7, tag="大纲")
    ol = doc.get("outline") or []
    if not ol:
        raise RuntimeError("大纲为空")
    if len(ol) > pages:
        doc["outline"] = ol[:pages]
    print("  大纲 %d 页，关键史实 %d 条" % (len(doc["outline"]), len((doc.get("meta") or {}).get("facts") or [])))
    for it in doc["outline"]:
        print("   %2s [%-9s/%-9s] %s" % (it.get("id"), it.get("kind"), it.get("layout"), it.get("t")))
    return doc


def sig(pages):
    return "、".join("%s" % p.get("layout") for p in pages) if pages else ""


def gen_page(item, facts, done, lesson_name, note=""):
    used = sig(done)
    user = (
        "课时：%s\n\n本页大纲项：\n%s\n\n【本课必须讲准的史实】\n%s\n\n"
        "【这一节已经用过的骨架】%s（本页必须换一种）\n\n%s\n\n"
        "只输出本页 JSON。"
        % (lesson_name, json.dumps(item, ensure_ascii=False),
           "\n".join("· " + f for f in facts),
           used or "（这是第一页）", note))
    msgs = [
        {"role": "system", "content": HIST_SYSTEM + "\n\n" + HIST_METHOD + "\n\n" + SPEC_RULES},
        {"role": "user", "content": user},
    ]
    sp = ask_json(msgs, max_tokens=2600, temperature=0.85, tag="第%s页" % item.get("id"))
    if not sp.get("layout") and item.get("layout"):
        sp["layout"] = item["layout"]
    return sp


def render(pages, title, outfile):
    doc = {"course": title, "lesson": title,
           "pages": [{"head": False, "els": p["els"]} for p in pages]}
    inp = outfile.replace(".json", ".src.json")
    with open(inp, "w", encoding="utf-8") as f:
        json.dump(doc, f, ensure_ascii=False, indent=1)
    r = subprocess.run(["node", RENDERER, inp, outfile],
                       capture_output=True, text=True, encoding="utf-8", errors="replace")
    if r.returncode != 0:
        raise RuntimeError("渲染失败：%s" % (r.stderr or r.stdout)[-1200:])
    warns = [l.strip()[2:] for l in r.stdout.splitlines() if l.strip().startswith("- 第")]
    try:
        o = json.load(open(outfile, encoding="utf-8"))
        for i, n in enumerate(o.get("nativeSlides", [])):
            tf_ = [e["transform"] for e in n["slide"]["elements"]
                   if e.get("transform") and e["transform"]["height"] < 800]
            if tf_:
                bottom = max(t["y"] + t["height"] for t in tf_)
                if bottom < 700:
                    warns.append("第 %d 页：内容只铺到 y=%d，下半页空着" % (i + 1, int(bottom)))
    except Exception as e:
        print("  （均衡检查跳过：%s）" % e)
    return warns


def build(lesson, pages, repair_rounds=1, reuse_outline=False):
    t0 = time.time()
    olfile = os.path.join(OUTDIR, "hist_%s.outline.json" % lesson["id"])
    if reuse_outline and os.path.exists(olfile):
        doc = json.load(open(olfile, encoding="utf-8"))
        print("──── 复用已存大纲：%s" % olfile)
    else:
        doc = plan(lesson, pages)
        os.makedirs(OUTDIR, exist_ok=True)
        json.dump(doc, open(olfile, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    facts = (doc.get("meta") or {}).get("facts") or []
    outline = doc["outline"]

    specs, built = [], []
    for it in outline:
        idx = it.get("id") or len(specs) + 1
        sp, errs = None, None
        for att in range(3):
            note = "" if att == 0 else ("上一次输出没通过校验（%s）。请修正后重新输出完整 JSON。"
                                        % "；".join((errs or [])[:3]))
            try:
                cand = gen_page(it, facts, specs, lesson["lesson"], note)
            except Exception as e:
                print("  第%s页异常：%s" % (idx, e))
                time.sleep(2)
                continue
            errs = validate_spec(cand)
            if not errs:
                sp = cand
                break
            print("  第%s页校验失败(%d)：%s" % (idx, att + 1, "；".join(errs[:3])))
        if sp is None:
            print("  第%s页放弃" % idx)
            continue
        specs.append(sp)
        built.append(D.build_page(sp, len(built)))
        print("  第 %d/%d 页 [%-9s] ok  in=%d out=%d 元≈%.3f"
              % (len(built), len(outline), sp["layout"], TOK["in"], TOK["out"], cost()))

    os.makedirs(OUTDIR, exist_ok=True)
    out = os.path.join(OUTDIR, "hist_%s.json" % lesson["id"])
    warns = render(built, lesson["lesson"], out)
    print("──── 渲染完成：%d 页，几何报警 %d 条" % (len(built), len(warns)))
    for w in warns[:10]:
        print("   " + w)

    for rnd in range(repair_rounds):
        bad = {}
        for w in warns:
            try:
                n = int(w.split("页")[0].replace("第", "").strip())
            except Exception:
                continue
            bad.setdefault(n, []).append(w)
        if not bad:
            break
        print("──── 修复轮 %d：%d 页" % (rnd + 1, len(bad)))
        for n, ms in sorted(bad.items()):
            i = n - 1
            if not (0 <= i < len(specs)):
                continue
            it = outline[i] if i < len(outline) else {}
            note = ("这一页渲染出来有问题：%s。请换一种骨架重写这页内容。"
                    % "；".join(ms[:3]))
            try:
                cand = gen_page(it, facts, [s for j, s in enumerate(specs) if j != i],
                                lesson["lesson"], note)
                if not validate_spec(cand):
                    specs[i] = cand
                    built[i] = D.build_page(cand, i)
                    print("   第 %d 页已重排（%s）" % (n, cand.get("layout")))
            except Exception as e:
                print("   第 %d 页修复失败：%s" % (n, e))
        warns = render(built, lesson["lesson"], out)

    # 讲稿素材：每页一句"讲解要点"，供平台一键生成讲稿时作依据
    narration = [{"page": i + 1, "layout": s.get("layout"), "title": s.get("title"),
                  "sub": s.get("sub"), "tip": s.get("tip"),
                  "points": [b.get("head") or b.get("tag") or "" for b in (s.get("blocks") or [])]}
                 for i, s in enumerate(specs)]
    with open(os.path.join(OUTDIR, "hist_%s.pages.json" % lesson["id"]), "w", encoding="utf-8") as f:
        json.dump({"lesson": lesson["lesson"], "meta": doc.get("meta"), "outline": outline,
                   "specs": specs, "narration_plan": narration}, f, ensure_ascii=False, indent=1)

    print("════ %s 完成：%d 页，%.1fs，%d 次调用，in=%d out=%d，估算 %.3f 元"
          % (lesson["id"], len(built), time.time() - t0, TOK["calls"], TOK["in"], TOK["out"], cost()))
    print("OUT=" + out)
    return out


def cost():
    return TOK["in"] / 1e6 * 2.0 + TOK["out"] / 1e6 * 8.0


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--lesson", default=None)
    ap.add_argument("--all", action="store_true")
    ap.add_argument("--pages", type=int, default=24)
    ap.add_argument("--no-repair", action="store_true")
    ap.add_argument("--from-outline", action="store_true")
    a = ap.parse_args()

    CFG = load_config()
    pool = json.load(open(LESSONS, encoding="utf-8"))["lessons"]
    todo = pool if a.all else [x for x in pool if x["id"] == a.lesson]
    if not todo:
        print("没有匹配课时，可选：%s" % ", ".join(x["id"] for x in pool))
        sys.exit(1)
    for les in todo:
        build(les, a.pages, repair_rounds=0 if a.no_repair else 1, reuse_outline=a.from_outline)