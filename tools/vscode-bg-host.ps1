<#
.SYNOPSIS
  Silent local background host helper for VS Code on Windows.

.DESCRIPTION
  On Windows, VS Code's Electron main process exits whenever the last window closes
  (`app.on("window-all-closed") -> app.quit()`), which tears down the embedded
  Agent Host utility process, Copilot runtime, and any running background tasks.

  This helper maintains a single hidden, tool-window anchor (`SW_HIDE` + `WS_EX_TOOLWINDOW`)
  opened on a dedicated bridge-owned anchor folder (`<StateDir>\bg-anchor-workspace`)
  inside the target VS Code instance without modifying VS Code binaries or creating
  any scheduled task/watcher on its own. Opening a dedicated non-empty anchor folder
  prevents VS Code's `WindowsMainService` from treating the hidden anchor as an empty
  window when opening folders under default `window.openFoldersInNewWindow: "default"`.
  Closing all visible VS Code windows leaves the hidden anchor intact so the embedded
  Agent Host, active Copilot turns, attached child tasks, and `paseo-vscode-chat-bridge`
  stay online; reopening VS Code via `-Action open` (or `code -n`) attaches a new visible
  window to the same backend and live conversations.

  Use `-UserDataDir`, `-ExtensionsDir`, and `-StateDir` to run completely isolated
  instances for testing without touching the user's primary VS Code profile.
#>
[CmdletBinding()]
param(
  [ValidateSet("ensure", "status", "open", "stop")]
  [string]$Action = "ensure",

  [string]$CodeExe = "",

  [string]$UserDataDir = "",

  [string]$ExtensionsDir = "",

  [string]$StateDir = "",

  [string]$Target = "",

  [switch]$Agents,

  [int]$TimeoutSeconds = 30,

  [switch]$Json
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

# ─── Win32 interop for exact-PID top-level window & elevation management ────

if (-not ("VscBgWin32" -as [type])) {
Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;

public static class VscBgWin32 {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);

  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  [DllImport("user32.dll", SetLastError = true)] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
  [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW", SetLastError = true)] private static extern IntPtr GetWindowLongPtr64(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll", EntryPoint = "SetWindowLongPtrW", SetLastError = true)] private static extern IntPtr SetWindowLongPtr64(IntPtr hWnd, int nIndex, IntPtr dwNewLong);
  [DllImport("user32.dll", EntryPoint = "GetWindowLongW", SetLastError = true)] private static extern int GetWindowLong32(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll", EntryPoint = "SetWindowLongW", SetLastError = true)] private static extern int SetWindowLong32(IntPtr hWnd, int nIndex, int dwNewLong);
  [DllImport("user32.dll", SetLastError = true)] public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CreateProcessW(
    string lpApplicationName,
    StringBuilder lpCommandLine,
    IntPtr lpProcessAttributes,
    IntPtr lpThreadAttributes,
    bool bInheritHandles,
    uint dwCreationFlags,
    IntPtr lpEnvironment,
    string lpCurrentDirectory,
    ref STARTUPINFO lpStartupInfo,
    out PROCESS_INFORMATION lpProcessInformation
  );
  [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);
  [DllImport("advapi32.dll", SetLastError = true)] private static extern bool OpenProcessToken(IntPtr ProcessHandle, uint DesiredAccess, out IntPtr TokenHandle);
  [DllImport("advapi32.dll", SetLastError = true)] private static extern bool GetTokenInformation(IntPtr TokenHandle, int TokenInformationClass, out TOKEN_ELEVATION TokenInformation, int TokenInformationLength, out int ReturnLength);
  [DllImport("kernel32.dll", SetLastError = true)] private static extern bool CloseHandle(IntPtr hObject);
  [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();
  [DllImport("user32.dll", SetLastError = true)] private static extern IntPtr GetThreadDesktop(uint dwThreadId);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern bool GetUserObjectInformationW(IntPtr hObj, int nIndex, byte[] pvInfo, uint nLength, out uint lpnLengthNeeded);

  [StructLayout(LayoutKind.Sequential)]
  private struct TOKEN_ELEVATION {
    public int TokenIsElevated;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct STARTUPINFO {
    public int cb;
    public string lpReserved;
    public string lpDesktop;
    public string lpTitle;
    public int dwX;
    public int dwY;
    public int dwXSize;
    public int dwYSize;
    public int dwXCountChars;
    public int dwYCountChars;
    public int dwFillAttribute;
    public int dwFlags;
    public short wShowWindow;
    public short cbReserved2;
    public IntPtr lpReserved2;
    public IntPtr hStdInput;
    public IntPtr hStdOutput;
    public IntPtr hStdError;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct PROCESS_INFORMATION {
    public IntPtr hProcess;
    public IntPtr hThread;
    public int dwProcessId;
    public int dwThreadId;
  }

  private const int GWL_EXSTYLE = -20;
  private const long WS_EX_TOOLWINDOW = 0x00000080L;
  private const long WS_EX_APPWINDOW = 0x00040000L;
  private const uint GW_OWNER = 4;
  private const int SW_HIDE = 0;
  private const short SW_SHOWNORMAL = 1;
  private const int STARTF_USESHOWWINDOW = 0x00000001;
  private const uint CREATE_NEW_PROCESS_GROUP = 0x00000200;
  private const uint CREATE_NO_WINDOW = 0x08000000;
  private const uint WM_CLOSE = 0x0010;
  private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
  private const uint TOKEN_QUERY = 0x0008;
  private const int TokenElevation = 20;

  public static bool IsCurrentProcessElevated() {
    try {
      using (var id = WindowsIdentity.GetCurrent()) {
        var principal = new WindowsPrincipal(id);
        return principal.IsInRole(WindowsBuiltInRole.Administrator);
      }
    } catch {
      return false;
    }
  }

  public static string GetCurrentDesktopName() {
    try {
      IntPtr hDesk = GetThreadDesktop(GetCurrentThreadId());
      if (hDesk == IntPtr.Zero) return "";
      uint needed = 0;
      GetUserObjectInformationW(hDesk, 2, null, 0, out needed);
      if (needed == 0) return "";
      var buf = new byte[needed];
      if (!GetUserObjectInformationW(hDesk, 2, buf, needed, out needed)) return "";
      return Encoding.Unicode.GetString(buf).TrimEnd('\0');
    } catch {
      return "";
    }
  }

  // Returns: 1 = elevated, 0 = non-elevated, -1 = access denied / indeterminate (often elevated vs non-elevated caller)
  public static int TryIsProcessElevated(uint pid) {
    if (pid == 0) return -1;
    IntPtr hProc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
    if (hProc == IntPtr.Zero) return -1;
    IntPtr hToken = IntPtr.Zero;
    try {
      if (!OpenProcessToken(hProc, TOKEN_QUERY, out hToken)) return -1;
      TOKEN_ELEVATION elev;
      int len;
      if (!GetTokenInformation(hToken, TokenElevation, out elev, Marshal.SizeOf(typeof(TOKEN_ELEVATION)), out len)) {
        return -1;
      }
      return elev.TokenIsElevated != 0 ? 1 : 0;
    } finally {
      if (hToken != IntPtr.Zero) CloseHandle(hToken);
      CloseHandle(hProc);
    }
  }

  public static int SpawnDetached(string exePath, string arguments, bool hidden) {
    var si = new STARTUPINFO();
    si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
    si.dwFlags = STARTF_USESHOWWINDOW;
    si.wShowWindow = hidden ? (short)SW_HIDE : SW_SHOWNORMAL;
    var cmdLine = new StringBuilder("\"" + exePath + "\"" + (string.IsNullOrEmpty(arguments) ? "" : " " + arguments));
    uint flags = CREATE_NEW_PROCESS_GROUP | (hidden ? CREATE_NO_WINDOW : 0u);
    PROCESS_INFORMATION pi;
    bool ok = CreateProcessW(exePath, cmdLine, IntPtr.Zero, IntPtr.Zero, false, flags, IntPtr.Zero, null, ref si, out pi);
    if (!ok) {
      throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
    }
    int pid = pi.dwProcessId;
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    return pid;
  }

  private static long GetExStyle(IntPtr hWnd) {
    return IntPtr.Size == 8 ? GetWindowLongPtr64(hWnd, GWL_EXSTYLE).ToInt64() : GetWindowLong32(hWnd, GWL_EXSTYLE);
  }

  private static void SetExStyle(IntPtr hWnd, long value) {
    if (IntPtr.Size == 8) {
      SetWindowLongPtr64(hWnd, GWL_EXSTYLE, new IntPtr(value));
    } else {
      SetWindowLong32(hWnd, GWL_EXSTYLE, (int)value);
    }
  }

  public sealed class WindowInfo {
    public long Hwnd;
    public uint Pid;
    public bool Visible;
    public string ClassName;
    public string Title;
  }

  public static List<WindowInfo> ListCodeWindows(uint targetPid) {
    var result = new List<WindowInfo>();
    EnumWindows((hWnd, lParam) => {
      uint pid;
      GetWindowThreadProcessId(hWnd, out pid);
      if (pid == targetPid && GetWindow(hWnd, GW_OWNER) == IntPtr.Zero) {
        var cls = new StringBuilder(128);
        GetClassName(hWnd, cls, cls.Capacity);
        if (cls.ToString() == "Chrome_WidgetWin_1") {
          var title = new StringBuilder(256);
          GetWindowText(hWnd, title, title.Capacity);
          result.Add(new WindowInfo {
            Hwnd = hWnd.ToInt64(),
            Pid = pid,
            Visible = IsWindowVisible(hWnd),
            ClassName = cls.ToString(),
            Title = title.ToString()
          });
        }
      }
      return true;
    }, IntPtr.Zero);
    return result;
  }

  public static bool VerifyWindowBelongsToPid(long hwndVal, uint expectedPid) {
    if (hwndVal == 0 || expectedPid == 0) return false;
    IntPtr hWnd = new IntPtr(hwndVal);
    if (!IsWindow(hWnd)) return false;
    uint pid;
    GetWindowThreadProcessId(hWnd, out pid);
    if (pid != expectedPid) return false;
    var cls = new StringBuilder(128);
    GetClassName(hWnd, cls, cls.Capacity);
    return cls.ToString() == "Chrome_WidgetWin_1";
  }

  public static bool HideAsToolWindow(long hwndVal) {
    if (hwndVal == 0) return false;
    IntPtr hWnd = new IntPtr(hwndVal);
    if (!IsWindow(hWnd)) return false;
    long ex = GetExStyle(hWnd);
    long updated = (ex | WS_EX_TOOLWINDOW) & ~WS_EX_APPWINDOW;
    if (updated != ex) {
      SetExStyle(hWnd, updated);
    }
    ShowWindow(hWnd, SW_HIDE);
    return IsWindow(hWnd) && !IsWindowVisible(hWnd);
  }

  public static bool IsHidden(long hwndVal) {
    if (hwndVal == 0) return false;
    IntPtr hWnd = new IntPtr(hwndVal);
    return IsWindow(hWnd) && !IsWindowVisible(hWnd);
  }

  public static bool CloseWindow(long hwndVal) {
    if (hwndVal == 0) return false;
    IntPtr hWnd = new IntPtr(hwndVal);
    if (!IsWindow(hWnd)) return false;
    return PostMessage(hWnd, WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
  }
}
"@
}

# ─── Helpers ────────────────────────────────────────────────────────────────

function Test-IsAccessDeniedError($ErrRecord) {
  $ex = if ($ErrRecord -is [System.Management.Automation.ErrorRecord]) {
    $ErrRecord.Exception
  } elseif ($ErrRecord -is [System.Exception]) {
    $ErrRecord
  } else {
    $null
  }
  while ($null -ne $ex) {
    if ($ex -is [System.UnauthorizedAccessException] -or $ex -is [System.Security.SecurityException]) {
      return $true
    }
    if ($ex -is [System.ComponentModel.Win32Exception] -and $ex.NativeErrorCode -eq 5) {
      return $true
    }
    if ($ex -is [System.IO.IOException] -and $ex.HResult -eq -2147024891) {
      return $true
    }
    if ($ex.GetType().FullName -eq "Microsoft.Management.Infrastructure.CimException") {
      if ($ex.Message -match "Access.*denied|Access to a CIM resource was not available") {
        return $true
      }
    }
    $ex = $ex.InnerException
  }
  return $false
}

function New-BgHostException([string]$ErrorCode, [string]$Message) {
  $ex = New-Object System.InvalidOperationException($Message)
  $ex.Data["BgHostErrorCode"] = $ErrorCode
  return $ex
}

function Test-PathAccessSafe(
  [string]$LiteralPath,
  [ValidateSet("Any", "Leaf", "Container")]
  [string]$PathType = "Any"
) {
  if (-not $LiteralPath) {
    return [ordered]@{ exists = $false; accessDenied = $false; error = "" }
  }
  try {
    $exists = Test-Path -LiteralPath $LiteralPath -PathType $PathType -ErrorAction Stop
    return [ordered]@{ exists = [bool]$exists; accessDenied = $false; error = "" }
  } catch {
    if (Test-IsAccessDeniedError $_) {
      return [ordered]@{ exists = $false; accessDenied = $true; error = $_.Exception.Message }
    }
    throw
  }
}

function Get-DefaultCodeExecutableCandidates() {
  $raw = New-Object System.Collections.Generic.List[string]
  if ($env:ProgramFiles) {
    $raw.Add((Join-Path $env:ProgramFiles "Microsoft VS Code\Code.exe"))
  }
  if ($env:LOCALAPPDATA) {
    $raw.Add((Join-Path $env:LOCALAPPDATA "Programs\Microsoft VS Code\Code.exe"))
  }
  try {
    $runningProcs = @(Get-CimInstance Win32_Process -Filter "Name='Code.exe'" -ErrorAction SilentlyContinue)
    foreach ($rp in $runningProcs) {
      if ($rp -and $rp.ExecutablePath) {
        $raw.Add([string]$rp.ExecutablePath)
      }
    }
  } catch {
    # Ignore WMI errors while gathering fallback binary candidates
  }
  try {
    $cmd = Get-Command "code.cmd" -ErrorAction SilentlyContinue
    if (-not $cmd) { $cmd = Get-Command "code" -ErrorAction SilentlyContinue }
    if ($cmd -and $cmd.Source) {
      $srcDir = Split-Path $cmd.Source -Parent
      if ($srcDir) {
        if ((Split-Path $srcDir -Leaf) -ieq "bin") {
          $parentDir = Split-Path $srcDir -Parent
          if ($parentDir) { $raw.Add((Join-Path $parentDir "Code.exe")) }
        } else {
          $raw.Add((Join-Path $srcDir "Code.exe"))
        }
      }
    }
  } catch {
    # Ignore PATH lookup errors while gathering fallback binary candidates
  }

  $seen = New-Object System.Collections.Generic.HashSet[string]([System.StringComparer]::OrdinalIgnoreCase)
  $deduped = New-Object System.Collections.Generic.List[string]
  foreach ($c in $raw) {
    if (-not $c -or -not $c.Trim()) { continue }
    $trimmed = $c.Trim()
    try {
      $full = [System.IO.Path]::GetFullPath($trimmed)
      if ($seen.Add($full)) { $deduped.Add($full) }
    } catch {
      if ($seen.Add($trimmed)) { $deduped.Add($trimmed) }
    }
  }
  return $deduped.ToArray()
}

function Resolve-CodeExecutable(
  [string]$ExplicitPath = "",
  [string[]]$CandidatePaths = $null,
  [scriptblock]$PathProbe = $null
) {
  $invokeProbe = {
    param([string]$TargetPath)
    if ($null -ne $PathProbe) {
      try {
        $rawRes = & $PathProbe $TargetPath
        if ($rawRes -is [bool]) {
          return [ordered]@{ exists = $rawRes; accessDenied = $false; error = "" }
        }
        return $rawRes
      } catch {
        if (Test-IsAccessDeniedError $_) {
          return [ordered]@{ exists = $false; accessDenied = $true; error = $_.Exception.Message }
        }
        throw
      }
    }
    return Test-PathAccessSafe -LiteralPath $TargetPath -PathType Leaf
  }

  if ($ExplicitPath) {
    $res = & $invokeProbe $ExplicitPath
    if ($res.accessDenied) {
      throw (New-BgHostException "CODE_EXE_ACCESS_DENIED" "Access denied while checking specified VS Code executable '$ExplicitPath': $($res.error)")
    }
    if (-not $res.exists) {
      throw (New-BgHostException "CODE_EXE_NOT_FOUND" "Specified VS Code executable not found: $ExplicitPath")
    }
    try {
      return [System.IO.Path]::GetFullPath($ExplicitPath)
    } catch {
      return $ExplicitPath
    }
  }

  $candidates = if ($null -ne $CandidatePaths) { @($CandidatePaths) } else { @(Get-DefaultCodeExecutableCandidates) }
  $deniedPaths = New-Object System.Collections.Generic.List[string]
  foreach ($cand in $candidates) {
    if (-not $cand -or -not $cand.Trim()) { continue }
    $res = & $invokeProbe $cand
    if ($res.exists) {
      try {
        return [System.IO.Path]::GetFullPath($cand)
      } catch {
        return $cand
      }
    }
    if ($res.accessDenied) {
      $deniedPaths.Add($cand)
      continue
    }
  }

  if ($deniedPaths.Count -gt 0) {
    throw (New-BgHostException "CODE_EXE_ACCESS_DENIED" ("Could not locate a usable Code.exe. Access was denied on candidate path(s): {0}. Pass an accessible -CodeExe explicitly." -f ($deniedPaths -join ", ")))
  }
  throw (New-BgHostException "CODE_EXE_NOT_FOUND" "Could not locate Code.exe in standard install locations, running processes, or PATH. Pass -CodeExe explicitly.")
}

function Normalize-DirPath([string]$PathValue) {
  if (-not $PathValue) { return "" }
  return [System.IO.Path]::GetFullPath($PathValue).TrimEnd('\', '/').ToLowerInvariant()
}

function Get-DefaultUserDataDir() {
  return [System.IO.Path]::GetFullPath((Join-Path $env:APPDATA "Code"))
}

function Get-DefaultStateDir() {
  return [System.IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA "vscode-chat-bridge"))
}

function Get-AnchorWorkspaceDir([string]$ResolvedStateDir) {
  return [System.IO.Path]::GetFullPath((Join-Path $ResolvedStateDir "bg-anchor-workspace"))
}

function Extract-UserDataDirArg([string]$CmdLine) {
  if (-not $CmdLine) { return "" }
  if ($CmdLine -match '(?:^|\s)--user-data-dir(?:=|\s+)(?:"([^"]+)"|([^\s"]+))') {
    $raw = if ($Matches[1]) { $Matches[1] } else { $Matches[2] }
    try { return Normalize-DirPath $raw } catch { return $raw.Trim().ToLowerInvariant() }
  }
  return ""
}

function Test-IsNonMainCodeCommandLine([string]$CmdLine) {
  if (-not $CmdLine) { return $true }
  # Exclude Electron helper processes (`--type=renderer`, `--type=gpu-process`, `--type=utility`, `--type=crashpad-handler`)
  if ($CmdLine -match '(?:^|\s)--type=') { return $true }
  # Exclude explicit ELECTRON_RUN_AS_NODE child processes (`--ms-enable-electron-run-as-node`)
  if ($CmdLine -match '(?:^|\s)--ms-enable-electron-run-as-node(?:\s|$)') { return $true }
  # Strip the leading executable and path-valued flags before checking Node-mode script/runtime arguments
  $withoutExe = $CmdLine -replace '^\s*(?:"[^"]*"|\S+)\s*', ''
  $scrubbed = $withoutExe -replace '(?:^|\s)--(?:user-data-dir|shared-data-dir|extensions-dir)(?:=|\s+)(?:"[^"]*"|\S+)', ' '
  if ($scrubbed -match '(?:^|\s)(?:--max-old-space-size|--expose-gc|--nolazy|--inspect(?:-brk)?|--eval|-e)(?:=|\s|$)') {
    return $true
  }
  # Exclude headless VS Code / Node-mode workers (handles spaces in `C:\Program Files\Microsoft VS Code\...`)
  if ($scrubbed -match '(?:^|[\\/"])(?:bootstrap-fork|cli|tsserver|typingsInstaller|extensionHostProcess|server-main)\.(?:js|mjs|cjs)(?:"|\s|$)') {
    return $true
  }
  if ($scrubbed -match '(?:resources[\\/]app[\\/]|node_modules[\\/])[^"]*\.(?:js|mjs|cjs)(?:"|\s|$)') {
    return $true
  }
  return $false
}

function Get-ProcessCreationKey($ProcCim) {
  if (-not $ProcCim -or -not $ProcCim.CreationDate) { return "" }
  try {
    return ([datetime]$ProcCim.CreationDate).ToUniversalTime().ToString("o")
  } catch {
    return [string]$ProcCim.CreationDate
  }
}

function Select-TargetCodeMainProcess(
  [object[]]$AllCodeProcs,
  [string]$ResolvedUserDataDir,
  [bool]$IsCustomUdd,
  [int]$EndpointAgentHostPid = 0,
  [bool]$CurrentElevated = $false,
  [scriptblock]$WindowCountLookup = $null,
  [scriptblock]$ElevationLookup = $null
) {
  $normTarget = Normalize-DirPath $ResolvedUserDataDir
  $procs = @($AllCodeProcs | Where-Object { $null -ne $_ })
  $codePidSet = New-Object System.Collections.Generic.HashSet[int]
  $electronChildParentPids = New-Object System.Collections.Generic.HashSet[int]
  $inaccessiblePids = New-Object System.Collections.Generic.List[int]
  $byPid = @{}

  foreach ($p in $procs) {
    $procId = [int]$p.ProcessId
    [void]$codePidSet.Add($procId)
    $byPid[$procId] = $p
    if (-not $p.CommandLine) {
      $inaccessiblePids.Add($procId)
    } elseif ($p.CommandLine -match '(?:^|\s)--type=') {
      if ($null -ne $p.ParentProcessId -and [int]$p.ParentProcessId -gt 0) {
        [void]$electronChildParentPids.Add([int]$p.ParentProcessId)
      }
    }
  }

  # If this userDataDir has a live editor agent-host endpoint, its parent Code.exe is authoritative
  $endpointParentPid = 0
  if ($EndpointAgentHostPid -gt 0 -and $byPid.ContainsKey($EndpointAgentHostPid)) {
    $epProc = $byPid[$EndpointAgentHostPid]
    if ($null -ne $epProc.ParentProcessId -and [int]$epProc.ParentProcessId -gt 0) {
      $endpointParentPid = [int]$epProc.ParentProcessId
    }
  }

  $candidates = New-Object System.Collections.Generic.List[object]
  foreach ($p in $procs) {
    if (-not $p.CommandLine) { continue }
    if (Test-IsNonMainCodeCommandLine $p.CommandLine) { continue }
    # A Code.exe spawned directly by another Code.exe is a child/Node worker, never the browser main process
    $ppid = if ($null -ne $p.ParentProcessId) { [int]$p.ParentProcessId } else { 0 }
    if ($ppid -gt 0 -and $codePidSet.Contains($ppid)) { continue }

    $argUdd = Extract-UserDataDirArg $p.CommandLine
    $matchesUdd = if ($IsCustomUdd) {
      $argUdd -eq $normTarget
    } else {
      (-not $argUdd) -or ($argUdd -eq $normTarget)
    }
    if (-not $matchesUdd) { continue }

    $procId = [int]$p.ProcessId
    $winCount = 0
    if ($null -ne $WindowCountLookup) {
      try { $winCount = [int](& $WindowCountLookup $procId) } catch { $winCount = 0 }
    }
    $candidates.Add([pscustomobject]@{
      Proc             = $p
      ProcessId        = $procId
      IsEndpointParent = ($endpointParentPid -gt 0 -and $procId -eq $endpointParentPid)
      HasWindows       = ($winCount -gt 0)
      HasElectronChild = $electronChildParentPids.Contains($procId)
      CreationKey      = Get-ProcessCreationKey $p
    })
  }

  $selected = $null
  if ($candidates.Count -gt 0) {
    $ordered = $candidates | Sort-Object `
      @{ Expression = { if ($_.IsEndpointParent) { 0 } else { 1 } } }, `
      @{ Expression = { if ($_.HasWindows) { 0 } else { 1 } } }, `
      @{ Expression = { if ($_.HasElectronChild) { 0 } else { 1 } } }, `
      @{ Expression = { $_.CreationKey } }, `
      @{ Expression = { $_.ProcessId } }
    $selected = @($ordered)[0].Proc
  }

  $elevationMismatch = $false
  $elevationError = ""
  if (-not $CurrentElevated) {
    if ($null -ne $selected -and $null -ne $ElevationLookup) {
      $selElev = [int](& $ElevationLookup ([int]$selected.ProcessId))
      if ($selElev -ne 0) {
        $elevationMismatch = $true
      }
    } elseif ($endpointParentPid -gt 0) {
      $epParentProc = if ($byPid.ContainsKey($endpointParentPid)) { $byPid[$endpointParentPid] } else { $null }
      if ($null -ne $epParentProc -and -not $epParentProc.CommandLine) {
        $elevationMismatch = $true
      } elseif ($null -ne $ElevationLookup -and ([int](& $ElevationLookup $endpointParentPid)) -ne 0) {
        $elevationMismatch = $true
      }
    } elseif (-not $IsCustomUdd -and $null -eq $selected -and $inaccessiblePids.Count -gt 0) {
      # Default profile with no readable main Code.exe, yet elevated/inaccessible Code.exe processes exist
      $elevationMismatch = $true
    }
  }
  if ($elevationMismatch) {
    $elevationError = "Target VS Code instance appears to be running elevated (Administrator) while this helper is non-elevated; WMI cannot read elevated command lines and Windows UIPI blocks ShowWindow/PostMessage. Run this helper elevated (or run VS Code non-elevated) to manage that instance."
  }

  return [ordered]@{
    mainProc              = $selected
    endpointParentPid     = $endpointParentPid
    inaccessibleCodeCount = $inaccessiblePids.Count
    currentElevated       = $CurrentElevated
    elevationMismatch     = $elevationMismatch
    elevationError        = $elevationError
  }
}

function Find-TargetCodeMainProcessInfo([string]$ResolvedUserDataDir, [bool]$IsCustomUdd, [int]$EndpointAgentHostPid = 0) {
  $allCodeProcs = @()
  $cimFallbackUsed = $false
  try {
    $allCodeProcs = @(Get-CimInstance Win32_Process -Filter "Name='Code.exe'" -ErrorAction Stop)
  } catch {
    if (Test-IsAccessDeniedError $_) {
      $cimFallbackUsed = $true
      $rawProcs = @(Get-Process -Name "Code" -ErrorAction SilentlyContinue)
      $fallbackList = New-Object System.Collections.Generic.List[object]
      foreach ($rp in $rawProcs) {
        $startTime = $null
        try { $startTime = $rp.StartTime } catch { $startTime = $null }
        $fallbackList.Add([pscustomobject]@{
          ProcessId       = [int]$rp.Id
          ParentProcessId = 0
          CommandLine     = $null
          CreationDate    = $startTime
        })
      }
      $allCodeProcs = $fallbackList.ToArray()
    } else {
      throw
    }
  }
  $curElev = [VscBgWin32]::IsCurrentProcessElevated()
  $winLookup = {
    param([int]$ProcId)
    $w = [VscBgWin32]::ListCodeWindows([uint32]$ProcId)
    if ($null -eq $w) { return 0 }
    return @($w).Count
  }
  $elevLookup = {
    param([int]$ProcId)
    return [VscBgWin32]::TryIsProcessElevated([uint32]$ProcId)
  }
  $info = Select-TargetCodeMainProcess `
    -AllCodeProcs $allCodeProcs `
    -ResolvedUserDataDir $ResolvedUserDataDir `
    -IsCustomUdd $IsCustomUdd `
    -EndpointAgentHostPid $EndpointAgentHostPid `
    -CurrentElevated $curElev `
    -WindowCountLookup $winLookup `
    -ElevationLookup $elevLookup
  $info.cimFallbackUsed = $cimFallbackUsed
  return $info
}

function Test-PidAlive([int]$ProcessId) {
  if ($ProcessId -le 0) { return $false }
  try {
    $p = Get-Process -Id $ProcessId -ErrorAction Stop
    return ($p.ProcessName -eq "Code" -or $p.ProcessName -eq "Code - Insiders")
  } catch {
    return $false
  }
}

function Get-LiveEditorEndpointState([string]$ResolvedUserDataDir) {
  $entriesDir = Join-Path $ResolvedUserDataDir "agent-host\local-endpoint\entries"
  $dirProbe = Test-PathAccessSafe -LiteralPath $entriesDir -PathType Container
  if ($dirProbe.accessDenied) {
    return [ordered]@{
      endpoint     = $null
      accessDenied = $true
      error        = "Access denied while checking agent-host endpoint directory '$entriesDir': $($dirProbe.error)"
    }
  }
  if (-not $dirProbe.exists) {
    return [ordered]@{ endpoint = $null; accessDenied = $false; error = "" }
  }
  $files = @()
  try {
    $files = @(Get-ChildItem -LiteralPath $entriesDir -Filter "*.json" -File -ErrorAction Stop)
  } catch {
    if (Test-IsAccessDeniedError $_) {
      return [ordered]@{
        endpoint     = $null
        accessDenied = $true
        error        = "Access denied while listing agent-host endpoint directory '$entriesDir': $($_.Exception.Message)"
      }
    }
    throw
  }
  $best = $null
  foreach ($file in $files) {
    try {
      $entry = Get-Content -LiteralPath $file.FullName -Raw -Encoding UTF8 -ErrorAction Stop | ConvertFrom-Json
      if ($entry.schemaVersion -ne 2 -or $entry.type -ne "editor") { continue }
      $epPid = [int]$entry.pid
      if (-not (Test-PidAlive $epPid)) { continue }
      # Never return or log connectionToken
      $candidate = [ordered]@{
        type            = [string]$entry.type
        pid             = $epPid
        instanceId      = [string]$entry.instanceId
        protocolVersion = [string]$entry.protocolVersion
        transport       = [string]$entry.endpoint.type
      }
      if (-not $best -or $candidate.pid -lt $best.pid) {
        $best = $candidate
      }
    } catch {
      # Ignore malformed/partial entry files
    }
  }
  return [ordered]@{ endpoint = $best; accessDenied = $false; error = "" }
}

function Get-LiveEditorEndpoint([string]$ResolvedUserDataDir) {
  return (Get-LiveEditorEndpointState $ResolvedUserDataDir).endpoint
}

function Get-SettingsAdvisory([string]$ResolvedUserDataDir) {
  $settingsFile = Join-Path $ResolvedUserDataDir "User\settings.json"
  $advisory = [ordered]@{
    settingsPath              = $settingsFile
    settingsAccessDenied      = $false
    openFoldersInNewWindow    = $null
    openFilesInNewWindow      = $null
    recommendedFoldersSetting = $true
    foldersSettingUnsafe      = $false
    recommendedFilesSetting   = $true
    reopenHint                = "When 0 visible windows remain, reopen a UI window via 'tools/vscode-bg-host.ps1 -Action open' or 'code -n'; launching bare Code.exe without args focuses Electron's last active window."
  }
  $probe = Test-PathAccessSafe -LiteralPath $settingsFile -PathType Leaf
  if ($probe.accessDenied) {
    $advisory.settingsAccessDenied = $true
    return $advisory
  }
  if (-not $probe.exists) {
    return $advisory
  }
  try {
    $raw = Get-Content -LiteralPath $settingsFile -Raw -Encoding UTF8 -ErrorAction Stop
    if ($raw -match '"window\.openFoldersInNewWindow"\s*:\s*"([^"]+)"') {
      $advisory.openFoldersInNewWindow = $Matches[1]
    }
    if ($raw -match '"window\.openFilesInNewWindow"\s*:\s*"([^"]+)"') {
      $advisory.openFilesInNewWindow = $Matches[1]
    }
    $advisory.recommendedFoldersSetting = ($advisory.openFoldersInNewWindow -ne "on")
    $advisory.foldersSettingUnsafe = ($advisory.openFoldersInNewWindow -eq "off")
    $advisory.recommendedFilesSetting = ($advisory.openFilesInNewWindow -ne "on")
  } catch {
    if (Test-IsAccessDeniedError $_) {
      $advisory.settingsAccessDenied = $true
    }
    $advisory.recommendedFoldersSetting = $true
    $advisory.recommendedFilesSetting = $true
  }
  return $advisory
}

function Read-BgStateInfo([string]$StateFile) {
  $probe = Test-PathAccessSafe -LiteralPath $StateFile -PathType Leaf
  if ($probe.accessDenied) {
    return [ordered]@{ state = $null; accessDenied = $true; error = "Access denied while reading state file '$StateFile': $($probe.error)" }
  }
  if (-not $probe.exists) {
    return [ordered]@{ state = $null; accessDenied = $false; error = "" }
  }
  try {
    $parsed = Get-Content -LiteralPath $StateFile -Raw -Encoding UTF8 -ErrorAction Stop | ConvertFrom-Json
    return [ordered]@{ state = $parsed; accessDenied = $false; error = "" }
  } catch {
    if (Test-IsAccessDeniedError $_) {
      return [ordered]@{ state = $null; accessDenied = $true; error = "Access denied while reading state file '$StateFile': $($_.Exception.Message)" }
    }
    return [ordered]@{ state = $null; accessDenied = $false; error = "" }
  }
}

function Read-BgState([string]$StateFile) {
  return (Read-BgStateInfo $StateFile).state
}

function Write-BgState([string]$StateFile, [hashtable]$Data) {
  $dir = Split-Path $StateFile -Parent
  if (-not (Test-Path $dir)) {
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
  }
  $tmp = "$StateFile.tmp.$PID"
  $jsonText = ($Data | ConvertTo-Json -Depth 5)
  [System.IO.File]::WriteAllText($tmp, $jsonText + "`n", [System.Text.UTF8Encoding]::new($false))
  Move-Item -Path $tmp -Destination $StateFile -Force
}

function Start-CodeProcess([string]$ExePath, [string[]]$ArgList, [bool]$Hidden) {
  $escaped = foreach ($a in $ArgList) {
    if ($a -eq "" -or $a -match '[\s"]') {
      $inner = ($a -replace '(\\*)"', '$1$1\"') -replace '(\\+)$', '$1$1'
      '"' + $inner + '"'
    } else {
      $a
    }
  }
  return [VscBgWin32]::SpawnDetached($ExePath, ($escaped -join ' '), $Hidden)
}

function Emit-Result([System.Collections.IDictionary]$Obj) {
  if ($Json) {
    ConvertTo-Json -InputObject $Obj -Depth 6
  } else {
    foreach ($k in $Obj.Keys) {
      $v = $Obj[$k]
      if ($v -is [System.Collections.IDictionary]) {
        Write-Output ("{0}: {1}" -f $k, (ConvertTo-Json -InputObject $v -Compress))
      } else {
        Write-Output ("{0}: {1}" -f $k, $v)
      }
    }
  }
}

function Get-StopBlockDecision(
  [System.Collections.IDictionary]$Status,
  [System.Collections.IDictionary]$StateInfo = $null,
  [bool]$StatePidAliveUnobservable = $false
) {
  if (($null -ne $StateInfo -and [bool]$StateInfo.accessDenied) -or [bool]$Status.stateAccessDenied) {
    $msg = if ($null -ne $StateInfo -and $StateInfo.error) {
      [string]$StateInfo.error
    } elseif ($Status.Contains("error") -and $Status.error) {
      [string]$Status.error
    } else {
      "Access denied while reading background-host state file; state file preserved."
    }
    return [ordered]@{
      result    = "state_access_denied"
      errorCode = "STATE_ACCESS_DENIED"
      error     = $msg
    }
  }
  if ([bool]$Status.endpointAccessDenied -or (-not [bool]$Status.ok)) {
    $resName = if ($Status.Contains("result") -and $Status.result) { [string]$Status.result } else { "endpoint_access_denied" }
    $errCode = if ($Status.Contains("errorCode") -and $Status.errorCode) { [string]$Status.errorCode } else { "ENDPOINT_ACCESS_DENIED" }
    $errMsg = if ($Status.Contains("error") -and $Status.error) {
      [string]$Status.error
    } else {
      "Cannot inspect agent-host endpoint directory; state file preserved."
    }
    return [ordered]@{
      result    = $resName
      errorCode = $errCode
      error     = $errMsg
    }
  }
  if ([bool]$Status.elevationMismatch) {
    $errMsg = if ($Status.Contains("elevationError") -and $Status.elevationError) {
      [string]$Status.elevationError
    } else {
      "Target VS Code instance has an elevation mismatch; state file preserved."
    }
    return [ordered]@{
      result    = "elevation_mismatch"
      errorCode = "ELEVATION_MISMATCH"
      error     = $errMsg
    }
  }

  $state = if ($null -ne $StateInfo) { $StateInfo.state } else { $null }
  if ($null -ne $state -and -not [bool]$Status.anchorAlive) {
    if ([bool]$Status.cimFallbackUsed) {
      return [ordered]@{
        result    = "process_visibility_restricted"
        errorCode = "PROCESS_VISIBILITY_RESTRICTED"
        error     = "Cannot verify recorded anchor state (PID=$($state.mainPid), HWND=$($state.anchorHwnd)) because WMI/CIM process inspection was denied (cimFallbackUsed=true); state file preserved."
      }
    }
    $desk = if ($Status.Contains("currentDesktop") -and $Status.currentDesktop) { [string]$Status.currentDesktop } else { "" }
    $unobservableRunning = (([bool]$Status.codeRunning) -and ([int]$Status.totalWindowCount -eq 0)) -or $StatePidAliveUnobservable
    if ($desk -and ($desk -ine "Default") -and $unobservableRunning) {
      $pidShown = if ([int]$Status.mainPid -gt 0) { [int]$Status.mainPid } else { [int]$state.mainPid }
      return [ordered]@{
        result    = "desktop_isolation_mismatch"
        errorCode = "DESKTOP_ISOLATION_MISMATCH"
        error     = "Target VS Code process (PID=$pidShown) is running, but 0 windows are visible from current Win32 desktop '$desk' (VS Code is likely on interactive desktop 'Default'). Cannot verify or close anchor HWND=$($state.anchorHwnd) across desktop boundaries; state file preserved."
      }
    }
  }

  return $null
}

# ─── Main execution (skipped when dot-sourced for unit tests) ───────────────

if ($MyInvocation.InvocationName -ne '.') {
  $defaultUdd = Get-DefaultUserDataDir
  $resolvedUdd = if ($UserDataDir) { [System.IO.Path]::GetFullPath($UserDataDir) } else { $defaultUdd }
  $isCustomUdd = (Normalize-DirPath $resolvedUdd) -ne (Normalize-DirPath $defaultUdd)
  $resolvedStateDir = if ($StateDir) { [System.IO.Path]::GetFullPath($StateDir) } else { Get-DefaultStateDir }
  $anchorWorkspaceDir = Get-AnchorWorkspaceDir $resolvedStateDir
  $stateFile = Join-Path $resolvedStateDir "bg-host.json"

  function Get-VerifiedAnchorStatus() {
    $epState = Get-LiveEditorEndpointState $resolvedUdd
    $endpoint = $epState.endpoint
    $epPid = if ($endpoint) { [int]$endpoint.pid } else { 0 }
    $procInfo = Find-TargetCodeMainProcessInfo $resolvedUdd $isCustomUdd $epPid
    $mainProc = $procInfo.mainProc
    $stateInfo = Read-BgStateInfo $stateFile
    $state = $stateInfo.state
    $advisory = Get-SettingsAdvisory $resolvedUdd

    $mainPid = if ($mainProc) { [int]$mainProc.ProcessId } else { 0 }
    $mainCreate = if ($mainProc) { Get-ProcessCreationKey $mainProc } else { "" }

    $wins = @()
    if ($mainPid -gt 0) {
      $rawWins = [VscBgWin32]::ListCodeWindows([uint32]$mainPid)
      if ($null -ne $rawWins) { $wins = @($rawWins) }
    }
    $visibleWins = @($wins | Where-Object { $null -ne $_ -and $_.Visible })

    $anchorHwnd = 0L
    $anchorAlive = $false
    $anchorHidden = $false

    if ($mainProc -and $state -and $state.mainPid -and $state.anchorHwnd) {
      $stateMatchesProc = ([int]$state.mainPid -eq $mainPid) -and ([string]$state.pidCreateTime -eq $mainCreate)
      if ($stateMatchesProc -and [VscBgWin32]::VerifyWindowBelongsToPid([long]$state.anchorHwnd, [uint32]$mainPid)) {
        $anchorHwnd = [long]$state.anchorHwnd
        $anchorAlive = $true
        $anchorHidden = [VscBgWin32]::IsHidden($anchorHwnd)
      }
    }

    $statusObj = [ordered]@{
      ok                    = $true
      action                = $Action
      codeRunning           = [bool]($mainPid -gt 0)
      mainPid               = $mainPid
      pidCreateTime         = $mainCreate
      currentElevated       = [bool]$procInfo.currentElevated
      currentDesktop        = [string]([VscBgWin32]::GetCurrentDesktopName())
      elevationMismatch     = [bool]$procInfo.elevationMismatch
      elevationError        = [string]$procInfo.elevationError
      inaccessibleCodeCount = [int]$procInfo.inaccessibleCodeCount
      cimFallbackUsed       = [bool]$procInfo.cimFallbackUsed
      endpointAccessDenied  = [bool]$epState.accessDenied
      stateAccessDenied     = [bool]$stateInfo.accessDenied
      anchorAlive           = $anchorAlive
      anchorHidden          = $anchorHidden
      anchorHwnd            = $anchorHwnd
      anchorWorkspaceDir    = $anchorWorkspaceDir
      totalWindowCount      = $wins.Count
      visibleWindowCount    = $visibleWins.Count
      agentHostAlive        = [bool]($null -ne $endpoint)
      agentHostPid          = if ($endpoint) { $endpoint.pid } else { 0 }
      protocolVersion       = if ($endpoint) { $endpoint.protocolVersion } else { "" }
      userDataDir           = $resolvedUdd
      stateFile             = $stateFile
      settingsAdvisory      = $advisory
    }

    if ($stateInfo.accessDenied) {
      $statusObj.ok = $false
      $statusObj.result = "state_access_denied"
      $statusObj.errorCode = "STATE_ACCESS_DENIED"
      $statusObj.error = $stateInfo.error
    } elseif ($epState.accessDenied) {
      $statusObj.ok = $false
      $statusObj.result = "endpoint_access_denied"
      $statusObj.errorCode = "ENDPOINT_ACCESS_DENIED"
      $statusObj.error = $epState.error
    }

    return $statusObj
  }

  function Invoke-Ensure() {
    $cur = Get-VerifiedAnchorStatus
    if (-not $cur.ok) {
      return $cur
    }
    if ($cur.elevationMismatch) {
      $cur.ok = $false
      $cur.result = "elevation_mismatch"
      $cur.errorCode = "ELEVATION_MISMATCH"
      $cur.error = $cur.elevationError
      return $cur
    }

    if ($cur.codeRunning -and $cur.anchorAlive) {
      $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
      if (-not $cur.anchorHidden) {
        [void][VscBgWin32]::HideAsToolWindow($cur.anchorHwnd)
      }
      while (-not (Get-LiveEditorEndpoint $resolvedUdd) -and (Get-Date) -lt $deadline) {
        if (-not [VscBgWin32]::IsHidden($cur.anchorHwnd)) {
          [void][VscBgWin32]::HideAsToolWindow($cur.anchorHwnd)
        }
        Start-Sleep -Milliseconds 100
      }
      if (-not [VscBgWin32]::IsHidden($cur.anchorHwnd)) {
        [void][VscBgWin32]::HideAsToolWindow($cur.anchorHwnd)
      }
      $final = Get-VerifiedAnchorStatus
      $final.result = "already_running"
      if (-not $final.anchorAlive) {
        $final.ok = $false
        $final.errorCode = "ANCHOR_LOST"
        $final.error = "VS Code anchor window disappeared while verifying running host."
      } elseif (-not $final.anchorHidden) {
        $final.ok = $false
        $final.errorCode = "ANCHOR_NOT_HIDDEN"
        $final.error = "VS Code anchor window could not be kept hidden (possible elevation/UIPI restriction or window activation)."
      } elseif (-not $final.agentHostAlive) {
        $final.ok = $false
        $final.errorCode = "AGENT_HOST_TIMEOUT"
        $final.error = "VS Code anchor is running but local agent-host endpoint did not register within timeout."
      }
      return $final
    }

    # Resolve Code.exe lazily only when we actually need to launch/attach a window
    $resolvedCodeExe = Resolve-CodeExecutable -ExplicitPath $CodeExe

    # Ensure dedicated empty anchor folder exists so WindowsMainService treats the anchor
    # as a non-empty folder window and never reuses it for `code <folder>` under default settings.
    if (-not (Test-PathAccessSafe -LiteralPath $anchorWorkspaceDir -PathType Container).exists) {
      New-Item -ItemType Directory -Force -Path $anchorWorkspaceDir | Out-Null
    }

    $launchArgs = New-Object System.Collections.Generic.List[string]
    if ($isCustomUdd) {
      $launchArgs.Add("--user-data-dir")
      $launchArgs.Add($resolvedUdd)
      # A custom profile must not touch ~/.vscode-shared: its safeStorage key cannot decrypt the default
      # profile's GitHub sign-in stored there, and VS Code deletes secrets it cannot decrypt.
      $launchArgs.Add("--shared-data-dir")
      $launchArgs.Add((Join-Path $resolvedUdd "shared-data"))
    }
    if ($ExtensionsDir) {
      $launchArgs.Add("--extensions-dir")
      $launchArgs.Add([System.IO.Path]::GetFullPath($ExtensionsDir))
    }
    $launchArgs.Add("--new-window")
    $launchArgs.Add("--skip-add-to-recently-opened")
    $launchArgs.Add($anchorWorkspaceDir)

    $beforeHwnds = New-Object System.Collections.Generic.HashSet[long]
    $existingEp = Get-LiveEditorEndpoint $resolvedUdd
    $existingInfo = Find-TargetCodeMainProcessInfo $resolvedUdd $isCustomUdd $(if ($existingEp) { [int]$existingEp.pid } else { 0 })
    if ($existingInfo.elevationMismatch) {
      $errStatus = Get-VerifiedAnchorStatus
      $errStatus.ok = $false
      $errStatus.result = "elevation_mismatch"
      $errStatus.errorCode = "ELEVATION_MISMATCH"
      $errStatus.error = $existingInfo.elevationError
      return $errStatus
    }
    $existingMain = $existingInfo.mainProc
    if ($existingMain) {
      foreach ($w in [VscBgWin32]::ListCodeWindows([uint32]$existingMain.ProcessId)) {
        [void]$beforeHwnds.Add($w.Hwnd)
      }
      $curDesk = [VscBgWin32]::GetCurrentDesktopName()
      if ($beforeHwnds.Count -eq 0 -and $curDesk -and ($curDesk -ine "Default")) {
        $errStatus = Get-VerifiedAnchorStatus
        $errStatus.ok = $false
        $errStatus.result = "desktop_isolation_mismatch"
        $errStatus.errorCode = "DESKTOP_ISOLATION_MISMATCH"
        $errStatus.error = "Target VS Code process (PID=$($existingMain.ProcessId)) is already running, but 0 windows are visible from current Win32 desktop '$curDesk' (VS Code is likely on interactive desktop 'Default'). Refusing to spawn an unmanageable window across desktop boundaries; run tools/vscode-bg-host.ps1 from the user's interactive desktop session."
        return $errStatus
      }
    }

    $null = Start-CodeProcess $resolvedCodeExe $launchArgs.ToArray() $true

    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    $mainProc = $existingMain
    while (-not $mainProc -and (Get-Date) -lt $deadline) {
      $probeEp = Get-LiveEditorEndpoint $resolvedUdd
      $probeInfo = Find-TargetCodeMainProcessInfo $resolvedUdd $isCustomUdd $(if ($probeEp) { [int]$probeEp.pid } else { 0 })
      if ($probeInfo.elevationMismatch) {
        $errStatus = Get-VerifiedAnchorStatus
        $errStatus.ok = $false
        $errStatus.result = "elevation_mismatch"
        $errStatus.errorCode = "ELEVATION_MISMATCH"
        $errStatus.error = $probeInfo.elevationError
        return $errStatus
      }
      $mainProc = $probeInfo.mainProc
      if (-not $mainProc) { Start-Sleep -Milliseconds 100 }
    }
    if (-not $mainProc) {
      throw (New-BgHostException "STARTUP_TIMEOUT" "Timed out waiting for VS Code main process to start for userDataDir=$resolvedUdd")
    }

    $targetPid = [uint32]$mainProc.ProcessId
    $anchorHwnd = 0L
    $flashObserved = $false
    while ($anchorHwnd -eq 0 -and (Get-Date) -lt $deadline) {
      $wins = [VscBgWin32]::ListCodeWindows($targetPid)
      foreach ($w in $wins) {
        if (-not $beforeHwnds.Contains($w.Hwnd)) {
          $anchorHwnd = $w.Hwnd
          if ($w.Visible) { $flashObserved = $true }
          [void][VscBgWin32]::HideAsToolWindow($anchorHwnd)
          break
        }
      }
      if ($anchorHwnd -eq 0) { Start-Sleep -Milliseconds 15 }
    }
    if ($anchorHwnd -eq 0) {
      throw (New-BgHostException "ANCHOR_WINDOW_TIMEOUT" "Timed out locating newly spawned VS Code anchor window for PID=$targetPid")
    }

    # Continuously re-enforce hide throughout the ENTIRE wait for embedded Agent Host registration
    # so delayed Electron `ready-to-show` events (>500ms) never leave the anchor visible.
    $endpoint = $null
    $waitStarted = Get-Date
    while (-not $endpoint -and (Get-Date) -lt $deadline) {
      if (-not [VscBgWin32]::VerifyWindowBelongsToPid($anchorHwnd, $targetPid)) {
        break
      }
      if (-not [VscBgWin32]::IsHidden($anchorHwnd)) {
        $flashObserved = $true
        [void][VscBgWin32]::HideAsToolWindow($anchorHwnd)
      }
      $endpoint = Get-LiveEditorEndpoint $resolvedUdd
      if (-not $endpoint) {
        $elapsedMs = ((Get-Date) - $waitStarted).TotalMilliseconds
        Start-Sleep -Milliseconds $(if ($elapsedMs -lt 3000) { 50 } else { 100 })
      }
    }

    # Short post-endpoint stabilization pass to catch any late `ready-to-show` paint after endpoint startup
    $stabilizeUntil = (Get-Date).AddMilliseconds(1000)
    if ($stabilizeUntil -gt $deadline) { $stabilizeUntil = $deadline }
    while ((Get-Date) -lt $stabilizeUntil) {
      if (-not [VscBgWin32]::VerifyWindowBelongsToPid($anchorHwnd, $targetPid)) {
        break
      }
      if (-not [VscBgWin32]::IsHidden($anchorHwnd)) {
        $flashObserved = $true
        [void][VscBgWin32]::HideAsToolWindow($anchorHwnd)
      }
      Start-Sleep -Milliseconds 50
    }

    if ([VscBgWin32]::VerifyWindowBelongsToPid($anchorHwnd, $targetPid) -and -not [VscBgWin32]::IsHidden($anchorHwnd)) {
      $flashObserved = $true
      [void][VscBgWin32]::HideAsToolWindow($anchorHwnd)
    }

    $pidCreate = Get-ProcessCreationKey $mainProc
    Write-BgState $stateFile @{
      schemaVersion      = 2
      mainPid            = [int]$targetPid
      pidCreateTime      = $pidCreate
      anchorHwnd         = $anchorHwnd
      anchorWorkspaceDir = $anchorWorkspaceDir
      userDataDir        = $resolvedUdd
      startedAt          = (Get-Date).ToUniversalTime().ToString("o")
    }

    $final = Get-VerifiedAnchorStatus
    $final.result = if ($existingMain) { "attached_anchor" } else { "started_host" }
    $final.flashObserved = $flashObserved
    if (-not $final.anchorAlive) {
      $final.ok = $false
      $final.errorCode = "ANCHOR_LOST"
      $final.error = "VS Code anchor window disappeared before startup completed."
    } elseif (-not $final.anchorHidden) {
      $final.ok = $false
      $final.errorCode = "ANCHOR_NOT_HIDDEN"
      $final.error = "VS Code anchor window remained visible after hide attempts (possible elevation/UIPI restriction or delayed window activation)."
    } elseif (-not $final.agentHostAlive) {
      $final.ok = $false
      $final.errorCode = "AGENT_HOST_TIMEOUT"
      $final.error = "VS Code anchor started but local agent-host endpoint did not register within timeout."
    }
    return $final
  }

  try {
    switch ($Action) {
      "status" {
        $st = Get-VerifiedAnchorStatus
        Emit-Result $st
        if (-not $st.ok) { exit 1 }
      }
      "ensure" {
        $ensured = Invoke-Ensure
        Emit-Result $ensured
        if (-not $ensured.ok) { exit 1 }
      }
      "open" {
        $ensured = Invoke-Ensure
        if (-not $ensured.ok) {
          Emit-Result $ensured
          exit 1
        }
        $resolvedCodeExe = Resolve-CodeExecutable -ExplicitPath $CodeExe
        $openArgs = New-Object System.Collections.Generic.List[string]
        if ($isCustomUdd) {
          $openArgs.Add("--user-data-dir")
          $openArgs.Add($resolvedUdd)
          $openArgs.Add("--shared-data-dir")
          $openArgs.Add((Join-Path $resolvedUdd "shared-data"))
        }
        if ($ExtensionsDir) {
          $openArgs.Add("--extensions-dir")
          $openArgs.Add([System.IO.Path]::GetFullPath($ExtensionsDir))
        }
        if ($Agents) {
          $openArgs.Add("--agents")
        } elseif ($Target) {
          $openArgs.Add("--new-window")
          $openArgs.Add($Target)
        } else {
          $openArgs.Add("--new-window")
        }
        $null = Start-CodeProcess $resolvedCodeExe $openArgs.ToArray() $false
        Start-Sleep -Milliseconds 500
        $res = Get-VerifiedAnchorStatus
        $res.result = "opened_frontend"
        Emit-Result $res
        if (-not $res.ok) { exit 1 }
      }
      "stop" {
        $stateInfo = Read-BgStateInfo $stateFile
        $state = $stateInfo.state
        $cur = Get-VerifiedAnchorStatus
        $statePidAliveUnobservable = $false
        if ($null -ne $state -and -not $cur.anchorAlive -and $state.mainPid) {
          $recordedPid = [int]$state.mainPid
          if ($recordedPid -gt 0 -and (Test-PidAlive $recordedPid)) {
            $recordedWins = [VscBgWin32]::ListCodeWindows([uint32]$recordedPid)
            if ($null -eq $recordedWins -or @($recordedWins).Count -eq 0) {
              $statePidAliveUnobservable = $true
            }
          }
        }
        $block = Get-StopBlockDecision -Status $cur -StateInfo $stateInfo -StatePidAliveUnobservable $statePidAliveUnobservable
        if ($null -ne $block) {
          $cur.ok = $false
          $cur.result = $block.result
          $cur.errorCode = $block.errorCode
          $cur.error = $block.error
          Emit-Result $cur
          exit 1
        }
        if (-not $state -or -not $cur.anchorAlive) {
          if ((Test-PathAccessSafe -LiteralPath $stateFile -PathType Leaf).exists) {
            Remove-Item -LiteralPath $stateFile -Force -ErrorAction SilentlyContinue
          }
          $cur.ok = $true
          $cur.result = "not_running"
          $cur.Remove("errorCode")
          $cur.Remove("error")
          Emit-Result $cur
          exit 0
        }
        # Strictly close ONLY the verified anchor HWND belonging to the exact recorded PID + creation time
        $closed = [VscBgWin32]::CloseWindow($cur.anchorHwnd)
        if (-not $closed) {
          $after = Get-VerifiedAnchorStatus
          $after.ok = $false
          $after.result = "close_failed"
          $after.errorCode = "CLOSE_WINDOW_FAILED"
          $after.error = "Failed to send WM_CLOSE to anchor window (possible elevation/UIPI restriction); state file preserved."
          Emit-Result $after
          exit 1
        }
        $deadline = (Get-Date).AddSeconds(10)
        while ([VscBgWin32]::VerifyWindowBelongsToPid($cur.anchorHwnd, [uint32]$cur.mainPid) -and (Get-Date) -lt $deadline) {
          Start-Sleep -Milliseconds 150
        }
        $stillAlive = [VscBgWin32]::VerifyWindowBelongsToPid($cur.anchorHwnd, [uint32]$cur.mainPid)
        if (-not $stillAlive) {
          if ((Test-PathAccessSafe -LiteralPath $stateFile -PathType Leaf).exists) {
            Remove-Item -LiteralPath $stateFile -Force -ErrorAction SilentlyContinue
          }
          $after = Get-VerifiedAnchorStatus
          $after.ok = $true
          $after.result = "stopped_anchor"
          $after.Remove("errorCode")
          $after.Remove("error")
          Emit-Result $after
        } else {
          $after = Get-VerifiedAnchorStatus
          $after.ok = $false
          $after.result = "stop_timeout"
          $after.errorCode = "STOP_TIMEOUT"
          $after.error = "Anchor window did not close within 10s; state file preserved."
          Emit-Result $after
          exit 1
        }
      }
    }
  } catch {
    $errCode = "UNEXPECTED_ERROR"
    if ($_.Exception -and $_.Exception.Data -and $_.Exception.Data.Contains("BgHostErrorCode")) {
      $errCode = [string]$_.Exception.Data["BgHostErrorCode"]
    } elseif (Test-IsAccessDeniedError $_) {
      $errCode = "ACCESS_DENIED"
    }
    Emit-Result ([ordered]@{
      ok          = $false
      action      = $Action
      result      = "error"
      errorCode   = $errCode
      error       = if ($_.Exception) { $_.Exception.Message } else { [string]$_ }
      userDataDir = $resolvedUdd
      stateFile   = $stateFile
    })
    exit 1
  }
}
