import { readJson, writeJsonSecure } from './fs-store.mjs';
import { debugSettingFile } from './paths.mjs';

let active = null;

// Off until turned on.
export function debugEnabled() {
  const raw = readJson(debugSettingFile());
  return raw != null && raw.enabled === true;
}

export function setDebugEnabled(on) {
  writeJsonSecure(debugSettingFile(), { version: 1, enabled: on === true });
}

// Follows the portal's devMode answers: on when any linked account has it, untouched with no answer.
export function applyPortalDevMode(answers) {
  if (!answers.some((a) => typeof a === 'boolean')) return;
  const want = answers.includes(true);
  if (debugEnabled() !== want) setDebugEnabled(want);
}

// Read once per process, so a hook pays for one file read however much it logs.
export function debugActive() {
  if (active == null) active = debugEnabled();
  return active;
}
