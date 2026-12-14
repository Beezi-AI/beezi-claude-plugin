import { spawnSync } from 'child_process';
import { readHookInput } from '../lib/hook-input.mjs';

// Beezi status line: a pass-through wrapper.
//
// Renders the user's own status line unchanged — Beezi adds no text and takes no slot away,
// unless the user turned on the Beezi badge, which ends the line. Nothing is fetched and no token
// is read.
//
// BEEZI_STATUSLINE_CHAIN names the status line this machine had before Beezi wrapped it; its
// output is passed through byte-for-byte so nobody loses the line they built. With nothing to
// chain we render the plan-ceiling line instead — an absent `statusLine` is a DISABLED status
// line, so printing nothing would leave a configured-but-empty one. BEEZI_STATUSLINE_SILENT=1
// opts out of display entirely.
const raw = readHookInput();

(async () => {
  const silent = process.env.BEEZI_STATUSLINE_SILENT === '1';
  const chain = process.env.BEEZI_STATUSLINE_CHAIN;
  let out = '';
  if (chain) {
    const result = spawnSync(chain, {
      input: JSON.stringify(raw == null ? {} : raw),
      shell: true,
      encoding: 'utf-8',
      timeout: 2000,
    });
    if (result.stdout) out = result.stdout;
  } else if (!silent) {
    try {
      const { renderDefaultStatusline } = await import('../lib/statusline-render.mjs');
      out = renderDefaultStatusline(raw) || '';
    } catch {
      /* rendering is cosmetic */
    }
  }
  // The opt-in badge goes after the line is known, so a failing badge leaves the line as it was.
  if (!silent) {
    try {
      const { badgeEnabled } = await import('../lib/statusline-badge.mjs');
      // The text module (routes, workspaces, auth markers) loads only when the badge is on.
      if (badgeEnabled()) {
        const { appendBadge, badgeText } = await import('../lib/statusline-badge-text.mjs');
        out = appendBadge(out, badgeText(raw));
      }
    } catch {
      /* the badge is cosmetic too */
    }
  }
  if (out) process.stdout.write(out);
  // NOT process.exit(): stdout is a pipe here, so a line longer than the pipe buffer is still
  // queued when this line runs and exit() would drop the rest of it. Nothing holds the loop open
  // once the write drains — spawnSync keeps no handle — so a natural exit ends just as promptly.
  process.exitCode = 0;
})();
