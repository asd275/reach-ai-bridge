@echo off
chcp 65001 >nul
title 无垠学堂 AI 桥
where node >nul 2>nul
if errorlevel 1 (
  echo 没找到 node 命令。
  echo 请先安装 Node.js 18 或更高版本，并确认 node 已加入 PATH。
  pause
  exit /b 1
)
echo 正在启动本机桥  http://127.0.0.1:8787
echo 启动后别关这个窗口。
node "%~dp0server.js"
pause