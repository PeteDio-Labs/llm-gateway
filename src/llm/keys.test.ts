import { describe, expect, test } from 'bun:test';
import { KeyHolder, VaultKeySource } from './keys';

const KEY = 'sk-ant-test-0123456789abcdef';
const vaultFetch = (routes: Record<string, () => Response>, seen: string[] = []) =>
  (async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    seen.push(`${init?.method ?? 'GET'} ${path} ${(init?.headers as Record<string, string> | undefined)?.['x-vault-token'] ?? ''}`);
    const r = routes[path];
    return r ? r() : new Response('nope', { status: 404 });
  }) as unknown as typeof fetch;
const files = (m: Record<string, string>) => async (p: string) => {
  if (!(p in m)) throw new Error(`no file ${p}`);
  return `${m[p]}\n`;
};
const src = (fetchImpl: typeof fetch, over: Record<string, unknown> = {}) =>
  new VaultKeySource({ addr: 'https://vault:8200/', mount: 'kv', path: 'services/anthropic', field: 'api_key', tokenFile: '/t', readFile: files({ '/t': 'tok' }), fetchImpl, ...over });

describe('KeyHolder', () => {
  test('off when the flag is off, and a failed read keeps a key already loaded', () => {
    expect(new KeyHolder(false).state).toBe('off');
    const h = new KeyHolder(true);
    expect(h.state).toBe('pending');
    h.set(KEY);
    h.fail('vault_sealed', 'sealed');
    expect(h.state).toBe('loaded');
    expect(h.get()).toBe(KEY);
    expect(h.detail).toBe('sealed');
  });

  test('a missing secret or a denied read clears the key', () => {
    for (const st of ['secret_missing', 'vault_denied'] as const) {
      const h = new KeyHolder(true);
      h.set(KEY);
      h.fail(st, 'gone');
      expect(h.get()).toBeNull();
      expect(h.state).toBe(st);
    }
  });

  test('refuses a plain http Vault address that is not loopback', async () => {
    const h = new KeyHolder(true);
    await src(vaultFetch({}), { addr: 'http://vault:8200' }).load(h);
    expect(h.state).toBe('vault_unreachable');
    expect(h.detail).toContain('https');
  });
});

describe('VaultKeySource', () => {
  test('reads the key from KV v2 with the token from the file', async () => {
    const seen: string[] = [];
    const h = new KeyHolder(true);
    await src(vaultFetch({ '/v1/kv/data/services/anthropic': () => Response.json({ data: { data: { api_key: KEY } } }) }, seen)).load(h);
    expect(h.state).toBe('loaded');
    expect(h.get()).toBe(KEY);
    expect(seen).toEqual(['GET /v1/kv/data/services/anthropic tok']);
  });
  test('logs in with AppRole when there is no token file', async () => {
    const seen: string[] = [];
    const h = new KeyHolder(true);
    await src(
      vaultFetch(
        {
          '/v1/auth/approle/login': () => Response.json({ auth: { client_token: 'cli' } }),
          '/v1/kv/data/services/anthropic': () => Response.json({ data: { data: { api_key: KEY } } }),
        },
        seen,
      ),
      { tokenFile: undefined, roleIdFile: '/r', secretIdFile: '/s', readFile: files({ '/r': 'rid', '/s': 'sid' }) },
    ).load(h);
    expect(h.state).toBe('loaded');
    expect(seen[1]).toBe('GET /v1/kv/data/services/anthropic cli');
  });
  test('each failure has its own state and none throws', async () => {
    const cases: Array<[Record<string, () => Response>, string]> = [
      [{ '/v1/kv/data/services/anthropic': () => new Response('', { status: 503 }) }, 'vault_sealed'],
      [{ '/v1/kv/data/services/anthropic': () => new Response('', { status: 403 }) }, 'vault_denied'],
      [{}, 'secret_missing'],
      [{ '/v1/kv/data/services/anthropic': () => Response.json({ data: { data: { api_key: 'short' } } }) }, 'secret_missing'],
      [{ '/v1/kv/data/services/anthropic': () => new Response('', { status: 500 }) }, 'vault_unreachable'],
    ];
    for (const [routes, want] of cases) {
      const h = new KeyHolder(true);
      await src(vaultFetch(routes)).load(h);
      expect(h.state).toBe(want as never);
      expect(h.get()).toBeNull();
    }
  });
  test('an unreachable Vault and a missing token file are states too', async () => {
    const h = new KeyHolder(true);
    await src((async () => { throw new Error('connect refused'); }) as unknown as typeof fetch).load(h);
    expect(h.state).toBe('vault_unreachable');
    const h2 = new KeyHolder(true);
    await src(vaultFetch({}), { readFile: files({}) }).load(h2);
    expect(h2.state).toBe('vault_unreachable');
  });
  test('the key never appears in the detail', async () => {
    const h = new KeyHolder(true);
    await src(vaultFetch({ '/v1/kv/data/services/anthropic': () => Response.json({ data: { data: { api_key: KEY } } }) })).load(h);
    expect(`${h.detail}${h.state}`).not.toContain(KEY);
  });
});
