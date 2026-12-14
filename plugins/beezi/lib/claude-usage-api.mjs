import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import { resolveAbortController } from './abort-compat.mjs';
import { claudeCredentialStore, pathFor } from './claude-account.mjs';
import { resolveFetch } from './fetch-compat.mjs';
import { pluginVersion } from './telemetry.mjs';
import { UsageOutcome } from './usage-utilization.mjs';

// Reads Claude's own sign-in token read-only and asks Anthropic for plan usage. The token stays
// in one local of fetchClaudeUsage and goes nowhere but the Authorization header below.
const CLAUDE_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const OAUTH_BETA = 'oauth-2025-04-20';
const KEYCHAIN_SERVICE = 'Claude Code-credentials';
const FALLBACK_ACCOUNT = 'claude-code-user';
const SAFE_ACCOUNT = /^[a-zA-Z0-9._-]+$/;
const SECURITY_PATH = '/usr/bin/security';
const SECURITY_TIMEOUT_MS = 2000;
const DEFAULT_TIMEOUT_MS = 5000;
// Keeps `raw` plus its `limits` copy under the portal's 100 kb body limit.
const MAX_BODY_BYTES = 32768;
const CREDENTIALS_FILE = '.credentials.json';
export const FETCH_OK = 'ok';
// The parse keeps only these keys, so nothing else stored with the token is ever held.
const KEPT_KEYS = ['', 'claudeAiOauth', 'accessToken', 'expiresAt'];
const STATUS_OUTCOMES = { 401: UsageOutcome.STALE_TOKEN, 403: UsageOutcome.MISSING_SCOPE };

export function keychainService(env) {
  const suffix = claudeCredentialStore(env).keychainSuffix;
  return suffix ? `${KEYCHAIN_SERVICE}-${suffix}` : KEYCHAIN_SERVICE;
}

function keepTokenFields(key, value) {
  return KEPT_KEYS.includes(key) ? value : undefined;
}

// The account Claude Code stores its keychain item under.
function keychainAccount(env, userInfo) {
  let name = env.USER;
  if (!name) {
    try { name = userInfo().username; } catch { return FALLBACK_ACCOUNT; }
  }
  return SAFE_ACCOUNT.test(name) ? name : FALLBACK_ACCOUNT;
}

function runSecurity(run, args) {
  try {
    return run(SECURITY_PATH, args, {
      encoding: 'utf8',
      timeout: SECURITY_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return null;
  }
}

// Claude's stored credentials JSON as text: the keychain item on macOS, else the file (may throw).
function storedCredentials(deps, env) {
  const platform = deps.platform == null ? process.platform : deps.platform;
  const run = deps.execFileSync == null ? execFileSync : deps.execFileSync;
  const security = deps.runSecurity == null ? (args) => runSecurity(run, args) : deps.runSecurity;
  const userInfo = deps.userInfo == null ? () => os.userInfo() : deps.userInfo;
  if (platform === 'darwin') {
    const text = security(['find-generic-password', '-a', keychainAccount(env, userInfo), '-w', '-s', keychainService(env)]);
    if (text != null) return text;
  }
  const readFile = deps.readFile == null ? (file) => fs.readFileSync(file, 'utf8') : deps.readFile;
  return readFile(pathFor(deps).join(claudeCredentialStore(env, deps).credentialsDir, CREDENTIALS_FILE));
}

// Whole seconds or an HTTP date; anything else is null.
function retryAfterMs(value, nowMs) {
  if (value == null) return null;
  if (/^\d+$/.test(value.trim())) return Number(value) * 1000;
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : at - nowMs;
}

// The JSON object in the text, or null.
function parseObject(text) {
  try {
    const body = JSON.parse(text);
    return body !== null && typeof body === 'object' && !Array.isArray(body) ? body : null;
  } catch {
    return null;
  }
}

async function usageResult(response, nowMs) {
  const status = response.status;
  if (status === 200) {
    const text = await response.text();
    if (Buffer.byteLength(text) > MAX_BODY_BYTES) return { outcome: UsageOutcome.NO_DATA, status };
    const body = parseObject(text);
    return body ? { outcome: FETCH_OK, status, body } : { outcome: UsageOutcome.UNAVAILABLE, status };
  }
  if (status === 429) {
    return { outcome: UsageOutcome.RATE_LIMITED, status, retryAfterMs: retryAfterMs(response.headers.get('retry-after'), nowMs) };
  }
  return { outcome: STATUS_OUTCOMES[status] || UsageOutcome.UNAVAILABLE, status };
}

export async function fetchClaudeUsage(deps = {}) {
  const env = deps.env == null ? process.env : deps.env;
  const nowMs = (deps.now == null ? new Date() : deps.now()).getTime();
  let token = typeof deps.token === 'string' ? deps.token : null;
  let expiresAt = null;
  if (token == null) {
    try {
      const oauth = JSON.parse(storedCredentials(deps, env), keepTokenFields).claudeAiOauth;
      if (typeof oauth.accessToken === 'string') token = oauth.accessToken;
      if (typeof oauth.expiresAt === 'number') expiresAt = oauth.expiresAt;
    } catch { token = null; }
  }
  if (!token) return { outcome: UsageOutcome.NO_CLAUDE_TOKEN };
  if (expiresAt != null && expiresAt <= nowMs) return { outcome: UsageOutcome.STALE_TOKEN };

  const fetchImpl = deps.fetchImpl == null ? resolveFetch() : deps.fetchImpl;
  const AbortController = resolveAbortController();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deps.timeoutMs == null ? DEFAULT_TIMEOUT_MS : deps.timeoutMs);
  try {
    const response = await fetchImpl(CLAUDE_USAGE_URL, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        'anthropic-beta': OAUTH_BETA,
        'User-Agent': `beezi-claude-plugin/${deps.version == null ? pluginVersion() : deps.version}`,
      },
      redirect: 'manual',
      signal: controller.signal,
    });
    return await usageResult(response, nowMs);
  } catch {
    // Dropped on purpose: an error can carry the request headers.
    return { outcome: UsageOutcome.UNAVAILABLE };
  } finally {
    clearTimeout(timer);
  }
}
