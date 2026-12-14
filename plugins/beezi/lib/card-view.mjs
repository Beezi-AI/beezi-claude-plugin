// What the startup card says, from the facts scripts/card.mjs prints. Pure: no $, no Node APIs.
import { oneLine } from './one-line.mjs';

// The Beezi mark in braille dots (2x4 per cell), traced from the portal's logo.svg.
export const LOGO_LINES = ['⣠⣴⡾ ⣀⣄', '⢛⣩⣴⣾⠟⣋', '⠻⠛⠉⣴⡿⠟'];

// What a new rule covers, as /beezi:settings rules says it (scripts/settings.mjs CARD_FOOTER).
const FOOTER = {
  repo: 'The rule follows the repo, so every clone of it stops sending too.',
  folder: 'The rule covers this folder and everything inside it.',
  outside: 'The rule covers every session in your home folder, / or a temp folder.',
};

export function versionText(facts) {
  return facts.version == null ? null : `v${facts.version}`;
}

export function updateText(facts) {
  return facts.update == null ? null : `v${facts.update.latest} available`;
}

// The numbered commands to update, or the /plugin hint when the cached check names no marketplace.
export function updateSteps(facts) {
  if (facts.update.commands == null) return ['Run /plugin to update it, then restart Claude Code to apply it.'];
  return [...facts.update.commands, 'Restart Claude Code to apply it.'].map((step, i) => `${i + 1}. ${step}`);
}

export function placeText(facts) {
  if (facts.place == null) return 'This session';
  return facts.place.kind === 'outside' ? 'Sessions outside a project' : facts.place.short;
}

function placeNoun(facts) {
  if (facts.place == null) return 'this session';
  return `the ${facts.place.short} ${facts.place.kind}`;
}

export function placeLine(facts) {
  if (facts.place == null || facts.place.kind === 'outside') return null;
  const kind = facts.place.kind === 'repo' ? 'a git repo' : 'a folder';
  return [facts.place.short, kind, facts.place.path, facts.place.remote].filter((part) => part != null).join(' · ');
}

export function question(facts, isPending) {
  if (facts.place != null && facts.place.kind === 'outside') {
    return isPending
      ? 'Sessions outside a project have no rule yet. Where should they go?'
      : 'Where should sessions outside a project go?';
  }
  const noun = placeNoun(facts);
  return isPending
    ? `${noun.charAt(0).toUpperCase()}${noun.slice(1)} has no rule yet. Where should its sessions go?`
    : `Where should sessions from ${noun} go?`;
}

export function dotColor(account) {
  if (account.route.kind === 'pending') return 'warning';
  if (account.route.kind === 'unknown' || account.route.ids.length === 0) return 'inactive';
  return account.note == null ? 'success' : 'warning';
}

// The choices for where this place's sessions go, each with the workspace.mjs arguments that save it.
export function optionsFor(facts, account) {
  const where = placeText(facts);
  const footer = facts.place == null ? '' : ` ${FOOTER[facts.place.kind]}`;
  const route = account.route;
  const own = route.kind === 'rule' && route.isOwnRule && route.ruleIndex != null;
  const write = (ids) => (own
    ? ['rule', 'set', String(route.ruleIndex), ids, '--account', account.key]
    : ['rule', 'add', '--current', ids, '--account', account.key]);
  const decided = route.kind === 'default' || route.kind === 'rule';
  const off = {
    label: "Don't track",
    hint: `Nothing from here is sent.${footer}`,
    argv: write('none'),
    done: `${where} → not tracked`,
    isCurrent: decided && route.ids.length === 0,
  };
  if (account.isMulti) {
    return account.workspaces.map((w) => {
      const isCurrent = decided && route.ids.length === 1 && route.ids[0] === w.id;
      return {
        label: w.name,
        hint: [w.role, isCurrent ? 'where it goes now' : ''].filter((part) => part !== '').join(' · '),
        argv: write(w.id),
        done: `${where} → ${w.name}`,
        isCurrent,
      };
    }).concat([off]);
  }
  const only = account.workspaces[0];
  if (only == null) return [];
  if (route.ids.length > 0) return [{ ...off, label: "Don't track here", hint: `Stops sending to ${only.name}.${footer}` }];
  if (!own) return [];
  return [{
    label: `Track in ${only.name}`,
    hint: `Removes rule R${route.ruleIndex}, so sessions go to ${only.name} again.`,
    argv: ['rule', 'remove', String(route.ruleIndex), '--account', account.key],
    done: `${where} → ${only.name}`,
    isCurrent: false,
  }];
}

// The account the card's change button opens: the default one with choices, else the first with any.
export function changeTarget(facts) {
  const hasChoices = (a) => optionsFor(facts, a).length > 0;
  return facts.accounts.find((a) => a.isDefault && hasChoices(a)) || facts.accounts.find(hasChoices);
}

const BAR_CELLS = 30;

// The upload bar as its filled and empty runs, BAR_CELLS wide, with the whole percent centered across both.
export function uploadBar({ processed, total }) {
  const ratio = total > 0 ? processed / total : 0;
  const percent = `${total > 0 ? Math.floor((processed * 100) / total) : 0}%`;
  const cells = `${' '.repeat(Math.floor((BAR_CELLS - percent.length) / 2))}${percent}`.padEnd(BAR_CELLS);
  const filled = Math.round(ratio * BAR_CELLS);
  return { filled: cells.slice(0, filled), rest: cells.slice(filled) };
}

const pad2 = (n) => String(n).padStart(2, '0');
const clockHm = (at) => {
  const d = new Date(at);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
};
const known = (value) => (value == null ? '?' : value);
const TOKEN_SOURCES = { env: 'env', settings: 'settings.json', process: 'claude process', os: 'OS env' };
// Mirrors PLAIN_VERSION in scripts/card.mjs: the manifest's latest is shown only when it is a plain version.
const PLAIN_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

function urlPath(url) {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

function eventSummary(event) {
  if (event.kind === 'hook') return event.outcome === 'crash' ? `crash: ${event.error}` : 'ok';
  if (event.kind === 'request') return `${event.method} ${urlPath(event.url)} ${event.status != null ? event.status : event.error}`;
  if (event.kind === 'error') return `${event.code} ${event.message}`;
  if (event.kind === 'upload') return event.flushed != null ? `${event.outcome} · ${event.flushed} sent` : event.outcome;
  if (event.kind === 'usage') return `usage ${event.outcome} · ${event.via}${event.desktop != null ? ` · desktop ${event.desktop}` : ''}`;
  if (event.kind === 'action') return `${event.action} ${event.ok ? 'ok' : 'failed'}`;
  return String(event.kind);
}

// One debug.log event as `HH:MM:SS  source  <ms> ms  summary`, the ms part left out when the event has none.
export function debugEventLine(event) {
  const d = new Date(event.ts);
  const time = `${clockHm(d)}:${pad2(d.getSeconds())}`;
  const parts = [time, event.source || event.script];
  if (event.ms != null) parts.push(`${event.ms} ms`);
  parts.push(eventSummary(event));
  return oneLine(parts.join('  '));
}

// The Debug screen's snapshot, one line per fact, from scripts/debug.mjs facts.
export function debugSnapshotLines(snapshot) {
  const lines = [`v${known(snapshot.version)} ${snapshot.build || 'prod'} · ${snapshot.apiBase} · ${snapshot.home}`];
  for (const a of snapshot.accounts) {
    lines.push(`Account ${known(a.key)} ${known(a.email)} · ${known(a.auth.state)}${a.auth.refreshing ? ' · refreshing' : ''} · ${known(a.tracking.mode)}`);
  }
  const up = snapshot.upload;
  const last = up.lastRunAt == null ? 'never' : `${known(up.outcome)} ${clockHm(up.lastRunAt)}`;
  lines.push(`Upload  ${known(up.state)} · last ${last} · waiting ${up.waiting}${up.held > 0 ? ` · held ${up.held}` : ''}${up.retryAfterAt != null ? ` · retry after ${clockHm(up.retryAfterAt)}` : ''}`);
  const update = snapshot.update;
  const latest = PLAIN_VERSION.test(update.latest) ? update.latest : '?';
  lines.push(`Update  checked ${update.checkedAt == null ? 'never' : clockHm(update.checkedAt)} · latest ${latest}`);
  const plan = snapshot.plan;
  lines.push(plan == null
    ? 'Plan    no reading'
    : `Plan    5 h ${known(plan.fiveHourPct)} % · week ${known(plan.sevenDayPct)} % · ${clockHm(plan.at)}`);
  const token = snapshot.token;
  lines.push(token.source == null
    ? `Token   none · reports by account · ${known(token.entrypoint)}`
    : `Token   key …${token.last4} (${token.length}) from ${TOKEN_SOURCES[token.source]} · reports by key · ${known(token.entrypoint)}`);
  const usage = snapshot.usage;
  lines.push(usage == null
    ? 'Usage   never checked'
    : `Usage   ${known(usage.outcome)} · next ${clockHm(usage.nextAttemptAt)}${usage.failures > 0 ? ` · failures ${usage.failures}` : ''}`);
  const probe = snapshot.probe;
  if (probe != null) lines.push(`Probe   5 h ${known(probe.fiveHourPct)} % · week ${known(probe.sevenDayPct)} % · ${clockHm(probe.at)} · key …${known(probe.keyLast4)}`);
  lines.push(`Log     ${Math.ceil(snapshot.log.bytes / 1024)} KB`);
  return lines.map(oneLine);
}

// Where this folder's sessions go for each account, from the card's own facts, as `Route   <target> · <reason>`.
export function debugRouteLines(accounts) {
  return accounts
    .filter((a) => a.route.target != null)
    .map((a) => oneLine(`Route   ${[a.route.target, a.route.reason].filter((part) => part != null).join(' · ')}`));
}
