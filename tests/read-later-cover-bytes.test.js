import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { onRequest } from '../functions/api/read-later/cover.js';

function fixture(t) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  sql.exec(readFileSync(new URL('../migrations/0001_content_library.sql', import.meta.url), 'utf8'));
  sql.exec(`
    INSERT INTO items (id, kind, canonical_key, title, created_at, updated_at)
      VALUES ('article', 'article', 'example', 'Article', '1', '1');
    INSERT INTO list_entries (id, item_id, list_id, status, added_at, updated_at) VALUES
      ('read', 'article', 'lst_read_later', 'done', '1', '2'),
      ('star', 'article', 'lst_starred', 'active', '1', '2');
    INSERT INTO assets (id, item_id, role, kind, r2_key, mime_type, created_at, updated_at) VALUES
      ('old', 'article', 'generated_cover', 'image', 'old.png', 'image/png', '1', '1'),
      (NULL, 'article', 'generated_cover', 'image', 'new.jpg', 'image/jpeg', '1', '2'),
      ('other', 'article', 'thumbnail', 'image', 'thumb.png', 'image/png', '1', '3');
  `);
  const calls = [];
  const env = {
    CONTENT_DB: {
      prepare(query) {
        calls.push('db');
        const statement = sql.prepare(query);
        return { bind: (...args) => ({ first: () => statement.get(...args) || null }) };
      }
    },
    CONTENT_ASSETS: {
      async get(key) {
        calls.push(key);
        return { arrayBuffer: async () => new TextEncoder().encode(key).buffer };
      }
    }
  };
  return { sql, env, calls };
}

function request(env, id) {
  return onRequest({ env, request: new Request('https://example.org/api/read-later/cover?id=' + encodeURIComponent(id)) });
}

test('cover requests scope the newest asset to a Read Later entry in one query', async t => {
  const { env, calls } = fixture(t);
  const response = await request(env, ' read ');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'image/jpeg');
  assert.equal(response.headers.get('cache-control'), 'public, max-age=86400');
  assert.equal(await response.text(), 'new.jpg');
  assert.deepEqual(calls, ['db', 'new.jpg']);
  for (const id of ['star', 'article', 'missing']) {
    assert.equal((await request(env, id)).status, 404);
  }
  assert.deepEqual(calls, ['db', 'new.jpg', 'db', 'db', 'db']);
});

test('a missing key on the latest cover never falls back to an older object', async t => {
  const { sql, env, calls } = fixture(t);
  sql.exec("UPDATE assets SET r2_key = NULL WHERE r2_key = 'new.jpg'");
  const response = await request(env, 'read');
  assert.equal(response.status, 404);
  assert.equal(response.headers.get('cache-control'), 'public, max-age=300');
  assert.deepEqual(calls, ['db']);
});

test('either injected store retains the original item to asset handoff', async t => {
  const { env, calls } = fixture(t);
  const items = { async getItem(id) { calls.push(id); return { itemId: 'article' }; } };
  const assets = { async getCoverBytes(id) { return { bytes: 'custom ' + id }; } };
  const both = { READ_LATER_ITEM_STORE: items, READ_LATER_ASSET_STORE: assets };
  assert.equal(await (await request({ ...env, READ_LATER_ITEM_STORE: items }, 'custom')).text(), 'new.jpg');
  assert.deepEqual(calls, ['custom', 'db', 'new.jpg']);
  assert.equal(await (await request({ ...env, READ_LATER_ASSET_STORE: assets }, 'read')).text(), 'custom article');
  assert.equal(await (await request(both, 'custom')).text(), 'custom article');
  assert.equal((await request({ READ_LATER_ITEM_STORE: items }, 'read')).headers.get('cache-control'), 'no-store');
});
