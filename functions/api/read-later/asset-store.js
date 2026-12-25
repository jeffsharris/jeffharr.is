import {
  READ_LATER_LIST_ID,
  getAssetByRole,
  getContentAssets,
  getContentDb,
  upsertAsset
} from '../content-library/db.js';
import {
  getBinaryAsset,
  getJsonAsset,
  putBinaryAsset,
  putJsonAsset
} from '../content-library/assets.js';
import { getNowIso, safeJsonParse } from '../content-library/ids.js';
import { normalizeTitle } from '../content-library/read-later-store.js';
import { parseHTML } from 'linkedom';
import { countWords } from './reader-utils.js';

const readerWordCounts = new Map();

function createReadLaterAssetStore(env, { requireAssets = true } = {}) {
  const db = getContentDb(env);
  const bucket = getContentAssets(env);
  if (!db) return null;
  if (requireAssets && !bucket) return null;
  return createD1ReadLaterAssetStore({ db, bucket });
}

function createD1ReadLaterAssetStore({ db, bucket }) {
  if (!db || !bucket) return null;
  return {
    async getReader(itemId) {
      return getReaderAsset({ db, bucket, itemId });
    },

    async getReaderForEntry(entryId) {
      // Keep the entry on a cache miss. Asset IDs can be null, so join by rowid.
      const row = await db.prepare(
        `SELECT le.id AS entry_id, i.id AS item_id, i.title, i.canonical_url, i.source_url,
                reader.id, reader.updated_at, reader.r2_key
         FROM list_entries le
         JOIN items i ON i.id = le.item_id
         LEFT JOIN assets reader ON reader.rowid = (
           SELECT a.rowid FROM assets a
           WHERE a.item_id = COALESCE(NULLIF(i.id, ''), le.id) AND a.role = 'reader_html'
           ORDER BY a.updated_at DESC LIMIT 1
         )
         WHERE le.id = ? AND le.list_id = ?`
      ).bind(entryId, READ_LATER_LIST_ID).first();
      if (!row) return null;
      const url = row.canonical_url || row.source_url || '';
      return {
        item: { id: row.entry_id, itemId: row.item_id, url, title: row.title || normalizeTitle('', url) },
        reader: await readStoredReader(bucket, row)
      };
    },

    async saveReader(itemId, reader) {
      return putReaderAsset({ db, bucket, itemId, reader });
    },

    async getOriginalPdf(itemId) {
      const asset = await getAssetByRole(db, itemId, 'original_pdf');
      const stored = await getBinaryAsset({ bucket, asset });
      if (!stored?.bytes) return null;
      return { ...stored, filename: safeJsonParse(asset?.extra_json, {})?.filename || 'document.pdf' };
    },

    async saveOriginalPdf(itemId, { bytes, filename }) {
      const asset = await putBinaryAsset({
        db, bucket, itemId, role: 'original_pdf', kind: 'document',
        key: `items/${itemId}/original.pdf`, bytes, contentType: 'application/pdf',
        extra: { filename: filename || 'document.pdf' }
      });
      await db.prepare('UPDATE items SET primary_asset_id = ?, updated_at = ? WHERE id = ?')
        .bind(asset.id, getNowIso(), itemId).run();
      return asset;
    },

    async getPdfExtraction(itemId) {
      const asset = await getAssetByRole(db, itemId, 'pdf_extraction');
      return getJsonAsset({ bucket, asset });
    },

    async savePdfExtraction(itemId, value) {
      return putJsonAsset({ db, bucket, itemId, role: 'pdf_extraction', key: `items/${itemId}/pdf-extraction.json`, value });
    },

    async getCover(itemId) {
      return getCoverAsset({ db, bucket, itemId });
    },

    async getCoverBytes(itemId) {
      return getCoverBytesAsset({ db, bucket, itemId });
    },

    async getCoverBytesForEntry(entryId) {
      // Match getReadLaterAssetItemId's fallback for legacy empty item IDs.
      const asset = await db.prepare(
        `SELECT r2_key, mime_type
         FROM assets
         WHERE item_id = (
           SELECT COALESCE(NULLIF(i.id, ''), le.id)
           FROM list_entries le
           JOIN items i ON i.id = le.item_id
           WHERE le.id = ? AND le.list_id = ?
         ) AND role = 'generated_cover'
         ORDER BY updated_at DESC
         LIMIT 1`
      ).bind(entryId, READ_LATER_LIST_ID).first();
      return getBinaryAsset({ bucket, asset });
    },

    async saveCover(itemId, cover) {
      return putCoverAsset({ db, bucket, itemId, cover });
    },

    async saveThumbnail(itemId, thumbnail) {
      return putThumbnailAsset({ db, itemId, thumbnail });
    }
  };
}

function getReadLaterAssetItemId(itemOrId) {
  if (typeof itemOrId === 'string') return itemOrId;
  return itemOrId?.itemId || itemOrId?.id || null;
}

async function getReaderAsset({ db, bucket, itemId }) {
  if (!db || !bucket || !itemId) return null;
  const asset = await getAssetByRole(db, itemId, 'reader_html');
  return readStoredReader(bucket, asset);
}

async function readStoredReader(bucket, asset) {
  if (!asset?.r2_key) return null;
  const reader = await getJsonAsset({ bucket, asset });
  if (!reader?.contentHtml) return reader;
  // Older cached readers used character counts. Repair responses without rewriting
  // content or re-fetching sources; retain only scalar counts in a bounded cache.
  const key = `${asset.id}:${asset.updated_at}`;
  let wordCount = readerWordCounts.get(key);
  if (wordCount === undefined) {
    wordCount = normalizeReaderWordCount(reader).wordCount;
    if (readerWordCounts.size >= 128) readerWordCounts.delete(readerWordCounts.keys().next().value);
    readerWordCounts.set(key, wordCount);
  }
  return {...reader, wordCount};
}

function normalizeReaderWordCount(reader) {
  if (!reader?.contentHtml) return reader;
  const { document } = parseHTML(`<html><body>${reader.contentHtml}</body></html>`);
  return {...reader, wordCount:countWords(document.body.textContent || '')};
}

async function putReaderAsset({ db, bucket, itemId, reader }) {
  if (!db || !bucket || !itemId || !reader?.contentHtml) return false;

  const asset = await putJsonAsset({
    db,
    bucket,
    itemId,
    role: 'reader_html',
    key: `items/${itemId}/reader.json`,
    value: reader
  });

  const wordCount = integerOrNull(reader.wordCount);
  await db.prepare(
    `INSERT INTO article_details (
      item_id, word_count, reading_time_minutes, reader_asset_id, site_name, byline, excerpt, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(item_id) DO UPDATE SET
      word_count = excluded.word_count,
      reading_time_minutes = excluded.reading_time_minutes,
      reader_asset_id = excluded.reader_asset_id,
      site_name = excluded.site_name,
      byline = excluded.byline,
      excerpt = excluded.excerpt,
      updated_at = excluded.updated_at`
  ).bind(
    itemId,
    wordCount,
    wordCount ? Math.max(1, Math.round(wordCount / 230)) : null,
    asset.id,
    stringOrNull(reader.siteName),
    stringOrNull(reader.byline),
    stringOrNull(reader.excerpt),
    getNowIso()
  ).run();

  await putReaderThumbnailAsset({ db, itemId, reader });

  return true;
}

async function putReaderThumbnailAsset({ db, itemId, reader }) {
  const imageUrl = stringOrNull(
    reader?.coverImageUrl ||
    reader?.imageUrl ||
    (Array.isArray(reader?.imageUrls) ? reader.imageUrls[0] : '')
  );
  return putThumbnailAsset({ db, itemId, thumbnail: { url: imageUrl } });
}

async function putThumbnailAsset({ db, itemId, thumbnail }) {
  const imageUrl = stringOrNull(thumbnail?.url);
  if (!db || !itemId || !imageUrl) return null;

  const asset = await upsertAsset(db, {
    itemId,
    role: 'thumbnail',
    kind: 'image',
    url: imageUrl,
    mimeType: inferImageMimeType(imageUrl)
  });

  await db.prepare(
    `UPDATE items
     SET thumbnail_asset_id = COALESCE(thumbnail_asset_id, ?),
         updated_at = ?
     WHERE id = ?`
  ).bind(asset.id, getNowIso(), itemId).run();

  return asset;
}

async function getCoverAsset({ db, bucket, itemId }) {
  const stored = await getCoverBytesAsset({ db, bucket, itemId });
  if (!stored?.bytes) return null;
  return {
    base64: arrayBufferToBase64(stored.bytes),
    contentType: stored.contentType || 'image/png',
    createdAt: stored.createdAt
  };
}

async function getCoverBytesAsset({ db, bucket, itemId }) {
  if (!db || !bucket || !itemId) return null;
  const asset = await getAssetByRole(db, itemId, 'generated_cover');
  if (!asset?.r2_key) return null;
  const stored = await getBinaryAsset({ bucket, asset });
  if (!stored?.bytes) return null;
  return {
    bytes: stored.bytes,
    contentType: stored.contentType || 'image/png',
    createdAt: asset.updated_at || asset.created_at || getNowIso()
  };
}

async function putCoverAsset({ db, bucket, itemId, cover }) {
  if (!db || !bucket || !itemId || !cover?.base64) return null;

  const contentType = cover.contentType || 'image/png';
  const ext = contentType.includes('jpeg') ? 'jpg' : contentType.includes('webp') ? 'webp' : 'png';
  const createdAt = cover.createdAt || getNowIso();
  const bytes = base64ToBytes(cover.base64);

  await putBinaryAsset({
    db,
    bucket,
    itemId,
    role: 'generated_cover',
    kind: 'image',
    key: `items/${itemId}/generated-cover.${ext}`,
    bytes,
    contentType,
    createdAt,
    updatedAt: createdAt
  });

  return {
    base64: cover.base64,
    contentType,
    createdAt
  };
}

function stringOrNull(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function integerOrNull(value) {
  const number = Number(value);
  return Number.isInteger(number) ? number : null;
}

function inferImageMimeType(url) {
  let path = '';
  try {
    path = new URL(url).pathname.toLowerCase();
  } catch {
    path = String(url || '').toLowerCase();
  }

  if (path.endsWith('.jpg') || path.endsWith('.jpeg')) return 'image/jpeg';
  if (path.endsWith('.webp')) return 'image/webp';
  if (path.endsWith('.gif')) return 'image/gif';
  return 'image/png';
}

function base64ToBytes(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function arrayBufferToBase64(buffer) {
  return btoa(arrayBufferToBinaryString(buffer));
}

function arrayBufferToBinaryString(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let index = 0; index < bytes.length; index += chunkSize) {
    const chunk = bytes.subarray(index, index + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return binary;
}

export {
  createD1ReadLaterAssetStore,
  createReadLaterAssetStore,
  normalizeReaderWordCount,
  getReadLaterAssetItemId,
  putThumbnailAsset
};
