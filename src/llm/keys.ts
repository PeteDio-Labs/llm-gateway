/**
 * The hosted lane's key, read from Vault at runtime.
 *
 * With `LLM_ANTHROPIC_ENABLED` on, the gateway starts without a key and asks Vault for it. Vault seals every night
 * around 02:45, so a failed read is normal: the holder keeps its last good key, records why the read failed, and
 * tries again. The key lives in memory only. It is never logged, never written to disk and never put in a record.
 *
 * Auth is one of two files the deploy places, so no credential is in the environment: a Vault token file, or an
 * AppRole role id and secret id. The token file is read on each attempt, so an agent that renews it needs no restart.
 */
export type KeyState = 'off' | 'pending' | 'loaded' | 'vault_unreachable' | 'vault_sealed' | 'vault_denied' | 'secret_missing';

export class KeyHolder {
  private key: string | null = null;
  state: KeyState;
  detail = '';
  loadedAt: string | null = null;
  constructor(enabled: boolean) {
    this.state = enabled ? 'pending' : 'off';
  }
  get = (): string | null => this.key;
  set(key: string, now = new Date()): void {
    this.key = key;
    this.state = 'loaded';
    this.detail = '';
    this.loadedAt = now.toISOString();
  }
  /**
   * A sealed or unreachable Vault keeps a key already loaded, so the nightly seal does not take the lane down.
   * A missing secret or a denied read means someone removed the key or the access on purpose, so the key goes.
   */
  fail(state: Exclude<KeyState, 'off' | 'pending' | 'loaded'>, detail: string): void {
    if (state === 'secret_missing' || state === 'vault_denied') {
      this.key = null;
      this.loadedAt = null;
      this.state = state;
    } else if (!this.key) this.state = state;
    this.detail = detail.slice(0, 200);
  }
}

export interface VaultSourceOptions {
  addr: string;
  /** KV v2 mount and secret path, for example `kv` and `services/anthropic`. */
  mount: string;
  path: string;
  field: string;
  /** Read for a token on each attempt. */
  tokenFile?: string;
  roleIdFile?: string;
  secretIdFile?: string;
  /** PEM text of the CA that signed Vault's certificate. */
  caPem?: string;
  readFile?: (p: string) => Promise<string>;
  fetchImpl?: typeof fetch;
}

export class VaultKeySource {
  constructor(private o: VaultSourceOptions) {}

  private async read(p: string): Promise<string> {
    return (await (this.o.readFile ?? ((f) => Bun.file(f).text()))(p)).trim();
  }

  private call(path: string, init: RequestInit): Promise<Response> {
    const u = new URL(this.o.addr);
    if (u.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) throw new VaultError('vault_unreachable', 'LLM_VAULT_ADDR must be https unless it is loopback');
    const f = this.o.fetchImpl ?? fetch;
    const tls = this.o.caPem ? { tls: { ca: this.o.caPem } } : {};
    return f(`${this.o.addr.replace(/\/$/, '')}/v1/${path}`, { ...init, redirect: 'error', signal: AbortSignal.timeout(5000), ...tls } as RequestInit);
  }

  private cached: { token: string; until: number } | null = null;

  private async token(): Promise<string> {
    if (this.o.tokenFile) return this.read(this.o.tokenFile);
    if (this.cached && Date.now() < this.cached.until) return this.cached.token;
    if (this.o.roleIdFile && this.o.secretIdFile) {
      const res = await this.call('auth/approle/login', {
        method: 'POST',
        body: JSON.stringify({ role_id: await this.read(this.o.roleIdFile), secret_id: await this.read(this.o.secretIdFile) }),
      });
      if (res.status === 503) throw new VaultError('vault_sealed', 'vault is sealed');
      if (res.status === 400 || res.status === 401 || res.status === 403) throw new VaultError('vault_denied', `approle login answered ${res.status}`);
      if (!res.ok) throw new VaultError('vault_unreachable', `approle login answered ${res.status}`);
      const j = (await res.json()) as { auth?: { client_token?: string; lease_duration?: number } };
      if (!j.auth?.client_token) throw new VaultError('vault_denied', 'approle login returned no token');
      // Reuse the token for half its lease, so a denied read does not burn a new login every minute.
      this.cached = { token: j.auth.client_token, until: Date.now() + ((j.auth.lease_duration ?? 0) * 1000) / 2 };
      return j.auth.client_token;
    }
    throw new VaultError('vault_denied', 'no token file or approle files are configured');
  }

  /** Reads the key once and stores it in `holder`, or records why it could not. Never throws. */
  async load(holder: KeyHolder): Promise<void> {
    try {
      const token = await this.token();
      const res = await this.call(`${this.o.mount}/data/${this.o.path}`, { headers: { 'x-vault-token': token } });
      if (res.status === 503) throw new VaultError('vault_sealed', 'vault is sealed');
      if (res.status === 404) throw new VaultError('secret_missing', `no secret at ${this.o.mount}/${this.o.path}`);
      if (res.status === 403 || res.status === 401) this.cached = null;
      if (res.status === 403 || res.status === 401) throw new VaultError('vault_denied', `vault answered ${res.status}`);
      if (!res.ok) throw new VaultError('vault_unreachable', `vault answered ${res.status}`);
      const j = (await res.json()) as { data?: { data?: Record<string, unknown> } };
      const v = j.data?.data?.[this.o.field];
      if (typeof v !== 'string' || v.trim().length < 20) throw new VaultError('secret_missing', `field ${this.o.field} is missing or too short`);
      holder.set(v.trim());
    } catch (e) {
      if (e instanceof VaultError) holder.fail(e.state, e.message);
      else holder.fail('vault_unreachable', e instanceof Error ? e.message.replace(/\s+/g, ' ') : 'unreachable');
    }
  }

  /** Loads now, then retries every `retryMs` until a key is held, and refreshes every `refreshMs` after that. */
  start(holder: KeyHolder, retryMs = 60_000, refreshMs = 10 * 60_000): () => void {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      await this.load(holder);
      if (!stopped) timer = setTimeout(tick, holder.state === 'loaded' ? refreshMs : retryMs);
    };
    void tick();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }
}

class VaultError extends Error {
  constructor(readonly state: Exclude<KeyState, 'off' | 'pending' | 'loaded'>, message: string) {
    super(message);
  }
}
