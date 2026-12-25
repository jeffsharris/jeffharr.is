import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { upsertAsset, upsertItem, upsertListEntry } from '../functions/api/content-library/db.js';

function fixture(t) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  sql.exec(readFileSync(new URL('../migrations/0001_content_library.sql', import.meta.url), 'utf8'));
  const total = sql.prepare('SELECT total_changes() AS n');
  const calls = [];
  const db = {
    prepare(query) {
      const statement = sql.prepare(query);
      return { bind: (...args) => ({
        first() { calls.push('read'); return statement.get(...args) || null; },
        run() {
          calls.push('write');
          const before = total.get().n;
          const results = statement.all(...args);
          return { success: true, results, meta: { changes: total.get().n - before } };
        }
      }) };
    }
  };
  return { db, sql, calls };
}

const item = { id: 'stored', kind: 'article', canonicalKey: 'key', title: 'Original' };
const asset = { id: 'image', itemId: 'stored', role: 'thumbnail', kind: 'image' };
const entry = { id: 'entry', listId: 'lst_starred', itemId: 'stored' };

test('inserts and conflicts return the actual stored rows without a second read', async t => {
  const { db, sql, calls } = fixture(t);
  await upsertItem(db, { ...item, summary: 'keep', createdAt: 'original' });
  const updated = await upsertItem(db, { ...item, id: 'other', title: 'Updated' });
  assert.deepEqual(updated, sql.prepare('SELECT * FROM items').get());
  assert.equal(updated.id, item.id);
  assert.equal(updated.summary, 'keep');
  assert.equal(updated.created_at, 'original');
  await upsertAsset(db, { ...asset, width: 123, height: 42 });
  const image = await upsertAsset(db, { ...asset, height: 0 });
  assert.deepEqual(image, sql.prepare('SELECT * FROM assets').get());
  assert.equal(image.width, 123);
  assert.equal(image.height, 0);
  await upsertListEntry(db, { ...entry, note: 'keep' });
  const favorite = await upsertListEntry(db, { ...entry, id: 'ignored', status: 'done' });
  assert.deepEqual(favorite, sql.prepare('SELECT * FROM list_entries').get());
  assert.equal(favorite.id, entry.id);
  assert.equal(favorite.note, 'keep');
  assert.deepEqual(calls, Array(6).fill('write'));
});

test('a blank key still writes and returns null, and write errors propagate', async t => {
  const { db, sql, calls } = fixture(t);
  assert.equal(await upsertItem(db, { ...item, canonicalKey: '' }), null);
  assert.equal(sql.prepare('SELECT id FROM items').get().id, item.id);
  await assert.rejects(upsertItem(db, { ...item, canonicalKey: null }), /NOT NULL/);
  await assert.rejects(upsertItem(db, item), /UNIQUE/);
  await assert.rejects(upsertListEntry(db, { ...entry, itemId: 'missing' }), /FOREIGN KEY/);
  assert.deepEqual(calls, Array(4).fill('write'));
});

test('additional trigger changes and incomplete adapter results use the original lookup', async t => {
  const { db, sql, calls } = fixture(t);
  sql.exec(`CREATE TRIGGER annotate AFTER INSERT ON items BEGIN
    UPDATE items SET summary = 'after' WHERE id = NEW.id;
  END`);
  assert.equal((await upsertItem(db, item)).summary, 'after');
  const prepare = db.prepare;
  db.prepare = query => ({
    bind(...args) {
      const statement = prepare(query).bind(...args);
      return { ...statement, run() { statement.run(); return { success: true }; } };
    }
  });
  assert.equal((await upsertAsset(db, asset)).id, asset.id);
  assert.equal((await upsertListEntry(db, entry)).id, entry.id);
  assert.deepEqual(calls, ['write', 'read', 'write', 'read', 'write', 'read']);
});
