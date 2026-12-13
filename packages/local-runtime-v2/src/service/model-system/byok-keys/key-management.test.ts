import { describe, expect, it } from 'vitest';

import type {
  LocalByokConfigDraft,
  LocalRuntimeConfig,
  ModelCacheData,
} from '../contracts.js';
import { LocalModelProviderService } from '../management/service.js';

const EMPTY_CACHE: ModelCacheData = { version: 3, provider_status: {}, model_status: {} };

function makeHarness(initial?: Partial<LocalRuntimeConfig>) {
  const config: LocalRuntimeConfig = {
    dataDir: '/tmp/mcode-key-management-test',
    provider: {},
    ...initial,
  };
  const service = new LocalModelProviderService({
    configGetter: () => config,
    updateByokConfig: async (mutate) => {
      const draft: LocalByokConfigDraft = {
        minimax_api: config.minimax_api ? { ...config.minimax_api } : undefined,
        custom_provider: config.custom_provider
          ? (JSON.parse(JSON.stringify(config.custom_provider)) as Record<string, unknown>)
          : undefined,
        minimaxModelSource: config.minimaxModelSource,
        defaultModel: config.defaultModel,
        defaultModelVariant: config.defaultModelVariant,
      };
      await mutate(draft, config);
      config.minimax_api = draft.minimax_api as LocalRuntimeConfig['minimax_api'];
      config.custom_provider = draft.custom_provider as LocalRuntimeConfig['custom_provider'];
      config.minimaxModelSource = draft.minimaxModelSource;
      return { config };
    },
    cache: {
      load: () => EMPTY_CACHE,
      setProviderStatus: async () => undefined,
      setModelStatus: async () => undefined,
      replaceModelStatus: async () => undefined,
      restoreModelStatusIfCurrent: async () => true,
      removeProvider: async () => undefined,
    },
    tester: { test: async () => ({ ok: true }) },
    discoverer: { discover: async () => ({ ok: true, models: [] }) },
    now: () => 1_750_000_000_000,
    randomHex: () => 'a1b2c3',
  });
  return { service, config };
}

const CUSTOM_PROVIDER_ID = 'custom_provider:acme';

function customProviderConfig(apiKey: string): LocalRuntimeConfig['custom_provider'] {
  return {
    acme: {
      name: 'Acme',
      api: 'anthropic-messages',
      options: { apiKey, baseURL: 'https://acme.example' },
      models: { m1: {} },
    },
  };
}

describe('provider API key management', () => {
  it('adds a key to a custom provider and keeps the first one in place', async () => {
    const h = makeHarness({ custom_provider: customProviderConfig('sk-first') });
    const keys = await h.service.addProviderApiKey({
      providerId: CUSTOM_PROVIDER_ID,
      key: 'sk-second',
      name: 'spare',
    });
    expect(keys).toHaveLength(2);
    expect(keys[1]?.name).toBe('spare');
    expect(h.config.custom_provider?.acme?.options?.apiKey).toBe('sk-first');
    expect(Array.isArray(h.config.custom_provider?.acme?.options?.apiKeys)).toBe(true);
  });

  it('adds a key to the MiniMax API route', async () => {
    const h = makeHarness({ minimax_api: { apiKey: 'sk-minimax-one' } });
    const keys = await h.service.addProviderApiKey({
      providerId: 'minimax_api',
      key: 'sk-minimax-two',
    });
    expect(keys).toHaveLength(2);
    expect(h.config.minimax_api?.apiKey).toBe('sk-minimax-one');
    expect(h.config.minimax_api?.apiKeys).toHaveLength(2);
  });

  it('refuses a duplicate key', async () => {
    const h = makeHarness({ minimax_api: { apiKey: 'sk-minimax-one' } });
    await expect(
      h.service.addProviderApiKey({ providerId: 'minimax_api', key: 'sk-minimax-one' }),
    ).rejects.toMatchObject({ code: 'API_KEY_DUPLICATE' });
  });

  it('disables a key without dropping it', async () => {
    const h = makeHarness({ minimax_api: { apiKey: 'sk-minimax-one' } });
    const added = await h.service.addProviderApiKey({
      providerId: 'minimax_api',
      key: 'sk-minimax-two',
    });
    const second = added[1];
    if (!second) throw new Error('the second key is missing');
    const after = await h.service.setProviderApiKeyEnabled({
      providerId: 'minimax_api',
      keyId: second.id,
      enabled: false,
    });
    expect(after.map((key) => key.enabled)).toEqual([true, false]);
  });

  it('refuses to disable the last enabled key', async () => {
    const h = makeHarness({ minimax_api: { apiKey: 'sk-minimax-one' } });
    const [only] = h.service.listProviderApiKeys({ providerId: 'minimax_api' });
    if (!only) throw new Error('the key is missing');
    await expect(
      h.service.setProviderApiKeyEnabled({
        providerId: 'minimax_api',
        keyId: only.id,
        enabled: false,
      }),
    ).rejects.toMatchObject({ code: 'NO_API_KEY' });
  });

  it('removes the last key and returns the route to the managed login', async () => {
    const h = makeHarness({
      minimax_api: { apiKey: 'sk-minimax-one' },
      minimaxModelSource: 'minimax_api_key',
    });
    const [only] = h.service.listProviderApiKeys({ providerId: 'minimax_api' });
    if (!only) throw new Error('the key is missing');
    const after = await h.service.removeProviderApiKey({
      providerId: 'minimax_api',
      keyId: only.id,
    });
    expect(after).toHaveLength(0);
    expect(h.config.minimaxModelSource).toBe('token_plan');
  });

  it('renames a key', async () => {
    const h = makeHarness({ minimax_api: { apiKey: 'sk-minimax-one' } });
    const [only] = h.service.listProviderApiKeys({ providerId: 'minimax_api' });
    if (!only) throw new Error('the key is missing');
    const after = await h.service.setProviderApiKeyName({
      providerId: 'minimax_api',
      keyId: only.id,
      name: 'work',
    });
    expect(after[0]?.name).toBe('work');
  });

  it('reports an unknown provider', () => {
    const h = makeHarness();
    expect(() => h.service.listProviderApiKeys({ providerId: 'minimax_oauth' })).toThrowError(
      expect.objectContaining({ code: 'PROVIDER_NOT_FOUND' }),
    );
  });
});