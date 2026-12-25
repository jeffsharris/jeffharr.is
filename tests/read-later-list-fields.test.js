import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { listReadLaterItems } from '../functions/api/content-library/read-later-store.js';

test('the list loads joined documents, thumbnails and state without unused row metadata', async t => {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  sql.exec(readFileSync(new URL('../migrations/0001_content_library.sql', import.meta.url), 'utf8'));
  sql.exec(`
    INSERT INTO items (id, kind, canonical_key, title, source_url, summary, primary_asset_id, thumbnail_asset_id,
                       created_at, updated_at) VALUES
      ('a', 'article', 'key-a', 'Article', 'https://example.org/a', 'About A', 'pdf', 'preview', '1', '1'),
      ('b', 'article', 'key-b', 'Second', 'https://example.org/b', NULL, NULL, NULL, '2', '2');
    INSERT INTO list_entries (id, item_id, list_id, status, added_at, updated_at, note) VALUES
      ('old', 'a', 'lst_read_later', 'done', '1', '3', 'unused note'),
      ('new', 'b', 'lst_read_later', 'active', '2', '2', NULL),
      ('other', 'b', 'lst_starred', 'active', '3', '3', NULL);
    INSERT INTO assets (id, item_id, role, kind, mime_type, url, created_at, updated_at) VALUES
      ('pdf', 'a', 'original_pdf', 'file', 'application/pdf', NULL, '1', '1'),
      ('preview', 'a', 'preview', 'image', 'image/png', 'https://example.org/art', '1', '1'),
      ('cover', 'a', 'generated_cover', 'image', 'image/png', NULL, '2', '3');
    INSERT INTO read_state (entry_id, progress_json, push_channels_json, updated_at)
      VALUES ('old', '{"scrollRatio":0.4}', '{"ios":{"status":"sent"}}', '3');
  `);

  const reads = [];
  const db = { prepare(query) {
    return { bind: (...args) => ({ all() {
      const results = sql.prepare(query).all(...args);
      reads.push(results);
      return { results };
    } }) };
  } };
  const items = await listReadLaterItems(db);
  assert.deepEqual(items.map(item => [item.id, item.read]), [['new', false], ['old', true]]);
  assert.equal(items[0].originalDocumentUrl, null);
  assert.equal(items[1].url, 'https://example.org/a');
  assert.equal(items[1].description, 'About A');
  assert.equal(items[1].originalDocumentUrl, '/api/read-later/document?id=old');
  assert.equal(items[1].thumbnailUrl, 'https://example.org/art');
  assert.deepEqual(items[1].cover, { updatedAt: '3' });
  assert.deepEqual(items[1].progress, { scrollRatio: 0.4 });
  assert.deepEqual(items[1].pushChannels, { ios: { status: 'sent' } });
  assert.equal(reads.length, 1);
  for (const field of ['position', 'note', 'entry_updated_at', 'entry_extra_json', 'canonical_key',
    'subtitle', 'published_at', 'language', 'thumbnail_asset_id', 'primary_asset_id']) {
    assert.equal(Object.hasOwn(reads[0][0], field), false, field);
  }
});
