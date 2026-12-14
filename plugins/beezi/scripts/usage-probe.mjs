import { runHook, importHookModule } from '../lib/hook-runner.mjs';
import { DIAGNOSTIC_SOURCES } from '../lib/telemetry-codes.mjs';

// Spawned detached by the usage ping for a session on a setup token or on another account's desktop sign-in, with the session id as its
// only argument: reads plan usage with one `claude -p` run. Prints nothing and always exits 0.
runHook(DIAGNOSTIC_SOURCES.USAGE_PING, async () => {
  const mod = await importHookModule('./usage-ping.mjs');
  if (mod != null) await mod.pingUsageSnapshot({ sessionId: process.argv[2], detachedProbe: true });
});
