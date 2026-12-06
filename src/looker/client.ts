import type { LookerConfig } from "../config.js";

export class LookerApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly path: string,
    public readonly body?: unknown,
  ) {
    super(message);
    this.name = "LookerApiError";
  }
}

export interface Credentials {
  clientId: string;
  clientSecret: string;
}

type QueryValue = string | number | boolean | undefined | null | Array<string | number>;
export type Query = Record<string, QueryValue>;

export interface RequestOptions {
  query?: Query;
  body?: unknown;
  responseType?: "json" | "text" | "buffer";
  timeoutMs?: number;
}

function buildQuery(query?: Query): string {
  if (!query) return "";
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null || v === "") continue;
    params.set(k, Array.isArray(v) ? v.join(",") : String(v));
  }
  const s = params.toString();
  return s ? `?${s}` : "";
}

function describeError(status: number, body: unknown, fallback: string): string {
  if (body && typeof body === "object") {
    const b = body as { message?: string; errors?: Array<{ field?: string; message?: string; code?: string }> };
    const parts: string[] = [];
    if (b.message) parts.push(b.message);
    if (Array.isArray(b.errors)) {
      for (const e of b.errors) parts.push([e.field, e.code, e.message].filter(Boolean).join(": "));
    }
    if (parts.length) return `Looker API ${status}: ${parts.join(" | ")}`;
  }
  if (typeof body === "string" && body.trim()) return `Looker API ${status}: ${body.trim().slice(0, 500)}`;
  return `Looker API ${status}: ${fallback}`;
}

const NETWORK_HINTS: Array<[RegExp, string]> = [
  [/ENOTFOUND|EAI_AGAIN/, "hostname not found. Check LOOKER_BASE_URL (and VPN/DNS for internal hosts)."],
  [/ECONNREFUSED/, "connection refused. Check the port: some instances serve the API on :19999."],
  [
    /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS/,
    "TLS certificate not trusted. Point NODE_EXTRA_CA_CERTS at your corporate CA bundle (LOOKER_VERIFY_SSL=false only as a last resort).",
  ],
  [/ETIMEDOUT|ECONNRESET|UND_ERR_CONNECT_TIMEOUT|EHOSTUNREACH|ENETUNREACH/, "network unreachable. Check VPN, firewall or proxy settings."],
];

/** Turn undici's opaque "fetch failed" into an actionable message. */
export function explainFetchError(err: unknown, url: string, timeoutMs: number): Error {
  const e = err as Error & { cause?: { code?: string; message?: string } };
  const origin = (() => {
    try {
      return new URL(url).origin;
    } catch {
      return url;
    }
  })();
  if (e?.name === "TimeoutError" || e?.name === "AbortError") {
    return new Error(
      `Looker at ${origin} did not respond within ${Math.round(timeoutMs / 1000)}s. Raise LOOKER_TIMEOUT_SECONDS for slow queries.`,
    );
  }
  const code = e?.cause?.code ?? e?.cause?.message ?? e?.message ?? String(err);
  const hint = NETWORK_HINTS.find(([re]) => re.test(code))?.[1] ?? "Check LOOKER_BASE_URL and network access.";
  return new Error(`Cannot reach Looker at ${origin} (${code}): ${hint}`);
}

async function fetchWithHints(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    throw explainFetchError(err, url, timeoutMs);
  }
}

/**
 * Minimal Looker API 4.0 client: API3 key login, token caching/refresh, JSON/text/binary responses.
 * Deliberately dependency-free so it works on any Node >= 20 runtime.
 */
export class LookerClient {
  private token?: string;
  private tokenExpiresAt = 0;
  private loginInFlight?: Promise<string>;

  constructor(
    readonly config: LookerConfig,
    private readonly creds: Credentials,
  ) {}

  get apiBase(): string {
    return `${this.config.baseUrl}/api/${this.config.apiVersion}`;
  }

  get webBase(): string {
    return this.config.webUrl;
  }

  private async login(): Promise<string> {
    const res = await fetchWithHints(
      `${this.apiBase}/login`,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body: new URLSearchParams({ client_id: this.creds.clientId, client_secret: this.creds.clientSecret }).toString(),
      },
      this.config.timeoutMs,
    );
    const text = await res.text();
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      /* keep text */
    }
    if (!res.ok) {
      throw new LookerApiError(
        `${describeError(res.status, body, res.statusText)} (login failed: check LOOKER_BASE_URL, LOOKER_CLIENT_ID and LOOKER_CLIENT_SECRET)`,
        res.status,
        "/login",
        body,
      );
    }
    const { access_token, expires_in } = body as { access_token: string; expires_in: number };
    this.token = access_token;
    // refresh a minute early
    this.tokenExpiresAt = Date.now() + Math.max(30, (expires_in ?? 3600) - 60) * 1000;
    return access_token;
  }

  private async getToken(force = false): Promise<string> {
    if (!force && this.token && Date.now() < this.tokenExpiresAt) return this.token;
    if (!this.loginInFlight) {
      this.loginInFlight = this.login().finally(() => {
        this.loginInFlight = undefined;
      });
    }
    return this.loginInFlight;
  }

  async request<T = unknown>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
    const url = `${this.apiBase}${path.startsWith("/") ? path : `/${path}`}${buildQuery(opts.query)}`;
    const responseType = opts.responseType ?? "json";

    const doFetch = async (token: string) =>
      fetchWithHints(
        url,
        {
          method,
          headers: {
            Authorization: `token ${token}`,
            Accept: responseType === "json" ? "application/json" : "*/*",
            ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
            "User-Agent": "looker-enterprise-mcp-server",
          },
          body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        },
        opts.timeoutMs ?? this.config.timeoutMs,
      );

    let res = await doFetch(await this.getToken());
    if (res.status === 401) {
      res = await doFetch(await this.getToken(true));
    }

    if (!res.ok) {
      const text = await res.text();
      let body: unknown = text;
      try {
        body = JSON.parse(text);
      } catch {
        /* keep text */
      }
      throw new LookerApiError(describeError(res.status, body, res.statusText), res.status, path, body);
    }

    if (res.status === 204) return undefined as T;
    if (responseType === "buffer") return Buffer.from(await res.arrayBuffer()) as T;
    const text = await res.text();
    if (responseType === "text") return text as T;
    if (!text) return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      return text as T;
    }
  }

  get<T = unknown>(path: string, query?: Query, extra?: Omit<RequestOptions, "query">) {
    return this.request<T>("GET", path, { ...extra, query });
  }
  post<T = unknown>(path: string, body?: unknown, query?: Query, extra?: Omit<RequestOptions, "query" | "body">) {
    return this.request<T>("POST", path, { ...extra, body, query });
  }
  patch<T = unknown>(path: string, body?: unknown, query?: Query) {
    return this.request<T>("PATCH", path, { body, query });
  }
  delete<T = unknown>(path: string, query?: Query) {
    return this.request<T>("DELETE", path, { query });
  }

  async logout(): Promise<void> {
    if (!this.token) return;
    try {
      await this.request("DELETE", "/logout");
    } catch {
      /* ignore */
    }
    this.token = undefined;
  }
}

/** Cache of clients keyed by credentials, so HTTP mode reuses tokens across stateless requests. */
const clientCache = new Map<string, LookerClient>();

export function getClient(config: LookerConfig, creds: Credentials): LookerClient {
  const key = `${creds.clientId}\u0000${creds.clientSecret}`;
  let client = clientCache.get(key);
  if (!client) {
    if (clientCache.size >= 500) clientCache.delete(clientCache.keys().next().value as string);
    client = new LookerClient(config, creds);
    clientCache.set(key, client);
  }
  return client;
}
