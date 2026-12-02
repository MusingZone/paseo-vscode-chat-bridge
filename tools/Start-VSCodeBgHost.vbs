' Silent no-console launcher for tools/vscode-bg-host.ps1.
' Runs `vscode-bg-host.ps1 -Action ensure` with WindowStyle Hidden (0) and no console flash.
Option Explicit

Function QuoteWin32Arg(rawArg)
  Dim idx, ch, backslashes, out
  out = """"
  backslashes = 0
  For idx = 1 To Len(rawArg)
    ch = Mid(rawArg, idx, 1)
    If ch = "\" Then
      backslashes = backslashes + 1
    ElseIf ch = """" Then
      out = out & String(backslashes * 2 + 1, "\") & """"
      backslashes = 0
    Else
      If backslashes > 0 Then
        out = out & String(backslashes, "\")
        backslashes = 0
      End If
      out = out & ch
    End If
  Next
  If backslashes > 0 Then
    out = out & String(backslashes * 2, "\")
  End If
  out = out & """"
  QuoteWin32Arg = out
End Function

Dim fso, shell, scriptDir, psScript, i, extra, cmd
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
psScript = fso.BuildPath(scriptDir, "vscode-bg-host.ps1")

extra = ""
For i = 0 To WScript.Arguments.Count - 1
  extra = extra & " " & QuoteWin32Arg(WScript.Arguments(i))
Next

If extra = "" Then
  extra = " -Action ensure"
End If

cmd = "powershell.exe -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -WindowStyle Hidden -File " & QuoteWin32Arg(psScript) & extra
shell.Run cmd, 0, False
