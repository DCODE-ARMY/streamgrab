Set WshShell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
strPath = fso.GetParentFolderName(WScript.ScriptFullName)
pyw = "pythonw.exe"
WshShell.Run """" & pyw & """ """ & strPath & "\server.py""", 0, False
