// The display form of one stored key: masked, with its in-memory rest and its latest test.
//
// Kept apart from the catalog views so the key management operations can build the same view
// without pulling the catalog in.

import type { ApiKeyView } from '../contracts.js';
import { maskApiKey, type StoredApiKey } from './key-list.js';
import type { ByokKeyPool } from './key-pool.js';

/** A key as the runtime shows it: never a key value, only its masked form and its state. */
export function apiKeyView(pool: ByokKeyPool, providerKey: string, key: StoredApiKey): ApiKeyView {
  const rest = pool.rest(providerKey, key.id);
  const lastProbe = pool.lastProbe(providerKey, key.id);
  return {
    id: key.id,
    ...(key.name ? { name: key.name } : {}),
    masked: maskApiKey(key),
    enabled: key.enabled,
    ...(rest ? { rest } : {}),
    ...(lastProbe ? { lastProbe } : {}),
  };
}