import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { usageProbeCwd } from './paths.mjs';
import { UsageOutcome } from './usage-utilization.mjs';

// Plan usage for a session on a setup token or a desktop sign-in: one headless Haiku call run with that token, whose
// rate_limit_event carries the token account's live windows. The token reaches the child only
// through its environment, never its arguments.

// --setting-sources '' keeps every user plugin (Beezi's hooks too) out of the child.
const PROBE_ARGS = ['-p', 'hi', '--model', 'haiku', '--tools', '', '--strict-mcp-config', '--setting-sources', '', '--no-session-persistence', '--output-format', 'stream-json', '--verbose'];
const PROBE_TIMEOUT_MS = 30000;
export const PROBE_OK = 'ok';

const MAX_STDOUT_CHARS = 1024 * 1024;
const WINDOWS = ['five_hour', 'seven_day'];
const HOMEBREW_DIRS = ['/opt/homebrew/bin', '/usr/local/bin'];
const DROPPED_ENV = ['CLAUDE_CODE_SESSION_ID', 'CLAUDE_PID'];

const isObject = (value) => value != null && typeof value === 'object';

function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

// GUI-launched editors often lack ~/.local/bin on PATH, hence the fallbacks. A win32 `claude.cmd` needs a shell, so it never counts.
export function resolveClaudeBinary(deps = {}) {
  const env = deps.env == null ? process.env : deps.env;
  const platform = deps.platform == null ? process.platform : deps.platform;
  const homedir = deps.homedir == null ? os.homedir() : deps.homedir;
  const exists = deps.exists == null ? isFile : deps.exists;
  const p = platform === 'win32' ? path.win32 : path.posix;
  const name = platform === 'win32' ? 'claude.exe' : 'claude';
  const dirs = (env.PATH == null ? '' : env.PATH).split(p.delimiter).filter((dir) => p.isAbsolute(dir));
  dirs.push(p.join(homedir, '.local', 'bin'));
  if (platform === 'darwin') dirs.push(...HOMEBREW_DIRS);
  const hit = dirs.map((dir) => p.join(dir, name)).find(exists);
  return hit == null ? null : hit;
}

function parseRateLimitInfo(stdout) {
  let info = null;
  for (const line of stdout.split('\n')) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (isObject(event) && event.type === 'rate_limit_event' && isObject(event.rate_limit_info)) info = event.rate_limit_info;
  }
  return info;
}

// The event's fraction as the usage endpoint's percent; resetsAt stays epoch seconds.
function toWindow(window) {
  if (!isObject(window) || !Number.isFinite(window.utilization) || !Number.isFinite(window.resetsAt)) return null;
  return { utilization: Math.round(window.utilization * 10000) / 100, resets_at: window.resetsAt };
}

// The usage endpoint's body shape, or null. Without unifiedWindows the top-level fields describe one window.
function toUsageBody(info) {
  if (!isObject(info)) return null;
  const windows = isObject(info.unifiedWindows) ? info.unifiedWindows : { [info.rateLimitType]: info };
  const body = {};
  for (const name of WINDOWS) {
    const converted = toWindow(windows[name]);
    if (converted != null) body[name] = converted;
  }
  return Object.keys(body).length === 0 ? null : body;
}

function childEnv(env, token) {
  const out = { ...env, CLAUDE_CODE_OAUTH_TOKEN: token };
  for (const key of DROPPED_ENV) delete out[key];
  return out;
}

// Resolves with { stdout, reason } once the child closes, fails to start, or is killed at the timeout; reason is null on a clean exit.
function runProbe(command, env, spawnImpl, timeoutMs) {
  const cwd = usageProbeCwd();
  fs.mkdirSync(cwd, { recursive: true });
  return new Promise((resolve) => {
    let stdout = '';
    let timer = null;
    const settle = (reason) => { clearTimeout(timer); resolve({ stdout, reason }); };
    const child = spawnImpl(command, PROBE_ARGS, { cwd, env, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    timer = setTimeout(() => { child.kill('SIGTERM'); settle('probe-timeout'); }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk.slice(0, MAX_STDOUT_CHARS - stdout.length); });
    child.on('error', () => settle('probe-spawn-failed'));
    child.on('close', (code) => settle(code == null || code === 0 ? null : `probe-exit-${code}`));
  });
}

// -> { outcome: PROBE_OK, body } | { outcome: 'no-cli' } | { outcome: 'no-event', error? }; error.code names why the probe failed, with no message.
export async function probeClaudeUsage(opts) {
  const env = opts.env == null ? process.env : opts.env;
  const resolveBinary = opts.resolveBinary == null ? () => resolveClaudeBinary({ env }) : opts.resolveBinary;
  const spawnImpl = opts.spawnImpl == null ? spawn : opts.spawnImpl;
  const timeoutMs = opts.timeoutMs == null ? PROBE_TIMEOUT_MS : opts.timeoutMs;
  const command = resolveBinary();
  if (command == null) return { outcome: UsageOutcome.NO_CLI };
  const { stdout, reason } = await runProbe(command, childEnv(env, opts.token), spawnImpl, timeoutMs);
  const body = toUsageBody(parseRateLimitInfo(stdout));
  if (body != null) return { outcome: PROBE_OK, body };
  if (reason == null) return { outcome: UsageOutcome.NO_EVENT };
  return { outcome: UsageOutcome.NO_EVENT, error: Object.assign(new Error(), { code: reason }) };
}
