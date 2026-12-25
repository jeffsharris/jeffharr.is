import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import {
  getReadLaterItem, getReadLaterRow, readLaterRowToItem
} from '../functions/api/content-library/read-later-store.js';

test('a single item read includes the newest generated cover without changing partial rows', async t => {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  sqlite.exec(readFileSync(new URL('../migrations/0001_content_library.sql', import.meta.url), 'utf8'));
  sqlite.exec(`
    INSERT INTO items (id, kind, canonical_key, title, created_at, updated_at) VALUES
      ('a', 'article', 'key-a', 'First', '1', '1'), ('b', 'article', 'key-b', 'Second', '1', '1'),
      ('', 'article', 'empty-key', 'Empty ID', '1', '1');
    INSERT INTO list_entries (id, item_id, list_id, status, added_at, updated_at) VALUES
      ('one', 'a', 'lst_read_later', 'active', '1', '1'),
      ('two', 'b', 'lst_read_later', 'active', '1', '1'),
      ('empty', '', 'lst_read_later', 'active', '1', '1');
    INSERT INTO assets (id, item_id, role, kind, created_at, updated_at) VALUES
      ('new', 'a', 'generated_cover', 'image', '1', '3'),
      ('tie', 'a', 'generated_cover', 'image', '1', '3'),
      ('old', 'a', 'generated_cover', 'image', '2', '2'),
      ('other', 'a', 'thumbnail', 'image', '4', '4'),
      ('orphan', '', 'generated_cover', 'image', '5', '5');
  `);
  const queries = [];
  const db = {
    prepare(sql) {
      queries.push(sql);
      return { bind: (...args) => ({ first: async () => sqlite.prepare(sql).get(...args) || null }) };
    }
  };

  const item = await getReadLaterItem(db, 'one');
  assert.deepEqual(item.cover, { updatedAt: '3' });
  assert.equal(queries.length, 1);
  assert.equal(Object.hasOwn(await getReadLaterItem(db, 'two'), 'cover'), false);
  assert.equal(queries.length, 2);
  assert.equal(await getReadLaterItem(db, 'missing'), null);
  assert.equal(queries.length, 3);
  assert.equal(Object.hasOwn(await getReadLaterItem(db, 'empty'), 'cover'), false);

  const partial = await getReadLaterRow(db, 'one');
  assert.doesNotMatch(queries.at(-1), /generated_cover/);
  assert.equal(Object.hasOwn(partial, 'cover_updated_at'), false);
  assert.deepEqual(await readLaterRowToItem(db, partial), item);
});
