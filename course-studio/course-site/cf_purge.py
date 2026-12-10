# -*- coding: utf-8 -*-
"""Cloudflare 边缘缓存清除（可复用）。

背景：该 zone 存在 Edge TTL 覆盖，Cloudflare 会无视源站 no-store/no-cache 持久缓存
HTML（cf-cache-status=HIT、Age 增长）。本模块在内容更新后主动 purge，保证外网拿到新版。
凭证：Cloudflare API 令牌需 Cache Purge 权限。

用法：
  python cf_purge.py                 # 清首页 + static/courses 下全部课件 HTML
  python cf_purge.py --all           # 清整个 zone（最彻底）
  python cf_purge.py --home          # 只清首页
  python cf_purge.py c43ff96de5 wf_1112144014   # 清指定课件（按 stem）
也可作为模块导入：purge_urls / purge_everything / purge_courses。
"""
import json
import os
import sys
import urllib.request
import urllib.error

ROOT = os.path.dirname(os.path.abspath(__file__))
BASE = "https://awe.raysun.asia"
ZONE_ID = "c1d4ddc3b7653f081dd484a67dcd1bec"
TOKEN = os.environ.get("CF_API_TOKEN", "")
API = "https://api.cloudflare.com/client/v4/zones/%s/purge_cache" % ZONE_ID
BATCH = 30  # Cloudflare 单次 files 上限


def _post(payload):
    req = urllib.request.Request(
        API, data=json.dumps(payload).encode("utf-8"), method="POST")
    req.add_header("Authorization", "Bearer " + TOKEN)
    req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            res = json.loads(r.read())
    except urllib.error.HTTPError as e:
        raise RuntimeError("purge 失败 HTTP %s: %s"
                           % (e.code, e.read().decode("utf-8", "ignore")))
    if not res.get("success"):
        raise RuntimeError("purge 返回失败: %s" % res)
    return res


def purge_urls(urls):
    """按 URL 精确清除，自动分批。返回调用次数。"""
    urls = list(dict.fromkeys(u for u in urls if u))
    n = 0
    for i in range(0, len(urls), BATCH):
        _post({"files": urls[i:i + BATCH]})
        n += 1
    return n


def purge_everything():
    """清除整个 zone 的边缘缓存。"""
    _post({"purge_everything": True})
    return 1


def _course_url(stem):
    name = stem if stem.endswith(".html") else stem + ".html"
    return "%s/courses/%s" % (BASE, name)


def purge_courses(stems=None, include_home=True):
    """清除首页（可选）+ 课件。stems 为 None 时清 static/courses 下全部 HTML。"""
    urls = [BASE + "/"] if include_home else []
    if stems is None:
        cdir = os.path.join(ROOT, "static", "courses")
        urls += [_course_url(f[:-5]) for f in os.listdir(cdir)
                 if f.endswith(".html")]
    else:
        urls += [_course_url(s) for s in stems]
    return purge_urls(urls)


def main(argv):
    if "--all" in argv:
        purge_everything()
        print("已清除整个 zone 缓存")
        return
    if "--home" in argv:
        print("已清首页，调用 %d 次" % purge_urls([BASE + "/"]))
        return
    stems = [a for a in argv if not a.startswith("-")]
    if stems:
        n = purge_courses(stems, include_home=False)
        print("已清 %d 个课件，调用 %d 次" % (len(stems), n))
    else:
        n = purge_courses()
        print("已清首页+全部课件 HTML，调用 %d 次" % n)


if __name__ == "__main__":
    main(sys.argv[1:])
