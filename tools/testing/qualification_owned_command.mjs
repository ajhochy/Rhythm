import { spawn as nodeSpawn } from 'node:child_process';

/** Await teardown of the exact child we create; never select signal targets by port. */
export async function runOwnedCommand(command, args, options, { spawn = nodeSpawn, signals = process } = {}) {
  let child, childError, aborted = false, forwarded = false;
  const forward = () => {
    aborted = true;
    if (child && !forwarded && child.exitCode === null && child.signalCode === null) {
      forwarded = true;
      try { child.kill('SIGINT'); } catch (error) { childError = error; }
    }
  };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) signals.on(signal, forward);
  try {
    child = spawn(command, args, options);
    const closed = new Promise((resolve, reject) => {
      child.once('error', error => {
        childError = error;
        // Failed spawn has no descendant. Errors on a running child must still
        // await close so an interrupted caller cannot scrub its active fixture.
        if (!child.pid) reject(error);
      });
      child.once('close', (status, signal) => resolve({ status, signal }));
    });
    if (aborted) forward();
    const result = await closed;
    if (childError) throw childError;
    return { ...result, status: aborted ? 130 : result.status, aborted };
  } finally {
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) signals.removeListener(signal, forward);
  }
}
