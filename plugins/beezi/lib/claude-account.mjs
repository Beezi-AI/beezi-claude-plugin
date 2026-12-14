import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Claude Code's main config `~/.claude.json` (NOT the secret `.credentials.json`).
// It is a plain file on every platform — including macOS, where the OAuth tokens live
// in the Keychain — and its `oauthAccount` object carries the subscription metadata with
// NO access/refresh token. Reading it is how we get plan info without touching a secret.
function configCandidates(env, homedir) {
  const out = [];
  if (env.CLAUDE_CONFIG_DIR) out.push(path.join(env.CLAUDE_CONFIG_DIR, '.claude.json'));
  out.push(path.join(homedir, '.claude.json'));
  return out;
}

// The session's own `.claude.json`, with no fallback from a set CLAUDE_CONFIG_DIR to the home file.
function ownConfigFile(env, homedir) {
  return path.join(env.CLAUDE_CONFIG_DIR || homedir, '.claude.json');
}

const DEFAULT_FOLDER_KEY = 'default';

function shortHash(text) {
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 8);
}

// The path rules of the platform a caller names (deps.platform), not only the host's: on a real
// machine the two agree, and a stated platform keeps its own separators on any host.
export function pathFor(deps = {}) {
  const platform = deps.platform == null ? process.platform : deps.platform;
  return platform === 'win32' ? path.win32 : path.posix;
}

// Where Claude Code keeps its sign-in, named as Claude Code 2.1.330 names it: a defined
// CLAUDE_SECURESTORAGE_CONFIG_DIR (even empty) wins over the raw, unresolved CLAUDE_CONFIG_DIR text.
export function claudeCredentialStore(env, deps = {}) {
  const homedir = deps.homedir == null ? os.homedir() : deps.homedir;
  const folder = env.CLAUDE_SECURESTORAGE_CONFIG_DIR == null ? env.CLAUDE_CONFIG_DIR : env.CLAUDE_SECURESTORAGE_CONFIG_DIR;
  return {
    keychainSuffix: folder ? shortHash(folder.normalize('NFC')) : null,
    credentialsDir: (folder || pathFor(deps).join(homedir, '.claude')).normalize('NFC'),
  };
}

// Names the credential a session uses in file names: on macOS its keychain item's suffix, elsewhere
// 'default' for ~/.claude however it is spelled, else the first 8 hex of the SHA-256 of the
// credentials folder's resolved path.
export function configFolderKey(env, deps = {}) {
  const homedir = deps.homedir == null ? os.homedir() : deps.homedir;
  const platform = deps.platform == null ? process.platform : deps.platform;
  const store = claudeCredentialStore(env, { homedir, platform });
  if (platform === 'darwin') return store.keychainSuffix || DEFAULT_FOLDER_KEY;
  const p = pathFor({ platform });
  const folder = p.resolve(store.credentialsDir);
  return folder === p.resolve(homedir, '.claude') ? DEFAULT_FOLDER_KEY : shortHash(folder);
}

// Coarse product tier from the org/seat shape (team/enterprise/max/pro/free), or null.
// The rateLimitTier still carries the Max multiplier and is normalized downstream.
//
// organizationType names the product for EVERY account, not just real organizations: a personal
// Max subscription is written as `claude_max` with `seatTier: null` and the multiplier parked in
// `organizationRateLimitTier`. Observed on a live personal Max 20x machine:
//   { organizationType: 'claude_max', seatTier: null, userRateLimitTier: null,
//     organizationRateLimitTier: 'default_claude_max_20x', billingType: 'stripe_subscription' }
// Matching only enterprise/team here returned null for that shape, which made the merge in
// claude-auth-status.mjs treat the profile as unable to state its type and discard the tier it
// was holding — every personal Max user reported as plain `max`. seatTier stays as the fallback
// for seat-based orgs, where the org names the company and the seat names the product.
function deriveSubscriptionType(account) {
  const org = String(account.organizationType == null ? '' : account.organizationType).toLowerCase();
  if (org.includes('enterprise')) return 'enterprise';
  if (org.includes('team')) return 'team';
  const seat = String(account.seatTier == null ? '' : account.seatTier).toLowerCase();
  if (seat.includes('max')) return 'max';
  if (seat.includes('pro')) return 'pro';
  if (seat.includes('free')) return 'free';
  if (org.includes('max')) return 'max';
  if (org.includes('pro')) return 'pro';
  if (org.includes('free')) return 'free';
  return null;
}

// Presence-only auth signals from Claude Code's own config, for machines where the billing method
// never reaches process.env. Mirrors what the CLI itself reads:
//   - `primaryApiKey` in ~/.claude.json is where an API key set through Claude Code's `/login` is
//     stored (its own resolver labels that source "/login managed key"). On macOS the key may go
//     to the Keychain instead, leaving this absent — that machine stays unresolved rather than
//     being guessed.
//   - `apiKeyHelper` in settings.json is a command that prints a key; its configuration alone is
//     enough to know a key is in play, and we never run it.
//
// NEITHER VALUE IS READ OR RETURNED — only whether the field is set. `primaryApiKey` is a live
// credential; this function must never widen to expose it.
export function readClaudeAuthSignals(deps = {}) {
  const readFile = deps.readFile == null ? ((p) => fs.readFileSync(p, 'utf-8')) : deps.readFile;
  const exists = deps.exists == null ? ((p) => fs.existsSync(p)) : deps.exists;
  const env = deps.env == null ? process.env : deps.env;
  const homedir = deps.homedir == null ? os.homedir() : deps.homedir;

  const readJsonAt = (p) => {
    if (!exists(p)) return null;
    try { return JSON.parse(readFile(p)); } catch { return null; }
  };

  let hasManagedApiKey = false;
  for (const p of configCandidates(env, homedir)) {
    const cfg = readJsonAt(p);
    if (!cfg) continue;
    hasManagedApiKey = typeof cfg.primaryApiKey === 'string' && cfg.primaryApiKey.length > 0;
    break;
  }

  // User-level settings only. A project-scoped apiKeyHelper would also count, but the hook has no
  // reliable project root at this point and a false positive here would mislabel every session.
  const claudeHome = env.CLAUDE_CONFIG_DIR || path.join(homedir, '.claude');
  const hasApiKeyHelper = ['settings.json', 'settings.local.json'].some((name) => {
    const cfg = readJsonAt(path.join(claudeHome, name));
    return cfg != null && typeof cfg.apiKeyHelper === 'string' && cfg.apiKeyHelper.length > 0;
  });

  return { hasManagedApiKey, hasApiKeyHelper };
}

// File-derived account identity for change detection, best source first: oauthAccount's
// accountUuid (pseudonymous, but can survive an account switch stale — see the CLI email anchor
// in claude-auth-status.mjs, which outranks this), then the top-level userID (an opaque hash
// Claude Code writes on every surface, including logins that never populate oauthAccount).
// Returns { value, source } or null. Non-secret either way.
export function readClaudeAccountAnchor(deps = {}) {
  const readFile = deps.readFile == null ? ((p) => fs.readFileSync(p, 'utf-8')) : deps.readFile;
  const exists = deps.exists == null ? ((p) => fs.existsSync(p)) : deps.exists;
  const env = deps.env == null ? process.env : deps.env;
  const homedir = deps.homedir == null ? os.homedir() : deps.homedir;

  for (const p of configCandidates(env, homedir)) {
    if (!exists(p)) continue;
    let cfg;
    try {
      cfg = JSON.parse(readFile(p));
    } catch {
      continue;
    }
    if (cfg == null || typeof cfg !== 'object') continue;
    const account = cfg.oauthAccount;
    if (account != null && typeof account === 'object' && typeof account.accountUuid === 'string' && account.accountUuid) {
      return { value: account.accountUuid, source: 'account_uuid' };
    }
    if (typeof cfg.userID === 'string' && cfg.userID) {
      return { value: cfg.userID, source: 'user_id' };
    }
  }
  return null;
}

// Read ONLY the non-secret oauthAccount subscription fields. Never opens `.credentials.json`,
// never returns or exposes access/refresh tokens. Returns null when no account info exists.
// deps.ownFolderOnly reads only the session's own config folder's `.claude.json`, skipping the other candidates.
export function readClaudeAccount(deps = {}) {
  const readFile = deps.readFile == null ? ((p) => fs.readFileSync(p, 'utf-8')) : deps.readFile;
  const exists = deps.exists == null ? ((p) => fs.existsSync(p)) : deps.exists;
  const env = deps.env == null ? process.env : deps.env;
  const homedir = deps.homedir == null ? os.homedir() : deps.homedir;

  const candidates = deps.ownFolderOnly ? [ownConfigFile(env, homedir)] : configCandidates(env, homedir);
  for (const p of candidates) {
    if (!exists(p)) continue;
    let account;
    try {
      account = JSON.parse(readFile(p)).oauthAccount;
    } catch {
      continue;
    }
    if (!account || typeof account !== 'object') continue;
    return {
      // Pseudonymous account id — which Claude account this machine is logged into. Non-secret.
      accountUuid: typeof account.accountUuid === 'string' ? account.accountUuid : null,
      // Some login surfaces write oauthAccount with ONLY emailAddress — then this is the
      // machine's one vendor identity, and the session identity stamp rides on it.
      email: typeof account.emailAddress === 'string' && account.emailAddress ? account.emailAddress : null,
      subscriptionType: deriveSubscriptionType(account),
      rateLimitTier: account.userRateLimitTier != null
        ? account.userRateLimitTier
        : (account.organizationRateLimitTier == null ? null : account.organizationRateLimitTier),
      // ~/.claude.json carries no token expiry; staleness relies on capturedAt age instead.
      expiresAt: null,
      billingType: account.billingType == null ? null : account.billingType,
      seatTier: account.seatTier == null ? null : account.seatTier,
      organizationType: account.organizationType == null ? null : account.organizationType,
      // WHICH subscription of this login is in force. One Claude login can belong to several orgs
      // (a personal plan and a company one) under the SAME accountUuid and email — the org is the
      // only field that moves when the user switches between them. Non-secret.
      organizationUuid: trimmedString(account.organizationUuid),
      organizationName: trimmedString(account.organizationName),
    };
  }
  return null;
}

function trimmedString(value) {
  if (typeof value !== 'string') return null;
  const s = value.trim();
  return s ? s : null;
}

const DESKTOP_ENTRYPOINT = 'claude-desktop';

// The Claude account the desktop app started this session under, from the variables it hands every
// child process. -> { accountUuid, email, organizationUuid }, or null outside the desktop app.
export function desktopAccount(env) {
  if (env == null || env.CLAUDE_CODE_ENTRYPOINT !== DESKTOP_ENTRYPOINT) return null;
  const accountUuid = trimmedString(env.CLAUDE_CODE_ACCOUNT_UUID);
  if (accountUuid == null) return null;
  return {
    accountUuid,
    email: trimmedString(env.CLAUDE_CODE_USER_EMAIL),
    organizationUuid: trimmedString(env.CLAUDE_CODE_ORGANIZATION_UUID),
  };
}

const sameText = (a, b) => String(a).trim().toLowerCase() === String(b).trim().toLowerCase();

// Whether `account` ({ accountUuid, organizationUuid }) is another sign-in than the desktop app's:
// another account, or another organization of the same one. An unstated organization never differs.
export function isOtherAccount(desktop, account) {
  if (account == null || !account.accountUuid || !sameText(account.accountUuid, desktop.accountUuid)) return true;
  if (!account.organizationUuid || !desktop.organizationUuid) return false;
  return !sameText(account.organizationUuid, desktop.organizationUuid);
}
