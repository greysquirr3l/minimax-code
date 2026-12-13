// One place that knows where a provider keeps its keys.
//
// A custom provider keeps them under `options`; the MiniMax API route keeps them at the top of
// its own config tree. Both are read and written the same way once the provider is resolved to
// a location, so key management is written once instead of once per provider kind.

import { CUSTOM_PROVIDER_ID_PREFIX, MINIMAX_API_PROVIDER_ID } from '../identity.js';
import { LocalModelProviderError, type LocalByokConfigDraft } from '../contracts.js';
import {
  readHolderApiKeys,
  writeApiKeys,
  type StoredApiKey,
} from './key-list.js';

/** Where a provider keeps its keys, and the name the key pool tracks them under. */
export interface ProviderKeyLocation {
  readonly scope: 'custom_provider' | 'minimax_api';
  /** The key pool namespace: the custom provider key, or `minimax_api`. */
  readonly poolKey: string;
  /** The provider id, quoted in errors. */
  readonly providerId: string;
}

/** The provider a key operation names, or undefined when it names no key-holding provider. */
export function resolveProviderKeyLocation(
  providerId: string,
): ProviderKeyLocation | undefined {
  if (providerId === MINIMAX_API_PROVIDER_ID) {
    return {
      scope: 'minimax_api',
      poolKey: MINIMAX_API_PROVIDER_ID,
      providerId,
    };
  }
  if (!providerId.startsWith(CUSTOM_PROVIDER_ID_PREFIX)) return undefined;
  const providerKey = providerId.slice(CUSTOM_PROVIDER_ID_PREFIX.length);
  if (!providerKey) return undefined;
  return { scope: 'custom_provider', poolKey: providerKey, providerId };
}

/** The provider a key operation names; throws when it names no key-holding provider. */
export function requireProviderKeyLocation(providerId: string): ProviderKeyLocation {
  const location = resolveProviderKeyLocation(providerId);
  if (!location) {
    throw new LocalModelProviderError(
      404,
      'Model provider not found',
      'PROVIDER_NOT_FOUND',
    );
  }
  return location;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

/** The keys a provider holds, read from a config draft. */
export function readDraftProviderKeys(
  draft: LocalByokConfigDraft,
  location: ProviderKeyLocation,
): StoredApiKey[] {
  if (location.scope === 'minimax_api') {
    return readHolderApiKeys(draft.minimax_api);
  }
  const entry = draft.custom_provider?.[location.poolKey];
  if (!isPlainRecord(entry)) return [];
  const options = isPlainRecord(entry.options) ? entry.options : undefined;
  return readHolderApiKeys(options);
}

/** Writes the key list of a provider onto a config draft. */
export function writeDraftProviderKeys(
  draft: LocalByokConfigDraft,
  location: ProviderKeyLocation,
  keys: readonly StoredApiKey[],
): void {
  if (location.scope === 'minimax_api') {
    const next: Record<string, unknown> = {
      ...(isPlainRecord(draft.minimax_api) ? draft.minimax_api : {}),
    };
    writeApiKeys(next, keys);
    draft.minimax_api = next;
    // A route without an enabled key cannot serve a model: the managed login takes over again.
    if (!keys.some((key) => key.enabled)) draft.minimaxModelSource = 'token_plan';
    return;
  }
  const entry = draft.custom_provider?.[location.poolKey];
  if (!isPlainRecord(entry)) return;
  const options: Record<string, unknown> = {
    ...(isPlainRecord(entry.options) ? entry.options : {}),
  };
  writeApiKeys(options, keys);
  draft.custom_provider = {
    ...(draft.custom_provider ?? {}),
    [location.poolKey]: { ...entry, options },
  };
}