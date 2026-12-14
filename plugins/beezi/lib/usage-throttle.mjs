import { readJson, writeJsonSecure } from './fs-store.mjs';
import { usageFetchStateFile } from './paths.mjs';
import { acquireLock, releaseLock } from './single-instance-lock.mjs';
import { UsageOutcome } from './usage-utilization.mjs';

const USAGE_SLOT_MS = 15 * 60 * 1000;
const USAGE_LONG_BACKOFF_MS = 6 * 60 * 60 * 1000;
const USAGE_MAX_BACKOFF_MS = 24 * 60 * 60 * 1000;
const USAGE_FAILURES_BEFORE_BACKOFF = 3;

const LOCK_NAME = 'usage-fetch';
const STATE_VERSION = 1;
const LONG_BACKOFF_OUTCOMES = [UsageOutcome.MISSING_SCOPE, UsageOutcome.NO_CLAUDE_TOKEN, UsageOutcome.NO_CLI];
// Failures that count toward the long backoff; a probe start or a local error keeps the count.
const COUNTED_FAILURES = [UsageOutcome.UNAVAILABLE, UsageOutcome.NO_EVENT];
const KEEPS_FAILURES = [UsageOutcome.LOCAL_ERROR, UsageOutcome.PROBE_STARTED];

const nowOf = (deps) => (deps.now == null ? new Date() : deps.now());

// A missing or corrupt state file reads as no state: an open slot and no failures.
function readState(configKey) {
  const raw = readJson(usageFetchStateFile(configKey));
  const state = raw == null || typeof raw !== 'object' ? {} : raw;
  return {
    nextAttemptAt: state.nextAttemptAt,
    consecutiveFailures: Number.isInteger(state.consecutiveFailures) ? state.consecutiveFailures : 0,
    lastOutcome: state.lastOutcome,
  };
}

function writeState(configKey, state) {
  try {
    writeJsonSecure(usageFetchStateFile(configKey), { version: STATE_VERSION, ...state });
    return true;
  } catch {
    return false;
  }
}

// A stored time past the longest wait is a skewed or corrupt clock, not a wait.
function slotOpen(state, at) {
  const next = Date.parse(state.nextAttemptAt);
  return Number.isNaN(next) || next <= at.getTime() || next - at.getTime() > USAGE_MAX_BACKOFF_MS;
}

const after = (at, ms) => new Date(at.getTime() + ms).toISOString();

export function usageSlotOpen(configKey, deps = {}) {
  return slotOpen(readState(configKey), nowOf(deps));
}

// Under the lock so concurrent sessions submitting at once make one call between them.
export function claimUsageSlot(configKey, deps = {}) {
  if (!acquireLock(LOCK_NAME)) return false;
  try {
    const state = readState(configKey);
    const at = nowOf(deps);
    if (!slotOpen(state, at)) return false;
    return writeState(configKey, { ...state, nextAttemptAt: after(at, USAGE_SLOT_MS) });
  } finally {
    releaseLock(LOCK_NAME);
  }
}

function retryAfterWait(retryAfterMs) {
  if (!Number.isFinite(retryAfterMs) || retryAfterMs <= 0) return USAGE_SLOT_MS;
  return Math.min(Math.max(retryAfterMs, USAGE_SLOT_MS), USAGE_MAX_BACKOFF_MS);
}

function waitFor(outcome, failures, retryAfterMs) {
  if (outcome === UsageOutcome.RATE_LIMITED) return retryAfterWait(retryAfterMs);
  if (LONG_BACKOFF_OUTCOMES.includes(outcome)) return USAGE_LONG_BACKOFF_MS;
  if (COUNTED_FAILURES.includes(outcome) && failures >= USAGE_FAILURES_BEFORE_BACKOFF) return USAGE_LONG_BACKOFF_MS;
  return USAGE_SLOT_MS;
}

function failuresAfter(outcome, stored) {
  if (COUNTED_FAILURES.includes(outcome)) return stored + 1;
  if (KEEPS_FAILURES.includes(outcome)) return stored;
  return 0;
}

// Without a claim of its own, an attempt never shortens a wait another attempt set.
export function recordUsageOutcome(configKey, outcome, deps = {}) {
  const state = readState(configKey);
  const at = nowOf(deps);
  const failures = failuresAfter(outcome, state.consecutiveFailures);
  const next = after(at, waitFor(outcome, failures, deps.retryAfterMs));
  const keepStored = deps.claimed !== true && !slotOpen(state, at) && Date.parse(state.nextAttemptAt) > Date.parse(next);
  writeState(configKey, {
    nextAttemptAt: keepStored ? state.nextAttemptAt : next,
    consecutiveFailures: failures,
    lastOutcome: outcome,
  });
}
