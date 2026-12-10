# -*- coding: utf-8 -*-
"""扫描 static/collage 目录，自动生成 index.html 索引页（不手工维护列表）。
每次部署新成片后运行一次即可；与 collage_template 视觉语言一致（纸色/墨色/红色强调）。"""
import os, re, html

ROOT = os.path.dirname(os.path.abspath(__file__))
COLLAGE_DIR = os.path.join(ROOT, "static", "collage")
OUT = os.path.join(COLLAGE_DIR, "index.html")


def find_title(path):
    try:
        with open(path, "r", encoding="utf-8", errors="ignore") as f:
            head = f.read(4000)
        m = re.search(r"<title>(.*?)</title>", head, re.S | re.I)
        if m:
            return m.group(1).strip()
    except OSError:
        pass
    return None


items = []
for name in sorted(os.listdir(COLLAGE_DIR)):
    if not name.endswith(".html") or name == "index.html":
        continue
    path = os.path.join(COLLAGE_DIR, name)
    title = find_title(path) or name[:-5]
    is_step = "step" in name.lower()
    size = os.path.getsize(path)
    items.append((name, title, is_step, size))

cards = []
for name, title, is_step, size in items:
    tag = ('<span class="tag tag-step">幕内分步</span>' if is_step
           else '<span class="tag">幕级成片</span>')
    cards.append(
        '<a class="card" href="%s"><div class="card-title">%s</div>'
        '<div class="meta">%s<span class="file">%s · %d KB</span></div></a>'
        % (html.escape(name), html.escape(title), tag,
           html.escape(name), round(size / 1024)))

doc = """<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>杂志拼贴课件 · 索引</title>
<style>
  *{box-sizing:border-box}
  body{margin:0;background:#f0e9d9;color:#1a1816;
    font-family:"Heiti SC","Microsoft YaHei","SimHei",sans-serif;
    min-height:100vh;padding:48px 20px}
  .wrap{max-width:960px;margin:0 auto}
  h1{font-size:34px;margin:0 0 6px;font-weight:900}
  .sub{color:#5a534a;margin:0 0 32px;font-size:15px}
  .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:20px}
  .card{display:block;background:#f5f1e7;padding:22px 20px;text-decoration:none;
    color:#1a1816;border:1px solid rgba(26,24,22,.12);
    box-shadow:3px 4px 0 rgba(26,24,22,.10);transition:transform .15s ease}
  .card:hover{transform:translateY(-3px);border-color:#b8483a}
  .card-title{font-size:20px;font-weight:900;line-height:1.35;margin-bottom:14px}
  .meta{display:flex;flex-wrap:wrap;align-items:center;gap:10px;font-size:13px;color:#6b6358}
  .tag{background:#1a1816;color:#f0e9d9;padding:3px 9px;font-size:12px}
  .tag-step{background:#b8483a;color:#fff}
  .file{font-family:Consolas,monospace;font-size:12px}
  .back{display:inline-block;margin-top:30px;color:#b8483a;text-decoration:none;font-size:14px}
</style>
</head>
<body>
<div class="wrap">
  <h1>杂志拼贴课件</h1>
  <p class="sub">确定性引擎 · GPT 只填结构化内容；点击卡片进入可交互分步成片。共 __N__ 个。</p>
  <div class="grid">
__CARDS__
  </div>
  <a class="back" href="/">返回首页</a>
</div>
</body>
</html>
"""
doc = doc.replace("__N__", str(len(items))).replace("__CARDS__", "\n".join(cards))
with open(OUT, "w", encoding="utf-8") as f:
    f.write(doc)
print("已生成索引：", OUT, " 收录 %d 个成片" % len(items))
for name, title, is_step, size in items:
    print("  -", name, "|", title, "| 分步" if is_step else "| 幕级")
