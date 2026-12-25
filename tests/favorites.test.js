import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  addFavorite,
  listFavoriteStates,
  removeFavorite
} from '../functions/api/content-library/list-store.js';
import { onRequest as favoriteStateRequest } from '../functions/api/favorites/state.js';
import { onRequest as publicFavoriteStateRequest } from '../functions/api/public/favorites/state.js';
import {
  poemCanonicalKey,
  sharePageCanonicalKey
} from '../functions/api/content-library/resolve.js';
import { onRequest as listIndexRequest } from '../functions/api/lists.js';
import { onRequest as listDetailRequest } from '../functions/api/lists/[slug].js';

test('favorite canonical keys are stable for local content refs', () => {
  assert.equal(sharePageCanonicalKey('p_abc123'), 'share_page:p_abc123');
  assert.equal(poemCanonicalKey('wild-geese'), 'poem:wild-geese');
});

test('addFavorite is idempotent and preserves the original added date', async (t) => {
  const db = createFavoritesDb(t);

  const first = await addFavorite({
    db,
    payload: { itemId: 'itm_1' },
    env: {},
    requestUrl: 'https://jeffharr.is/read-later/'
  });
  const firstAddedAt = first.entry.added_at;

  const second = await addFavorite({
    db,
    payload: { itemId: 'itm_1' },
    env: {},
    requestUrl: 'https://jeffharr.is/read-later/'
  });

  assert.equal(first.status, 201);
  assert.equal(second.status, 200);
  assert.equal(second.duplicate, true);
  assert.equal(second.entry.id, first.entry.id);
  assert.equal(second.entry.added_at, firstAddedAt);
  assert.equal(db.sqlite.prepare('SELECT COUNT(*) AS total FROM list_entries').get().total, 1);
});

test('favorite state and removal leave the underlying item intact', async (t) => {
  const db = createFavoritesDb(t);
  await addFavorite({
    db,
    payload: { itemId: 'itm_1' },
    env: {},
    requestUrl: 'https://jeffharr.is/read-later/'
  });

  const states = await listFavoriteStates({
    db,
    refs: [{ key: 'example', itemId: 'itm_1' }],
    env: {}
  });
  assert.equal(states[0].favorited, true);
  assert.equal(states[0].itemId, 'itm_1');

  const removed = await removeFavorite({
    db,
    payload: { itemId: 'itm_1' },
    env: {}
  });
  assert.equal(removed.ok, true);
  assert.equal(db.sqlite.prepare('SELECT COUNT(*) AS total FROM list_entries').get().total, 0);
  assert.equal(db.sqlite.prepare("SELECT id FROM items WHERE id = 'itm_1'").get().id, 'itm_1');
});

test('favorite state API is public read-only', async (t) => {
  const db = createFavoritesDb(t);
  await addFavorite({
    db,
    payload: { itemId: 'itm_1' },
    env: {},
    requestUrl: 'https://jeffharr.is/read-later/'
  });

  const response = await favoriteStateRequest({
    request: new Request('https://jeffharr.is/api/favorites/state', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refs: [{ key: 'example', itemId: 'itm_1' }] })
    }),
    env: { CONTENT_DB: db }
  });
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.authenticated, false);
  assert.equal(body.states[0].favorited, true);
  assert.equal(body.states[0].itemId, 'itm_1');
});

test('public favorite state alias returns read-only state outside protected favorites routes', async (t) => {
  const db = createFavoritesDb(t);
  await addFavorite({
    db,
    payload: { itemId: 'itm_1' },
    env: {},
    requestUrl: 'https://jeffharr.is/read-later/'
  });

  const response = await publicFavoriteStateRequest({
    request: new Request('https://jeffharr.is/api/public/favorites/state', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        refs: [{ key: 'example', itemId: 'itm_1' }]
      })
    }),
    env: { CONTENT_DB: db }
  });
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal('authenticated' in body, false);
  assert.equal('user' in body, false);
  assert.equal(body.states[0].favorited, true);
  assert.equal(body.states[0].itemId, 'itm_1');
});

test('public favorite state resolves Dharma refs in bulk without static talk lookup', async (t) => {
  const db = createFavoritesDb(t);
  db.sqlite.prepare(
    `INSERT INTO items (id, kind, canonical_key, canonical_url, source_url, title, extra_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    'itm_dharma_1', 'dharma_talk', 'dharma_talk:burbea:Dharma Seed:62457',
    'https://jeffharr.is/dharma/burbea/talks/dharmaseed-62457/',
    'https://dharmaseed.org/talks/62457/', 'Perfection',
    JSON.stringify({ corpus: 'burbea', sourceId: '62457' }), '2026', '2026'
  );
  db.sqlite.prepare(
    'INSERT INTO list_entries (id, list_id, item_id, status, added_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
  ).run('fav_dharma_1', 'lst_starred', 'itm_dharma_1', 'active', '2026', '2026');

  const response = await publicFavoriteStateRequest({
    request: new Request('https://jeffharr.is/api/public/favorites/state', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        refs: [
          {
            key: 'dharma_talk:burbea:dharmaseed-62457',
            ref: { kind: 'dharma_talk', corpus: 'burbea', id: 'dharmaseed-62457' }
          },
          {
            key: 'dharma_talk:burbea:dharmaseed-99999',
            ref: { kind: 'dharma_talk', corpus: 'burbea', id: 'dharmaseed-99999' }
          }
        ]
      })
    }),
    env: { CONTENT_DB: db }
  });
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.states[0].favorited, true);
  assert.equal(body.states[1].favorited, false);
});

test('list index hides private starred list for anonymous visitors', async (t) => {
  const db = createFavoritesDb(t);
  const response = await listIndexRequest({
    request: new Request('https://jeffharr.is/api/lists'),
    env: { CONTENT_DB: db }
  });
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.deepEqual(body.lists.map((list) => list.slug), ['read-later']);
});

test('private starred list details require authentication', async (t) => {
  const db = createFavoritesDb(t);
  const response = await listDetailRequest({
    request: new Request('https://jeffharr.is/api/lists/starred'),
    env: { CONTENT_DB: db },
    params: { slug: 'starred' }
  });

  assert.equal(response.status, 401);
});

test('mixed favorite states preserve order, aliases and unstarred privacy', async (t) => {
  const db = createFavoritesDb(t);
  db.sqlite.exec(`
    INSERT INTO items (id, kind, canonical_key, title, created_at, updated_at) VALUES
      ('itm_2', 'poem', 'poem:verse', 'Verse', '2026', '2026'),
      ('itm_3', 'share_page', 'share_page:story', 'Story', '2026', '2026');
    INSERT INTO list_entries (id, list_id, item_id, status, added_at, updated_at) VALUES
      ('fav_2', 'lst_starred', 'itm_2', 'active', 'added', 'updated'),
      ('other_3', 'lst_read_later', 'itm_3', 'active', 'added', 'updated');
  `);
  const refs = [
    { itemId: ' itm_2 ' },
    { ref: { kind: 'share_page', slug: 'story' } },
    { key: 'custom', ref: { kind: 'poem', id: 'verse' } },
    { itemId: 'itm_3' },
    { itemId: 'missing' },
    { ref: { kind: 'poem', slug: 'missing' } },
    {},
    { itemId: 'itm_2' }
  ];
  const states = await listFavoriteStates({ db, refs, env: {} });
  const starred = {
    key: 'poem:verse', itemId: 'itm_2', canonicalKey: 'poem:verse',
    favorited: true, entryId: 'fav_2', addedAt: 'added', updatedAt: 'updated'
  };
  const empty = {
    key: '', itemId: null, canonicalKey: null,
    favorited: false, entryId: null, addedAt: null, updatedAt: null
  };
  assert.deepEqual(states, [
    starred,
    { ...empty, key: 'share_page:story', canonicalKey: 'share_page:story' },
    { ...starred, key: 'custom' },
    { ...empty, key: 'share_page:story', canonicalKey: 'share_page:story', itemId: 'itm_3' },
    { ...empty, key: 'missing', itemId: 'missing' },
    { ...empty, key: 'poem:missing', canonicalKey: 'poem:missing' },
    empty,
    starred
  ]);
  assert.equal(db.bindCounts.length, 3);
});

test('favorite state batches 1,000 unique lookups and ignores excess refs', async (t) => {
  const db = createFavoritesDb(t);
  const refs = Array.from({ length: 1001 }, (_, i) => ({ itemId: 'row_' + i }));
  refs[999] = { itemId: 'itm_1' };
  const response = await publicFavoriteStateRequest({
    request: new Request('https://example.test/api/public/favorites/state', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refs })
    }),
    env: { CONTENT_DB: db }
  });
  const { states } = await response.json();
  assert.equal(states.length, 1000);
  assert.equal(states[0].itemId, 'row_0');
  assert.equal(states[999].canonicalKey, 'article:url:https://example.com/');
  assert.ok(db.bindCounts.length <= 17);
  assert.ok(Math.max(...db.bindCounts) <= 65);
});

test('repeated poem lookups share a query and keep their individual keys', async (t) => {
  const db = createFavoritesDb(t);
  const refs = Array.from({ length: 1000 }, (_, i) => ({
    key: 'control_' + i, ref: { kind: 'poem', slug: 'verse' }
  }));
  const states = await listFavoriteStates({ db, refs, env: {} });
  assert.deepEqual(states.map((state) => state.key), refs.map((ref) => ref.key));
  assert.deepEqual(db.bindCounts, [1, 2]);
});

function createFavoritesDb(t) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  sqlite.exec(readFileSync(new URL('../migrations/0001_content_library.sql', import.meta.url), 'utf8'));
  sqlite.prepare(
    'INSERT INTO items (id, kind, canonical_key, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
  ).run('itm_1', 'article', 'article:url:https://example.com/', 'Example', '2026', '2026');
  const bindCounts = [];
  return {
    sqlite,
    bindCounts,
    prepare(sql) {
      const statement = sqlite.prepare(sql);
      const bind = (...args) => {
        bindCounts.push(args.length);
        return {
          first: async () => statement.get(...args) || null,
          all: async () => ({ results: statement.all(...args) }),
          run: async () => statement.run(...args)
        };
      };
      return { bind, all: () => bind().all() };
    }
  };
}
