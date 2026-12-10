# -*- coding: utf-8 -*-
"""测：两个 provider 是否支持图像输入"""
import base64, json, os, urllib.request, urllib.error

cfg = json.load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "config.json"), encoding="utf-8"))
prov = cfg["providers"]
img = r"E:\插件\cache\ex\seasons-p1.png"
b64 = base64.b64encode(open(img, "rb").read()).decode()
url = "data:image/png;base64," + b64

for name in ("deepseek", "reachllm"):
    p = prov[name]
    payload = {
        "model": p["model"],
        "messages": [{"role": "user", "content": [
            {"type": "text", "text": "这张图里有几个主要的版面块？一句话回答。"},
            {"type": "image_url", "image_url": {"url": url}}
        ]}],
        "max_tokens": 200
    }
    req = urllib.request.Request(
        p["base_url"].rstrip("/") + "/chat/completions",
        data=json.dumps(payload).encode(),
        headers={"Authorization": "Bearer " + p["api_key"], "Content-Type": "application/json"},
        method="POST")
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(req, timeout=120) as r:
            d = json.loads(r.read().decode())
        print("[%s/%s] 支持 →" % (name, p["model"]), d["choices"][0]["message"]["content"][:150])
    except urllib.error.HTTPError as e:
        print("[%s/%s] HTTP %s →" % (name, p["model"], e.code), e.read().decode("utf-8", "replace")[:200])
    except Exception as e:
        print("[%s/%s] 失败 → %s" % (name, p["model"], repr(e)[:160]))