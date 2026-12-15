import http from "node:http";
import { timingSafeEqual } from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { LookerConfig } from "./config.js";
import { type Credentials, getClient } from "./looker/client.js";
import { createServer, VERSION } from "./server.js";

const MAX_BODY_BYTES = 4 * 1024 * 1024;

function readBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      if (!text) return resolve(undefined);
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function rpcError(res: http.ServerResponse, status: number, message: string): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }));
}

function tokenMatches(header: string | undefined, expected: string): boolean {
  if (!header?.startsWith("Bearer ")) return false;
  const a = Buffer.from(header.slice(7));
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function header(req: http.IncomingMessage, name: string): string | undefined {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
}

/**
 * Stateless Streamable HTTP server for central/team deployments.
 * - MCP_HTTP_AUTH_TOKEN protects the endpoint with a bearer token.
 * - LOOKER_ALLOW_HEADER_CREDENTIALS=true lets each user send their own Looker API3 keys
 *   (X-Looker-Client-Id / X-Looker-Client-Secret) so Looker permissions apply per user.
 *   The Looker base URL is always fixed by server config.
 * - Zero-trust gateway credentials (LOOKER_ACCESS_GATEWAY etc.) come only from the server environment via
 *   cfg.gateway. Client request headers such as CF-Access-Client-Id are never read or forwarded.
 */
export function startHttpServer(cfg: LookerConfig): http.Server {
  const envCreds: Credentials | undefined =
    cfg.clientId && cfg.clientSecret ? { clientId: cfg.clientId, clientSecret: cfg.clientSecret } : undefined;

  if (!envCreds && !cfg.http.allowHeaderCredentials) {
    throw new Error(
      "HTTP mode needs LOOKER_CLIENT_ID/LOOKER_CLIENT_SECRET, or LOOKER_ALLOW_HEADER_CREDENTIALS=true so clients send their own keys.",
    );
  }
  if (!cfg.http.authToken && !["127.0.0.1", "localhost", "::1"].includes(cfg.http.host)) {
    console.error(
      "[looker-mcp] WARNING: HTTP server is listening on a non-local interface without MCP_HTTP_AUTH_TOKEN. Anyone who can reach it can query Looker.",
    );
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/healthz") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok", version: VERSION }));
      return;
    }
    if (url.pathname !== "/mcp") return rpcError(res, 404, "Not found. MCP endpoint is /mcp");
    if (cfg.http.authToken && !tokenMatches(header(req, "authorization"), cfg.http.authToken)) {
      return rpcError(res, 401, "Unauthorized");
    }
    if (req.method !== "POST") return rpcError(res, 405, "Method not allowed (stateless server: use POST)");

    let creds = envCreds;
    const hid = header(req, "x-looker-client-id");
    const hsecret = header(req, "x-looker-client-secret");
    if (cfg.http.allowHeaderCredentials && hid && hsecret) creds = { clientId: hid, clientSecret: hsecret };
    if (!creds) return rpcError(res, 401, "Missing Looker credentials (X-Looker-Client-Id / X-Looker-Client-Secret)");

    let body: unknown;
    try {
      body = await readBody(req);
    } catch (e) {
      return rpcError(res, 400, (e as Error).message);
    }

    try {
      const mcp = createServer(getClient(cfg, creds), cfg);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on("close", () => {
        void transport.close();
        void mcp.close();
      });
      await mcp.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (e) {
      if (!res.headersSent) rpcError(res, 500, (e as Error).message);
    }
  });

  server.listen(cfg.http.port, cfg.http.host, () => {
    console.error(`[looker-mcp] v${VERSION} HTTP listening on http://${cfg.http.host}:${cfg.http.port}/mcp -> ${cfg.baseUrl}`);
  });
  return server;
}
