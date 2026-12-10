# -*- coding: utf-8 -*-
"""确定性拼贴链路 · 编排 CLI（D56）。

把「文档提取 → GPT 两阶段编排 → 客观门 → 定向修复 → 渲染落盘」串成一条可由
后端子进程调用的命令行入口。后端 /api/collage/generate 以 Popen 方式起本脚本，
按日志与退出码判定任务状态。

命令行：
  python run_collage.py [--topic 主题] --brief "一句话要求" [--source 文档路径]
                        [--out-html 路径] [--out-json 路径] [--max-rounds 2]

产物：static/collage/<stem>.html + <stem>.json；源文档由后端留档到 source/。
"""
import argparse
import json
import os
import random
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from doc_extract import extract
from collage_orchestrator import run_collage

ROOT = os.path.dirname(os.path.abspath(__file__))
COLLAGE_DIR = os.path.join(ROOT, "static", "collage")


def _derive_topic(source_text):
    """无显式主题时，取文档首行/首句作为课件标题兜底。"""
    if not source_text:
        return ""
    first = next((ln.strip() for ln in source_text.splitlines() if ln.strip()), "")
    first = first.split("。")[0].strip()
    return first[:24]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--topic", default="")
    ap.add_argument("--brief", default="")
    ap.add_argument("--source", default="")
    ap.add_argument("--out-html", default="")
    ap.add_argument("--out-json", default="")
    ap.add_argument("--out-script", default="")
    ap.add_argument("--max-rounds", type=int, default=2)
    args = ap.parse_args()

    source_text, brief = "", args.brief.strip()
    os.makedirs(COLLAGE_DIR, exist_ok=True)

    if args.source and os.path.exists(args.source):
        print("===== 提取文档 =====")
        r = extract(args.source)
        if r["unsupported"]:
            print("ERROR: 暂不支持的文档格式（%s），请上传 PDF 或 TXT。" % r["ext"])
            return 2
        if r["needs_ocr"]:
            print("ERROR: 该 PDF 为扫描件，文本层为空，需 OCR 后再生成（本轮不自动 OCR）。")
            return 3
        source_text = r["text"]
        print("文档提取完成：%d 字，%d 页%s。"
              % (r["chars"], r["pages"], "（已截断）" if r["truncated"] else ""))
    elif args.source:
        print("ERROR: 源文档不存在：%s" % args.source)
        return 2

    topic = args.topic.strip() or _derive_topic(source_text)
    if not topic:
        print("ERROR: 缺少主题：上传文档或填写 --topic。")
        return 2
    if not brief:
        print("ERROR: 一句话要求（--brief）必填。")
        return 2

    stem = "collage_" + time.strftime("%m%d%H%M%S") + str(random.randint(1000, 9999))
    out_html = args.out_html or os.path.join(COLLAGE_DIR, stem + ".html")
    out_json = args.out_json or os.path.join(COLLAGE_DIR, stem + ".json")
    out_script = args.out_script or os.path.splitext(out_html)[0] + ".md"

    print("主题：%s" % topic)
    print("一句话要求：%s" % brief)

    result = run_collage(
        topic, out_html, json_out=out_json,
        max_rounds=args.max_rounds,
        source_text=source_text, brief=brief,
        script_out=out_script)

    print("已渲染：%s" % out_html)
    if result.get("script_path"):
        print("已生成讲稿：%s" % result["script_path"])
    print("STEM=" + os.path.splitext(os.path.basename(out_html))[0])
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except SystemExit:
        raise
    except Exception as e:
        print("ERROR: 生成失败：%s" % repr(e)[:500])
        sys.exit(1)
