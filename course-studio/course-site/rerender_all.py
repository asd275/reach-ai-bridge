import os, json, sys
sys.path.insert(0, r"C:\Users\Administrator\Doubao\chats\2026-11-09\new-chat\course-site")
from build import render

DIR = r"C:\Users\Administrator\Doubao\chats\2026-11-09\new-chat\course-site\static\courses"

for fn in sorted(os.listdir(DIR)):
    if not fn.endswith(".html"):
        continue
    fp = os.path.join(DIR, fn)
    txt = open(fp, encoding="utf-8").read()
    try:
        mark = txt.find("const PAGES = ")
        start = txt.find("[", mark)
        pages, end = json.JSONDecoder().raw_decode(txt, start)
        render({"pages": pages}, fp)
        print(f"OK {fn}  页数={len(pages)}")
    except Exception as e:
        print(f"失败 {fn}: {e!r}")
