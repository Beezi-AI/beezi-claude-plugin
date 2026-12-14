import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { desktopAccount, isOtherAccount, readClaudeAccount } from './claude-account.mjs';
import { readJson, writeJsonSecure } from './fs-store.mjs';
import { keyFingerprint } from './oauth-identity.mjs';
import { desktopSessionFile } from './paths.mjs';

// The OAuth token the running claude process was launched with, read from its own environment:
// the one place a token exported in a shell profile, or the desktop app's sign-in, is visible to a
// hook (Claude Code strips it from every child). macOS and Linux; on Windows only the desktop
// app's process is read, through PowerShell. The value never leaves this process.
const PREFIX = 'CLAUDE_CODE_OAUTH_TOKEN=';
const ACCOUNT_PREFIX = 'CLAUDE_CODE_ACCOUNT_UUID=';
const EMAIL_PREFIX = 'CLAUDE_CODE_USER_EMAIL=';
const ORG_PREFIX = 'CLAUDE_CODE_ORGANIZATION_UUID=';
const PLAN_TYPE_PREFIX = 'CLAUDE_CODE_SUBSCRIPTION_TYPE=';
const PLAN_TIER_PREFIX = 'CLAUDE_CODE_RATE_LIMIT_TIER=';
const SIGN_IN_PREFIXES = [PREFIX, ACCOUNT_PREFIX];
const SESSION_PREFIXES = [ACCOUNT_PREFIX, EMAIL_PREFIX, ORG_PREFIX, PLAN_TYPE_PREFIX, PLAN_TIER_PREFIX];
const PROCESS_PLATFORMS = ['darwin', 'linux'];
const PS_TIMEOUT_MS = 2000;
const POWERSHELL_TIMEOUT_MS = 5000;
const SESSION_CACHE_MS = 12 * 60 * 60 * 1000;
const TIMED_OUT_RETRY_MS = 15 * 60 * 1000;
const TOKEN_SHAPE = /^sk-ant-oat\d+-[A-Za-z0-9_-]+$/;
// The desktop app and the SDKs set the variable to their own sign-in token; only the CLI and
// VS Code launch env carries a user's setup token.
const SETUP_TOKEN_ENTRYPOINTS = ['', 'cli', 'claude-vscode'];
const DESKTOP_ENTRYPOINT = 'claude-desktop';

function runPs(file, args) {
  return execFileSync(file, args, { encoding: 'utf8', timeout: PS_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'] });
}

function lastValue(entries, prefix) {
  const hit = entries.filter((entry) => entry.startsWith(prefix)).pop();
  return hit == null ? null : hit.slice(prefix.length);
}

// ps -E prints the arguments, then the environment; only the text after the arguments is read.
function darwinEnvEntries(run, pid) {
  const full = String(run('/bin/ps', ['-Eww', '-o', 'command=', '-p', pid]));
  if (full.indexOf(PREFIX) === -1) return [];
  const argv = String(run('/bin/ps', ['-ww', '-o', 'command=', '-p', pid])).replace(/\s+$/, '');
  return full.startsWith(argv) ? full.slice(argv.length).split(/\s+/) : [];
}

function accept(value) {
  if (value == null) return null;
  const token = value.trim();
  return TOKEN_SHAPE.test(token) && keyFingerprint(token) != null ? token : null;
}

// -> the process's env entries, or null on a platform with no process tier. Throws on a failed read.
function envEntries(pid, deps) {
  const platform = deps.platform == null ? process.platform : deps.platform;
  if (platform === 'darwin') {
    const run = deps.run == null ? runPs : deps.run;
    return darwinEnvEntries(run, pid);
  }
  if (platform === 'linux') {
    const readFile = deps.readFile == null ? (file) => fs.readFileSync(file, 'utf8') : deps.readFile;
    return String(readFile(`/proc/${pid}/environ`)).split('\0');
  }
  return null;
}

function read(pid, deps) {
  try {
    const entries = envEntries(pid, deps);
    return entries == null ? null : accept(lastValue(entries, PREFIX));
  } catch {
    return null;
  }
}

// One read per claude pid per process, the cached answer including null: a long-lived worker keeps
// the answer it started with after claude exits, and the audit loop runs ps once, not per transcript.
// Only the no-deps path is cached: an injected deps object describes a different machine under test.
const cache = new Map();

// -> the token, or null. Never throws.
export function processEnvOauthToken(env, deps = {}) {
  const pid = env == null ? null : env.CLAUDE_PID;
  if (typeof pid !== 'string' || !/^\d+$/.test(pid)) return null;
  const entrypoint = env.CLAUDE_CODE_ENTRYPOINT == null ? '' : env.CLAUDE_CODE_ENTRYPOINT;
  if (SETUP_TOKEN_ENTRYPOINTS.indexOf(entrypoint) === -1) return null;
  const d = deps == null ? {} : deps;
  if (d.platform != null || d.run != null || d.readFile != null) return read(pid, d);
  if (!cache.has(pid)) cache.set(pid, read(pid, d));
  return cache.get(pid);
}

function runPowerShell(file, args) {
  return execFileSync(file, args, {
    encoding: 'utf8',
    timeout: POWERSHELL_TIMEOUT_MS,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}

// Writes the named variables of a 64-bit process's environment block, one NAME=value per line, as
// UTF-8 straight to stdout: PowerShell's own output is what its transcript and module logging record.
// PEB + 0x20 -> process parameters, + 0x80 -> the block, + 0x3F0 -> its size. `pid` is digits only.
const windowsScript = (pid, prefixes) => `$ErrorActionPreference='Stop'
Add-Type @"
using System; using System.Runtime.InteropServices; using System.Text;
public static class BeeziProcEnv {
  [StructLayout(LayoutKind.Sequential)]
  struct Pbi { public IntPtr ExitStatus; public IntPtr PebBaseAddress; public IntPtr AffinityMask; public IntPtr BasePriority; public IntPtr UniqueProcessId; public IntPtr InheritedFromUniqueProcessId; }
  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr process, int infoClass, ref Pbi info, int length, out int returned);
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(int access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool ReadProcessMemory(IntPtr process, IntPtr address, byte[] buffer, IntPtr size, out IntPtr read);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  static byte[] Read(IntPtr process, long address, int size) {
    byte[] buffer = new byte[size];
    IntPtr read;
    if (!ReadProcessMemory(process, (IntPtr)address, buffer, (IntPtr)size, out read) || read.ToInt64() != size) throw new Exception("read failed");
    return buffer;
  }
  public static string[] Entries(int pid) {
    if (IntPtr.Size != 8) throw new Exception("not 64-bit");
    IntPtr process = OpenProcess(0x0410, false, pid);
    if (process == IntPtr.Zero) throw new Exception("open failed");
    try {
      Pbi info = new Pbi();
      int returned;
      if (NtQueryInformationProcess(process, 0, ref info, Marshal.SizeOf(typeof(Pbi)), out returned) != 0) throw new Exception("query failed");
      long parameters = BitConverter.ToInt64(Read(process, info.PebBaseAddress.ToInt64() + 0x20, 8), 0);
      long environment = BitConverter.ToInt64(Read(process, parameters + 0x80, 8), 0);
      long size = BitConverter.ToInt64(Read(process, parameters + 0x3F0, 8), 0);
      if (size <= 0 || size > 8388608) throw new Exception("unexpected size");
      return Encoding.Unicode.GetString(Read(process, environment, (int)size)).Split(new char[] { (char)0 }, StringSplitOptions.RemoveEmptyEntries);
    } finally { CloseHandle(process); }
  }
}
"@
$names=${prefixes.map((prefix) => `'${prefix.slice(0, -1)}'`).join(',')}
$out=[Console]::OpenStandardOutput()
foreach($e in [BeeziProcEnv]::Entries(${pid})){$i=$e.IndexOf('=');if($i -gt 0 -and $names -contains $e.Substring(0,$i)){$b=[Text.Encoding]::UTF8.GetBytes($e+[char]10);$out.Write($b,0,$b.Length)}}`;

// The desktop app's claude pid, or null.
function desktopPid(env) {
  const pid = env == null ? null : env.CLAUDE_PID;
  if (typeof pid !== 'string' || !/^\d+$/.test(pid)) return null;
  return env.CLAUDE_CODE_ENTRYPOINT === DESKTOP_ENTRYPOINT ? pid : null;
}

// The desktop app's claude process env entries on macOS and Linux, read uncached. -> entries, or null. Never throws.
function desktopEntries(env, deps) {
  const pid = desktopPid(env);
  if (pid == null) return null;
  try {
    return envEntries(pid, deps);
  } catch {
    return null;
  }
}

// Windows: only the entries with one of `prefixes` cross the pipe, so the token does only when asked for. Throws on a failed read.
// Pinned to SystemRoot, never a bare name: a bare powershell.exe resolves against the current directory first.
function windowsEntries(pid, prefixes, env, deps) {
  if (!env.SystemRoot) throw new Error('no SystemRoot');
  const powershell = path.win32.join(env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const run = deps.run == null ? runPowerShell : deps.run;
  return String(run(powershell, ['-NoProfile', '-NonInteractive', '-Command', windowsScript(pid, prefixes)]))
    .split(/\r?\n/).filter((entry) => prefixes.some((prefix) => entry.startsWith(prefix)));
}

const isSessionEntry = (entry) => typeof entry === 'string' && SESSION_PREFIXES.some((prefix) => entry.startsWith(prefix));

// Windows pays a PowerShell start per read, so each claude pid keeps what its read gave for 12
// hours: the session entries (never the token) under the hook's account and organization, or a failed read.
function heldReads(at) {
  const stored = readJson(desktopSessionFile());
  const held = {};
  if (stored != null && typeof stored === 'object') {
    for (const pid of Object.keys(stored)) {
      const record = stored[pid];
      if (record != null && at >= record.at && at - record.at < SESSION_CACHE_MS) held[pid] = record;
    }
  }
  return held;
}

// A refused read is not repeated while its record is held, a timed-out one is after 15 minutes.
const failedRead = (record, at) => record != null && record.entries === null
  && (record.timedOut !== true || at - record.at < TIMED_OUT_RETRY_MS);

const timeOf = (deps) => (deps.now == null ? new Date() : deps.now()).getTime();

// -> the claude process's session entries, or null when its read failed. Never throws. A lost write only costs one more read.
function windowsSessionEntries(pid, hook, env, deps) {
  const at = timeOf(deps);
  const held = heldReads(at);
  const record = held[pid];
  if (failedRead(record, at)) return null;
  const account = hook.accountUuid.toLowerCase();
  const org = hook.organizationUuid;
  if (record != null && record.account === account && record.org === org
    && Array.isArray(record.entries) && record.entries.every(isSessionEntry)) return record.entries;
  let entries = null;
  let timedOut = false;
  try {
    entries = windowsEntries(pid, SESSION_PREFIXES, env, deps);
  } catch (error) {
    timedOut = error != null && error.code === 'ETIMEDOUT';
  }
  // Windows shows the process's current env, which proves nothing: one that names no account is a failed read.
  if (entries != null && lastValue(entries, ACCOUNT_PREFIX) == null) entries = null;
  if (entries != null) held[pid] = { account, org, at, entries };
  else held[pid] = timedOut ? { at, entries, timedOut } : { at, entries };
  try { writeJsonSecure(desktopSessionFile(), held); } catch { /* the next hook reads again */ }
  return entries;
}

// The desktop app's sign-in token and the account it names. -> { token, accountUuid } or null. Never throws.
export function desktopSignIn(env, deps = {}) {
  const d = deps == null ? {} : deps;
  let entries;
  if ((d.platform == null ? process.platform : d.platform) === 'win32') {
    const pid = desktopPid(env);
    const at = timeOf(d);
    if (pid == null || failedRead(heldReads(at)[pid], at)) return null;
    try {
      entries = windowsEntries(pid, SIGN_IN_PREFIXES, env, d);
    } catch {
      return null;
    }
  } else {
    entries = desktopEntries(env, d);
  }
  if (entries == null) return null;
  const token = accept(lastValue(entries, PREFIX));
  const accountUuid = lastValue(entries, ACCOUNT_PREFIX);
  return token == null || !accountUuid ? null : { token, accountUuid };
}

// A trimmed value within `max` characters, with no whitespace and no token in it, else null.
function bounded(value, max) {
  if (value == null) return null;
  const s = String(value).trim();
  if (!s || s.length > max || /\s/.test(s) || s.indexOf('sk-ant') !== -1) return null;
  return s;
}

function sessionOf(accountUuid, email, organizationUuid, subscriptionType, rateLimitTier) {
  const uuid = bounded(accountUuid, 64);
  if (uuid == null) return null;
  return {
    accountUuid: uuid,
    email: bounded(email, 320),
    organizationUuid: bounded(organizationUuid, 64),
    subscriptionType: bounded(subscriptionType, 50),
    rateLimitTier: bounded(rateLimitTier, 100),
  };
}

// The account and plan the desktop app started this session under. The hook env names the account;
// the claude process's own env must name the same one and supplies every value. A process that
// cannot be read refuses on macOS and Linux, where the read is the check on the hook env; elsewhere
// the hook env answers, with no plan. Windows reads no process for the folder's own login: every
// caller drops a desktop session that is that login.
// -> { accountUuid, email, organizationUuid, subscriptionType, rateLimitTier } or null. Never throws, never holds the token.
export function desktopSession(env, deps = {}) {
  const hook = desktopAccount(env);
  if (hook == null) return null;
  const d = deps == null ? {} : deps;
  const platform = d.platform == null ? process.platform : d.platform;
  const pid = desktopPid(env);
  let entries = null;
  if (platform !== 'win32') {
    entries = desktopEntries(env, d);
  } else if (pid != null && isOtherAccount(hook, readClaudeAccount({ env, ownFolderOnly: true }))) {
    entries = windowsSessionEntries(pid, hook, env, d);
  }
  if (entries == null) {
    return PROCESS_PLATFORMS.indexOf(platform) === -1
      ? sessionOf(hook.accountUuid, hook.email, hook.organizationUuid, null, null)
      : null;
  }
  const accountUuid = lastValue(entries, ACCOUNT_PREFIX);
  if (accountUuid == null || accountUuid.trim().toLowerCase() !== hook.accountUuid.toLowerCase()) return null;
  return sessionOf(
    accountUuid,
    lastValue(entries, EMAIL_PREFIX),
    lastValue(entries, ORG_PREFIX),
    lastValue(entries, PLAN_TYPE_PREFIX),
    lastValue(entries, PLAN_TIER_PREFIX),
  );
}

// Test seam: the process-lifetime cache above would otherwise leak one test's machine into the next.
export function resetProcessEnvTokenCache() {
  cache.clear();
}
