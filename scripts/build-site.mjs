import { cp, mkdir, readdir, rm } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { indexPaths, writeCollectionIndexes } from './build-collection-indexes.mjs';

const root = new URL('../', import.meta.url);
const isolated = process.argv[2] === '--new-output';
const output = isolated ? pathToFileURL(resolve(process.argv[3]) + sep) : new URL('dist/', root);
if (!isolated) {
  await writeCollectionIndexes(root);
  await rm(output, { recursive: true, force: true });
}
// An explicitly requested output must be new. Never remove an existing directory.
await mkdir(output);
// Only public assets enter the deployment; never publish the repository root.
const publicDirectories = ['css', 'dharma', 'images', 'js', 'poems', 'quotes', 'read-later', 'share', 'share-assets', 'trainingimages'];
const publicFiles = ['_headers', '_redirects', '_routes.json', 'apple-touch-icon.png', 'favicon.ico', 'favicon.gif'];
const htmlFiles = (await readdir(root)).filter(name => name.endsWith('.html'));
for (const name of [...publicDirectories, ...publicFiles, ...htmlFiles]) {
  await cp(new URL(name, root), new URL(name, output), {
    recursive: true,
    filter: source => !(isolated && indexPaths.has(source))
      && !source.split('/').some(part => part.startsWith('.') && part !== '.')
  });
}
if (isolated) await writeCollectionIndexes(output);
console.log(isolated ? 'Built public assets in the new directory.' : 'Built public assets in dist/.');
