import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const helpers = new URL('./helpers.mjs', import.meta.url).href;

// Runs `body` in its own process with the temp folder pointed at `base`; returns how many entries it saw there.
function runChild(base, body) {
  const script = `
    import fs from 'node:fs';
    import os from 'node:os';
    import path from 'node:path';
    import * as helpers from ${JSON.stringify(helpers)};
    ${body}
    console.log(fs.readdirSync(os.tmpdir()).length);
  `;
  return Number(execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, TMPDIR: base, TEMP: base, TMP: base },
    encoding: 'utf8',
  }).trim());
}

function scratch(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pixzoo-cleanup-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  return base;
}

test('tmpDirs() folders are removed when the test process exits', (t) => {
  const base = scratch(t);
  const seen = runChild(base, `
    const { homeDir, outDir } = await helpers.tmpDirs();
    fs.writeFileSync(path.join(homeDir, 'a.json'), '{}');
    fs.mkdirSync(path.join(outDir, 'sub'));
  `);
  assert.equal(seen, 2);
  assert.deepEqual(fs.readdirSync(base), []);
});

test('tmpDir(prefix) folders are removed even when the test process fails', (t) => {
  const base = scratch(t);
  assert.throws(() => runChild(base, `
    fs.writeFileSync(path.join(await helpers.tmpDir('pixzoo-dl-'), 'x.png'), 'x');
    if (fs.readdirSync(os.tmpdir()).length === 1) throw new Error(['made', 'then', 'failed'].join('-'));
  `), /made-then-failed/);
  assert.deepEqual(fs.readdirSync(base), []);
});
