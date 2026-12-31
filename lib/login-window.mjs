import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { t } from './i18n.mjs';

// Only a local slot number is used on disk. Names, e-mail addresses, browser
// session data and backend credentials never enter a command line.
export function profileSlot(value) {
  const slot = String(value ?? '').trim() || '1';
  if (!/^[1-9]\d?$/.test(slot)) throw new Error(t(
    'Choose a browser profile number from 1 to 99.',
    '独立窗口编号应为 1 到 99 的整数。'
  ));
  return slot;
}

export function browserCandidates(platform = process.platform, env = process.env) {
  if (platform === 'win32') {
    const roots = [env.ProgramFiles || 'C:\\Program Files', env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', env.LOCALAPPDATA];
    return roots.filter(dir => dir && path.win32.isAbsolute(dir)).flatMap(dir => [
      path.win32.join(dir, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.win32.join(dir, 'Microsoft', 'Edge', 'Application', 'msedge.exe')
    ]);
  }
  if (platform === 'darwin') return [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Chromium.app/Contents/MacOS/Chromium'
  ];
  if (platform === 'linux') return ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/microsoft-edge'];
  return [];
}

export function windowPlan(slot, index, { home = os.homedir(), candidates = browserCandidates(), exists = fs.existsSync } = {}) {
  if (!Number.isInteger(index) || index < 0 || index > 9) throw new Error('Invalid Google account index');
  const browser = candidates.find(file => exists(file));
  if (!browser) throw new Error(t(
    'Chrome or Edge was not found. Use manual setup. Your default browser was not opened.',
    '未找到 Chrome 或 Edge，请选择手动配置。不会打开日常浏览器。'
  ));
  const dir = path.join(home, '.local', 'share', 'magpie-login-profiles', 'gemini-web', profileSlot(slot));
  const url = index ? 'https://gemini.google.com/u/' + index + '/app' : 'https://gemini.google.com/app';
  return { browser, dir, args: ['--user-data-dir=' + dir, '--no-first-run', '--no-default-browser-check', '--new-window', url] };
}

export async function openLoginWindow(slot, index, deps = {}) {
  const { browser, dir, args } = windowPlan(slot, index, deps);
  const root = path.resolve(deps.home || os.homedir());
  // Never follow a redirected profile directory into the daily browser.
  let current = root;
  for (const segment of path.relative(root, dir).split(path.sep)) {
    current = path.join(current, segment);
    try { fs.mkdirSync(current, { mode: 0o700 }); }
    catch (err) { if (err.code !== 'EEXIST') throw err; }
    const stat = fs.lstatSync(current);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Unsafe browser profile directory');
  }
  await new Promise((resolve, reject) => {
    const child = (deps.spawn || spawn)(browser, args, {
      shell: false, detached: true, stdio: 'ignore', windowsHide: false
    });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}
