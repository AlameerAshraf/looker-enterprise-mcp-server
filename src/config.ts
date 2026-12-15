import os from "node:os";
import path from "node:path";

export type AccessGatewayMode = "none" | "cloudflare" | "headers";

/**
 * Zero-trust gateway in front of Looker (Cloudflare Access, or anything that takes static headers).
 * Values are secrets: never log them. Only `mode` is safe to display.
 */
export interface AccessGatewayConfig {
  mode: AccessGatewayMode;
  /** Headers added to /login and every API call. Empty when mode is "none". */
  headers: Record<string, string>;
}

export interface LookerConfig {
  /** e.g. https://mycompany.cloud.looker.com or https://looker.internal.corp:19999 */
  baseUrl: string;
  /** Web UI origin used for links; defaults to baseUrl without the :19999 API port. */
  webUrl: string;
  apiVersion: string;
  clientId?: string;
  clientSecret?: string;
  verifySsl: boolean;
  timeoutMs: number;
  allowWrite: boolean;
  allowSql: boolean;
  allowedModels: string[] | null;
  defaultRowLimit: number;
  maxRowLimit: number;
  maxExportRows: number;
  maxResponseChars: number;
  downloadDir: string;
  /** Zero-trust gateway credentials. Always from the server environment, never from MCP clients. */
  gateway: AccessGatewayConfig;
  /** HTTP transport only */
  http: {
    port: number;
    host: string;
    authToken?: string;
    allowHeaderCredentials: boolean;
  };
}

function bool(v: string | undefined, dflt: boolean): boolean {
  if (v === undefined || v === "") return dflt;
  return ["1", "true", "yes", "on"].includes(v.trim().toLowerCase());
}

function int(v: string | undefined, dflt: number): number {
  if (v === undefined || v === "") return dflt;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : dflt;
}

function expandHome(p: string): string {
  return p.startsWith("~") ? path.join(os.homedir(), p.slice(1)) : p;
}

/**
 * Accept whatever URL users paste (instance root, API URL, a dashboard link...) and reduce it to
 * the origin. Looker does not run under a sub-path, so the path is never needed.
 */
export function normalizeBaseUrl(raw: string): string {
  let url = raw.trim();
  if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Invalid Looker URL "${raw}". Expected something like https://yourcompany.cloud.looker.com`);
  }
  return parsed.origin;
}

const GATEWAY_MODES: AccessGatewayMode[] = ["none", "cloudflare", "headers"];

/** Header names the gateway must not override: Looker's own auth and content negotiation win. */
const RESERVED_HEADERS = ["authorization", "content-type", "accept", "content-length", "host"];

/** Parse LOOKER_EXTRA_HEADERS. Error messages name headers but never echo values (they are secrets). */
export function parseExtraHeaders(raw: string): Record<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Don't include the JSON.parse message: V8 quotes the input, which would leak the secret.
    throw new Error('LOOKER_EXTRA_HEADERS is not valid JSON. Expected an object like {"X-Gateway-Token":"..."}.');
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error('LOOKER_EXTRA_HEADERS must be a JSON object like {"X-Gateway-Token":"..."}.');
  }
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) {
      throw new Error(`LOOKER_EXTRA_HEADERS: "${name}" is not a valid HTTP header name.`);
    }
    if (RESERVED_HEADERS.includes(name.toLowerCase())) {
      throw new Error(
        `LOOKER_EXTRA_HEADERS cannot set "${name}": the Looker API uses it. If your gateway needs a bearer token, ask for a header-based service token (e.g. Proxy-Authorization).`,
      );
    }
    if (typeof value !== "string" || /[\r\n]/.test(value)) {
      throw new Error(`LOOKER_EXTRA_HEADERS: the value of "${name}" must be a single-line string.`);
    }
    out[name] = value;
  }
  if (!Object.keys(out).length) throw new Error("LOOKER_EXTRA_HEADERS is empty. Add at least one header.");
  return out;
}

export function loadGatewayConfig(env: NodeJS.ProcessEnv = process.env): AccessGatewayConfig {
  const mode = (env.LOOKER_ACCESS_GATEWAY ?? "").trim().toLowerCase() || "none";
  if (!GATEWAY_MODES.includes(mode as AccessGatewayMode)) {
    throw new Error(`LOOKER_ACCESS_GATEWAY must be one of: ${GATEWAY_MODES.join(", ")} (got "${env.LOOKER_ACCESS_GATEWAY}").`);
  }
  const extra = env.LOOKER_EXTRA_HEADERS?.trim();
  if (extra && mode !== "headers") {
    throw new Error("LOOKER_EXTRA_HEADERS is set but LOOKER_ACCESS_GATEWAY is not \"headers\". Set LOOKER_ACCESS_GATEWAY=headers to use it.");
  }
  if (mode === "cloudflare") {
    const id = env.LOOKER_CF_ACCESS_CLIENT_ID?.trim();
    const secret = env.LOOKER_CF_ACCESS_CLIENT_SECRET?.trim();
    const missing = [!id && "LOOKER_CF_ACCESS_CLIENT_ID", !secret && "LOOKER_CF_ACCESS_CLIENT_SECRET"].filter(Boolean);
    if (missing.length) {
      throw new Error(
        `LOOKER_ACCESS_GATEWAY=cloudflare needs ${missing.join(" and ")} (a Cloudflare Access service token: Zero Trust > Access > Service Auth).`,
      );
    }
    return { mode, headers: { "CF-Access-Client-Id": id!, "CF-Access-Client-Secret": secret! } };
  }
  if (mode === "headers") {
    if (!extra) throw new Error("LOOKER_ACCESS_GATEWAY=headers needs LOOKER_EXTRA_HEADERS (a JSON object of headers).");
    return { mode, headers: parseExtraHeaders(extra) };
  }
  return { mode: "none", headers: {} };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): LookerConfig {
  const rawBase = env.LOOKER_BASE_URL ?? env.LOOKERSDK_BASE_URL;
  if (!rawBase) {
    throw new Error(
      "LOOKER_BASE_URL is required (e.g. https://yourcompany.cloud.looker.com). See README for setup.",
    );
  }
  const allowed = (env.LOOKER_ALLOWED_MODELS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const baseUrl = normalizeBaseUrl(rawBase);
  return {
    baseUrl,
    webUrl: env.LOOKER_WEB_URL ? normalizeBaseUrl(env.LOOKER_WEB_URL) : baseUrl.replace(/:19999$/, ""),
    apiVersion: env.LOOKER_API_VERSION ?? "4.0",
    clientId: env.LOOKER_CLIENT_ID ?? env.LOOKERSDK_CLIENT_ID,
    clientSecret: env.LOOKER_CLIENT_SECRET ?? env.LOOKERSDK_CLIENT_SECRET,
    verifySsl: bool(env.LOOKER_VERIFY_SSL ?? env.LOOKERSDK_VERIFY_SSL, true),
    timeoutMs: int(env.LOOKER_TIMEOUT_SECONDS ?? env.LOOKERSDK_TIMEOUT, 120) * 1000,
    allowWrite: bool(env.LOOKER_ALLOW_WRITE, false),
    allowSql: bool(env.LOOKER_ALLOW_SQL, false),
    allowedModels: allowed.length ? allowed : null,
    defaultRowLimit: int(env.LOOKER_DEFAULT_ROW_LIMIT, 500),
    maxRowLimit: int(env.LOOKER_MAX_ROW_LIMIT, 5000),
    maxExportRows: int(env.LOOKER_MAX_EXPORT_ROWS, 100000),
    maxResponseChars: int(env.LOOKER_MAX_RESPONSE_CHARS, 80000),
    downloadDir: expandHome(env.LOOKER_DOWNLOAD_DIR ?? path.join(os.homedir(), "Downloads", "looker-mcp")),
    gateway: loadGatewayConfig(env),
    http: {
      port: int(env.MCP_HTTP_PORT ?? env.PORT, 3000),
      host: env.MCP_HTTP_HOST ?? "127.0.0.1",
      authToken: env.MCP_HTTP_AUTH_TOKEN || undefined,
      allowHeaderCredentials: bool(env.LOOKER_ALLOW_HEADER_CREDENTIALS, false),
    },
  };
}
