import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import {
  createReadLaterItemStore, saveReadLaterItem, updateReadLaterCompatibilityState
} from '../functions/api/content-library/read-later-store.js';

async function fixture(t) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  sql.exec(readFileSync(new URL('../migrations/0001_content_library.sql', import.meta.url), 'utf8'));
  const calls = [];
  const db = {
    prepare(query) {
      const statement = sql.prepare(query);
      return { bind: (...args) => ({
        first() { calls.push('read'); return statement.get(...args) || null; },
        run() { calls.push('write'); return statement.run(...args); },
        execute: () => statement.run(...args)
      }) };
    },
    batch(statements) {
      calls.push('batch');
      return statements.map(statement => statement.execute());
    }
  };
  const { item } = await saveReadLaterItem(db, { url: 'https://example.com/page', title: 'Original' });
  calls.length = 0;
  return { db, sql, calls, store: createReadLaterItemStore(db), item };
}

test('runtime saves replace every state field without reloading the item or cover', async t => {
  const { store, item, calls, sql } = await fixture(t);
  const state = () => sql.prepare('SELECT * FROM read_state WHERE entry_id = ?').get(item.id);
  const snapshot = {
    ...item, title: 'Edited', read: true, readAt: '2026-01-02T03:04:05.000Z',
    progress: { scrollRatio: 0 }, kindle: { status: 'queued' },
    coverSync: { queued: false }, pushChannels: { ios: { enabled: false } }
  };
  assert.equal(await store.saveItem(snapshot), true);
  assert.deepEqual(calls, ['read', 'batch', 'write']);
  const saved = await store.getItem(item.id);
  for (const field of ['title', 'read', 'readAt', 'progress', 'kindle', 'coverSync', 'pushChannels']) {
    assert.deepEqual(saved[field], snapshot[field], field);
  }
  assert.equal(state().progress_ratio, 0);
  assert.equal(state().kindle_status, 'queued');

  await store.saveItem({ id: item.id, read: false, readAt: snapshot.readAt, progress: null, kindle: false });
  const cleared = state();
  assert.equal(cleared.read_at, null);
  assert.equal(cleared.progress_ratio, null);
  assert.equal(cleared.kindle_status, null);
  for (const field of ['progress_json', 'kindle_json', 'cover_sync_json', 'push_channels_json']) {
    assert.equal(cleared[field], '{}', field);
  }
  assert.equal((await store.getItem(item.id)).read, false);
});

test('partial updates still merge omitted fields and return the refreshed item', async t => {
  const { db, store, item } = await fixture(t);
  await store.saveItem({ ...item, read: true, progress: { scrollRatio: 0.5 }, kindle: { status: 'queued' } });
  const updated = await updateReadLaterCompatibilityState(db, item.id, { kindle: null });
  assert.equal(updated.read, true);
  assert.equal(updated.progress.scrollRatio, 0.5);
  assert.deepEqual(updated.kindle, {});
});

test('runtime saves reject missing and out-of-list entries without writing', async t => {
  const { store, item, calls, sql } = await fixture(t);
  assert.equal(await store.saveItem({}), false);
  assert.equal(await store.saveItem({ id: 'unknown' }), false);
  sql.exec("UPDATE list_entries SET list_id = 'lst_starred'");
  assert.equal(await store.saveItem(item), false);
  assert.deepEqual(calls, ['read', 'read']);
});

test('runtime saves propagate errors from both write stages', async t => {
  const { store, item, calls, sql } = await fixture(t);
  sql.exec("CREATE TRIGGER fail_batch BEFORE UPDATE ON list_entries BEGIN SELECT RAISE(ABORT, 'batch failure'); END");
  await assert.rejects(store.saveItem(item), /batch failure/);
  assert.deepEqual(calls, ['read', 'batch']);
  sql.exec("DROP TRIGGER fail_batch; CREATE TRIGGER fail_state BEFORE INSERT ON read_state BEGIN SELECT RAISE(ABORT, 'state failure'); END");
  await assert.rejects(store.saveItem({ ...item, title: 'Changed', read: true }), /state failure/);
  assert.equal(sql.prepare('SELECT title FROM items').get().title, 'Changed');
  assert.equal(sql.prepare('SELECT read_at FROM read_state').get().read_at, null);
});
