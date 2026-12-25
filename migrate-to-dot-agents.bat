@echo off
chcp 65001 >nul
setlocal
title oc-memoir 旧机路径迁移到 .agents
echo ========================================================
echo   oc-memoir 旧机路径迁移到 ~/.agents 目录
echo   规则：非覆盖、不丢原件；只搬真技能，非技能文档原地保留
echo ========================================================
echo.
where node >nul 2>nul
if errorlevel 1 (
  echo [失败] 找不到 node 命令。请先安装 Node.js 并加入系统 PATH。
  pause
  exit /b 1
)
if not exist "%~dp0bin\cli.js" (
  echo [失败] 找不到脚本 bin\cli.js。请把本脚本放在 oc-memoir 包根目录双击运行。
  pause
  exit /b 1
)
echo [第 1 步] 正在生成只读迁移预览（不会改动任何文件）...
echo.
node "%~dp0bin\cli.js" migrate-home
if errorlevel 1 (
  echo.
  echo [失败] 迁移预览出错，未修改任何文件。请查看上方报错信息。
  pause
  exit /b 1
)
echo.
set "ANS="
set /p "ANS=确认执行上述无损路径迁移吗？(输入 Y 回车执行，其他键回车取消) "
if /i not "%ANS%"=="Y" (
  echo.
  echo 已取消，未改动任何文件。
  pause
  exit /b 0
)
echo.
echo [第 2 步] 正在执行无损迁移...
echo.
node "%~dp0bin\cli.js" migrate-home --apply
if errorlevel 1 (
  echo.
  echo [失败] 迁移过程返回非零退出码，请查看上方说明；已有目标文件未被覆盖。
  pause
  exit /b 1
)
echo.
echo [完成] 旧机路径迁移完成！请重启一次 OpenCode 与 DSH 加载新路径。
pause
exit /b 0
