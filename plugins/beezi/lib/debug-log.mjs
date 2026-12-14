import fs from 'fs';
import path from 'path';
import { debugLogFile } from './paths.mjs';
import { debugActive } from './debug-setting.mjs';

const MAX_LOG_BYTES = 5 * 1024 * 1024;
const TAIL_BYTES = 512 * 1024;
const PREVIEW_CHARS = 2048;
const REDACTED = '[redacted]';
const NOT_LOGGED = '[not logged]';
const SECRET_KEY = /token|secret|password|passwd|authorization|cookie|api[-_]?key|code_verifier|refresh|^code$/i;
// A key=value pair at the start of a form body or after ?, # or & in a URL.
const PAIR = /(^|[?#&])([^=&#?]+)=([^&#]*)/g;

const rotatedLogFile = () => `${debugLogFile()}.1`;

function fileSize(file) {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

function removeFile(file) {
  try {
    fs.unlinkSync(file);
  } catch {
    /* already gone */
  }
}

function decodeKey(key) {
  try {
    return decodeURIComponent(key.replace(/\+/g, ' '));
  } catch {
    return key;
  }
}

function redactPairs(text) {
  return text.replace(PAIR, (pair, lead, key) => (SECRET_KEY.test(decodeKey(key)) ? `${lead}${key}=${REDACTED}` : pair));
}

// Error text can quote a header value (undici: `"Bearer <token>\n" is an invalid header value`).
export function redactMessage(text) {
  return redactPairs(
    text.replace(/\b(Bearer|Basic)\s+[^\s"]+/gi, `$1 ${REDACTED}`).replace(/"[^"]*"/g, `"${REDACTED}"`),
  );
}

function redactFields(entry) {
  const out = { ...entry };
  for (const key of ['error', 'message']) {
    if (typeof out[key] === 'string') out[key] = redactMessage(out[key]);
  }
  return out;
}

function redactJson(value) {
  if (Array.isArray(value)) return value.map(redactJson);
  if (value == null || typeof value !== 'object') return value;
  const out = {};
  for (const key of Object.keys(value)) out[key] = SECRET_KEY.test(key) ? REDACTED : redactJson(value[key]);
  return out;
}

function redactText(text) {
  try {
    return JSON.stringify(redactJson(JSON.parse(text)));
  } catch {
    return redactPairs(text);
  }
}

function isTokenEndpoint(url) {
  const urlPath = url.split(/[?#]/)[0];
  return urlPath.includes('/oauth/') || urlPath.endsWith('/token');
}

function readTail(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const length = Math.min(size, TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, size - length);
    return buffer.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function parseLine(line) {
  try {
    const entry = JSON.parse(line);
    return entry != null && typeof entry === 'object' && !Array.isArray(entry) ? entry : null;
  } catch {
    return null;
  }
}

function isErrorEntry(entry) {
  return entry.kind === 'error' || (entry.kind === 'hook' && entry.outcome === 'crash');
}

export function logDebug(entry, deps = {}) {
  try {
    if (!(deps.enabled == null ? debugActive() : deps.enabled)) return;
    const now = deps.now || Date.now;
    const file = debugLogFile();
    const script = process.argv[1] ? path.basename(process.argv[1]) : '';
    const line = JSON.stringify({ ts: new Date(now()).toISOString(), pid: process.pid, script, ...redactFields(entry) });
    if (fileSize(file) >= MAX_LOG_BYTES) fs.renameSync(file, rotatedLogFile());
    fs.appendFileSync(file, `${line}\n`, { mode: 0o600 });
  } catch {
    /* logging only observes */
  }
}

export function redactUrl(url) {
  return redactPairs(url);
}

export function previewBody(body, url) {
  if (body == null) return null;
  if (isTokenEndpoint(url)) return NOT_LOGGED;
  if (body instanceof Uint8Array || body instanceof ArrayBuffer) return `<binary ${body.byteLength} bytes>`;
  const text = redactText(String(body));
  return text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS)}…` : text;
}

// Newest first; total counts the matching entries before paging.
export function readDebugEvents({ limit, offset = 0, errorsOnly = false }) {
  try {
    const entries = readTail(debugLogFile())
      .split('\n')
      .map(parseLine)
      .filter((entry) => entry != null && (!errorsOnly || isErrorEntry(entry)))
      .reverse();
    return { events: entries.slice(offset, offset + limit), total: entries.length };
  } catch {
    return { events: [], total: 0 };
  }
}

export function clearDebugLog() {
  removeFile(debugLogFile());
  removeFile(rotatedLogFile());
}

export function debugLogSize() {
  return fileSize(debugLogFile());
}
