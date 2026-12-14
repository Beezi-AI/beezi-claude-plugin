import { configFolderKey } from './claude-account.mjs';
import { readJson, writeJsonSecure } from './fs-store.mjs';
import { usageReadingFile } from './paths.mjs';

// The result of one attempt to get a reading; lastOutcome in the fetch state file is one of these.
export const UsageOutcome = Object.freeze({
  RECORDED: 'recorded',
  NO_DATA: 'no-data',
  STALE_TOKEN: 'stale-token',
  MISSING_SCOPE: 'missing-scope',
  RATE_LIMITED: 'rate-limited',
  UNAVAILABLE: 'unavailable',
  NO_CLAUDE_TOKEN: 'no-claude-token',
  ACCOUNT_CHANGED: 'account-changed',
  NOT_LINKED: 'not-linked',
  NOT_SUBSCRIPTION: 'not-subscription',
  SETUP_TOKEN: 'setup-token',
  LOCAL_ERROR: 'local-error',
  PROBE_STARTED: 'probe-started',
  NO_CLI: 'no-cli',
  NO_EVENT: 'no-event',
});

const READING_VERSION = 1;
// A reset time outside these years is a bad value, not a reset.
const MIN_RESET_MS = Date.UTC(2000, 0, 1);
const MAX_RESET_MS = Date.UTC(2100, 0, 1);
// Epoch seconds stay below this until the year 2286; anything larger is milliseconds.
const SECONDS_CEILING = 1e10;

function toIso(value) {
  let ms;
  if (typeof value === 'number') ms = value > SECONDS_CEILING ? value : value * 1000;
  else if (typeof value === 'string') ms = Date.parse(value);
  else return null;
  return ms >= MIN_RESET_MS && ms < MAX_RESET_MS ? new Date(ms).toISOString() : null;
}

function toPercent(value) {
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function readWindow(window) {
  if (window == null || typeof window !== 'object') return { pct: null, resetsAt: null };
  return { pct: toPercent(window.utilization), resetsAt: toIso(window.resets_at) };
}

const hasWindow = (w) => w.pct != null || w.resetsAt != null;

// The usage endpoint's answer as a reading, or null when neither window says anything usable.
export function normalizeUsageResponse(body, { accountUuid, fetchedAtMs, identity = null }) {
  if (body == null || typeof body !== 'object' || Array.isArray(body)) return null;
  const fiveHour = readWindow(body.five_hour);
  const sevenDay = readWindow(body.seven_day);
  if (!hasWindow(fiveHour) && !hasWindow(sevenDay)) return null;
  return {
    fetchedAtMs,
    accountUuid,
    fiveHourPct: fiveHour.pct,
    fiveHourResetsAt: fiveHour.resetsAt,
    sevenDayPct: sevenDay.pct,
    sevenDayResetsAt: sevenDay.resetsAt,
    limits: Array.isArray(body.limits) ? body.limits : null,
    raw: body,
    identity,
  };
}

function readingFile(deps) {
  const env = deps.env == null ? process.env : deps.env;
  return usageReadingFile(configFolderKey(env, deps));
}

export function saveUsageUtilization(reading, deps = {}) {
  writeJsonSecure(readingFile(deps), { version: READING_VERSION, ...reading });
}

// Beezi's last reading for this config folder. fetchedAtMs is the dedupe key, so a file without it
// is unusable.
export function readUsageUtilization(deps = {}) {
  const stored = readJson(readingFile(deps));
  if (stored == null || typeof stored !== 'object' || typeof stored.fetchedAtMs !== 'number') return null;
  const { version, ...reading } = stored;
  // A reading saved before readings carried their identity has none.
  return { identity: null, ...reading };
}
