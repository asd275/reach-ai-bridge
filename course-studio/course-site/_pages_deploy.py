# -*- coding: utf-8 -*-
"""Cloudflare Pages 部署（可复用，独立于 workflow / run_free）。

把单个课件 HTML 作为 index.html 部署到指定 Pages 项目，返回部署地址。
不依赖 workflow 的重模块，可被 workflow.py 与 run_free.py 共同调用，
保证"只要用户选了 Pages 部署，就一定执行同一条经过验证的部署链路"。

前提：wrangler 已通过 OAuth 登录（npx wrangler whoami 可查）。
也可作为 CLI：python _pages_deploy.py <html 路径> [project_name]
"""
import os
import shutil
import subprocess
import sys

ROOT = os.path.dirname(os.path.abspath(__file__))
DEFAULT_PROJECT = "awe-course"


class PagesDeployError(Exception):
    pass


def deploy_html_to_pages(html_path, project_name=DEFAULT_PROJECT, log=print):
    """把 html 复制为临时目录下的 index.html，wrangler 部署到 Pages，返回 URL。"""
    html_path = os.path.abspath(html_path)
    if not os.path.isfile(html_path):
        raise PagesDeployError("待部署文件不存在：%s" % html_path)
    stem = os.path.splitext(os.path.basename(html_path))[0]
    deploy_dir = os.path.join(ROOT, "_wf_deploy", stem)
    os.makedirs(deploy_dir, exist_ok=True)
    dst = os.path.join(deploy_dir, "index.html")
    shutil.copyfile(html_path, dst)

    cmd = ["npx", "wrangler", "pages", "deploy", deploy_dir,
           "--project-name", project_name, "--commit-dirty=true"]
    log("Pages 部署中：%s -> %s" % (stem, project_name))
    try:
        out = subprocess.run(cmd, capture_output=True, text=True,
                             timeout=180, cwd=ROOT)
    except subprocess.TimeoutExpired:
        raise PagesDeployError("Pages 部署超时（180s）")
    if out.returncode != 0:
        raise PagesDeployError("Pages 部署失败：%s" % (out.stderr or out.stdout)[-400:])

    url = None
    for line in out.stdout.splitlines():
        line = line.strip()
        if line.startswith("https://") and ".pages.dev" in line:
            url = line
    if not url:
        raise PagesDeployError("部署已结束但未解析到 pages.dev 地址：%s" % out.stdout[-400:])
    log("Pages 已部署：%s" % url)
    return url


if __name__ == "__main__":
    if len(sys.argv) < 2:
        print("用法：python _pages_deploy.py <html 路径> [project_name]")
        sys.exit(2)
    hp = sys.argv[1]
    pj = sys.argv[2] if len(sys.argv) > 2 else DEFAULT_PROJECT
    print(deploy_html_to_pages(hp, pj))
