"渲染器：课程稿 JSON → 单文件 HTML"
import json, os, sys

SRC_HTML = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "非谓语_句子解剖课件_v2.html"))
TEMPLATE = os.path.join(os.path.dirname(__file__), "template.html")
PLACEHOLDER = "/*__PAGES__*/"
AUDIO_PLACEHOLDER = "/*__AUDIO__*/"


def build_template():
    """从已验证的课件里抽出固定模板（只做一次）"""
    lines = open(SRC_HTML, encoding="utf-8").read().split("\n")
    out = []
    for i, line in enumerate(lines, start=1):
        if line.startswith("const AUDIO="):
            out.append("const AUDIO={};  // 无音频版：播放按钮走定时连播")
            continue
        if i == 294:
            out.append("const PAGES = " + PLACEHOLDER + ";")
            continue
        if 294 < i <= 681:
            continue  # 原 PAGES 内容全部丢弃
        out.append(line)
    tpl = "\n".join(out)

    # 原来的 after 钩子改为：有 dia 就自动渲染到空列
    old = "  if(p.after) p.after();"
    new = ("  if(p.dia){\n"
           "    const c=document.querySelector('.split>div');\n"
           "    if(c) c.innerHTML=renderDia(p.dia);\n"
           "  }")
    assert old in tpl, "after 钩子没找到"
    tpl = tpl.replace(old, new, 1)

    # 无音频时按钮文案改诚实
    anchor = "autoBtn.onclick=autoToggle;"
    extra = ("autoBtn.onclick=autoToggle;\n"
             "if(Object.keys(AUDIO).length===0){ autoBtn.querySelector('span').textContent='自动播放'; }")
    assert anchor in tpl
    tpl = tpl.replace(anchor, extra, 1)

    open(TEMPLATE, "w", encoding="utf-8").write(tpl)
    print("模板已生成：%s（%d KB）" % (TEMPLATE, round(os.path.getsize(TEMPLATE) / 1024)))


def render(doc, out_path, audio_map=None):
    if not os.path.exists(TEMPLATE):
        build_template()
    # 未显式传 audio_map 时，尝试保留该课件已合成的配音 manifest，避免重渲染清空音频
    if audio_map is None:
        stem = os.path.splitext(os.path.basename(out_path))[0]
        mf = os.path.join(os.path.dirname(TEMPLATE), "static", "courses",
                          "audio", stem, "manifest.json")
        if os.path.exists(mf):
            audio_map = json.load(open(mf, encoding="utf-8"))
    # 合并讲稿文本到每一步（供底部字幕），按 key 匹配同目录 lecture.json
    if audio_map and audio_map.get("steps"):
        stem = os.path.splitext(os.path.basename(out_path))[0]
        lec = os.path.join(os.path.dirname(TEMPLATE), "static", "courses",
                           "audio", stem, "lecture.json")
        if os.path.exists(lec):
            lec_data = json.load(open(lec, encoding="utf-8"))
            lec_steps = lec_data.get("steps", []) if isinstance(lec_data, dict) else lec_data
            texts = {x["key"]: x["text"] for x in lec_steps}
            for st in audio_map["steps"]:
                if st.get("key") in texts:
                    st["text"] = texts[st["key"]]
        # 合并词级时间戳（字幕卡拉OK追随高亮）：words.json 为各段局部时间，叠加 cut 转全局
        words_path = os.path.join(os.path.dirname(TEMPLATE), "static", "courses",
                                  "audio", stem, "words.json")
        if os.path.exists(words_path):
            words_data = json.load(open(words_path, encoding="utf-8"))
            cuts = audio_map.get("cuts", [])
            for i, st in enumerate(audio_map["steps"]):
                arr = words_data.get(st.get("key"))
                if not arr or i >= len(cuts):
                    continue
                base = cuts[i]
                st["words"] = [{"w": x.get("word", ""),
                                "s": base + float(x["startTime"]),
                                "e": base + float(x["endTime"])} for x in arr]
    tpl = open(TEMPLATE, encoding="utf-8").read()
    pages_js = json.dumps(doc["pages"], ensure_ascii=False)
    audio_js = json.dumps(audio_map or {}, ensure_ascii=False)
    html = tpl.replace(AUDIO_PLACEHOLDER, audio_js, 1).replace(PLACEHOLDER, pages_js, 1)
    open(out_path, "w", encoding="utf-8").write(html)
    return out_path


if __name__ == "__main__":
    if not os.path.exists(TEMPLATE):
        build_template()
    if len(sys.argv) >= 3:
        doc = json.load(open(sys.argv[1], encoding="utf-8"))
        p = render(doc, sys.argv[2])
        print("已渲染：%s（%d KB）" % (p, round(os.path.getsize(p) / 1024)))
