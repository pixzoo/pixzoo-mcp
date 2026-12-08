// Test child for the stdio lifecycle (H4): no tool calls in flight, a small cap, and a stdout the
// client keeps open but never reads.
// TEST_STDOUT_MODE=fill  -> write until the real stdout pipe is full (async pipes: macOS)
// TEST_STDOUT_MODE=stuck -> stdout.write never calls back, as with a full pipe (every platform)
import { installStdioLifecycle } from '../../src/lifecycle.js';

const server = { inFlight: () => 0, whenIdle: () => Promise.resolve() };
const mode = process.env.TEST_STDOUT_MODE;
// A pending write to a full pipe keeps the process alive; the interval stands in for it.
if (mode === 'stuck') process.stdout.write = () => { setInterval(() => {}, 1000); return false; };
installStdioLifecycle(server, { maxWaitMs: Number(process.env.TEST_MAX_WAIT_MS), settleMs: 20 });
if (mode === 'fill') {
  const chunk = 'x'.repeat(64 * 1024);
  for (let i = 0; i < 64 && process.stdout.write(chunk); i++);
}
process.stderr.write('ready\n');
process.stdin.resume();
