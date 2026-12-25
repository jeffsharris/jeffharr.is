import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { getAssetByRole } from '../functions/api/content-library/db.js';
import { loadShareItem, saveShareItemToContentLibrary } from '../functions/api/content-library/share-store.js';

function fixture(t) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  for (const file of ['0001_content_library.sql', '0002_share_events.sql']) {
    sql.exec(readFileSync(new URL('../migrations/' + file, import.meta.url), 'utf8'));
  }
  const reads = [];
  const db = {
    prepare(query) {
      const statement = sql.prepare(query);
      return { bind: (...args) => ({
        first() { reads.push(query); return statement.get(...args) || null; },
        run() { return statement.run(...args); }
      }) };
    },
    batch(statements) { return statements.map(statement => statement.run()); }
  };
  const asset = sql.prepare(`INSERT INTO assets
    (id, item_id, role, kind, url, mime_type, duration_seconds, created_at, updated_at)
    VALUES (?, ?, ?, 'media', ?, ?, ?, '1', ?)`);
  const media = { audioUrl: 'fallback', audioType: 'previous', durationSeconds: 99, episode: 7 };
  for (const id of ['item', '']) {
    sql.prepare(`INSERT INTO items (id, kind, canonical_key, title, extra_json, created_at, updated_at)
      VALUES (?, 'article', ?, 'Title', ?, '1', '1')`).run(id, 'key-' + id, JSON.stringify({ media }));
    sql.prepare(`INSERT INTO share_details (item_id, share_slug, render_kind, created_at, updated_at)
      VALUES (?, ?, 'article', '1', '1')`).run(id, id || 'empty');
  }
  return { db, reads, sql, media, asset };
}

test('one share lookup keeps each latest asset together, including tied timestamps and null IDs', async t => {
  const { db, reads, asset } = fixture(t);
  asset.run('old', 'item', 'audio', 'old', 'old', 8, '1');
  asset.run(null, 'item', 'audio', 'new', null, 0, '3');
  asset.run('z', 'item', 'thumbnail', 'first', null, null, '2');
  asset.run('a', 'item', 'thumbnail', 'second', null, null, '2');
  const thumbnail = await getAssetByRole(db, 'item', 'thumbnail');
  reads.length = 0;
  const item = await loadShareItem(db, 'item');
  assert.equal(item.imageUrl, thumbnail.url);
  assert.deepEqual(item.media, { audioUrl: 'new', audioType: null, durationSeconds: 0, episode: 7 });
  assert.equal(reads.length, 1);
});

test('absent or blank latest media retains the original fallback fields', async t => {
  const { db, reads, media, asset } = fixture(t);
  assert.equal(await loadShareItem(db, 'missing'), null);
  assert.deepEqual((await loadShareItem(db, 'item')).media, media);
  for (const role of ['audio', 'thumbnail']) {
    asset.run('old-' + role, 'item', role, 'old', 'old', 8, '1');
    asset.run('new-' + role, 'item', role, role === 'audio' ? '' : null, 'new', 9, '2');
    asset.run('empty-' + role, '', role, 'other', 'other', 10, '3');
  }
  for (const slug of ['item', 'empty']) {
    const item = await loadShareItem(db, slug);
    assert.equal(item.imageUrl, '');
    assert.deepEqual(item.media, media);
  }
  assert.equal(reads.length, 4);
});

test('saving a share still returns the complete item without reading assets before the write', async t => {
  const { db, reads, sql } = fixture(t);
  const sourceUrl = 'https://example.org/episode';
  const item = {
    id: 'saved', type: 'podcast_episode', title: 'Episode', imageUrl: sourceUrl + '.jpg',
    media: { audioUrl: sourceUrl + '.mp3', audioType: 'audio/mpeg', durationSeconds: 123 }
  };
  for (const count of [1, 2]) {
    reads.length = 0;
    const saved = await saveShareItemToContentLibrary({ db, item, sourceUrl });
    assert.equal(saved.id, item.id);
    assert.equal(saved.shareCount, count);
    assert.equal(saved.imageUrl, item.imageUrl);
    assert.deepEqual(saved.media, item.media);
    const pages = reads.filter(query => query.includes('FROM share_details'));
    assert.equal(pages.length, 2);
    assert.doesNotMatch(pages[0], /assets/);
    assert.equal(reads.at(-1), pages[1]);
  }
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM share_events').get().n, 2);
});
