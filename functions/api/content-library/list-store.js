import {
  getListBySlug,
  getListEntry,
  upsertListEntry
} from './db.js';
import { createRandomId, getNowIso } from './ids.js';
import { resolveContentInput, resolveContentLookup } from './resolve.js';
import { loadStarredDharmaRefs } from '../dharma/starred.js';
import {
  dharmaFavoriteStateKey,
  dharmaIdentityIsStarred,
  dharmaRefIdentity
} from '../dharma/ref.js';

const STARRED_SLUG = 'starred';
const FAVORITE_LOOKUP_BATCH_SIZE = 64;

async function listFavoriteStates({ db, refs = [], env }) {
  const list = await getListBySlug(db, STARRED_SLUG);
  if (!list) return [];

  const dharmaRefs = refs.filter(isDharmaTalkStateRef);
  const starredDharmaRefs = dharmaRefs.length
    ? await loadStarredDharmaRefs(db, dharmaRefs.map((ref) => ref.ref.corpus))
    : null;

  const lookups = await Promise.all(refs.map((ref) => {
    if (isDharmaTalkStateRef(ref)) return null;
    // The bulk query resolves item IDs and membership together.
    if (ref?.itemId) return { itemId: String(ref.itemId).trim() };
    return resolveContentLookup({ db, payload: ref, env });
  }));

  const byId = await loadFavoriteRows(db, list.id, lookups, 'itemId');
  const byKey = await loadFavoriteRows(db, list.id, lookups, 'canonicalKey');
  return lookups.map((lookup, index) => {
    const ref = refs[index];
    if (!lookup) return serializeDharmaFavoriteState(ref, starredDharmaRefs);
    const row = lookup.itemId ? byId.get(lookup.itemId) : byKey.get(lookup.canonicalKey);
    return serializeFavoriteState(ref, lookup, row);
  });
}

async function loadFavoriteRows(db, listId, lookups, field) {
  const keys = [...new Set(lookups.map((lookup) => lookup?.[field]).filter(Boolean))];
  const byId = field === 'itemId';
  const matches = new Map();
  for (let offset = 0; offset < keys.length; offset += FAVORITE_LOOKUP_BATCH_SIZE) {
    const batch = keys.slice(offset, offset + FAVORITE_LOOKUP_BATCH_SIZE);
    const placeholders = batch.map(() => '?').join(', ');
    // Preserve the canonical key for an unstarred item ID. Only the joined
    // list entry can supply an item ID for a canonical-key request.
    const { results } = await db.prepare(
      `SELECT i.id AS lookup_id, i.canonical_key, le.id, le.item_id, le.added_at, le.updated_at
       FROM items i
       LEFT JOIN list_entries le ON le.item_id = i.id AND le.list_id = ?
       WHERE ${byId ? 'i.id' : 'i.canonical_key'} IN (${placeholders})`
    ).bind(listId, ...batch).all();
    for (const row of results) {
      matches.set(byId ? row.lookup_id : row.canonical_key, row);
    }
  }
  return matches;
}

async function addFavorite({ db, payload, env, requestUrl }) {
  const list = await getListBySlug(db, STARRED_SLUG);
  if (!list) {
    return { ok: false, status: 404, error: 'Favorites list not found' };
  }

  const item = await resolveContentInput({
    db,
    payload: { ...payload, requestUrl },
    env
  });
  const existing = await getListEntry(db, list.id, item.id);
  const now = getNowIso();
  const entry = await upsertListEntry(db, {
    id: existing?.id || createRandomId('fav'),
    listId: list.id,
    itemId: item.id,
    status: 'active',
    position: payload?.position ?? null,
    note: typeof payload?.note === 'string' ? payload.note : null,
    addedAt: existing?.added_at || now,
    updatedAt: now,
    extra: payload?.extra || {}
  });

  return {
    ok: true,
    status: existing ? 200 : 201,
    duplicate: Boolean(existing),
    item,
    entry
  };
}

async function removeFavorite({ db, payload, env }) {
  const list = await getListBySlug(db, STARRED_SLUG);
  if (!list) {
    return { ok: false, status: 404, error: 'Favorites list not found' };
  }

  // The membership query already joins items and returns the canonical key.
  const lookup = payload?.itemId
    ? { itemId: String(payload.itemId).trim() }
    : await resolveContentLookup({ db, payload, env });
  const entry = await getStarredEntryForLookup(db, list.id, lookup);
  if (!entry) {
    return { ok: false, status: 404, error: 'Favorite not found' };
  }

  await db.prepare(
    `DELETE FROM list_entries WHERE id = ? AND list_id = ?`
  ).bind(entry.id, list.id).run();

  return {
    ok: true,
    status: 200,
    entry
  };
}

async function getStarredEntryForLookup(db, listId, lookup) {
  if (!lookup?.itemId && !lookup?.canonicalKey) return null;

  if (lookup.itemId) {
    return db.prepare(
      `SELECT le.*, i.canonical_key
       FROM list_entries le
       JOIN items i ON i.id = le.item_id
       WHERE le.list_id = ? AND le.item_id = ?`
    ).bind(listId, lookup.itemId).first();
  }

  return db.prepare(
    `SELECT le.*, i.canonical_key
     FROM list_entries le
     JOIN items i ON i.id = le.item_id
     WHERE le.list_id = ? AND i.canonical_key = ?`
  ).bind(listId, lookup.canonicalKey).first();
}

function serializeFavoriteState(ref, lookup, row) {
  const canonicalKey = row?.canonical_key || lookup.canonicalKey || null;
  return {
    key: ref?.key || canonicalKey || lookup.itemId || '',
    itemId: row?.item_id || lookup.itemId || null,
    canonicalKey,
    favorited: row?.item_id != null,
    entryId: row?.id || null,
    addedAt: row?.added_at || null,
    updatedAt: row?.updated_at || null
  };
}

function isDharmaTalkStateRef(ref) {
  return ref?.ref?.kind === 'dharma_talk' && Boolean(ref.ref.corpus);
}

function serializeDharmaFavoriteState(ref, starredRefs) {
  return {
    key: ref?.key || dharmaFavoriteStateKey(ref.ref),
    itemId: null,
    canonicalKey: null,
    favorited: dharmaIdentityIsStarred(dharmaRefIdentity(ref.ref), starredRefs),
    entryId: null,
    addedAt: null,
    updatedAt: null
  };
}

export {
  STARRED_SLUG,
  addFavorite,
  listFavoriteStates,
  removeFavorite
};
