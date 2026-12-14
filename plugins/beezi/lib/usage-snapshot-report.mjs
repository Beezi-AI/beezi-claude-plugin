import { apiBase, ENDPOINTS } from './config.mjs';
import { postJson } from './http.mjs';
import { resolveFetch } from './fetch-compat.mjs';
import { readJson, writeJsonSecure } from './fs-store.mjs';
import { usageSnapshotStateFile } from './paths.mjs';
import { readUsageUtilization as _readUsageUtilization } from './usage-utilization.mjs';
import { PRIVATE_MARK, anonymizationFor, wireKinds } from './anonymization.mjs';
import { AnonKind, anonymizeUsage, without } from './anonymize.mjs';

// The API deep-whitelists nested limit entries (forbidNonWhitelisted): an unknown upstream key
// inside limits[] would 400 the whole snapshot. Send exactly the known keys; JSON serialization
// drops the undefined ones.
function sanitizeLimit(l) {
  const limit = l == null ? {} : l;
  return {
    kind: limit.kind,
    group: limit.group,
    percent: limit.percent,
    severity: limit.severity,
    resets_at: limit.resets_at,
    is_active: limit.is_active,
    scope: limit.scope,
  };
}

// Wire field ← Reading.identity field.
const IDENTITY_FIELDS = [
  ['account_email', 'email'],
  ['account_org_uuid', 'organizationUuid'],
  ['account_org_name', 'organizationName'],
  ['subscription_type', 'subscriptionType'],
  ['rate_limit_tier', 'rateLimitTier'],
  ['subscription_plan', 'subscriptionPlan'],
  ['oauth_key_prefix', 'oauthKeyPrefix'],
  ['oauth_key_last4', 'oauthKeyLast4'],
  ['oauth_key_length', 'oauthKeyLength'],
];

// The account the reading was taken under, as stored on it; unknown fields are left out.
function accountFields(sample) {
  const fields = { account_uuid: sample.accountUuid };
  if (sample.identity == null) return fields;
  for (const [wire, own] of IDENTITY_FIELDS) {
    if (sample.identity[own] != null) fields[wire] = sample.identity[own];
  }
  return fields;
}

// Wire payload from the saved reading. Every account field comes from the reading itself, never
// from this machine's current login, plan record or environment.
export function buildSnapshotPayload(utilization) {
  return {
    ...accountFields(utilization),
    fetched_at: new Date(utilization.fetchedAtMs).toISOString(),
    five_hour_pct: utilization.fiveHourPct,
    five_hour_resets_at: utilization.fiveHourResetsAt,
    seven_day_pct: utilization.sevenDayPct,
    seven_day_resets_at: utilization.sevenDayResetsAt,
    limits: utilization.limits ? utilization.limits.map(sanitizeLimit) : null,
    raw: utilization.raw,
  };
}

// The body one target receives under its marked and current kinds; null when accounts are hidden and no key is known.
function bodyForTarget(body, session) {
  const kinds = wireKinds(body, session, session.tenantId);
  const plain = without(body, [PRIVATE_MARK]);
  if (kinds.indexOf(AnonKind.ACCOUNTS) === -1) return plain;
  const block = anonymizationFor(session, session.tenantId);
  return block == null || block.key == null ? null : anonymizeUsage(plain, block.key, kinds);
}

// Post the current snapshot unless this exact (accountUuid, fetchedAtMs) pair already went out.
// The marker advances only on a confirmed 2xx, so any failure (404 on an old API included)
// retries at the next turn-end. Concurrent sessions can race and double-post; the server drops
// duplicates on its unique key.
export async function maybePostUsageSnapshot(session, deps = {}) {
  const fetchImpl = deps.fetchImpl == null ? resolveFetch() : deps.fetchImpl;
  const readUtilization = deps.readUsageUtilization == null ? _readUsageUtilization : deps.readUsageUtilization;
  if (!session || !session.token || session.key == null) return { reported: false, reason: 'no-token' };

  // deps.utilization: a sample stored at enqueue time (the outbox snapshot item). The worker sends
  // each stored sample as it was seen, so refreshes between enqueue and send are not collapsed.
  let utilization = null;
  if (deps.utilization != null) utilization = deps.utilization;
  else {
    try { utilization = readUtilization(); } catch { utilization = null; }
  }
  if (!utilization) return { reported: false, reason: 'no-utilization' };
  // A uuid without an identity: a sample 0.46.8 queued, whose uuid may be another account's.
  if (utilization.identity == null && utilization.accountUuid != null) return { reported: false, reason: 'missing-fields' };

  const stateFile = usageSnapshotStateFile(session.key);
  const storedState = readJson(stateFile);
  const state = storedState == null ? {} : storedState;
  // A workspace-scoped report keeps its own marker under lastSentByTenant.
  const tenantId = session.tenantId == null ? null : session.tenantId;
  const byTenant = state.lastSentByTenant == null ? {} : state.lastSentByTenant;
  const marker = tenantId == null ? state.lastSent : byTenant[tenantId];
  const sent = marker == null ? {} : marker;
  if (sent.accountUuid === utilization.accountUuid && sent.fetchedAtMs === utilization.fetchedAtMs) {
    return { reported: false, reason: 'already-sent' };
  }

  const payload = bodyForTarget(buildSnapshotPayload(utilization), session);
  if (payload == null) return { reported: false, reason: 'anonymization-key-missing' };
  try {
    const res = await postJson(`${apiBase()}${ENDPOINTS.usageSnapshot}`, session, payload, { fetchImpl });
    if (res.status >= 200 && res.status < 300) {
      const lastSent = { accountUuid: utilization.accountUuid, fetchedAtMs: utilization.fetchedAtMs };
      const latest = readJson(stateFile);
      const current = latest == null ? {} : latest;
      const next = { version: 1 };
      if (tenantId == null) next.lastSent = lastSent;
      else if (current.lastSent != null) next.lastSent = current.lastSent;
      const tenants = { ...(current.lastSentByTenant == null ? {} : current.lastSentByTenant) };
      if (tenantId != null) tenants[tenantId] = lastSent;
      if (Object.keys(tenants).length > 0) next.lastSentByTenant = tenants;
      writeJsonSecure(stateFile, next);
      return { reported: true, status: res.status };
    }
    return { reported: false, status: res.status };
  } catch {
    return { reported: false, reason: 'network' };
  }
}
