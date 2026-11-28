@echo off
setlocal DisableDelayedExpansion
rem cmd.exe expands %%NAME%% and mangles characters outside the system ANSI
rem code page. Delegate to start.vbs, which keeps the folder path in Unicode.
for %%I in ("%~f0") do cd /d "%%~dpI"
wscript.exe //Nologo start.vbs
if errorlevel 1 pause
