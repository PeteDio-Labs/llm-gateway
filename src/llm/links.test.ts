import { describe, expect, test } from 'bun:test';
import { KeyHolder } from './keys';
import { LinkMonitor } from './links';

const mk = (routes: Record<string, () => Response | Promise<Response>>, holder: KeyHolder, extra: Record<string, unknown> = {}) => {
  const lines: string[] = [];
  const pushes: string[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    if (url.startsWith('http://loki')) {
      pushes.push(String(init?.body));
      return new Response('', { status: 204 });
    }
    const h = Object.keys(routes).find((k) => url.startsWith(k));
    if (!h) throw new Error('unreachable');
    return routes[h]!();
  }) as unknown as typeof fetch;
  return { lines, pushes, m: new LinkMonitor({ ollamaUrl: 'http://ollama', holder, lokiUrl: 'http://loki/push', fetchImpl, line: (s) => lines.push(s), ...extra }) };
};

describe('LinkMonitor', () => {
  test('flag off: examines Ollama only, and never calls Anthropic', async () => {
    const { m } = mk({ 'http://ollama': () => new Response('{}') }, new KeyHolder(false));
    const s = await m.probe();
    expect(s.examined).toBe(1);
    expect(s.ollama.up).toBe(true);
    expect(s.anthropic).toMatchObject({ enabled: false, key: 'off', connected: null });
  });
  test('flag on with the key loaded and both links up', async () => {
    const h = new KeyHolder(true);
    h.set('sk-ant-test-0123456789abcdef');
    const { m, pushes, lines } = mk({ 'http://ollama': () => new Response('{}'), 'https://api.anthropic.com': () => new Response('{}') }, h);
    const s = await m.probe();
    expect(s).toMatchObject({ examined: 2, ollama: { up: true }, anthropic: { enabled: true, key: 'loaded', connected: true } });
    expect(pushes).toHaveLength(1);
    expect(pushes[0]).toContain('"job":"llm-gateway"');
    expect(pushes[0]).toContain('link_status');
    expect(lines[0]).not.toContain('sk-ant');
    expect(pushes[0]).not.toContain('sk-ant');
  });
  test('a sealed Vault shows as a key state and Anthropic is not probed', async () => {
    const h = new KeyHolder(true);
    h.fail('vault_sealed', 'vault is sealed');
    const { m } = mk({ 'http://ollama': () => new Response('{}') }, h);
    const s = await m.probe();
    expect(s.anthropic).toMatchObject({ key: 'vault_sealed', connected: null, key_detail: 'vault is sealed' });
  });
  test('a refused key and a down Ollama are reported as such', async () => {
    const h = new KeyHolder(true);
    h.set('sk-ant-test-0123456789abcdef');
    const { m } = mk({ 'https://api.anthropic.com': () => new Response('', { status: 401 }) }, h);
    const s = await m.probe();
    expect(s.ollama.up).toBe(false);
    expect(s.anthropic).toMatchObject({ connected: false, error: 'anthropic refused the key (401)' });
  });
  test('reports on a change and as a heartbeat, and stays quiet between', async () => {
    let t = Date.parse('2026-12-08T10:00:00Z');
    const { m, pushes } = mk({ 'http://ollama': () => new Response('{}') }, new KeyHolder(false), { now: () => new Date(t) });
    await m.probe();
    t += 60_000;
    await m.probe();
    expect(pushes).toHaveLength(1);
    t += 300_000;
    await m.probe();
    expect(pushes).toHaveLength(2);
  });
});
