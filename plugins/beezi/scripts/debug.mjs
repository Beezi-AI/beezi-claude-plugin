// The card's Debug screen: `facts` prints the snapshot and a page of events, the rest run its buttons.
// Every answer is one line of JSON on stdout, and the exit code is always 0.
import fs from 'fs';
import path from 'path';
import { beeziHome } from '../lib/paths.mjs';
import { debugSnapshot } from '../lib/debug-snapshot.mjs';
import { readDebugEvents, clearDebugLog, logDebug } from '../lib/debug-log.mjs';
import { fetchLatest } from '../lib/update-check.mjs';
import { isNewer } from '../lib/version-compare.mjs';
import { UPLOAD_LAUNCHER_SCRIPT } from '../lib/upload-trigger.mjs';
import { spawnDetached } from '../lib/background-spawn.mjs';
import { isEntryScript } from '../lib/entry-script.mjs';

const PAGE_SIZE = 8;
const REPORT_EVENTS = 200;

const pad = (n) => String(n).padStart(2, '0');

// Local time, YYYYMMDD-HHMMSS.
function reportStamp(d) {
  const date = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
  return `${date}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

async function facts(args) {
  const at = args.indexOf('--offset');
  const offset = at === -1 ? 0 : Number(args[at + 1]) || 0;
  const { events, total } = readDebugEvents({ limit: PAGE_SIZE, offset, errorsOnly: args.includes('--errors') });
  return { snapshot: await debugSnapshot(), events, total };
}

// `deps` are the spawn and fetch seams, exported for test/debug-script.test.mjs; main passes none.
export function upload(deps = {}) {
  return spawnDetached(UPLOAD_LAUNCHER_SCRIPT, deps)
    ? { ok: true, message: 'Upload started.' }
    : { ok: false, message: "Couldn't start the upload." };
}

export async function checkUpdate(deps = {}) {
  const { local, record, stale } = await fetchLatest(deps);
  if (record == null || stale) return { ok: false, message: "Couldn't reach the update list." };
  if (isNewer(record.latestVersion, local.version)) {
    return { ok: true, message: `v${record.latestVersion} is out (you have v${local.version}).` };
  }
  return { ok: true, message: `You have the latest, v${local.version}.` };
}

// The snapshot, a blank line, then the newest events oldest first, as in the log.
async function report() {
  const file = path.join(beeziHome(), `debug-report-${reportStamp(new Date())}.txt`);
  const events = readDebugEvents({ limit: REPORT_EVENTS }).events.reverse();
  const lines = events.map((event) => `${JSON.stringify(event)}\n`).join('');
  fs.writeFileSync(file, `${JSON.stringify(await debugSnapshot(), null, 2)}\n\n${lines}`, { mode: 0o600 });
  return { ok: true, message: `Saved ${file}` };
}

function clear() {
  clearDebugLog();
  return { ok: true, message: 'Debug log cleared.' };
}

const ACTIONS = new Map([['upload', upload], ['check-update', checkUpdate], ['report', report], ['clear', clear]]);

const print = (value) => process.stdout.write(JSON.stringify(value));

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'facts') return print(await facts(args));
  const action = ACTIONS.get(command);
  if (action == null) return print({ ok: false, message: 'Usage: debug.mjs facts|upload|check-update|report|clear' });
  const result = await action();
  logDebug({ kind: 'action', action: command, ok: result.ok });
  print(result);
}

if (isEntryScript(import.meta.url)) {
  main().catch((error) => print({ ok: false, message: String(error && error.message ? error.message : error) }));
}
