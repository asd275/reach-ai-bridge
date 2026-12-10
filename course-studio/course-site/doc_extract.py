# -*- coding: utf-8 -*-
"""确定性拼贴链路 · 文档提取模块（D56）。

职责：把用户上传的教材文档转成干净纯文本，交给生成器作为"教材原文"依据。
- PDF：pypdf 提取文本层；纯图片扫描件提不出文字时标记 needs_ocr，不编造内容。
- TXT：直读（utf-8 失败回退 gbk）。
- DOCX：本轮识别并标记暂不支持，不硬解。

只做确定性提取与清洗，不调用大模型；清洗保持克制，不误删教材正文。
"""
import os
import re

MAX_CHARS = 12000          # 交给大模型的文本上限，超出按段落截断
MIN_TEXT_LEN = 200         # PDF 提取字符低于此值判为疑似扫描件，需 OCR
SUPPORTED_EXT = (".pdf", ".txt")


def _read_txt(path):
    for enc in ("utf-8", "gbk", "utf-16"):
        try:
            with open(path, encoding=enc) as f:
                return f.read()
        except (UnicodeDecodeError, UnicodeError):
            continue
    # 最后兜底：替换非法字节，保证不抛异常
    with open(path, encoding="utf-8", errors="replace") as f:
        return f.read()


def _read_pdf(path):
    """返回 (文本, 页数)；pypdf 不可用或解析失败时抛异常由上层处理。"""
    from pypdf import PdfReader
    reader = PdfReader(path)
    pages = []
    for page in reader.pages:
        try:
            pages.append(page.extract_text() or "")
        except Exception:
            pages.append("")
    return "\n".join(pages), len(reader.pages)


_PURE_PAGE_NO = re.compile(r"^\s*第?\s*\d{1,3}\s*页?\s*$")


def _clean(text):
    """清洗：去纯页码行、压掉多余空白与连续空行；保留段落换行。"""
    lines = []
    for raw in text.splitlines():
        line = raw.strip()
        if _PURE_PAGE_NO.match(line):
            continue
        if line.startswith("▲") or line.startswith("△"):
            continue  # 教材插图说明行，非正文
        lines.append(line)
    # 合并连续空行为单个空行
    out, blank = [], False
    for line in lines:
        if not line:
            if not blank:
                out.append("")
            blank = True
        else:
            out.append(line)
            blank = False
    text = "\n".join(out).strip()
    # 行内多余空白压成单空格（保留中文与标点）
    text = re.sub(r"[ \t　]+", " ", text)
    return text


def _truncate(text, max_chars=MAX_CHARS):
    """按段落截断，不在句中硬切；返回 (文本, 是否截断)。"""
    if len(text) <= max_chars:
        return text, False
    paragraphs = [p.strip() for p in text.split("\n\n") if p.strip()]
    kept, total = [], 0
    for p in paragraphs:
        if total + len(p) > max_chars and kept:
            break
        kept.append(p)
        total += len(p)
    return "\n\n".join(kept), True


def extract(path, max_chars=MAX_CHARS):
    """提取文档为结构化结果。

    返回 dict：
      text          清洗并截断后的纯文本
      needs_ocr     PDF 文本层过短，疑似扫描件，需 OCR
      unsupported   不支持的格式（如 docx）
      ext           扩展名
      pages         PDF 页数（txt 为 0）
      truncated     是否因超长被截断
      chars         清洗后、截断前的字符数
    """
    ext = os.path.splitext(path)[1].lower()
    result = {"text": "", "needs_ocr": False, "unsupported": False,
              "ext": ext, "pages": 0, "truncated": False, "chars": 0}

    if ext not in SUPPORTED_EXT:
        result["unsupported"] = True
        result["text"] = ""
        return result

    if ext == ".txt":
        raw = _read_txt(path)
        cleaned = _clean(raw)
        result["pages"] = 0
    else:
        raw, pages = _read_pdf(path)
        cleaned = _clean(raw)
        result["pages"] = pages

    result["chars"] = len(cleaned)
    if ext == ".pdf" and len(cleaned) < MIN_TEXT_LEN:
        result["needs_ocr"] = True
        result["text"] = cleaned
        return result

    truncated, _ = _truncate(cleaned, max_chars)
    result["text"] = truncated
    result["truncated"] = len(cleaned) > max_chars
    return result


if __name__ == "__main__":
    import sys
    if len(sys.argv) < 2:
        print("用法: python doc_extract.py <文档路径>")
        sys.exit(1)
    r = extract(sys.argv[1])
    print("ext=%(ext)s pages=%(pages)s chars=%(chars)s needs_ocr=%(needs_ocr)s "
          "unsupported=%(unsupported)s truncated=%(truncated)s" % r)
    print("----- 提取文本（前 1500 字）-----")
    print(r["text"][:1500])
