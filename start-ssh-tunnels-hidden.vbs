Option Explicit

If WScript.Arguments.Count < 2 Then
  WScript.Quit 2
End If

Dim shell, command, exitCode, index, argument
Set shell = CreateObject("WScript.Shell")
command = QuoteArgument(WScript.Arguments(0))
For index = 1 To WScript.Arguments.Count - 1
  argument = WScript.Arguments(index)
  If InStr(argument, """") > 0 Then
    WScript.Quit 2
  End If
  command = command & " " & QuoteArgument(argument)
Next

On Error Resume Next
exitCode = shell.Run(command, 0, True)
If Err.Number <> 0 Then
  WScript.Quit 1
End If
On Error GoTo 0
WScript.Quit exitCode

Function QuoteArgument(value)
  QuoteArgument = """" & value & """"
End Function
