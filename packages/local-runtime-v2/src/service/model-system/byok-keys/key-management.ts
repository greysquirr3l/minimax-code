// Key management that works the same for every provider that holds API keys.
//
// A custom provider keeps its keys under `options`; the MiniMax API route keeps them at the top
// of its own config tree. Both are reached through a provider key location, so these operations
// are written once instead of once per provider kind.

import { LocalModelProviderError, type ApiKeyView } from '../contracts.js';
import { assertValidRawApiKey } from '../management/service-input.js';
import type { ModelProviderServiceContext } from '../management/service-context.js';
import {
  apiKeyId,
  mergeApiKeyDrafts,
  readApiKeys,
  readMinimaxApiKeys,
  resolveApiKeyValue,
  type StoredApiKey,
} from './key-list.js';
import { probeView } from './operations.js';
import { apiKeyView } from './key-view.js';
import { sharedByokKeyPool, type ByokKeyPool } from './key-pool.js';
import {
  requireProviderKeyLocation,
  writeDraftProviderKeys,
  type ProviderKeyLocation,
} from './provider-keys.js';

const NAME_LIMIT = 64;

function byokKeyPoolOf(context: ModelProviderServiceContext): ByokKeyPool {
  return context.deps.byokKeyPool ?? sharedByokKeyPool();
}

/** The keys a provider holds, read from the live config. */
function readProviderKeys(
  context: ModelProviderServiceContext,
  location: ProviderKeyLocation,
): StoredApiKey[] {
  const config = context.deps.configGetter();
  if (location.scope === 'minimax_api') return readMinimaxApiKeys(config.minimax_api);
  return readApiKeys(config.custom_provider?.[location.poolKey]);
}

/**
 * Replaces a provider's key list and drops the runtime state of the keys it no longer holds.
 * The write is the config's; the pool is in-memory only.
 */
async function updateProviderKeys(
  context: ModelProviderServiceContext,
  location: ProviderKeyLocation,
  mutate: (keys: readonly StoredApiKey[]) => StoredApiKey[],
): Promise<ApiKeyView[]> {
  const before = readProviderKeys(context, location);
  const next = mutate(before);
  await context.deps.updateByokConfig((draft) => {
    writeDraftProviderKeys(draft, location, next);
  });
  forgetDroppedProviderKeys(context, location, before);
  const pool = byokKeyPoolOf(context);
  return next.map((key) => apiKeyView(pool, location.poolKey, key));
}

/** Drops the rest and the last test of the keys a save no longer holds. */
function forgetDroppedProviderKeys(
  context: ModelProviderServiceContext,
  location: ProviderKeyLocation,
  before: readonly StoredApiKey[],
): void {
  const after = new Set(readProviderKeys(context, location).map((key) => key.id));
  const pool = byokKeyPoolOf(context);
  for (const key of before) if (!after.has(key.id)) pool.clearKey(location.poolKey, key.id);
}

/** Every key of a provider, in the order they are tried; never a key value. */
export function listProviderApiKeys(
  context: ModelProviderServiceContext,
  input: { readonly providerId: string },
): ApiKeyView[] {
  const location = requireProviderKeyLocation(input.providerId);
  const pool = byokKeyPoolOf(context);
  return readProviderKeys(context, location).map((key) =>
    apiKeyView(pool, location.poolKey, key),
  );
}

/** Adds a key to a provider's list. The new key is enabled unless it is said otherwise. */
export async function addProviderApiKey(
  context: ModelProviderServiceContext,
  input: {
    readonly providerId: string;
    readonly key: string;
    readonly name?: string;
    readonly enabled?: boolean;
  },
): Promise<ApiKeyView[]> {
  const location = requireProviderKeyLocation(input.providerId);
  const key = assertValidRawApiKey(input.key);
  const name = input.name?.trim().slice(0, NAME_LIMIT);
  return updateProviderKeys(context, location, (keys) => {
    // The drafts are the whole list: the keys already stored, then the new one.
    return mergeApiKeyDrafts(keys, [
      ...keys.map((entry) => ({
        id: entry.id,
        key: entry.key,
        enabled: entry.enabled,
        ...(entry.name ? { name: entry.name } : {}),
      })),
      { key, enabled: input.enabled !== false, ...(name ? { name } : {}) },
    ]);
  });
}

/** Removes a key from a provider's list. The provider is left without a key when it was the last. */
export async function removeProviderApiKey(
  context: ModelProviderServiceContext,
  input: { readonly providerId: string; readonly keyId: string },
): Promise<ApiKeyView[]> {
  const location = requireProviderKeyLocation(input.providerId);
  return updateProviderKeys(context, location, (keys) => {
    const next = keys.filter((key) => key.id !== input.keyId);
    if (next.length === keys.length) {
      throw new LocalModelProviderError(404, 'API key not found', 'API_KEY_NOT_FOUND');
    }
    return next;
  });
}

/** Enables or disables a key. The last enabled key cannot be disabled. */
export async function setProviderApiKeyEnabled(
  context: ModelProviderServiceContext,
  input: {
    readonly providerId: string;
    readonly keyId: string;
    readonly enabled: boolean;
  },
): Promise<ApiKeyView[]> {
  const location = requireProviderKeyLocation(input.providerId);
  return updateProviderKeys(context, location, (keys) => {
    const next = replaceKey(keys, input.keyId, (key) => ({ ...key, enabled: input.enabled }));
    if (!next.some((key) => key.enabled)) {
      throw new LocalModelProviderError(
        400,
        'At least one API key must be enabled',
        'NO_API_KEY',
      );
    }
    return next;
  });
}

/** Renames a key. An empty name removes the label. */
export async function setProviderApiKeyName(
  context: ModelProviderServiceContext,
  input: {
    readonly providerId: string;
    readonly keyId: string;
    readonly name?: string;
  },
): Promise<ApiKeyView[]> {
  const location = requireProviderKeyLocation(input.providerId);
  const name = input.name?.trim().slice(0, NAME_LIMIT);
  return updateProviderKeys(context, location, (keys) =>
    replaceKey(keys, input.keyId, (key) => {
      const { name: _dropped, ...rest } = key;
      return name ? { ...rest, name } : rest;
    }),
  );
}

function replaceKey(
  keys: readonly StoredApiKey[],
  keyId: string,
  change: (key: StoredApiKey) => StoredApiKey,
): StoredApiKey[] {
  const index = keys.findIndex((key) => key.id === keyId);
  const key = index < 0 ? undefined : keys[index];
  if (!key) {
    throw new LocalModelProviderError(404, 'API key not found', 'API_KEY_NOT_FOUND');
  }
  const next = [...keys];
  next[index] = change(key);
  return next;
}

/**
 * Tests one saved key with the smallest request the connection test sends. The key does not
 * rest: only its latest result is remembered.
 */
export async function testProviderApiKey(
  context: ModelProviderServiceContext,
  input: {
    readonly providerId: string;
    readonly keyId: string;
    readonly modelId?: string;
  },
): Promise<ApiKeyView> {
  const location = requireProviderKeyLocation(input.providerId);
  const key = readProviderKeys(context, location).find((entry) => entry.id === input.keyId);
  if (!key) {
    throw new LocalModelProviderError(404, 'API key not found', 'API_KEY_NOT_FOUND');
  }
  const value = resolveApiKeyValue(key, location.providerId, keyField(location));
  if (!value) {
    throw new LocalModelProviderError(400, 'API key is not configured', 'NO_API_KEY');
  }
  const target = context.resolveTestTarget(location.providerId, input.modelId, {
    apiKeyOverride: value,
  });
  const pool = byokKeyPoolOf(context);
  const startedAt = pool.now();
  const result = await context.deps.tester.test(
    `${target.cacheKey}@${target.fingerprint}#${key.id}`,
    target.target,
  );
  const probe = probeView(result, {
    ms: Math.max(0, pool.now() - startedAt),
    modelId: target.target.modelId,
    at: pool.now(),
  });
  pool.recordProbe(location.poolKey, key.id, probe);
  return apiKeyView(pool, location.poolKey, key);
}

/** The config field a provider keeps its keys in, quoted in errors. */
function keyField(location: ProviderKeyLocation): string {
  return location.scope === 'minimax_api'
    ? 'minimax_api.apiKeys'
    : 'custom_provider options.apiKeys';
}

/** "Retry now": the key's rest and its latest test are cleared. */
export function unrestProviderApiKey(
  context: ModelProviderServiceContext,
  input: { readonly providerId: string; readonly keyId: string },
): ApiKeyView {
  const location = requireProviderKeyLocation(input.providerId);
  const key = readProviderKeys(context, location).find((entry) => entry.id === input.keyId);
  if (!key) {
    throw new LocalModelProviderError(404, 'API key not found', 'API_KEY_NOT_FOUND');
  }
  byokKeyPoolOf(context).clearKey(location.poolKey, key.id);
  return apiKeyView(byokKeyPoolOf(context), location.poolKey, key);
}