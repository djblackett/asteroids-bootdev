/**
 * Starts an ordinary Chrome on the console page. Deliberately not an automated one: a browser under remote control reports every
 * WebSocket frame back to its driver, which costs both sides time and would be part of what is measured.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const VIEWPORT = { width: 1600, height: 900 };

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
  const profile = mkdtempSync(join(tmpdir(), 'hh-lab-'));
  const child = spawn(
    findChrome(),
    [
      `--user-data-dir=${profile}`,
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
      url,
    ],
    { stdio: 'ignore' },
  );
  const exited = new Promise<void>((done) => {
    child.once('exit', () => done());
    child.once('error', () => done());
  });
  return {
    process: child,
    close: async () => {
      if (child.exitCode === null) child.kill();
      await exited;
      // Chrome's helpers can hold the profile a moment longer.
      try {
        rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      } catch {
        /* left for the system to clear */
      }
    },
  };
}
