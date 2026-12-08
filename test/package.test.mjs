import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const json = (p) => JSON.parse(read(p));

function walk(dir, out = []) {
  for (const name of fs.readdirSync(dir, { withFileTypes: true })) {
    if (name.name === '.git' || name.name === 'node_modules') continue;
    const full = path.join(dir, name.name);
    if (name.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

test('removed wording never comes back', () => {
  for (const file of walk(path.join(root, 'src'))) {
    assert.ok(!read(path.relative(root, file)).includes('Start a new comparison'), file);
  }
  assert.ok(!read('README.md').includes('Start a new comparison'));
});

test('versions and names agree', () => {
  const pkg = json('package.json');
  assert.equal(pkg.version, '0.1.0');
  assert.equal(json('manifest.json').version, '0.1.0');
});

test('Q1: no server.json until the npm package is published (it would point at a package that 404s)', () => {
  assert.equal(fs.existsSync(path.join(root, 'server.json')), false);
  assert.ok(!json('package.json').files.includes('server.json'));
});

test('manifest lists exactly the four tools and its icon exists', () => {
  const manifest = json('manifest.json');
  assert.deepEqual(
    manifest.tools.map((t) => t.name).sort(),
    ['get_comparison', 'list_models', 'quote_comparison', 'submit_comparison'],
  );
  assert.ok(fs.existsSync(path.join(root, manifest.icon)));
});

test('every test file is part of npm test', () => {
  const script = json('package.json').scripts.test;
  for (const f of fs.readdirSync(path.join(root, 'test')).filter((n) => n.endsWith('.test.mjs'))) {
    assert.ok(script.includes(`test/${f}`), f);
  }
});

test('README covers install, key, tools and credits', () => {
  const readme = read('README.md');
  for (const s of [
    'npx -y github:pixzoo/pixzoo-mcp', 'PIXZOO_API_KEY', 'https://pixzoo.ai/openapi/#apikey',
    'list_models', 'quote_comparison', 'submit_comparison', 'get_comparison',
    'credits', 'generate_media', 'assets/screenshot.png',
  ]) assert.ok(readme.includes(s), s);
  assert.ok(!/已退回|\brefunded\b/i.test(readme));
});

test('llms-install mentions the key variable', () => {
  assert.ok(read('llms-install.md').includes('PIXZOO_API_KEY'));
});

test('no key-like strings anywhere in the repository', () => {
  for (const file of walk(root)) {
    const buf = fs.readFileSync(file);
    if (buf.includes(0)) continue;
    assert.ok(!/sk-[A-Za-z0-9]{20,}/.test(buf.toString('utf8')), file);
  }
});

test('W1 / W3 / K3: README credit rules, install prerequisites and config warning', () => {
  const readme = read('README.md');
  const credits = readme.slice(readme.indexOf('## Credits'), readme.indexOf('## Install'));
  // W1: separate generation only after failed / rejected / not submitted, never for unknown outcomes.
  assert.ok(credits.includes('task failed'));
  assert.ok(credits.includes('rejected'));
  assert.ok(credits.includes('not submitted'));
  assert.ok(credits.includes("If a model's outcome is unknown, do not generate it again; check your task history at https://pixzoo.ai/activity/ai-tasks/."));
  assert.ok(!/fails or was not submitted in time/.test(credits));
  // W3: git is needed for the GitHub install; Windows Claude Desktop note.
  const install = readme.slice(readme.indexOf('## Install'));
  assert.ok(install.includes('git --version'));
  assert.ok(/npm[^\n]*coming soon/i.test(install));
  assert.ok(install.includes('"command": "cmd"'));
  assert.ok(install.includes('"args": ["/c", "npx", "-y", "github:pixzoo/pixzoo-mcp"]'));
  // K3: one sentence about not committing project config files that contain the key.
  assert.ok(/do not commit[^.]*config[^.]*key/i.test(readme));
});

test('G3: README says a separate generation after a failed task is new and spends credits again', () => {
  const readme = read('README.md');
  const credits = readme.slice(readme.indexOf('## Credits'), readme.indexOf('## Install'));
  assert.ok(/new generation[^.]*spends credits again/.test(credits), credits);
});

// ---------- fifth pre-push review: P4 ----------

test('P4: install docs never have the agent ask for the key in chat; the user sets it, then the agent verifies', () => {
  for (const file of ['llms-install.md', 'README.md']) {
    const text = read(file);
    assert.ok(!/ask the user for it/i.test(text), file);
    assert.ok(text.includes('https://pixzoo.ai/openapi/#apikey'), file);
    assert.match(text, /sets? `?PIXZOO_API_KEY`? in (their|your) MCP client's (configuration|config)/i, file);
    assert.match(text, /never ask for, print or store the (API )?key/i, file);
    assert.match(text, /verify[^.]*`list_models`[^.]*`quote_comparison`/i, file);
  }
});
