import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { onRequest } from '../functions/api/read-later/reader.js';

const article = { contentHtml: '<p>' + 'example '.repeat(64) + '</p>', wordCount: 1 };

function fixture(t) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  sql.exec(readFileSync(new URL('../migrations/0001_content_library.sql', import.meta.url), 'utf8'));
  sql.exec(`
    INSERT INTO items (id, kind, canonical_key, title, source_url, created_at, updated_at)
      VALUES ('article', 'article', 'key', '', 'https://example.org/essay', '1', '2');
    INSERT INTO list_entries (id, item_id, list_id, status, added_at, updated_at) VALUES
      ('read', 'article', 'lst_read_later', 'done', '1', '2'),
      ('star', 'article', 'lst_starred', 'active', '1', '2');
    INSERT INTO assets (id, item_id, role, kind, r2_key, created_at, updated_at) VALUES
      ('old', 'article', 'reader_html', 'document', 'old.json', '1', '1'),
      (NULL, 'article', 'reader_html', 'document', 'new.json', '1', '2'),
      ('cover', 'article', 'generated_cover', 'image', 'cover.png', '1', '3');
  `);
  const calls = [];
  const env = {
    CONTENT_DB: {
      prepare(query) {
        const statement = sql.prepare(query);
        return { bind: (...args) => ({ first() {
          calls.push('db');
          return statement.get(...args) || null;
        } }) };
      }
    },
    CONTENT_ASSETS: {
      async get(key) {
        calls.push(key);
        return { json: async () => article };
      }
    }
  };
  return { sql, calls, env };
}

function request(env, query = 'id=read') {
  return onRequest({ env, request: new Request('https://example.org/api/read-later/reader?' + query) });
}

test('ordinary reader opens fetch the newest reader and item in one scoped query', async t => {
  const { env, calls } = fixture(t);
  const response = await request(env);
  const result = await response.json();
  assert.equal(response.headers.get('cache-control'), 'public, max-age=3600');
  assert.deepEqual(result.item, { id: 'read', url: 'https://example.org/essay', title: 'example.org' });
  assert.deepEqual(result.reader, { ...article, wordCount: 64 });
  assert.deepEqual(calls, ['db', 'new.json']);
  assert.equal((await request(env, 'id=star')).status, 404);
  assert.deepEqual(calls, ['db', 'new.json', 'db']);
});

test('a missing latest key takes the ordinary PDF and authorization path', async t => {
  const { sql, env, calls } = fixture(t);
  sql.exec("UPDATE assets SET r2_key = NULL WHERE r2_key = 'new.json'");
  assert.equal((await request(env)).status, 401);
  assert.deepEqual(calls, ['db', 'db']);
});

test('injected item or asset stores still participate in the initial reader load', async t => {
  const { env, calls } = fixture(t);
  const items = { async getItem(id) { return { id, itemId: 'article', title: 'Custom', url: 'https://example.org/' }; } };
  const assets = { async getReader(id) { calls.push(id); return article; } };
  const custom = await request({ ...env, READ_LATER_ITEM_STORE: items }, 'id=custom');
  assert.equal((await custom.json()).item.title, 'Custom');
  assert.deepEqual(calls, ['db', 'new.json']);
  const injected = await request({ ...env, READ_LATER_ASSET_STORE: assets });
  assert.deepEqual((await injected.json()).reader, article);
  assert.deepEqual(calls, ['db', 'new.json', 'db', 'article']);
});

test('forced refresh bypasses the reader cache and requires an authorized user', async t => {
  const { env, calls } = fixture(t);
  assert.equal((await request(env, 'id=read&refresh=1')).status, 401);
  assert.deepEqual(calls, ['db', 'db']);
});
