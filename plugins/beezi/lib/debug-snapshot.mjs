import fs from 'fs';
import path from 'path';
import { BEEZI_ENV, accountsIndexFile, accountsRoot, beeziHome, pluginRoot, queueDir, stateDir } from './paths.mjs';
import { apiBase, updateManifestUrl } from './config.mjs';
import { readJson } from './fs-store.mjs';
import { readAuthState, readInflight } from './auth-markers.mjs';
import { readTrackingState } from './tracking.mjs';
import { readUploadStatus, postableQueueFiles } from './upload-worker.mjs';
import { readLocalPlugin, readUpdateCheck } from './update-check.mjs';
import { debugLogSize } from './debug-log.mjs';
import { readSettingsEnv } from './claude-settings-env.mjs';
import { keyFingerprint } from './oauth-identity.mjs';
import { osEnvOauthToken as _osEnvOauthToken } from './os-env-token.mjs';
import { processEnvOauthToken as _processEnvOauthToken } from './process-env-token.mjs';

// Plain files only: never the credential store or the keychain. The index is read directly because
// listAccounts() migrates a single-account install, which reads the credential store.
const INDEX_VERSION = 1;
const ACCOUNT_KEY = /^[0-9a-f]{8}$/;
const ASK_SUFFIX = '__ask.json';
const USAGE_READING = /^usage-reading-.+\.json$/;
const PROBE_READING = /^usage-probe-reading-.+\.json$/;
const USAGE_FETCH = /^usage-fetch-.+\.json$/;

const orNull = (value) => (value == null ? null : value);

function listDir(dir) {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

function indexRows() {
  const index = readJson(accountsIndexFile(), null);
  if (index == null || index.version !== INDEX_VERSION || !Array.isArray(index.accounts)) return [];
  return index.accounts.filter((row) => row != null && ACCOUNT_KEY.test(row.key));
}

function accountFacts(row) {
  const auth = readAuthState(row.key);
  const tracking = readTrackingState(row.key) || {};
  return {
    key: row.key,
    email: orNull(row.email),
    status: orNull(row.status),
    auth: { state: orNull(auth.lastState), reason: orNull(auth.lastReason), refreshing: readInflight(row.key) != null },
    tracking: { mode: orNull(tracking.trackingMode), tier: orNull(tracking.tenantTier) },
  };
}

function heldCount() {
  return listDir(accountsRoot())
    .filter((key) => ACCOUNT_KEY.test(key))
    .reduce((n, key) => n + listDir(queueDir(key)).filter((name) => name.endsWith(ASK_SUFFIX)).length, 0);
}

function uploadFacts() {
  const status = readUploadStatus();
  return {
    state: orNull(status.state),
    outcome: orNull(status.outcome),
    lastRunAt: orNull(status.lastRunAt),
    retryAfterAt: orNull(status.retryAfterAt),
    waiting: postableQueueFiles().length,
    held: heldCount(),
  };
}

function updateFacts() {
  const record = readUpdateCheck() || {};
  return {
    checkedAt: orNull(record.checkedAt),
    attemptedAt: orNull(record.attemptedAt),
    latest: orNull(record.latestVersion),
    manifestUrl: orNull(updateManifestUrl()),
  };
}

// The newest plan-usage reading of any Claude config folder; usage-utilization.mjs needs fetchedAtMs.
function planFacts() {
  const readings = listDir(beeziHome())
    .filter((name) => USAGE_READING.test(name))
    .map((name) => readJson(path.join(beeziHome(), name), null))
    .filter((reading) => reading != null && typeof reading.fetchedAtMs === 'number')
    .sort((a, b) => b.fetchedAtMs - a.fetchedAtMs);
  if (readings.length === 0) return null;
  const { fiveHourPct, sevenDayPct, fetchedAtMs } = readings[0];
  return { fiveHourPct: orNull(fiveHourPct), sevenDayPct: orNull(sevenDayPct), at: fetchedAtMs };
}

// Where the setup token was found, in oauthTokenEnvWithOsProbe's order; only its fingerprint is kept.
function tokenFacts(deps) {
  const env = deps.env == null ? process.env : deps.env;
  const fromProcess = deps.processEnvOauthToken == null ? _processEnvOauthToken : deps.processEnvOauthToken;
  const fromOs = deps.osEnvOauthToken == null ? _osEnvOauthToken : deps.osEnvOauthToken;
  const tiers = [
    ['env', () => env.CLAUDE_CODE_OAUTH_TOKEN],
    ['settings', () => readSettingsEnv({ env }).CLAUDE_CODE_OAUTH_TOKEN],
    ['process', () => fromProcess(env)],
    ['os', () => fromOs()],
  ];
  const entrypoint = orNull(env.CLAUDE_CODE_ENTRYPOINT);
  for (const [source, read] of tiers) {
    let fingerprint = null;
    try { fingerprint = keyFingerprint(read()); } catch { fingerprint = null; }
    if (fingerprint != null) return { source, last4: fingerprint.last4, length: fingerprint.length, entrypoint };
  }
  return { source: null, last4: null, length: null, entrypoint };
}

// The usage check state of the config folder that tried last.
function usageFacts() {
  const states = listDir(stateDir())
    .filter((name) => USAGE_FETCH.test(name))
    .map((name) => readJson(path.join(stateDir(), name), null))
    .filter((state) => state != null && typeof state.nextAttemptAt === 'string')
    .sort((a, b) => Date.parse(b.nextAttemptAt) - Date.parse(a.nextAttemptAt));
  if (states.length === 0) return null;
  const state = states[0];
  return { outcome: orNull(state.lastOutcome), nextAttemptAt: state.nextAttemptAt, failures: Number.isInteger(state.consecutiveFailures) ? state.consecutiveFailures : 0 };
}

// The newest setup-token probe reading, saved for this screen only.
function probeFacts() {
  const readings = listDir(beeziHome())
    .filter((name) => PROBE_READING.test(name))
    .map((name) => readJson(path.join(beeziHome(), name), null))
    .filter((reading) => reading != null && typeof reading.fetchedAtMs === 'number')
    .sort((a, b) => b.fetchedAtMs - a.fetchedAtMs);
  if (readings.length === 0) return null;
  const { fiveHourPct, sevenDayPct, fetchedAtMs, identity } = readings[0];
  return { fiveHourPct: orNull(fiveHourPct), sevenDayPct: orNull(sevenDayPct), at: fetchedAtMs, keyLast4: identity == null ? null : orNull(identity.oauthKeyLast4) };
}

export async function debugSnapshot(deps = {}) {
  const local = readLocalPlugin(deps);
  return {
    version: local == null ? null : local.version,
    build: BEEZI_ENV,
    apiBase: apiBase(),
    home: beeziHome(),
    pluginRoot: pluginRoot(deps),
    accounts: indexRows().map(accountFacts),
    upload: uploadFacts(),
    update: updateFacts(),
    plan: planFacts(),
    token: tokenFacts(deps),
    usage: usageFacts(),
    probe: probeFacts(),
    log: { bytes: debugLogSize() },
  };
}
