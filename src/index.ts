#!/usr/bin/env node
import { existsSync } from "node:fs";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { startHttpServer } from "./http.js";
import { LookerClient } from "./looker/client.js";
import { createServer, VERSION } from "./server.js";

const HELP = `looker-mcp v${VERSION} - MCP server for Looker

Usage:
  looker-mcp                 Run over stdio (Claude Desktop, Claude Code, Cursor, ...)
  looker-mcp --http          Run a Streamable HTTP server at /mcp (team/central deployment)
  looker-mcp --check         Test the Looker connection and exit

Options:
  --port <n>                 HTTP port (default MCP_HTTP_PORT or 3000)
  --host <addr>              HTTP bind address (default MCP_HTTP_HOST or 127.0.0.1)
  --env-file <path>          Load environment variables from a file
  -h, --help                 Show help
  -v, --version              Show version

Required environment:
  LOOKER_BASE_URL            https://yourcompany.cloud.looker.com (add :19999 for legacy self-hosted API port)
  LOOKER_CLIENT_ID           API3 client id    (Admin > Users > Edit Keys)
  LOOKER_CLIENT_SECRET       API3 client secret

Looker behind a zero-trust gateway:
  LOOKER_ACCESS_GATEWAY      none (default) | cloudflare | headers
  LOOKER_CF_ACCESS_CLIENT_ID / LOOKER_CF_ACCESS_CLIENT_SECRET   Cloudflare Access service token
  LOOKER_EXTRA_HEADERS       JSON object of headers for other gateways (mode "headers")

See README.md for all options.`;

function argValue(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("-h") || args.includes("--help")) {
    console.log(HELP);
    return;
  }
  if (args.includes("-v") || args.includes("--version")) {
    console.log(VERSION);
    return;
  }

  const envFile = argValue(args, "--env-file") ?? process.env.LOOKER_ENV_FILE;
  const canLoadEnv = typeof process.loadEnvFile === "function";
  if (envFile) {
    if (!canLoadEnv) throw new Error("--env-file needs Node 20.12 or newer. Set the variables in your MCP client config instead.");
    process.loadEnvFile(envFile);
  } else if (canLoadEnv && !process.env.LOOKER_BASE_URL && existsSync(".env")) {
    process.loadEnvFile(".env");
  }

  const port = argValue(args, "--port");
  const host = argValue(args, "--host");
  if (port) process.env.MCP_HTTP_PORT = port;
  if (host) process.env.MCP_HTTP_HOST = host;

  const cfg = loadConfig();
  if (!cfg.verifySsl) {
    // Self-signed internal certs. Prefer NODE_EXTRA_CA_CERTS=/path/ca.pem over disabling verification.
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
  }

  if (args.includes("--http")) {
    startHttpServer(cfg);
    return;
  }

  if (!cfg.clientId || !cfg.clientSecret) {
    throw new Error("LOOKER_CLIENT_ID and LOOKER_CLIENT_SECRET are required.");
  }
  const client = new LookerClient(cfg, { clientId: cfg.clientId, clientSecret: cfg.clientSecret });

  if (args.includes("--check")) {
    const me = await client.get<{ id: string; display_name: string; email?: string }>("/user");
    const versions = await client.get<{ looker_release_version?: string }>("/versions").catch(() => ({}) as never);
    console.log(
      `OK: connected to ${cfg.baseUrl} (Looker ${(versions as { looker_release_version?: string }).looker_release_version ?? "?"}) as ${me.display_name} <${me.email ?? "no email"}> (user ${me.id})`,
    );
    console.log(
      `write tools: ${cfg.allowWrite ? "on" : "off"}, sql runner: ${cfg.allowSql ? "on" : "off"}, models: ${cfg.allowedModels?.join(",") ?? "all"}, access gateway: ${cfg.gateway.mode}`,
    );
    await client.logout();
    return;
  }

  const server = createServer(client, cfg);
  await server.connect(new StdioServerTransport());
  console.error(`[looker-mcp] v${VERSION} connected over stdio -> ${cfg.baseUrl}`);

  const shutdown = async () => {
    await client.logout();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error(`[looker-mcp] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
