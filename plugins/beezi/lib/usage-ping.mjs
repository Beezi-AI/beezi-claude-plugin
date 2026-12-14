import path from 'path';
import { fileURLToPath } from 'url';
import { configFolderKey, isOtherAccount, readClaudeAccount as _readClaudeAccount } from './claude-account.mjs';
import { claimUsageSlot, recordUsageOutcome, usageSlotOpen } from './usage-throttle.mjs';
import { normalizeUsageResponse, saveUsageUtilization as _saveUsageUtilization, UsageOutcome } from './usage-utilization.mjs';

// Attempts that end without a reading for a reason the portal should hear about.
const FAILED_OUTCOMES = Object.freeze([
  UsageOutcome.STALE_TOKEN,
  UsageOutcome.MISSING_SCOPE,
  UsageOutcome.RATE_LIMITED,
  UsageOutcome.UNAVAILABLE,
  UsageOutcome.NO_CLAUDE_TOKEN,
  UsageOutcome.NO_DATA,
  UsageOutcome.LOCAL_ERROR,
  UsageOutcome.NO_CLI,
  UsageOutcome.NO_EVENT,
]);

const DESKTOP_ENTRYPOINT = 'claude-desktop';
// On the desktop app these outcomes retry with the token it started Claude Code with.
const DESKTOP_FALLBACK_OUTCOMES = Object.freeze([UsageOutcome.STALE_TOKEN, UsageOutcome.NO_CLAUDE_TOKEN]);
// Surfaces that can run on a setup token; an unset entrypoint is an older CLI.
const PROBE_ENTRYPOINTS = ['', 'cli', 'claude-vscode'];
const PROBE_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'usage-probe.mjs');

// Reads plan usage from Anthropic at most once per slot per Claude config folder, saves it as
// Beezi's last reading (a setup-token reading or another account's desktop reading is not saved)
// and outboxes it for the upload worker. Best-effort by construction: every stop returns a reason
// and never throws, so a hook wrapping this can never delay or break a turn.
// deps.detachedProbe: the probe process for a setup token or another account's desktop sign-in, started after the hook already claimed the slot.
export async function pingUsageSnapshot(deps = {}) {
  const env = deps.env == null ? process.env : deps.env;
  const now = deps.now == null ? () => new Date() : deps.now;
  const detached = deps.detachedProbe === true;
  const configKey = configFolderKey(env);
  if (!detached && !usageSlotOpen(configKey, { now })) return { reported: false, reason: 'throttled' };
  const record = (outcome, retryAfterMs, claimed) => recordUsageOutcome(configKey, outcome, { now, retryAfterMs, claimed });

  // Heavy imports stay off the fast path — reached only when the slot is open or on the detached probe run.
  const sessionsModule = await import('./sessions.mjs');
  const { listAccounts: _listAccounts, AccountStatus } = await import('./accounts.mjs');
  const { allowsLiveFor, readTrackingState } = await import('./tracking.mjs');
  const { readSessionWorkspace, expandTargets, resolveTargets } = await import('./workspace.mjs');
  const listAccounts = deps.listAccounts == null ? _listAccounts : deps.listAccounts;

  // Every gate runs on the account rows, which hold no token, and the hook never reads a
  // Beezi credential at all (a read costs a PowerShell start on Windows): what survives the gates is
  // written to the outbox as a snapshot item, and the upload worker posts it with the token it
  // reads once per run.
  let rows = [];
  try {
    rows = await listAccounts();
  } catch {
    record(UsageOutcome.NOT_LINKED);
    return { reported: false, reason: 'no-token' };
  }
  // Rows become recipients only through accountRecipient: a row's own tenantId is the web-side
  // tenant, and expandTargets would follow it unexpanded.
  const accounts = (rows || [])
    .filter((row) => row != null && row.status === AccountStatus.LINKED)
    .map(sessionsModule.accountRecipient);
  if (accounts.length === 0) {
    record(UsageOutcome.NOT_LINKED);
    return { reported: false, reason: 'no-token' };
  }

  // Stamped from the hook's session; the env id covers a caller that does not pass one.
  const sessionId = deps.sessionId == null ? env.CLAUDE_CODE_SESSION_ID : deps.sessionId;
  let workspaceState = null;
  try { workspaceState = sessionId == null ? null : readSessionWorkspace(sessionId); } catch { workspaceState = null; }
  // One clone per target workspace; an account with none left is skipped.
  let targets = expandTargets(accounts, workspaceState);
  if (targets.length === 0) {
    // Pending only while the session awaits a rule; otherwise a Don't track rule or New folders Don't send.
    const pending = accounts.some((s) => resolveTargets(s, workspaceState).pendingAsk);
    return { reported: false, reason: pending ? 'workspace-pending' : 'no-targets' };
  }

  // Each account answers for itself: a dark tenant is dropped before the fan-out, not at the server.
  targets = targets.filter((s) => allowsLiveFor(s, readTrackingState(s.key)));
  if (targets.length === 0) return { reported: false, reason: 'tracking-disabled' };

  if (!detached && !claimUsageSlot(configKey, { now })) return { reported: false, reason: 'throttled' };
  let fetched;
  try { fetched = await fetchReading(env, now, deps, sessionId); } catch (error) { fetched = { outcome: UsageOutcome.LOCAL_ERROR, error }; }
  record(fetched.outcome, fetched.retryAfterMs, true);
  await logUsage(fetched.outcome, detached, fetched.desktop, deps);
  if (FAILED_OUTCOMES.includes(fetched.outcome)) await reportFailure(fetched, deps);
  if (fetched.outcome !== UsageOutcome.RECORDED) return { reported: false, reason: fetched.outcome };
  const sample = fetched.reading;

  // One snapshot item per account, with that account's surviving target workspaces.
  const clonesByKey = new Map();
  for (const s of targets) {
    if (!clonesByKey.has(s.key)) clonesByKey.set(s.key, []);
    clonesByKey.get(s.key).push(s);
  }
  const { enqueueOutbox, OUTBOX_KINDS } = await import('./outbox.mjs');
  let outboxed = 0;
  for (const [key, clones] of clonesByKey) {
    try {
      enqueueOutbox(key, { kind: OUTBOX_KINDS.SNAPSHOT, tenantId: null, targets: clones.map((s) => s.tenantId), sample });
      outboxed += 1;
    } catch { /* best-effort: the next ping or turn-end writes it again */ }
  }
  if (outboxed === 0) return { reported: false, reason: 'outbox-failed' };

  let spawn = null;
  try {
    const spawnUploadWorker = deps.spawnUploadWorker == null
      ? (await import('./upload-trigger.mjs')).maybeSpawnUploadWorker
      : deps.spawnUploadWorker;
    spawn = spawnUploadWorker();
  } catch { spawn = 'failed'; }
  return { reported: false, reason: 'outboxed', outboxed, spawn };
}

// accountUuid, else email; two reads that name neither count as the same account.
const accountId = (account) => (account == null ? null : account.accountUuid || account.email || null);

const orNull = (value) => (value == null ? null : value);

const sameUuid = (account, uuid) => account != null && typeof account.accountUuid === 'string'
  && account.accountUuid.toLowerCase() === String(uuid).toLowerCase();

// deps[name], else the process-env-token export of that name, imported only when asked for.
async function processEnvSeam(name, deps) {
  return deps[name] == null ? (await import('./process-env-token.mjs'))[name] : deps[name];
}

async function callUsage(fetchClaudeUsage, opts) {
  try { return await fetchClaudeUsage(opts); } catch { return { outcome: UsageOutcome.UNAVAILABLE }; }
}

// A custom OAuth endpoint signs the session in somewhere other than claude.ai: billed elsewhere.
const hasCustomOauthUrl = (env) => typeof env.CLAUDE_CODE_CUSTOM_OAUTH_URL === 'string' && env.CLAUDE_CODE_CUSTOM_OAUTH_URL !== '';

// One debug.log event per attempt, when debug mode is on: the outcome, which process ran it, and the desktop retry's note when one ran.
async function logUsage(outcome, detached, desktop, deps) {
  try {
    const logDebug = deps.logDebug == null ? (await import('./debug-log.mjs')).logDebug : deps.logDebug;
    const event = { kind: 'usage', outcome, via: detached ? 'probe' : 'hook' };
    if (desktop != null) event.desktop = desktop;
    logDebug(event);
  } catch { /* logging only observes */ }
}

// A usage_fetch_failed diagnostic: the outcome as errorCode, never a message. Never throws.
async function reportFailure(fetched, deps) {
  try {
    const { DIAGNOSTIC_CODES, DIAGNOSTIC_SOURCES } = await import('./telemetry-codes.mjs');
    const recordIssue = deps.recordIssue == null ? (await import('./telemetry.mjs')).recordIssue : deps.recordIssue;
    recordIssue({
      code: DIAGNOSTIC_CODES.USAGE_FETCH_FAILED,
      source: DIAGNOSTIC_SOURCES.USAGE_PING,
      httpStatus: fetched.status,
      error: fetched.error == null ? Object.assign(new Error(), { code: fetched.outcome }) : fetched.error,
    });
  } catch { /* best-effort: a lost diagnostic never breaks the turn */ }
}

// billing-capture's sameIdentityValue rule: case- and padding-tolerant, and an organization either
// side leaves unstated is never a different one.
function orgsDiffer(a, b) {
  if (a == null || b == null) return false;
  const x = String(a).trim().toLowerCase();
  const y = String(b).trim().toLowerCase();
  return x !== '' && y !== '' && x !== y;
}

// The own-folder account and plan the reading was taken under; billing.json's plan only when it
// names that same account and organization. -> Reading.identity
function readingIdentity(account, billing, normalizePlan) {
  if (account == null) return null;
  const billingIsAccount = billing != null && billing.accountUuid != null
    && billing.accountUuid === account.accountUuid
    && !orgsDiffer(billing.organizationUuid, account.organizationUuid);
  const plan = billingIsAccount
    ? { subscriptionType: orNull(billing.subscriptionType), rateLimitTier: orNull(billing.rateLimitTier), subscriptionPlan: orNull(billing.plan) }
    : {
      subscriptionType: account.subscriptionType,
      rateLimitTier: account.rateLimitTier,
      subscriptionPlan: normalizePlan(account.subscriptionType, account.rateLimitTier),
    };
  return {
    email: account.email,
    organizationUuid: account.organizationUuid,
    organizationName: account.organizationName,
    ...plan,
  };
}

// The hook's side of a probe reading (setup token or another account's desktop sign-in): start the probe process with only the session id.
async function startProbe(sessionId, deps) {
  const spawnDetached = deps.spawnDetached == null ? (await import('./background-spawn.mjs')).spawnDetached : deps.spawnDetached;
  const started = spawnDetached(PROBE_SCRIPT, {}, sessionId == null ? [] : [sessionId]);
  return { outcome: started ? UsageOutcome.PROBE_STARTED : UsageOutcome.LOCAL_ERROR };
}

// The probe process's side: one `claude -p` run on the token. The reading names the key by its
// fingerprint only, and is outboxed without being saved as this folder's reading.
async function probeReading(token, env, nowMs, deps) {
  const probeModule = await import('./claude-usage-probe.mjs');
  const { keyFingerprint } = await import('./oauth-identity.mjs');
  const probeClaudeUsage = deps.probeClaudeUsage == null ? probeModule.probeClaudeUsage : deps.probeClaudeUsage;
  const result = await probeClaudeUsage({ token, env });
  if (result.outcome !== probeModule.PROBE_OK) return result;
  const fingerprint = keyFingerprint(token);
  const identity = { oauthKeyPrefix: fingerprint.prefix, oauthKeyLast4: fingerprint.last4, oauthKeyLength: fingerprint.length };
  const reading = normalizeUsageResponse(result.body, { accountUuid: null, fetchedAtMs: nowMs, identity });
  if (reading == null) return { outcome: UsageOutcome.NO_DATA };
  try {
    const { writeJsonSecure } = await import('./fs-store.mjs');
    const { usageProbeReadingFile } = await import('./paths.mjs');
    writeJsonSecure(usageProbeReadingFile(configFolderKey(env)), { version: 1, ...reading });
  } catch { /* the Debug screen's copy only */ }
  return { outcome: UsageOutcome.RECORDED, reading };
}

// A desktop session signed in as another account than the folder's, with its sign-in read. The hook
// makes the usage call with that sign-in; refused for its scope, it starts the detached run, which
// takes one `claude -p` probe on it. The reading names the desktop account and is not saved as the
// folder's reading.
async function desktopReading(account, signIn, ctx, deps) {
  const { env, now, nowMs, sessionId, fetchClaudeUsage, fetchOk, normalizePlan } = ctx;
  if (!sameUuid(account, signIn.accountUuid)) return { outcome: UsageOutcome.ACCOUNT_CHANGED, desktop: UsageOutcome.ACCOUNT_CHANGED };
  let result;
  let note;
  if (deps.detachedProbe === true) {
    const probeModule = await import('./claude-usage-probe.mjs');
    const probeClaudeUsage = deps.probeClaudeUsage == null ? probeModule.probeClaudeUsage : deps.probeClaudeUsage;
    result = await probeClaudeUsage({ token: signIn.token, env });
    note = 'probe';
    if (result.outcome !== probeModule.PROBE_OK) return { ...result, desktop: note };
  } else {
    result = await callUsage(fetchClaudeUsage, { env, now, token: signIn.token });
    if (result.outcome === UsageOutcome.MISSING_SCOPE) return startProbe(sessionId, deps);
    note = result.outcome;
    if (result.outcome !== fetchOk) return { ...result, desktop: note };
  }
  const identity = {
    email: account.email,
    organizationUuid: account.organizationUuid,
    organizationName: null,
    subscriptionType: account.subscriptionType,
    rateLimitTier: account.rateLimitTier,
    subscriptionPlan: normalizePlan(account.subscriptionType, account.rateLimitTier),
  };
  const reading = normalizeUsageResponse(result.body, { accountUuid: account.accountUuid, fetchedAtMs: nowMs, identity });
  if (reading == null) return { outcome: UsageOutcome.NO_DATA, status: result.status, desktop: note };
  return { outcome: UsageOutcome.RECORDED, reading, desktop: note };
}

// Steps 5–8 of one attempt: billing, setup token, the call, the reading. -> { outcome, status?, retryAfterMs?, reading? }
async function fetchReading(env, now, deps, sessionId) {
  const billingConfigModule = await import('./billing-config.mjs');
  const { BillingSource, hasCustomGateway, normalizePlan } = await import('./billing.mjs');
  const { oauthTokenEnvWithOsProbe } = await import('./claude-settings-env.mjs');
  const { hasOauthTokenIdentity } = await import('./oauth-identity.mjs');
  const { recordOwnsIdentity } = await import('./identity-stamp.mjs');
  const readBillingConfig = deps.readBillingConfig == null ? billingConfigModule.readBillingConfig : deps.readBillingConfig;
  const resolveSource = deps.resolveSource == null ? billingConfigModule.resolveSource : deps.resolveSource;
  const osProbeEnv = deps.osProbeEnv == null ? oauthTokenEnvWithOsProbe : deps.osProbeEnv;
  const readClaudeAccount = deps.readClaudeAccount == null ? _readClaudeAccount : deps.readClaudeAccount;
  const saveUsageUtilization = deps.saveUsageUtilization == null ? _saveUsageUtilization : deps.saveUsageUtilization;
  const usageApi = await import('./claude-usage-api.mjs');
  const fetchClaudeUsage = deps.fetchClaudeUsage == null ? usageApi.fetchClaudeUsage : deps.fetchClaudeUsage;

  const nowMs = now().getTime();
  const entrypoint = env.CLAUDE_CODE_ENTRYPOINT;
  const desktop = entrypoint === DESKTOP_ENTRYPOINT;
  const probeCapable = entrypoint == null || PROBE_ENTRYPOINTS.includes(entrypoint);
  const probeEnv = osProbeEnv(env);
  let billingConfig = null;
  try { billingConfig = readBillingConfig(); } catch { billingConfig = null; }
  const source = resolveSource(billingConfig, probeEnv, { readClaudeAccount, now: nowMs });
  const billsSubscription = source === BillingSource.SUBSCRIPTION || source === BillingSource.UNKNOWN;
  if (!billsSubscription || hasCustomGateway(probeEnv) || hasCustomOauthUrl(probeEnv)) return { outcome: UsageOutcome.NOT_SUBSCRIPTION };
  // The desktop app reads its stored sign-in, or its own sign-in from the claude process env, never a setup token.
  if (!desktop && (hasOauthTokenIdentity(probeEnv) || recordOwnsIdentity(billingConfig))) {
    if (!probeCapable || !hasOauthTokenIdentity(probeEnv)) return { outcome: UsageOutcome.SETUP_TOKEN };
    if (deps.detachedProbe !== true) return startProbe(sessionId, deps);
    return probeReading(probeEnv.CLAUDE_CODE_OAUTH_TOKEN.trim(), env, nowMs, deps);
  }
  const ownAccount = () => readClaudeAccount({ env, homedir: deps.homedir, ownFolderOnly: true });
  const before = ownAccount();
  // The desktop sign-in is read at most once per attempt; undefined until then.
  let signIn;
  const readSignIn = async () => {
    if (signIn === undefined) signIn = (await processEnvSeam('desktopSignIn', deps))(env);
    return signIn;
  };
  // The desktop app signed in as another account than the folder's, with a readable sign-in: only that sign-in reads its usage.
  const session = desktop ? (await processEnvSeam('desktopSession', deps))(env) : null;
  if (session != null && isOtherAccount(session, before) && await readSignIn() != null) {
    return desktopReading(session, signIn, { env, now, nowMs, sessionId, fetchClaudeUsage, fetchOk: usageApi.FETCH_OK, normalizePlan }, deps);
  }
  // The detached run exists only for a setup token or a readable desktop sign-in of another account, so it never reads the stored sign-in.
  if (deps.detachedProbe === true) return { outcome: UsageOutcome.SETUP_TOKEN };

  // The reading is stamped with the session folder's account; a desktop sign-in is used only when it names that account.
  let result = await callUsage(fetchClaudeUsage, { env, now });
  let desktopNote;
  if (desktop && DESKTOP_FALLBACK_OUTCOMES.includes(result.outcome)) {
    if (await readSignIn() == null) return { ...result, desktop: 'none' };
    if (!sameUuid(before, signIn.accountUuid)) return { outcome: UsageOutcome.ACCOUNT_CHANGED, desktop: UsageOutcome.ACCOUNT_CHANGED };
    const retry = await callUsage(fetchClaudeUsage, { env, now, token: signIn.token });
    if (retry.outcome !== usageApi.FETCH_OK) return { ...result, desktop: retry.outcome };
    result = retry;
    desktopNote = retry.outcome;
  }
  const withNote = (fetched) => (desktopNote == null ? fetched : { ...fetched, desktop: desktopNote });
  if (result.outcome !== usageApi.FETCH_OK) return result;
  if (accountId(before) !== accountId(ownAccount())) return withNote({ outcome: UsageOutcome.ACCOUNT_CHANGED });
  const accountUuid = before == null ? null : before.accountUuid;
  // A key-owned record's plan is the key account's, never this sign-in's.
  const identity = readingIdentity(before, recordOwnsIdentity(billingConfig) ? null : billingConfig, normalizePlan);
  const reading = normalizeUsageResponse(result.body, { accountUuid, fetchedAtMs: nowMs, identity });
  if (reading == null) return withNote({ outcome: UsageOutcome.NO_DATA, status: result.status });
  saveUsageUtilization(reading, { env });
  return withNote({ outcome: UsageOutcome.RECORDED, reading });
}
