# -*- coding: utf-8 -*-
"""构建 Cloudflare Pages 静态部署目录（用 _worker.js advanced mode，Direct Upload 稳定支持）。
- /api、/courses、/beta、/story、/collage 等动态产物路径经隧道代理回国内源站 origin.raysun.asia，
  本地新生成的课件实时可见、无需重新部署 Pages
- 首页等纯静态路径由 Pages 静态资源服务（env.ASSETS）
纯文件复制，不改动 course-site 任何源文件。"""
import os, shutil

ROOT = os.path.dirname(os.path.abspath(__file__))
STATIC = os.path.join(ROOT, "static")
BUILD = os.path.join(ROOT, "_pages_build")

if os.path.isdir(BUILD):
    shutil.rmtree(BUILD)
os.makedirs(BUILD, exist_ok=True)

# 1. 首页
shutil.copyfile(os.path.join(ROOT, "index.html"),
                os.path.join(BUILD, "index.html"))

# 2. 拼贴目录
shutil.copytree(os.path.join(STATIC, "collage"),
                os.path.join(BUILD, "collage"))

# 3. _worker.js（advanced mode，接管全部请求）
worker = r'''// Pages advanced mode：
// 接口与本地生成的各类产物（/api /courses /beta /story /collage）经隧道回国内源站，
// 新课实时可见、无需重新部署；首页等纯静态走 Pages 资源。
const ORIGIN = "https://origin.raysun.asia";
const ORIGIN_PREFIXES = ["/api", "/courses", "/beta", "/story", "/collage"];

function shouldGoOrigin(pathname) {
  // 精确匹配前缀，避免把 /coursesxxx 之类误判为回源
  return ORIGIN_PREFIXES.some(function (p) {
    return pathname === p || pathname.startsWith(p + "/");
  });
}

async function fetchFromOrigin(request, u) {
  const target = new URL(u.pathname + u.search, ORIGIN);
  const init = { method: request.method, headers: new Headers(request.headers), redirect: "follow" };
  if (request.method !== "GET" && request.method !== "HEAD") {
    init.body = await request.arrayBuffer();
  }
  const resp = await fetch(target.toString(), init);
  const out = new Headers(resp.headers);
  if (u.pathname === "/api" || u.pathname.startsWith("/api/")) {
    // 接口响应不进缓存：列表/任务态随源站实时变化，避免缓存旧 JSON
    out.set("cache-control", "no-store, no-cache, must-revalidate");
  } else {
    // 产物 HTML/音频：短缓存兼顾实时性与坏时段兜底
    out.set("cache-control", "public, max-age=300");
  }
  return new Response(resp.body, { status: resp.status, statusText: resp.statusText, headers: out });
}

export default {
  async fetch(request, env) {
    const u = new URL(request.url);
    if (shouldGoOrigin(u.pathname)) {
      return fetchFromOrigin(request, u);
    }
    // 纯静态（首页等）：交给 Pages 静态资源服务，并加 5 分钟浏览器缓存
    const resp = await env.ASSETS.fetch(request);
    const out = new Headers(resp.headers);
    out.set("cache-control", "public, max-age=300");
    return new Response(resp.body, { status: resp.status, statusText: resp.statusText, headers: out });
  },
};
'''
with open(os.path.join(BUILD, "_worker.js"), "w", encoding="utf-8") as f:
    f.write(worker)

print("构建完成：", BUILD)
for dirpath, dirs, files in os.walk(BUILD):
    for name in files:
        p = os.path.join(dirpath, name)
        print("  ", os.path.relpath(p, BUILD), os.path.getsize(p), "字节")
