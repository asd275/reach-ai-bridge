# -*- coding: utf-8 -*-
"""平台 native 课件的讲稿生成（本平台供给点的最后一段）。

与 lecture_gen.generate_free_lecture 对标，只换输入源：
free 版读成品 HTML 的 <section> 文字，这里读 native slide 每页元素的文字。
提示词、_chat 调用、页×步对齐校验、重试策略全部沿用原项目。
产物：static/native/{stem}.lecture.json
"""
import json
import os
import re

import _modes as M
from _modes import MODES, TEACH
from deepseek_gen import _chat
from generator import load_config

ROOT = os.path.dirname(os.path.abspath(__file__))
NATIVE_DIR = os.path.join(ROOT, "static", "native")


def _clean(s):
    s = re.sub(r"\*\*(.+?)\*\*", r"\1", str(s))
    return re.sub(r"\s+", " ", s).strip()


def _el_text(e):
    """取一个元素上会被人看见的文字。只取文字类零件，图形零件一律忽略。"""
    k = e.get("k")
    if k == "text":
        raw = [e.get("text")]
    elif k == "card":
        raw = [e.get("tag"), e.get("title"), e.get("body")]
    elif k == "chip":
        raw = [e.get("tag")]
    else:
        return ""
    return " / ".join(x for x in (_clean(p) for p in raw if p) if x)


def page_step_text(page):
    """返回 {步号: 该步画面上的全部文字}"""
    bucket = {}
    for e in page.get("els", []):
        try:
            s = int(e.get("s") or 1)
        except Exception:
            s = 1
        t = _el_text(e)
        if t:
            bucket.setdefault(s, []).append(t)
    return {k: " | ".join(v) for k, v in bucket.items()}


def build_lecture_native(pages, config, mode=TEACH):
    """按每页每步画面文字生成讲稿，返回与页、步对齐的二维数组 vo[页][步]。"""
    if mode not in MODES:
        mode = TEACH
    lec_sys = M.TEACH_LECTURE_SYSTEM if mode == TEACH else M.SCIENCE_LECTURE_SYSTEM

    steps = []
    blocks = []
    for i, pg in enumerate(pages, 1):
        s = int(pg.get("s") or 1)
        steps.append(s)
        st = page_step_text(pg)
        lines = ["===== 第 %d 页（共 %d 步）=====" % (i, s)]
        for k in range(1, s + 1):
            lines.append("第 %d 步画面文字：%s"
                         % (k, st.get(k, "（本步无独立文字，承接上一步）")))
        blocks.append("\n".join(lines))

    messages = [
        {"role": "system", "content": lec_sys},
        {"role": "user", "content": "\n\n".join(blocks)},
    ]

    last_err = None
    for _ in range(3):
        try:
            msgs = messages
            if last_err:
                msgs = messages + [{"role": "user",
                                    "content": "上一次输出不符合格式：%s。请严格按规定格式重新输出完整 JSON，不要解释。" % last_err}]
            msg, _ = _chat(msgs, config, thinking=True, max_tokens=16000, temperature=0.7)
            out = json.loads(msg["content"])
            vo_pages = out.get("pages")
            if not isinstance(vo_pages, list) or len(vo_pages) != len(pages):
                raise RuntimeError("pages 缺失或讲稿页数 ≠ 课件页数 %d" % len(pages))
            result = []
            for i, (s, item) in enumerate(zip(steps, vo_pages), 1):
                if not isinstance(item, dict) or not isinstance(item.get("vo"), list):
                    raise RuntimeError("第 %d 页缺少 vo 数组" % i)
                vo = [str(x).strip() for x in item["vo"]]
                if len(vo) != s:
                    raise RuntimeError("第 %d 页讲稿段数 %d ≠ 步数 %d" % (i, len(vo), s))
                if any(not x for x in vo):
                    raise RuntimeError("第 %d 页有空的讲稿段" % i)
                result.append(vo)
            return result
        except Exception as e:
            last_err = repr(e)
    raise RuntimeError("讲稿生成连续 3 次失败：%s" % last_err)


def generate_native_lecture(native_json_path, config=None, mode=None):
    """读 native 课件 JSON，生成逐页逐步讲稿，落同目录 {stem}.lecture.json。"""
    config = config or load_config()
    data = json.load(open(native_json_path, encoding="utf-8"))
    pages = data.get("pages") or []
    if not pages:
        raise RuntimeError("native 课件没有 pages：%s" % native_json_path)
    mode = mode or data.get("mode") or TEACH

    vo_pages = build_lecture_native(pages, config, mode=mode)

    stem = os.path.splitext(os.path.basename(native_json_path))[0]
    if stem.endswith(".pages"):        # 源数据文件 <stem>.pages.json → 讲稿与课件 json 并列
        stem = stem[:-6]
    lecture = {
        "stem": stem,
        "topic": data.get("topic", ""),
        "mode": mode,
        "steps": [
            {"key": "p%02d_%d" % (pi, si), "text": vo_pages[pi - 1][si - 1]}
            for pi in range(1, len(pages) + 1)
            for si in range(1, int(pages[pi - 1].get("s") or 1) + 1)
        ],
    }
    out = os.path.join(os.path.dirname(os.path.abspath(native_json_path)),
                       stem + ".lecture.json")
    json.dump(lecture, open(out, "w", encoding="utf-8"),
              ensure_ascii=False, indent=1)
    return out, lecture


if __name__ == "__main__":
    import sys
    if len(sys.argv) < 2:
        raise SystemExit("用法：python lecture_native.py <native课件json> [teach|science]")
    path = sys.argv[1]
    if not os.path.exists(path):
        path = os.path.join(NATIVE_DIR, sys.argv[1])
    m = sys.argv[2] if len(sys.argv) > 2 else None
    out, lec = generate_native_lecture(path, mode=m)
    print("OK", out, "段数", len(lec["steps"]))