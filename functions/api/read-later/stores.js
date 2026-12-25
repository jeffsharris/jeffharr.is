import { getContentDb } from '../content-library/db.js';
import { createReadLaterItemStore } from '../content-library/read-later-store.js';
import { createReadLaterAssetStore } from './asset-store.js';

function createReadLaterStores(env, { requireAssets = false } = {}) {
  const providedItems = env?.READ_LATER_ITEM_STORE;
  const readLaterStore = providedItems || createReadLaterItemStore(getContentDb(env));
  const providedAssets = env?.READ_LATER_ASSET_STORE;
  const assetStore = providedAssets || createReadLaterAssetStore(env, { requireAssets });

  if (!readLaterStore) return null;
  if (requireAssets && !assetStore) return null;

  const stores = { readLaterStore, assetStore };
  // Joined lookups are valid only when both stores use the same D1 database.
  if (requireAssets && !providedItems && !providedAssets) {
    stores.getCoverBytesForEntry = assetStore.getCoverBytesForEntry;
    stores.getReaderForEntry = assetStore.getReaderForEntry;
  }
  return stores;
}

export {
  createReadLaterStores
};
