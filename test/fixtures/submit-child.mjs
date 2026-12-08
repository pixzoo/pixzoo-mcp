// Child process for the two-process submit tests. Never talks to the real pixzoo.ai:
// the parent always passes a local fake-site address.
//
// Usage: node submit-child.mjs <homeDir> <quoteId> <baseUrl> <apiKey>
//          [--clock-file <path>]        now() reads the milliseconds in this file on every call
//          [--wait-go]                  print "ready", wait for "go" on stdin before submitting
//          [--pause-before-claim]       in beforeClaim: print "paused" once, wait for "resume";
//                                       every model waits on the same resume (one "resume" releases all)
//          [--pause-after-state-read]   in afterStateRead: print "paused", wait for "resume"
//          [--mode submit|get]          submit (default) calls submitComparison; get calls getComparison
//          [--out-dir <path>]           outDir for --mode get (results and index.html)
// Prints one line "RESULT <json>" on success, or "ERROR <message>" and exits 1.
import fs from 'node:fs';
import readline from 'node:readline';
import { submitComparison, getComparison } from '../../src/compare.js';
import { createPostOnce } from '../../src/api.js';

const [homeDir, quoteId, baseUrl, apiKey, ...rest] = process.argv.slice(2);
const flag = (name) => rest.includes(name);
const clockIdx = rest.indexOf('--clock-file');
const clockFile = clockIdx >= 0 ? rest[clockIdx + 1] : undefined;
const modeIdx = rest.indexOf('--mode');
const mode = modeIdx >= 0 ? rest[modeIdx + 1] : 'submit';
const outIdx = rest.indexOf('--out-dir');
const outDir = outIdx >= 0 ? rest[outIdx + 1] : '';
const now = clockFile ? () => Number(fs.readFileSync(clockFile, 'utf8').trim()) : () => Date.now();

const waiters = new Map();
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const word = line.trim();
  const w = waiters.get(word);
  if (w) w.resolve();
});
function waitFor(word) {
  if (!waiters.has(word)) {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    waiters.set(word, { promise, resolve });
  }
  return waiters.get(word).promise;
}

let pausedPrinted = false;
const hooks = {};
if (flag('--pause-before-claim')) {
  hooks.beforeClaim = async () => {
    if (!pausedPrinted) {
      pausedPrinted = true;
      process.stdout.write('paused\n');
    }
    await waitFor('resume');
  };
}
if (flag('--pause-after-state-read')) {
  hooks.afterStateRead = async () => {
    process.stdout.write('paused\n');
    await waitFor('resume');
  };
}

try {
  if (flag('--wait-go')) {
    const go = waitFor('go');
    process.stdout.write('ready\n');
    await go;
  }
  const postOnce = createPostOnce({ allowHttpOrigin: baseUrl });
  const deps = { fetch, postOnce, now, homeDir, outDir, apiKey, baseUrl, hooks };
  const r = mode === 'get'
    ? await getComparison({ batchId: quoteId }, deps)
    : await submitComparison({ quoteId }, deps);
  process.stdout.write(`RESULT ${JSON.stringify(r)}\n`);
  rl.close();
  process.exit(0);
} catch (e) {
  process.stdout.write(`ERROR ${e && e.message ? e.message : String(e)}\n`);
  rl.close();
  process.exit(1);
}
