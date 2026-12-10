# -*- coding: utf-8 -*-
"""自由画布 · 独立渲染器（零第三方依赖）

把 pages.json 渲染成一个可直接双击打开的单文件 HTML。

用法：
  python render.py pages.json                    # 输出 pages.html
  python render.py pages.json -o 我的课.html      # 指定输出
  python render.py pages.json --check-only       # 只校验，不出文件

pages.json 结构：
  {
    "title": "页面标题（浏览器标签 + 页内不显示）",
    "pages": [
      {"t": "目录里显示的本页名", "s": 3, "html": "<div class='fcard' data-card>...</div>"}
    ]
  }

本渲染器只做两件事：① 结构校验（标签闭合、禁用标签、data-s/data-card 是否齐）；② 套模板。它不评判版面好坏——那只归几何门。
"""
import argparse
import json
import os
import re
import sys
from html.parser import HTMLParser

HERE = os.path.dirname(os.path.abspath(__file__))
TEMPLATE = os.path.join(HERE, "free_canvas_template.html")

VOID_TAGS = {"area", "base", "br", "col", "embed", "hr", "img", "input", "link",
             "meta", "param", "source", "track", "wbr"}
FORBIDDEN_TAGS = {"section", "main", "html", "head", "body", "iframe", "frame",
                  "frameset", "object", "script", "style"}


class _FragmentChecker(HTMLParser):
    """校验片段：禁用骨架标签 + 所有标签必须正确闭合。"""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.stack, self.errors = [], []

    def handle_starttag(self, tag, attrs):
        if tag in FORBIDDEN_TAGS:
            self.errors.append("禁止骨架/外部标签 <%s>，容器请用 <div>/<article>/<header>" % tag)
        if tag not in VOID_TAGS:
            self.stack.append(tag)

    def handle_startendtag(self, tag, attrs):
        if tag in FORBIDDEN_TAGS:
            self.errors.append("禁止骨架/外部标签 <%s>" % tag)

    def handle_endtag(self, tag):
        if tag in VOID_TAGS:
            return
        if not self.stack:
            self.errors.append("多余的闭合标签 </%s>" % tag)
            return
        if self.stack[-1] == tag:
            self.stack.pop()
        elif tag in self.stack:
            self.errors.append("标签闭合错位：</%s> 之前 <%s> 未闭合" % (tag, self.stack[-1]))
            while self.stack and self.stack[-1] != tag:
                self.stack.pop()
            self.stack.pop()
        else:
            self.errors.append("找不到对应开标签的 </%s>" % tag)


def check_fragment(html):
    c = _FragmentChecker()
    c.feed(html)
    c.close()
    errs = list(c.errors)
    if c.stack:
        errs.append("有标签未闭合：" + "、".join("<%s>" % t for t in c.stack))
    return errs


def validate_page(page, idx):
    """只兜底客观结构错误，不评判版面好坏。"""
    errs = []
    tag = "第 %d 页" % (idx + 1)
    if not isinstance(page, dict):
        return ["%s 不是 JSON 对象" % tag]
    s = page.get("s")
    if not isinstance(s, int) or isinstance(s, bool) or s < 1:
        errs.append("%s 的 s 必须是不小于 1 的正整数" % tag)
        s = 0
    html = page.get("html", "")
    if not isinstance(html, str) or not html.strip():
        return errs + ["%s 的 html 为空" % tag]
    low = html.lower()
    if "http://" in low or "https://" in low:
        errs.append("%s 含外部链接（禁止外链/外图/外字体）" % tag)
    steps = [int(m) for m in re.findall(r"data-s\s*=\s*['\"]?(\d+)", html)]
    if not steps:
        errs.append("%s 需要分步的元素必须带 data-s" % tag)
    elif s and max(steps) < s:
        errs.append("%s 声明步数 s=%d，但页面最大只标到 data-s=%d" % (tag, s, max(steps)))
    if s and steps.count(s) == 0:
        errs.append("%s 没有任何元素使用最大步 data-s=%d" % tag)
    if "data-card" not in html:
        errs.append("%s 信息卡片（含嵌套子卡片）必须带 data-card" % tag)
    if re.search(r"<script|<style", low):
        errs.append("%s 禁止内联 <script>/<style>" % tag)
    errs.extend("%s %s" % (tag, e) for e in check_fragment(html))
    return errs


def render(doc):
    pages = doc.get("pages") or []
    if not pages:
        raise ValueError("pages 为空")
    sections, meta = [], []
    for idx, p in enumerate(pages):
        cls = "page active" if idx == 0 else "page"
        sections.append('<section class="%s"><div class="freecanvas">%s</div></section>'
                        % (cls, p["html"]))
        meta.append({"t": p.get("t") or ("第%d页" % (idx + 1)), "s": int(p["s"])})
    with open(TEMPLATE, encoding="utf-8") as f:
        tpl = f.read()
    tpl = tpl.replace("__TITLE__", doc.get("title") or "自由画布")
    tpl = tpl.replace("__PAGES_HTML__", "\n".join(sections))
    tpl = tpl.replace("/*__PAGES_META__*/", json.dumps(meta, ensure_ascii=False))
    return tpl


def main():
    ap = argparse.ArgumentParser(description="自由画布 JSON -> 单文件 HTML")
    ap.add_argument("pages", help="pages.json 路径")
    ap.add_argument("-o", "--out", default=None, help="输出 HTML 路径")
    ap.add_argument("--check-only", action="store_true", help="只校验不渲染")
    a = ap.parse_args()

    with open(a.pages, encoding="utf-8") as f:
        doc = json.load(f)

    errs = []
    for i, p in enumerate(doc.get("pages") or []):
        errs.extend(validate_page(p, i))
    if errs:
        print("校验失败 %d 项：" % len(errs))
        for e in errs:
            print("  - " + e)
        sys.exit(1)
    print("校验通过：%d 页，步数 %s"
          % (len(doc["pages"]), [p["s"] for p in doc["pages"]]))
    if a.check_only:
        return

    out = a.out or os.path.splitext(a.pages)[0] + ".html"
    with open(out, "w", encoding="utf-8") as f:
        f.write(render(doc))
    print("已渲染：%s（%d 字节）" % (out, os.path.getsize(out)))


if __name__ == "__main__":
    main()
