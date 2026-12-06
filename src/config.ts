import os from "node:os";
import path from "node:path";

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
    http: {
      port: int(env.MCP_HTTP_PORT ?? env.PORT, 3000),
      host: env.MCP_HTTP_HOST ?? "127.0.0.1",
      authToken: env.MCP_HTTP_AUTH_TOKEN || undefined,
      allowHeaderCredentials: bool(env.LOOKER_ALLOW_HEADER_CREDENTIALS, false),
    },
  };
}
