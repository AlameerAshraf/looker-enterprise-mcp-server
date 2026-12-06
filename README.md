# Looker Enterprise MCP Server

**looker-enterprise-mcp-server** — a Model Context Protocol (MCP) server for Looker.

An MCP server that connects any chat agent (Claude Desktop, Claude Code, Cursor, VS Code, custom agents) to **your own Looker instance**. Users point it at their enterprise Looker URL, and the agent can explore models, run governed queries, read and summarize dashboards, download CSV/XLSX/PDF/PNG files, build Looks and dashboards, schedule deliveries, and review Looker usage.

- Works with Looker (Google Cloud core) and self-hosted or Looker-hosted instances using API 4.0
- Every call runs as the Looker user behind the API keys, so Looker's own permissions, row-level access filters and model sets apply
- Read-only by default. Write tools and SQL Runner are opt-in
- Runs over stdio for one person, or as an HTTP server for a team, where each user can send their own Looker keys
- No Looker SDK dependency: a small fetch-based client with token caching and refresh

## Tools

| Area | Tool | What it does |
|---|---|---|
| Connection | `whoami` | Test the connection; show the API user, Looker version and which capabilities are on |
| Discover | `list_models` | LookML models and explores, with optional text search |
| | `get_explore` | Dimensions, measures, parameters and required filters, grouped by view, with search |
| | `search_fields` | Find which explores contain a business term (for example "revenue") |
| | `get_field_values` | Real values of a dimension, so filters use exact values |
| Query | `run_query` | Ad-hoc query. Returns columnar rows, optional per-column stats and SQL, and an Explore link |
| | `get_query` | Turn a pasted Looker URL (Explore, `/x/` link, Look, dashboard) or a query id into a query definition |
| Content | `search_content` | Search Looks and dashboards by title or description |
| | `get_look` / `run_look` | Read a saved Look; run it, optionally overriding its filters |
| | `get_dashboard` | A dashboard's filters and tiles, and which filters each tile listens to |
| | `run_dashboard` | Run every tile with default or overridden dashboard filters, for "summarize this dashboard" requests |
| | `list_folders` / `get_folder_contents` | Browse folders |
| Download | `export_query` / `export_look` | Save results as csv, xlsx, json, md, html or txt, or render a chart as png/jpg (images are also shown inline) |
| | `render_dashboard` | Save a whole dashboard as a PDF, PNG or JPG, with filters |
| Schedules | `list_schedules` | Existing email and webhook deliveries |
| Admin | `usage_analytics` | System Activity reports: top dashboards, Looks and explores, active users, daily activity, slow queries, errors, query sources |
| | `validate_lookml` / `list_projects` | Run the LookML validator |
| | `validate_content` | Content Validator: find broken Looks and tiles |
| | `search_users` | Find users, for example to pick schedule recipients |
| **SQL** (`LOOKER_ALLOW_SQL`) | `list_connections`, `describe_connection`, `run_sql` | Browse warehouse schemas; run read-only SQL through SQL Runner |
| **Write** (`LOOKER_ALLOW_WRITE`) | `create_look` | Save a query as a Look |
| | `create_dashboard` | Create a dashboard with filters and tiles (query, Look or markdown) in one call |
| | `add_dashboard_tile` / `add_dashboard_filter` | Add to an existing dashboard |
| | `update_content` | Rename, move, trash or restore a Look or dashboard |
| | `create_schedule` / `send_now` / `delete_schedule` | Recurring or one-off email/webhook deliveries |

Prompts: `analyze_question`, `summarize_dashboard`, `usage_review`.

## Setup

### 1. Get Looker API keys

In Looker, go to **Admin → Users → (user) → Edit Keys → New API Key**. Copy the client ID and client secret.

- For one person, use that person's own keys. The agent then sees exactly what they see in Looker.
- For a shared service user, give it a role with only the models and permissions the agent should have. `access_data` and `see_looks`/`see_user_dashboards` are the minimum. Add `explore` for ad-hoc queries, `download_without_limit` for large exports, `see_system_activity` for `usage_analytics`, `use_sql_runner` for SQL, and `save_content`/`schedule_look_emails` for write tools.

### 2. Check the connection

No clone needed. `npx` downloads and builds the server straight from GitHub (needs Node 20+ and git):

```bash
LOOKER_BASE_URL=https://yourcompany.cloud.looker.com LOOKER_CLIENT_ID=xxx LOOKER_CLIENT_SECRET=yyy npx -y github:AlameerAshraf/looker-enterprise-mcp-server --check
```

`--check` prints `OK: connected to … as <user>` when everything is set up correctly. Run it once before adding the server to your agent: the first run builds the package, which can take longer than some clients wait for a server to start.

To work from a local copy instead, clone the repo, run `npm install` (it builds automatically), and use `node /absolute/path/to/looker-enterprise-mcp-server/dist/index.js` wherever the examples below use `npx`.

### 3. Add it to your agent

**Claude Code**

```bash
claude mcp add looker -e LOOKER_BASE_URL=https://yourcompany.cloud.looker.com -e LOOKER_CLIENT_ID=xxx -e LOOKER_CLIENT_SECRET=yyy -- npx -y github:AlameerAshraf/looker-enterprise-mcp-server
```

**Claude Desktop** (`~/Library/Application Support/Claude/claude_desktop_config.json`), **Cursor** (`~/.cursor/mcp.json`) and **Windsurf** use the same shape:

```json
{
  "mcpServers": {
    "looker": {
      "command": "npx",
      "args": ["-y", "github:AlameerAshraf/looker-enterprise-mcp-server"],
      "env": {
        "LOOKER_BASE_URL": "https://yourcompany.cloud.looker.com",
        "LOOKER_CLIENT_ID": "xxx",
        "LOOKER_CLIENT_SECRET": "yyy",
        "LOOKER_ALLOW_WRITE": "false"
      }
    }
  }
}
```

**VS Code** (`.vscode/mcp.json`). This version prompts for the secret instead of storing it:

```json
{
  "inputs": [{ "id": "looker-secret", "type": "promptString", "description": "Looker client secret", "password": true }],
  "servers": {
    "looker": {
      "command": "npx",
      "args": ["-y", "github:AlameerAshraf/looker-enterprise-mcp-server"],
      "env": {
        "LOOKER_BASE_URL": "https://yourcompany.cloud.looker.com",
        "LOOKER_CLIENT_ID": "xxx",
        "LOOKER_CLIENT_SECRET": "${input:looker-secret}"
      }
    }
  }
}
```

You can also keep the settings in a file and pass `--env-file /path/to/.env`. See `.env.example`.

### Team or central deployment (HTTP)

Run one server for everyone. With `LOOKER_ALLOW_HEADER_CREDENTIALS=true`, each user sends their own Looker keys, so Looker permissions still apply per person. The Looker URL is fixed on the server, and clients cannot change it.

```bash
git clone https://github.com/AlameerAshraf/looker-enterprise-mcp-server.git && cd looker-enterprise-mcp-server && docker build -t looker-mcp .
```

```bash
docker run -p 3000:3000 -e LOOKER_BASE_URL=https://yourcompany.cloud.looker.com -e MCP_HTTP_AUTH_TOKEN=change-me -e LOOKER_ALLOW_HEADER_CREDENTIALS=true looker-mcp
```

Client configuration for Streamable HTTP (Claude Code `.mcp.json`, Cursor and other clients that accept a URL and headers):

```json
{
  "mcpServers": {
    "looker": {
      "type": "http",
      "url": "https://mcp.yourcorp.com/mcp",
      "headers": {
        "Authorization": "Bearer change-me",
        "X-Looker-Client-Id": "xxx",
        "X-Looker-Client-Secret": "yyy"
      }
    }
  }
}
```

The health check is at `GET /healthz`. Put the server behind TLS (a load balancer or reverse proxy). If you set service-user keys in the server's environment instead, everyone shares that one user's access.

## Configuration

| Variable | Default | Description |
|---|---|---|
| `LOOKER_BASE_URL` | required | Instance URL, for example `https://acme.cloud.looker.com`, or `https://looker.acme.com:19999` for a legacy API port. A pasted `/api/4.0` suffix is removed |
| `LOOKER_CLIENT_ID` / `LOOKER_CLIENT_SECRET` | required for stdio | API3 keys. `LOOKERSDK_*` names also work |
| `LOOKER_ALLOW_WRITE` | `false` | Turn on the create, update, schedule, send and delete tools |
| `LOOKER_ALLOW_SQL` | `false` | Turn on the SQL Runner tools (read-only statements only) |
| `LOOKER_ALLOWED_MODELS` | all | Comma-separated allowlist of LookML models. Add `system__activity` to allow `usage_analytics` |
| `LOOKER_DEFAULT_ROW_LIMIT` / `LOOKER_MAX_ROW_LIMIT` | 500 / 5000 | Rows returned to the agent |
| `LOOKER_MAX_EXPORT_ROWS` | 100000 | Rows allowed in a file export |
| `LOOKER_MAX_RESPONSE_CHARS` | 80000 | Response size budget. Rows are trimmed whole, never cut mid-row |
| `LOOKER_TIMEOUT_SECONDS` | 120 | Timeout for each API call |
| `LOOKER_DOWNLOAD_DIR` | `~/Downloads/looker-mcp` | Where exports and renders are saved |
| `LOOKER_WEB_URL` | derived | Web UI address for links, if it differs from the API host |
| `LOOKER_VERIFY_SSL` | `true` | Set `false` only as a last resort. Prefer `NODE_EXTRA_CA_CERTS=/path/corp-ca.pem` |
| `MCP_HTTP_HOST` / `MCP_HTTP_PORT` | `127.0.0.1` / `3000` | HTTP mode bind address |
| `MCP_HTTP_AUTH_TOKEN` | none | Bearer token required on `/mcp` |
| `LOOKER_ALLOW_HEADER_CREDENTIALS` | `false` | Accept per-user `X-Looker-Client-Id` / `X-Looker-Client-Secret` headers |

For corporate proxies on Node 24 and later, set `NODE_USE_ENV_PROXY=1` together with `HTTPS_PROXY`.

## Security model

- **Looker is the source of truth for access.** The server never bypasses Looker. Every request uses the API user's token, so permissions, model sets and access filters apply.
- **Least capability by default.** Write and SQL tools are not registered unless you turn them on, so the agent never sees them. `LOOKER_ALLOWED_MODELS` narrows access further, including dashboard tiles and Looks.
- **SQL guard.** `run_sql` accepts a single `SELECT`, `WITH`, `SHOW`, `DESCRIBE` or `EXPLAIN` statement. Database grants on the Looker connection are still the real control.
- **Outward actions are marked.** `send_now` and `create_schedule` carry `openWorldHint`, and `delete_schedule` and `update_content` carry `destructiveHint`, so clients can ask for confirmation.
- **Files stay in one folder.** Export file names are sanitized to a base name inside `LOOKER_DOWNLOAD_DIR`.
- Keep secrets out of git. `.env` is already in `.gitignore`.

## Example requests

- "What were our top 10 product categories by revenue last quarter, and how did each change versus the quarter before?"
- "Summarize the Exec Overview dashboard for EMEA for the last 7 days."
- "Here's a Looker link: … Break the same numbers down by region."
- "Export the Weekly Pipeline Look to Excel."
- "Download the Sales dashboard as a PDF, with Region set to APAC."
- "Build a dashboard showing daily orders, revenue by channel, and a notes tile with your findings." (needs write tools)
- "Which dashboards are used the most, and which explores are slow?"

## Development

```bash
npm run build
```

```bash
npm test
```

```bash
npm run inspect
```

`npm test` runs end-to-end tests: a real MCP client, over both stdio and HTTP, talks to this server, which talks to a mock Looker API in `test/mock-looker.mjs`. `npm run inspect` opens the MCP Inspector.

Layout:

```
src/
  index.ts          CLI entry (stdio, --http, --check)
  http.ts           Stateless Streamable HTTP transport, bearer auth, per-user keys
  server.ts         Tool registration, capability gating, instructions, prompts
  config.ts         Environment configuration
  looker/client.ts  Looker API 4.0 client (login, token refresh, JSON/text/binary)
  tools/            metadata, query (+SQL), content, export, write (+schedules), admin
```

## Known limitations

- Authentication uses API3 keys only. OAuth or user-impersonation sign-in is not supported yet.
- `run_dashboard` skips merged-results tiles and SQL Runner tiles. Use `render_dashboard` to capture them.
- The Looker API does not expose LookML file contents, so `validate_lookml` reports errors but cannot show source.
- `usage_analytics` uses the standard `system__activity` field names. If your instance differs, the error names the field, and the agent can fall back to `get_explore("system__activity", "history")` and `run_query`.
