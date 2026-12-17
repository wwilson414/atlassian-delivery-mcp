[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$NodePath,
  [Parameter(Mandatory = $true)][string]$HostsFile,
  [Parameter(Mandatory = $true)][string]$SshPath
)

$ErrorActionPreference = 'Stop'
$HostsFile = [IO.Path]::GetFullPath($HostsFile)
$errorLog = "$HostsFile.launcher-error.log"
$scriptPath = Join-Path $PSScriptRoot 'start-ssh-tunnels.js'
$mutex = $null
$locked = $false

function Get-ComparablePath([string]$value) {
  if ($value -notmatch '^[A-Za-z]:[\\/]' -or
      $value.IndexOfAny([IO.Path]::GetInvalidPathChars()) -ge 0) { return $null }
  $fullPath = [IO.Path]::GetFullPath($value)
  return [McpTunnelJob]::ExpandLongPath($fullPath)
}

function Stop-VerifiedProcess($record) {
  $process = Get-Process -Id $record.ProcessId -ErrorAction SilentlyContinue
  if (-not $process -or $process.HasExited) { return }
  try {
    if ($process.ProcessName -ne [IO.Path]::GetFileNameWithoutExtension($record.Name) -or
        [Math]::Abs(($process.StartTime - $record.CreationDate).Ticks) -ge 10) {
      throw "Process ID $($record.ProcessId) no longer matches the tunnel process."
    }
    $owner = Invoke-CimMethod -InputObject $record -MethodName GetOwnerSid
    if ($owner.ReturnValue -ne 0 -or $owner.Sid -ne $currentSid) {
      throw "Cannot verify ownership of tunnel process $($record.ProcessId)."
    }
    Stop-Process -Id $process.Id
    if (-not $process.WaitForExit(5000)) { throw "Tunnel process $($process.Id) did not exit." }
  } finally {
    $process.Dispose()
  }
}

try {
  $NodePath = (Get-Item -LiteralPath $NodePath).FullName
  $SshPath = (Get-Item -LiteralPath $SshPath).FullName
  $scriptPath = (Get-Item -LiteralPath $scriptPath).FullName
  $currentSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $sha = [Security.Cryptography.SHA256]::Create()
  try {
    $key = [BitConverter]::ToString($sha.ComputeHash(
        [Text.Encoding]::UTF8.GetBytes($HostsFile.ToUpperInvariant()))).Replace('-', '')
  } finally {
    $sha.Dispose()
  }
  $mutex = [Threading.Mutex]::new($false, "Global\private-atlassian-mcp-tunnels-$key")
  try {
    $locked = $mutex.WaitOne(0)
  } catch [Threading.AbandonedMutexException] {
    $locked = $true
  }
  if (-not $locked) { exit 0 }

  # Put the supervisor in a kill-on-close job before it can create any SSH children.
  Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

public static class McpTunnelJob {
    const uint CreateSuspended = 0x4, CreateNoWindow = 0x08000000, KillOnJobClose = 0x2000;
    const int ExtendedLimitInformation = 9;

    [StructLayout(LayoutKind.Sequential)]
    struct BasicLimits {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint ActiveProcesses;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct Limits {
        public BasicLimits Basic;
        public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct StartupInfo {
        public int Size;
        public IntPtr Reserved, Desktop, Title;
        public int X, Y, XSize, YSize, XCount, YCount, Fill, Flags;
        public short ShowWindow, ReservedSize;
        public IntPtr ReservedPointer, Input, Output, Error;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInfo {
        public IntPtr Process, Thread;
        public int ProcessId, ThreadId;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern SafeFileHandle CreateJobObject(IntPtr attributes, IntPtr name);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(SafeFileHandle job, int type, ref Limits limits, int size);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(SafeFileHandle job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CreateProcess(string app, StringBuilder command, IntPtr processAttributes,
        IntPtr threadAttributes, bool inheritHandles, uint flags, IntPtr environment,
        string directory, ref StartupInfo startup, out ProcessInfo process);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint WaitForSingleObject(IntPtr handle, uint timeout);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetExitCodeProcess(IntPtr process, out int exitCode);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateProcess(IntPtr process, uint exitCode);
    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern uint GetLongPathName(string shortPath, StringBuilder longPath, uint capacity);

    public static string ExpandLongPath(string path) {
        var buffer = new StringBuilder(32768);
        uint length = GetLongPathName(path, buffer, (uint)buffer.Capacity);
        return length > 0 && length < buffer.Capacity ? buffer.ToString() : path;
    }

    static void Check(bool success, string operation) {
        if (!success) throw new Win32Exception(Marshal.GetLastWin32Error(), operation + " failed");
    }

    public static int Run(string app, string script, string hosts, string ssh) {
        using (var job = CreateJobObject(IntPtr.Zero, IntPtr.Zero)) {
            Check(!job.IsInvalid, "CreateJobObject");
            var limits = new Limits();
            limits.Basic.Flags = KillOnJobClose;
            Check(SetInformationJobObject(job, ExtendedLimitInformation, ref limits, Marshal.SizeOf(typeof(Limits))),
                "SetInformationJobObject");
            var startup = new StartupInfo { Size = Marshal.SizeOf(typeof(StartupInfo)) };
            var command = new StringBuilder("\"" + app + "\" \"" + script + "\" \"" + hosts + "\" \"" + ssh + "\"");
            ProcessInfo child;
            Check(CreateProcess(app, command, IntPtr.Zero, IntPtr.Zero, false,
                CreateSuspended | CreateNoWindow, IntPtr.Zero, null, ref startup, out child), "CreateProcess");
            try {
                if (!AssignProcessToJobObject(job, child.Process)) {
                    int error = Marshal.GetLastWin32Error();
                    Check(TerminateProcess(child.Process, 1), "Terminate unassigned supervisor");
                    throw new Win32Exception(error, "AssignProcessToJobObject failed");
                }
                Check(ResumeThread(child.Thread) != uint.MaxValue, "ResumeThread");
                Check(WaitForSingleObject(child.Process, uint.MaxValue) == 0, "WaitForSingleObject");
                int exitCode;
                Check(GetExitCodeProcess(child.Process, out exitCode), "GetExitCodeProcess");
                return exitCode;
            } finally {
                CloseHandle(child.Thread);
                CloseHandle(child.Process);
            }
        }
    }
}
'@

  $paths = @($NodePath, $scriptPath, $HostsFile, $SshPath) | ForEach-Object { Get-ComparablePath $_ }
  if ($paths.Count -ne 4 -or $paths -contains $null) { throw 'Tunnel file paths must be absolute local Windows paths.' }
  $argument = '(?:"(?<path>[^"]+)"|(?<path>[^\s"]+))'
  $commandPattern = '^' + ((@($argument) * $paths.Count) -join '\s+') + '\s*$'
  $sshPattern = "^$argument\s+-NT\s+.*\s-R\s+127\.0\.0\.1:18765:127\.0\.0\.1:3000\s+"
  $supervisors = @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object {
    $match = [regex]::Match([string]$_.CommandLine, $commandPattern)
    if (-not $match.Success) { return $false }
    $arguments = $match.Groups['path'].Captures
    for ($i = 0; $i -lt $paths.Count; $i++) {
      if ((Get-ComparablePath $arguments[$i].Value) -ne $paths[$i]) { return $false }
    }
    return $true
  })
  foreach ($supervisor in $supervisors) {
    Stop-VerifiedProcess $supervisor
    Get-CimInstance Win32_Process -Filter "Name = 'ssh.exe' AND ParentProcessId = $($supervisor.ProcessId)" |
      Where-Object {
        $match = [regex]::Match([string]$_.CommandLine, $sshPattern, 'IgnoreCase')
        $_.CreationDate -ge $supervisor.CreationDate -and $match.Success -and
          (Get-ComparablePath $match.Groups['path'].Value) -eq $paths[3]
      } | ForEach-Object { Stop-VerifiedProcess $_ }
  }

  $exitCode = [McpTunnelJob]::Run($NodePath, $scriptPath, $HostsFile, $SshPath)
  if ($exitCode -ne 0) {
    Add-Content -LiteralPath $errorLog -Value "[$(Get-Date -Format o)] SSH tunnel supervisor exited with code $exitCode."
  }
  exit $exitCode
} catch {
  $message = "[$(Get-Date -Format o)] Cannot launch SSH tunnel supervisor: $($_.Exception.Message)"
  [Console]::Error.WriteLine($message)
  Add-Content -LiteralPath $errorLog -Value $message -ErrorAction Continue
  exit 1
} finally {
  if ($locked) { $mutex.ReleaseMutex() }
  if ($mutex) { $mutex.Dispose() }
}
