# -*- coding: utf-8 -*-
"""跨机器路径自动探测：Chromium 与 ffmpeg。

原开发机上这些路径是硬编码的绝对路径，换一台电脑必然失效。所有脚本改为从这里取：

    from _paths import CHROME, FFMPEG_BIN

探测顺序：
1. 环境变量 CHROME_PATH / FFMPEG_BIN（显式指定优先）
2. ms-playwright 目录下的任意 chromium-*/（版本号不再写死）
3. 系统 Chrome / Edge
Chromium 探测不到时返回 None，Playwright 的 launch(executable_path=None) 会退回它自带的浏览器，
不会抛错——所以「装了 playwright 浏览器」的机器直接就能跑质量门。
"""
import glob
import os
import shutil


def find_chrome():
    env = os.environ.get("CHROME_PATH")
    if env and os.path.isfile(env):
        return env

    roots = [
        os.path.join(os.environ.get("LOCALAPPDATA", ""), "ms-playwright"),
        os.path.expanduser("~/.cache/ms-playwright"),
        os.path.expanduser("~/Library/Caches/ms-playwright"),
    ]
    patterns = [
        "chromium-*/chrome-win64/chrome.exe",
        "chromium-*/chrome-win/chrome.exe",
        "chromium-*/chrome-linux/chrome",
        "chromium-*/chrome-linux64/chrome",
        "chromium-*/chrome-mac*/Chromium.app/Contents/MacOS/Chromium",
    ]
    for root in roots:
        if not root:
            continue
        for pat in patterns:
            for p in sorted(glob.glob(os.path.join(root, pat)), reverse=True):
                if os.path.isfile(p):
                    return p

    for p in (
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    ):
        if os.path.isfile(p):
            return p
    return None


def find_ffmpeg_bin():
    env = os.environ.get("FFMPEG_BIN")
    if env and os.path.isdir(env):
        return env

    for pat in (r"C:\ffmpeg\*\bin", r"C:\Program Files\ffmpeg\bin"):
        for p in sorted(glob.glob(pat), reverse=True):
            if os.path.isfile(os.path.join(p, "ffmpeg.exe")):
                return p

    exe = shutil.which("ffmpeg")
    return os.path.dirname(exe) if exe else ""


CHROME = find_chrome()
FFMPEG_BIN = find_ffmpeg_bin()


if __name__ == "__main__":
    print("CHROME     =", CHROME)
    print("FFMPEG_BIN =", FFMPEG_BIN or "(未找到，正式档需要 ffmpeg)")
