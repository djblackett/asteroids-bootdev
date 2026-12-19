/**
 * Starts an ordinary Chrome on the console page. Deliberately not an automated one: a browser under remote control reports every
 * WebSocket frame back to its driver, which costs both sides time and would be part of what is measured.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

export const VIEWPORT = { width: 1600, height: 900 };

/**
 * Under WSL (the packet lab) the browser is Windows' own, started through interop: its profile must be somewhere Windows can see,
 * named the Windows way. HH_WIN_TEMP is Windows' temporary folder as WSL sees it (lab/packet/run.sh sets it).
 */
const windowsTemp = process.env.HH_WIN_TEMP;
/** Names every profile of one packet lab run, so lab/packet/run.sh can find this run's browsers if the lab itself is killed. */
const profilePrefix = `hh-lab-${process.env.HH_RUN_ID ? `${process.env.HH_RUN_ID}-` : ''}`;
const POWERSHELL = '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe';

/**
 * Ending the WSL side of an interop process does not always end the Windows program, and an orphaned console page keeps its four
 * clients reconnecting to the next lab's ports. So, under WSL, every Windows process started with this profile is stopped too.
 */
export function stopWindowsBrowsers(marker: string): void {
  if (!/^[A-Za-z0-9_-]+$/.test(marker) || !existsSync(POWERSHELL)) return;
  // Stop them, then count what is left; a busy machine has been seen to leave one running after a single attempt.
  const script = [
    `$find = { @(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*${marker}*' -and $_.Name -match '^(chrome|msedge)\\.exe$' }) }`,
    'for ($i = 0; $i -lt 5; $i++) { $left = & $find; if ($left.Count -eq 0) { break }; $left | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; Start-Sleep -Milliseconds 500 }',
    '(& $find).Count',
  ].join('; ');
  let left = '';
  try {
    left = execFileSync(POWERSHELL, ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 60_000 }).trim();
  } catch {
    left = '?';
  }
  if (left !== '0') console.log(`warning: lab browser processes (${marker}) may still be running (${left || '?'}): close them before the next run`);
}

/**
 * The packet lab's pages come from WSL's address, not the loopback one. Its client pages need a host name each (so each gets its
 * own process): hh-p1.test ... hh-p4.test, mapped to that address. They are given what a loopback page has (a secure context).
 */
export function remoteFlags(url: string): string[] {
  const { hostname, port, origin } = new URL(url);
  if (/^(127\.0\.0\.1|localhost)$/.test(hostname)) return [];
  const names = ['p1', 'p2', 'p3', 'p4'].map((p) => `hh-${p}.test`);
  return [
    `--host-resolver-rules=${names.map((n) => `MAP ${n} ${hostname}`).join(',')}`,
    `--unsafely-treat-insecure-origin-as-secure=${[origin, ...names.map((n) => `http://${n}:${port}`)].join(',')}`,
  ];
}

/**
 * Started straight from WSL, Chrome's first window is hidden (it takes the show mode it was started with), and a hidden page draws
 * nothing, so every lab page would measure nothing. Shown, Chrome takes the foreground for itself, whatever it is told, even when
 * started minimized: the keyboard of whoever is typing goes to the lab. So the launcher notes the window that had the foreground,
 * starts Chrome shown, gives the foreground straight back when Chrome takes it (attached to the input of Chrome's thread, as
 * Windows requires; within about 50 ms), sends Chrome's window behind every other and moves it past the right edge of every
 * screen, so it is never seen. Covered or off-screen, it keeps drawing (`--disable-backgrounding-occluded-windows`); only
 * minimizing stops it. The launcher waits for Chrome, so the lab still learns
 * when the window is closed. (Ending the launcher does not end Chrome: `close` stops it by its profile.)
 */
const LAUNCHER = `
using System; using System.Diagnostics; using System.Runtime.InteropServices; using System.Text; using System.Threading;
public static class HhLabLaunch {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct StartupInfo { public int cb; public string reserved, desktop, title; public int x, y, width, height, columns, rows, fill, flags; public short show, reserved2; public IntPtr reserved3, stdIn, stdOut, stdErr; }
  [StructLayout(LayoutKind.Sequential)]
  struct ProcessInfo { public IntPtr process, thread; public int processId, threadId; }
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CreateProcessW(string app, StringBuilder command, IntPtr pa, IntPtr ta, bool inherit, int flags, IntPtr env, string dir, ref StartupInfo si, out ProcessInfo pi);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr w);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr w, out int pid);
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint from, uint to, bool attach);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr w, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);

  // Past the right edge of the whole desktop (every monitor), behind every other window, never activated.
  static void Hide(IntPtr w) {
    if (w == IntPtr.Zero) return;
    int right = GetSystemMetrics(76) + GetSystemMetrics(78); // SM_XVIRTUALSCREEN + SM_CXVIRTUALSCREEN
    SetWindowPos(w, (IntPtr)1, right + 200, 0, 0, 0, 0x11); // HWND_BOTTOM; SWP_NOSIZE | SWP_NOACTIVATE
  }

  public static void Run(string app, string command) {
    IntPtr before = GetForegroundWindow();
    var si = new StartupInfo(); si.cb = Marshal.SizeOf(si); si.flags = 1; si.show = 4; // STARTF_USESHOWWINDOW, SW_SHOWNOACTIVATE
    ProcessInfo pi;
    if (!CreateProcessW(app, new StringBuilder(command), IntPtr.Zero, IntPtr.Zero, false, 0, IntPtr.Zero, null, ref si, out pi)) throw new System.ComponentModel.Win32Exception();
    CloseHandle(pi.thread); CloseHandle(pi.process);
    Process chrome = Process.GetProcessById(pi.processId);
    // For the first seconds, whenever Chrome holds the foreground, hand it back (at most a few times, in case someone means it).
    int givenBack = 0; bool placed = false;
    for (var watch = Stopwatch.StartNew(); watch.ElapsedMilliseconds < 10000 && !chrome.HasExited; Thread.Sleep(25)) {
      IntPtr front = GetForegroundWindow(); int pid;
      uint thread = GetWindowThreadProcessId(front, out pid);
      if (pid == pi.processId) {
        if (before != IntPtr.Zero && givenBack < 3) {
          uint me = GetCurrentThreadId();
          AttachThreadInput(me, thread, true);
          SetForegroundWindow(before);
          AttachThreadInput(me, thread, false);
          givenBack++;
        }
        Hide(front);
        placed = true;
      }
      if (!placed) { chrome.Refresh(); Hide(chrome.MainWindowHandle); }
    }
    chrome.WaitForExit();
  }
}`;

function startShown(program: string, args: string[]): ChildProcess {
  const quote = (s: string): string => `'${s.replaceAll("'", "''")}'`;
  const exe = toWindowsPath(program);
  // Windows command-line quoting; no lab argument contains a double quote.
  const command = [exe, ...args].map((a) => `"${a}"`).join(' ');
  const script = [`Add-Type -TypeDefinition ${quote(LAUNCHER)}`, `[HhLabLaunch]::Run(${quote(exe)}, ${quote(command)})`].join('\n');
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return spawn(POWERSHELL, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { stdio: 'ignore' });
}

export const toWindowsPath = (path: string): string => {
  const m = /^\/mnt\/([a-z])\/(.*)$/.exec(path);
  return m ? `${(m[1] as string).toUpperCase()}:\\${(m[2] as string).replaceAll('/', '\\')}` : path;
};

export function findChrome(): string {
  const found = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].find((p): p is string => !!p && existsSync(p));
  if (!found) throw new Error('No Chrome/Chromium found. Set CHROME_PATH, or use --no-browser and open the URL yourself.');
  return found;
}

export interface LabBrowser {
  process: ChildProcess;
  close(): Promise<void>;
}

export function openBrowser(url: string, options: { headless: boolean; softwareGl: boolean }): LabBrowser {
  // A profile of its own, so a Chrome already open is left alone and nothing carries over between runs.
  // A browser of this run that outlived its tour would reconnect to the same ports and take seats in this one.
  if (windowsTemp && process.env.HH_RUN_ID) stopWindowsBrowsers(profilePrefix);
  const profile = mkdtempSync(join(windowsTemp ?? tmpdir(), profilePrefix));
  const args = [
      `--user-data-dir=${windowsTemp ? toWindowsPath(profile) : profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      // A new profile would otherwise spend its first minute fetching components and syncing, mid-measurement.
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--disable-default-apps',
      // A covered or unfocused window must keep running at full speed, or the measurements are of the throttling.
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      '--autoplay-policy=no-user-gesture-required',
      '--mute-audio',
      `--window-size=${VIEWPORT.width},${VIEWPORT.height}`,
      ...(options.headless ? ['--headless'] : []),
      ...(options.softwareGl ? ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] : []),
      ...remoteFlags(url),
      url,
  ];
  const child = windowsTemp && !options.headless ? startShown(findChrome(), args) : spawn(findChrome(), args, { stdio: 'ignore' });
  const exited = new Promise<void>((done) => {
    child.once('exit', () => done());
    child.once('error', () => done());
  });
  return {
    process: child,
    close: async () => {
      if (child.exitCode === null) child.kill();
      await exited;
      if (windowsTemp) stopWindowsBrowsers(basename(profile));
      // Chrome's helpers can hold the profile a moment longer.
      try {
        rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      } catch {
        /* left for the system to clear */
      }
    },
  };
}
