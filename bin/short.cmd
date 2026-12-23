@echo off
REM short - Windows CLI launcher. On POSIX, /usr/local/bin/short is a symlink
REM at dist/cli/main.js; Windows resolves commands by extension, so this .cmd
REM is the equivalent, and this directory is the single PATH entry to add.
REM CRLF line endings and ASCII only, deliberately: cmd.exe mis-parses an
REM LF-only batch file (it reports "not recognized as an internal or external
REM command" on every call while still running the command).
node "%~dp0..\dist\cli\main.js" %*
