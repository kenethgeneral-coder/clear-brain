// Start, stop, and inspect the dashboard process. Used by brain-cli.mjs.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { ROOT, absolute } from '../core.mjs';

export const HOST = '127.0.0.1';
export const KEY_HEADER = 'x-clear-brain-key';

// Holds the port and key of the running server. The dot keeps it out of scans and backups.
export const RUNTIME_FILE = absolute('system/.dashboard.json');

const SERVER_FILE = fileURLToPath(new URL('./server.mjs', import.meta.url));

function readRuntime() {
  try {
    return JSON.parse(fs.readFileSync(RUNTIME_FILE, 'utf8'));
  } catch {
    return null;
  }
}

function call({ port, key }, method, path) {
  return new Promise((resolve, reject) => {
    const request = http.request(
      { host: HOST, port, method, path, agent: false, timeout: 3000, headers: { [KEY_HEADER]: key } },
      (response) => {
        response.resume();
        response.on('end', () => resolve(response.statusCode));
      },
    );
    request.on('timeout', () => request.destroy(new Error('timeout')));
    request.on('error', reject);
    request.end();
  });
}

/** Returns { url, startedAt } only when our own server answers with our key. */
export async function dashboardStatus() {
  const runtime = readRuntime();
  if (!runtime) return null;
  const status = await call(runtime, 'GET', '/api/ping').catch(() => 0);
  return status === 200 ? { url: `http://${HOST}:${runtime.port}/`, startedAt: runtime.startedAt } : null;
}

export async function startDashboard() {
  const running = await dashboardStatus();
  if (running) return { ...running, alreadyRunning: true };
  fs.rmSync(RUNTIME_FILE, { force: true }); // Left behind by a crash or reboot.
  spawn(process.execPath, [SERVER_FILE], { cwd: ROOT, detached: true, stdio: 'ignore', windowsHide: true }).unref();
  for (let attempt = 0; attempt < 100; attempt += 1) {
    await sleep(100);
    const started = await dashboardStatus();
    if (started) return { ...started, alreadyRunning: false };
  }
  throw new Error('대시보드를 켜지 못했습니다. 원인 확인: node system/tools/dashboard/server.mjs');
}

export async function stopDashboard() {
  const runtime = readRuntime();
  if (!runtime || !(await dashboardStatus())) return false;
  await call(runtime, 'POST', '/api/shutdown');
  for (let attempt = 0; attempt < 50 && fs.existsSync(RUNTIME_FILE); attempt += 1) await sleep(100);
  return true;
}

export function openInBrowser(url) {
  const [command, args] = {
    win32: ['rundll32', ['url.dll,FileProtocolHandler', url]],
    darwin: ['open', [url]],
  }[process.platform] ?? ['xdg-open', [url]];
  const child = spawn(command, args, { detached: true, stdio: 'ignore' });
  child.on('error', () => console.log(`브라우저를 열지 못했습니다. 주소를 직접 여세요: ${url}`));
  child.unref();
}
