Option Explicit

If WScript.Arguments.Count <> 4 Then
  WScript.Quit 2
End If

Dim shell, command, exitCode
Set shell = CreateObject("WScript.Shell")
command = """" & WScript.Arguments(0) & """ """ & WScript.Arguments(1) & _
  """ """ & WScript.Arguments(2) & """ """ & WScript.Arguments(3) & """"

On Error Resume Next
exitCode = shell.Run(command, 0, True)
If Err.Number <> 0 Then
  WScript.Quit 1
End If
On Error GoTo 0
WScript.Quit exitCode
