// Process lifecycle for the stdio server (R1, G6). Shared by src/server.js and the test entry.
// When the client goes away (stdin ends or closes, stdout closes or breaks with EPIPE) the process
// exits instead of spinning, but only once every tool call in flight has finished (at most
// maxWaitMs), so a reply already being built is still written and a submit in flight still records
// its result. Exiting mid-submit after that limit is still safe: a model's marker is fsynced
// before its single POST, so it ends up submitted or unknown, never sent again.
export function installStdioLifecycle(server, { exit = (code) => process.exit(code), maxWaitMs = 250000, settleMs = 100 } = {}) {
  let shuttingDown = false;
  let cap = null;
  const done = () => {
    // Let a reply already handed to the transport reach stdout first. H4: the cap stays armed
    // until that flush calls back, so a client that keeps stdout open but stops reading cannot
    // keep the process alive past the cap.
    const finish = () => { clearTimeout(cap); exit(0); };
    try {
      process.stdout.write('', finish);
    } catch {
      finish();
    }
  };
  const tryExit = () => {
    if (server.inFlight() > 0) {
      server.whenIdle().then(() => setTimeout(tryExit, settleMs));
      return;
    }
    done();
  };
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    // H2: the cap is ref'd, so while a call is in flight the process stays alive even when the
    // call's only pending work is an unref'd timer. done() clears it once idle.
    cap = setTimeout(() => exit(0), maxWaitMs);
    // Give requests that arrived together with end-of-input a moment to start.
    setTimeout(tryExit, settleMs);
  };
  process.stdout.on('error', (e) => { if (e && e.code === 'EPIPE') shutdown(); });
  process.stderr.on('error', () => {});
  process.stdout.on('close', shutdown);
  process.stdin.on('end', shutdown);
  process.stdin.on('close', shutdown);
}
