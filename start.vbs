Option Explicit

' Windows runs a .bat through cmd.exe, which expands %NAME% in the folder
' path and decodes files with the system ANSI code page. wscript keeps the
' path as Unicode. The command below is ASCII; the working directory is set
' separately so it is never parsed by cmd.
Dim fso, shell, root, code
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("Wscript.Shell")
root = fso.GetParentFolderName(WScript.ScriptFullName)
shell.CurrentDirectory = root
code = shell.Run("powershell.exe -NoProfile -ExecutionPolicy Bypass -File launcher\dev.ps1", 1, True)
WScript.Quit code
