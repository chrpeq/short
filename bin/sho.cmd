@echo off
REM sho - compatibility alias for short, Windows launcher. Same entry point
REM as short.cmd; on POSIX a second symlink does the same job.
node "%~dp0..\dist\cli\main.js" %*
