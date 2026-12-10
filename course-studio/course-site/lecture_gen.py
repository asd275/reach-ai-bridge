# -*- coding: utf-8 -*-
"""连贯课堂讲稿生成器。

基于课件 PAGES 的真实画面内容，让 DeepSeek 写一段口语化、连贯、有老师口吻的
完整讲课稿，并严格按"每步一段"切分，供 TTS 合成一条无缝完整音轨。

只重新生成讲稿，不改动课件视觉。产物：static/courses/audio/{stem}/lecture.json
"""
import json
import os
import re

import _modes as M
from _modes import TEACH, SCIENCE, MODES
from deepseek_gen import _chat
from generator import load_config

ROOT = os.path.dirname(os.path.abspath(__file__))
COURSES_DIR = os.path.join(ROOT, "static", "courses")
AUDIO_ROOT = os.path.join(COURSES_DIR, "audio")

SYSTEM_RULES = """你是一名经验丰富、讲课有感染力的高中老师。现在要把这节课，讲成一段连贯的、有感情的课堂口语，效果对标"讲课视频"里的老师旁白。

【总体要求】
1. 老师第一人称、彻底口语化，像真人在课堂上对着学生讲，不要书面语、不要字幕腔、不要罗列说明书式的句子。
2. 整节课是一气呵成的连贯讲述：多用自然的承接和过渡，比如"我们先来看""好，接下来""注意了""为什么呢""你看""换句话说"，让前后句、前后步骤之间有口语上的衔接，而不是一条条孤立的短句。
3. 语气有起伏：会设问、会强调重点、会带着学生一步步想，但不浮夸、不煽情、不拖长音。
4. 术语和讲法必须准确：概念要讲得对、讲得清楚。英语语法不要使用"固定搭配""固定句型"这类说法，要用句子分析的思路讲，比如"一个谓语管一个句子""位置决定成分""先找谓语，再看它后面接了多大一块"；其他学科按本学科的准确概念和逻辑讲。
5. 每段长度随内容自然变化，建议 40 到 90 字，不要每段都一样长；可以有较短的强调句。

【切分与对齐——硬约束】
- 必须严格按给定的每一页、每一步来切分：每页输出的段落数，必须等于该页给定的步数，顺序不能乱、不能合并、不能多也不能少。
- 第 N 步的那段，只能讲这一步画面上正在揭示的内容，不要提前讲后面步骤才出现的知识点（可以用"接下来我们再看"带过，但不能先讲透）。
- 每一段都要能单独念出来，但拼在一起必须是连贯的一整段讲述。
- 若某页给出了"重点圈画词"，讲到对应步骤时必须把该词自然念出（缩写要还原成完整词，如要念 have 就不要只说 've），确保画面圈画能对上声音；但不要为念词而破坏口语连贯。

【输出格式】
只输出一个 JSON 对象，不要输出任何解释或 Markdown 代码块：
{"pages": [{"vo": ["第1页第1步的讲稿", "第1页第2步的讲稿"]}, {"vo": ["……"]}]}
其中 pages 数组顺序与输入的页顺序一致，每个 vo 数组长度等于该页步数。"""


def strip_html(s):
    s = re.sub(r"<br\s*/?>", "\n", s)
    s = re.sub(r"</(?:p|div|li|tr|h[1-6])>", "\n", s)
    s = re.sub(r"<[^>]+>", "", s)
    s = re.sub(r"[ \t]+", " ", s)
    s = re.sub(r"\n\s*\n+", "\n", s)
    return s.strip()


def page_readable(pg):
    """把一页画面里的可读教学内容整理成文本，供模型理解这一步在讲什么。"""
    parts = ["标题：" + pg.get("t", "")]
    if pg.get("sub"):
        parts.append("概述：" + pg["sub"])
    if pg.get("tip"):
        parts.append("要点：" + pg["tip"])
    if pg.get("body"):
        txt = strip_html(pg["body"])
        if txt:
            parts.append("画面文字：\n" + txt)
    dia = pg.get("d") or pg.get("dia")
    if isinstance(dia, dict):
        lines = []
        if dia.get("cap"):
            lines.append("例句：" + dia["cap"])
        for r in dia.get("rows", []):
            if r.get("top"):
                seg = r["top"] + "："
                seg += "，".join(
                    "%s（%s）" % (tk.get("t"), tk.get("lab", ""))
                    for tk in r.get("toks", []))
                lines.append(seg)
        if lines:
            parts.append("图解：\n" + "\n".join(lines))
    return "\n".join(parts)


def _as_int(v):
    return v if isinstance(v, int) else int(v)


def build_lecture(pages, config):
    """调一次模型生成全课连贯讲稿，返回与 PAGES 对齐的 vo 二维数组。"""
    blocks = []
    for i, pg in enumerate(pages, 1):
        mark_lines = []
        for mk in pg.get("marks") or []:
            word = mk.get("cue") or mk.get("text")
            mark_lines.append("第 %s 步需自然念到：%s" % (mk.get("si"), word))
        marks_text = ("\n本页重点圈画词（讲到对应步骤时必须自然地把这个词念出来，让画面圈画能对上声音；"
                      "要融入句子、不要生硬罗列）：\n" + "\n".join(mark_lines)) if mark_lines else ""
        blocks.append(
            "===== 第 %d 页（共 %d 步）=====\n%s\n旧讲稿（可参考知识点，但要改写成连贯口语，不要照抄）：%s%s"
            % (i, _as_int(pg["s"]), page_readable(pg),
               " / ".join(pg.get("vo", [])), marks_text))
    user = "\n\n".join(blocks)
    messages = [
        {"role": "system", "content": SYSTEM_RULES},
        {"role": "user", "content": user},
    ]
    # 模型偶发返回缺字段/结构偏离（如某页缺 vo），用带反馈的闭环重试，而不是 KeyError 崩溃
    last_err = None
    for attempt in (1, 2, 3):
        try:
            msgs = messages
            if last_err:
                msgs = messages + [{"role": "user",
                                    "content": "上一次输出不符合格式：%s。请严格按规定格式重新输出完整 JSON，不要解释。" % last_err}]
            msg, _ = _chat(msgs, config, thinking=True, max_tokens=16000, temperature=0.7)
            out = json.loads(msg["content"])
            vo_pages = out.get("pages")
            if not isinstance(vo_pages, list) or len(vo_pages) != len(pages):
                raise RuntimeError("pages 缺失或讲稿页数 %r ≠ 课件页数 %d"
                                   % (vo_pages, len(pages)))
            result = []
            for i, (pg, item) in enumerate(zip(pages, vo_pages), 1):
                if not isinstance(item, dict) or not isinstance(item.get("vo"), list):
                    raise RuntimeError("第 %d 页缺少 vo 数组" % i)
                vo = [str(x).strip() for x in item["vo"]]
                if len(vo) != _as_int(pg["s"]):
                    raise RuntimeError("第 %d 页讲稿段数 %d ≠ 步数 %d"
                                       % (i, len(vo), _as_int(pg["s"])))
                result.append(vo)
            return result
        except Exception as e:
            last_err = repr(e)
    raise RuntimeError("讲稿生成连续 3 次失败：%s" % last_err)


def v2_page_readable(page):
    """把 V2 结构化页（items + scene）转成可读文本，供讲稿模型理解画面。"""
    parts = ["标题：" + page.get("t", {}).get("text", "")]
    for it in page.get("items", []):
        typ = it.get("type")
        if typ in ("kicker", "title", "para"):
            parts.append(it.get("text", ""))
        elif typ == "pills":
            parts.append("标签：" + "、".join(x.get("text", "")
                                             for x in it.get("items", [])))
        elif typ == "timeline":
            for x in it.get("items", []):
                parts.append("%s %s：%s" % (x.get("dot", ""),
                             x.get("title", ""), x.get("desc", "")))
        elif typ == "sticky":
            parts.append("便签（%s）：%s" % (it.get("label", ""),
                         it.get("text", "")))
        elif typ == "card":
            parts.append("结论卡：" + strip_html(it.get("text", "")))
    sc = page.get("scene")
    if isinstance(sc, dict):
        pr = sc.get("params", {})
        st = sc.get("type")
        if st == "portrait":
            parts.append("场景：人物 %s %s" % (pr.get("label", ""),
                         pr.get("bubble", "")))
        elif st == "meeting":
            parts.append("场景：人物对话 " + "、".join(
                p.get("label", "") for p in pr.get("people", [])))
        elif st == "building":
            parts.append("场景：地基 %s，楼层 %s" % (pr.get("base", ""),
                         "、".join(pr.get("floors", []))))
        elif st == "flow":
            parts.append("场景：流程 " + "、".join(pr.get("steps", [])))
        elif st == "compare":
            parts.append("场景：对比 " + "、".join(
                c.get("title", "") for c in pr.get("columns", [])))
    return "\n".join(x for x in parts if x)


def build_lecture_v2(v2_pages, config):
    """从 V2 结构化页生成对齐 vo 二维数组，闭环逻辑与 build_lecture 一致。"""
    blocks = []
    for i, pg in enumerate(v2_pages, 1):
        blocks.append("===== 第 %d 页（共 %d 步）=====\n%s"
                      % (i, _as_int(pg["s"]), v2_page_readable(pg)))
    user = "\n\n".join(blocks)
    messages = [
        {"role": "system", "content": SYSTEM_RULES},
        {"role": "user", "content": user},
    ]
    last_err = None
    for attempt in (1, 2, 3):
        try:
            msgs = messages
            if last_err:
                msgs = messages + [{"role": "user",
                                    "content": "上一次输出不符合格式：%s。请严格按规定格式重新输出完整 JSON，不要解释。" % last_err}]
            msg, _ = _chat(msgs, config, thinking=True, max_tokens=16000,
                           temperature=0.7)
            out = json.loads(msg["content"])
            vo_pages = out.get("pages")
            if not isinstance(vo_pages, list) or len(vo_pages) != len(v2_pages):
                raise RuntimeError("pages 缺失或讲稿页数 ≠ 课件页数")
            result = []
            for i, (pg, item) in enumerate(zip(v2_pages, vo_pages), 1):
                if not isinstance(item, dict) or not isinstance(item.get("vo"), list):
                    raise RuntimeError("第 %d 页缺少 vo 数组" % i)
                vo = [str(x).strip() for x in item["vo"]]
                if len(vo) != _as_int(pg["s"]):
                    raise RuntimeError("第 %d 页讲稿段数 %d ≠ 步数 %d"
                                       % (i, len(vo), _as_int(pg["s"])))
                result.append(vo)
            return result
        except Exception as e:
            last_err = repr(e)
    raise RuntimeError("讲稿生成连续 3 次失败：%s" % last_err)


def generate_v2_lecture(v2_pages, stem, config=None):
    """V2：直接用结构化页生成讲稿并落 lecture.json，不经过 HTML 反解析。"""
    config = config or load_config()
    vo_pages = build_lecture_v2(v2_pages, config)
    out_dir = os.path.join(AUDIO_ROOT, stem)
    os.makedirs(out_dir, exist_ok=True)
    lecture = {
        "stem": stem,
        "steps": [
            {"key": "p%02d_%d" % (pi, si), "text": vo_pages[pi - 1][si - 1]}
            for pi in range(1, len(v2_pages) + 1)
            for si in range(1, _as_int(v2_pages[pi - 1]["s"]) + 1)
        ],
    }
    out = os.path.join(out_dir, "lecture.json")
    json.dump(lecture, open(out, "w", encoding="utf-8"),
              ensure_ascii=False, indent=1)
    return out, lecture


def generate_for(course_html_path, config=None):
    config = config or load_config()
    html = open(course_html_path, encoding="utf-8").read()
    m = re.search(r"const PAGES\s*=\s*", html)
    pages, _ = json.JSONDecoder().raw_decode(html, m.end())
    vo_pages = build_lecture(pages, config)

    stem = os.path.splitext(os.path.basename(course_html_path))[0]
    out_dir = os.path.join(AUDIO_ROOT, stem)
    os.makedirs(out_dir, exist_ok=True)
    lecture = {
        "stem": stem,
        "steps": [
            {"key": "p%02d_%d" % (pi, si), "text": vo_pages[pi - 1][si - 1]}
            for pi in range(1, len(pages) + 1)
            for si in range(1, _as_int(pages[pi - 1]["s"]) + 1)
        ],
    }
    out = os.path.join(out_dir, "lecture.json")
    json.dump(lecture, open(out, "w", encoding="utf-8"),
              ensure_ascii=False, indent=1)
    return out, lecture


# ==================== 自由画布（free）讲稿 ====================
from html.parser import HTMLParser


class _FreeStepParser(HTMLParser):
    """把一个 free section 的文字按 data-s 归属到对应步。"""
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.stack, self.parts = [], {}

    def handle_starttag(self, tag, attrs):
        ds = dict(attrs).get("data-s")
        self.stack.append((tag, int(ds) if ds is not None else None))

    def handle_endtag(self, tag):
        if self.stack and self.stack[-1][0] == tag:
            self.stack.pop()
        else:  # 容错：找到匹配项弹掉
            for k in range(len(self.stack) - 1, -1, -1):
                if self.stack[k][0] == tag:
                    del self.stack[k:]
                    break

    def handle_data(self, data):
        for tag, ds in reversed(self.stack):
            if ds is not None:
                self.parts.setdefault(ds, []).append(data)
                break


def _free_step_text(section_html):
    """返回 {步号: 该步画面纯文本}。"""
    p = _FreeStepParser()
    p.feed(section_html)
    out = {}
    for ds, chunks in p.parts.items():
        out[ds] = re.sub(r"\s+", " ", "".join(chunks)).strip()
    return out


def build_lecture_free(sections, meta, config, mode=TEACH):
    """free 专用：按每步画面文字构建 prompt，返回与各页 s 对齐的 vo 二维数组。
    mode 决定讲稿口吻：教学=老师课堂口语，科普=科普讲述者旁白。"""
    if mode not in MODES:
        mode = TEACH
    lec_sys = M.TEACH_LECTURE_SYSTEM if mode == TEACH else M.SCIENCE_LECTURE_SYSTEM
    blocks = []
    for i, (sec, mt) in enumerate(zip(sections, meta), 1):
        s = _as_int(mt["s"])
        step_text = _free_step_text(sec)
        lines = ["===== 第 %d 页（共 %d 步）=====" % (i, s)]
        for k in range(1, s + 1):
            lines.append("第 %d 步画面文字：%s"
                         % (k, step_text.get(k, "（本步无独立文字，承接上一步）")))
        blocks.append("\n".join(lines))
    messages = [
        {"role": "system", "content": lec_sys},
        {"role": "user", "content": "\n\n".join(blocks)},
    ]
    last_err = None
    for attempt in (1, 2, 3):
        try:
            msgs = messages
            if last_err:
                msgs = messages + [{"role": "user",
                                    "content": "上一次输出不符合格式：%s。请严格按规定格式重新输出完整 JSON，不要解释。" % last_err}]
            msg, _ = _chat(msgs, config, thinking=True, max_tokens=16000, temperature=0.7)
            out = json.loads(msg["content"])
            vo_pages = out.get("pages")
            if not isinstance(vo_pages, list) or len(vo_pages) != len(meta):
                raise RuntimeError("pages 缺失或讲稿页数 ≠ 课件页数 %d" % len(meta))
            result = []
            for i, (mt, item) in enumerate(zip(meta, vo_pages), 1):
                if not isinstance(item, dict) or not isinstance(item.get("vo"), list):
                    raise RuntimeError("第 %d 页缺少 vo 数组" % i)
                vo = [str(x).strip() for x in item["vo"]]
                s = _as_int(mt["s"])
                if len(vo) != s:
                    raise RuntimeError("第 %d 页讲稿段数 %d ≠ 步数 %d" % (i, len(vo), s))
                result.append(vo)
            return result
        except Exception as e:
            last_err = repr(e)
    raise RuntimeError("讲稿生成连续 3 次失败：%s" % last_err)


def generate_free_lecture(course_html_path, config=None, mode=TEACH):
    """读 free 课件生成讲稿，落 audio/{stem}/lecture.json。与 TTS 无关。
    mode 决定讲稿口吻（教学/科普）。"""
    config = config or load_config()
    html = open(course_html_path, encoding="utf-8").read()
    sections = re.findall(r'<section class="page(?: active)?">.*?</section>', html, re.S)
    m = re.search(r"const PAGES\s*=\s*", html)
    meta, _ = json.JSONDecoder().raw_decode(html, m.end())
    if len(sections) != len(meta):
        raise RuntimeError("section 数 %d ≠ PAGES 数 %d" % (len(sections), len(meta)))
    vo_pages = build_lecture_free(sections, meta, config, mode=mode)

    stem = os.path.splitext(os.path.basename(course_html_path))[0]
    out_dir = os.path.join(AUDIO_ROOT, stem)
    os.makedirs(out_dir, exist_ok=True)
    lecture = {
        "stem": stem,
        "steps": [
            {"key": "p%02d_%d" % (pi, si), "text": vo_pages[pi - 1][si - 1]}
            for pi in range(1, len(meta) + 1)
            for si in range(1, _as_int(meta[pi - 1]["s"]) + 1)
        ],
    }
    out = os.path.join(out_dir, "lecture.json")
    json.dump(lecture, open(out, "w", encoding="utf-8"),
              ensure_ascii=False, indent=1)
    return out, lecture


if __name__ == "__main__":
    import sys
    if len(sys.argv) < 2:
        raise SystemExit("用法：python lecture_gen.py <课件名或路径>")
    name = sys.argv[1]
    fp = name if os.path.exists(name) else os.path.join(COURSES_DIR, name)
    if not os.path.exists(fp) and not fp.endswith(".html"):
        fp += ".html"
    if not os.path.exists(fp):
        raise SystemExit("找不到课件：%s" % name)
    head = open(fp, encoding="utf-8").read(4000)
    if os.path.basename(fp).startswith("free_") or "自由画布" in head:
        path, lec = generate_free_lecture(fp)
    else:
        path, lec = generate_for(fp)
    print("已生成讲稿：%s" % path)
    for st in lec["steps"]:
        print(" ", st["key"], "(%d字)" % len(st["text"]), st["text"][:40])
