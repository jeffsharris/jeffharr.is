import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { removeFavorite } from '../functions/api/content-library/list-store.js';

function fixture(t) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  sql.exec(readFileSync(new URL('../migrations/0001_content_library.sql', import.meta.url), 'utf8'));
  sql.exec(`
    INSERT INTO items (id, kind, canonical_key, title, created_at, updated_at)
      VALUES ('verse', 'poem', 'poem:verse', 'Verse', '1', '1');
    INSERT INTO list_entries (id, list_id, item_id, status, note, added_at, updated_at) VALUES
      ('star', 'lst_starred', 'verse', 'active', 'keep', '1', '2'),
      ('later', 'lst_read_later', 'verse', 'active', NULL, '1', '2');
  `);
  const calls = [];
  const db = {
    prepare(query) {
      const statement = sql.prepare(query);
      return { bind: (...args) => ({
        first() { calls.push('read'); return statement.get(...args) || null; },
        run() { calls.push('write'); return statement.run(...args); }
      }) };
    }
  };
  return { sql, calls, remove: payload => removeFavorite({ db, payload, env: {} }) };
}

test('removing a favorite by ID looks up just the list and joined entry', async t => {
  const { sql, calls, remove } = fixture(t);
  const entry = sql.prepare("SELECT * FROM list_entries WHERE id = 'star'").get();
  const result = await remove({ itemId: ' verse ' });
  assert.equal(result.status, 200);
  assert.deepEqual({ ...result.entry }, { ...entry, canonical_key: 'poem:verse' });
  assert.deepEqual(sql.prepare('SELECT id FROM list_entries').all().map(row => row.id), ['later']);
  assert.equal((await remove({ itemId: 'verse' })).status, 404);
  assert.deepEqual(calls, ['read', 'read', 'write', 'read', 'read']);
});

test('a truthy item ID takes precedence over a valid reference even after trimming', async t => {
  const { remove } = fixture(t);
  const ref = { kind: 'poem', slug: 'verse' };
  for (const itemId of ['  ', 'missing']) {
    assert.deepEqual(await remove({ itemId, ref }), { ok: false, status: 404, error: 'Favorite not found' });
  }
  assert.equal((await remove({ itemId: '', ref })).entry.id, 'star');
});
