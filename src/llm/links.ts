/**
 * Link reports: is Ollama reachable, and is Anthropic reachable with the key from Vault?
 *
 * One probe each minute. A probe changes no state and spends no tokens: Ollama's `/api/version`, and Anthropic's
 * `/v1/models?limit=1`, which a valid key answers with 200 and a wrong key with 401. A report goes to Loki
 * (`job=llm-gateway`, `event=link_status`) and to stdout whenever either link changes, and at least every
 * five minutes as a heartbeat. The heartbeat means a quiet Loki stream is a gateway that stopped, not a
 * lab with nothing to say. A report carries `probed_at` and the number of links it examined, never a key.
 */
import type { KeyHolder, KeyState } from './keys';

export interface LinkStatus {
  probed_at: string;
  examined: number;
  ollama: { up: boolean; ms: number; error?: string };
  anthropic: {
    enabled: boolean;
    key: KeyState;
    key_detail?: string;
    key_loaded_at: string | null;
    /** true: the key works. false: Anthropic refused the key or did not answer. null: not probed, there is no key. */
    connected: boolean | null;
    ms?: number;
    error?: string;
  };
}

export interface LinkOptions {
  ollamaUrl: string;
  holder: KeyHolder;
  lokiUrl?: string;
  intervalMs?: number;
  heartbeatMs?: number;
  fetchImpl?: typeof fetch;
  line?: (s: string) => void;
  now?: () => Date;
}

export class LinkMonitor {
  last: LinkStatus | null = null;
  private lastSent = 0;
  private lokiFailures = 0;
  constructor(private o: LinkOptions) {}

  async probe(): Promise<LinkStatus> {
    const f = this.o.fetchImpl ?? fetch;
    const h = this.o.holder;
    const ollama: LinkStatus['ollama'] = { up: false, ms: 0 };
    let t = Date.now();
    try {
      const r = await f(`${this.o.ollamaUrl.replace(/\/$/, '')}/api/version`, { signal: AbortSignal.timeout(3000) });
      ollama.up = r.ok;
      if (!r.ok) ollama.error = `answered ${r.status}`;
    } catch (e) {
      ollama.error = e instanceof Error ? e.message.slice(0, 120) : 'unreachable';
    }
    ollama.ms = Date.now() - t;

    const anthropic: LinkStatus['anthropic'] = {
      enabled: h.state !== 'off',
      key: h.state,
      key_loaded_at: h.loadedAt,
      connected: null,
      ...(h.detail ? { key_detail: h.detail } : {}),
    };
    const key = h.get();
    if (key) {
      t = Date.now();
      try {
        const r = await f('https://api.anthropic.com/v1/models?limit=1', {
          signal: AbortSignal.timeout(5000),
          redirect: 'error',
          headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
        });
        anthropic.connected = r.ok;
        if (!r.ok) anthropic.error = r.status === 401 ? 'anthropic refused the key (401)' : `answered ${r.status}`;
      } catch (e) {
        anthropic.connected = false;
        anthropic.error = e instanceof Error ? e.message.slice(0, 120) : 'unreachable';
      }
      anthropic.ms = Date.now() - t;
    }
    const s: LinkStatus = { probed_at: (this.o.now ?? (() => new Date()))().toISOString(), examined: anthropic.enabled ? 2 : 1, ollama, anthropic };
    await this.report(s);
    this.last = s;
    return s;
  }

  private async report(s: LinkStatus): Promise<void> {
    const prev = this.last;
    const changed = !prev || prev.ollama.up !== s.ollama.up || prev.anthropic.connected !== s.anthropic.connected || prev.anthropic.key !== s.anthropic.key;
    const nowMs = Date.parse(s.probed_at);
    if (!changed && nowMs - this.lastSent < (this.o.heartbeatMs ?? 300_000)) return;
    this.lastSent = nowMs;
    const line = JSON.stringify({ event: 'link_status', changed, ...s });
    (this.o.line ?? ((x) => process.stdout.write(`${x}\n`)))(line);
    if (!this.o.lokiUrl) return;
    try {
      const res = await (this.o.fetchImpl ?? fetch)(this.o.lokiUrl, {
        method: 'POST',
        signal: AbortSignal.timeout(3000),
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ streams: [{ stream: { job: 'llm-gateway', event: 'link_status' }, values: [[String(BigInt(nowMs) * 1_000_000n), line]] }] }),
      });
      if (!res.ok) this.lokiFailures++;
    } catch {
      this.lokiFailures++;
    }
  }

  get lokiPushFailures(): number {
    return this.lokiFailures;
  }

  start(): () => void {
    const every = this.o.intervalMs ?? 60_000;
    let running = false;
    const run = async () => {
      if (running) return;
      running = true;
      try {
        await this.probe();
      } finally {
        running = false;
      }
    };
    void run();
    const t = setInterval(() => void run(), every);
    return () => clearInterval(t);
  }
}
