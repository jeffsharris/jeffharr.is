import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { readFile, access, mkdtemp } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('public build excludes private project files and bundles complete collections', async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'site-build-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const output = join(scratch, 'dist');
  execFileSync(process.execPath, ['scripts/build-site.mjs', '--new-output', output]);
  for (const path of ['.env.1password', 'AGENTS.md', 'notes', 'tests', 'scripts', 'workers', 'functions', 'node_modules', 'package.json']) {
    await assert.rejects(access(join(output, path)), { code: 'ENOENT' });
  }
  const manifest = JSON.parse(await readFile('poems/manifest.json', 'utf8'));
  const collection = JSON.parse(await readFile(join(output, 'poems/collection.json'), 'utf8'));
  assert.equal(collection.poems.length, new Set([...manifest.memorized, ...manifest.learning]).size);
  for (const poem of collection.poems) {
    const markdown = await readFile(`poems/content/${poem.slug}.md`, 'utf8');
    assert.ok(markdown.includes(poem.content));
    assert.equal(poem.image, manifest.images[poem.slug]);
  }
  const counts = JSON.parse(await readFile(join(output, 'dharma/counts.json'), 'utf8'));
  assert.deepEqual(Object.keys(counts).sort(), ['brensilver', 'burbea', 'watts']);
  for (const [corpus, count] of Object.entries(counts)) {
    const data = JSON.parse(await readFile(`dharma/${corpus}/talks.json`, 'utf8'));
    assert.equal(count, (Array.isArray(data) ? data : data.talks || data.items).length);
  }
  assert.throws(() => execFileSync(process.execPath, ['scripts/build-site.mjs', '--new-output', output], {
    stdio: 'pipe'
  }), /EEXIST/);
});
