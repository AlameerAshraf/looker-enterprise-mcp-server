// End-to-end: real MCP client -> looker-mcp (stdio and HTTP) -> fake Looker API.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startMockLooker } from "./mock-looker.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const entry = path.join(root, "dist", "index.js");

function parse(result) {
  const text = result.content.find((c) => c.type === "text")?.text ?? "";
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function call(client, name, args = {}) {
  const res = await client.callTool({ name, arguments: args });
  return { res, data: parse(res) };
}

describe("stdio, read-only, model allowlist", () => {
  let mock;
  let client;
  let dir;

  before(async () => {
    mock = await startMockLooker();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "looker-mcp-"));
    client = new Client({ name: "test", version: "1" });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [entry],
        env: {
          PATH: process.env.PATH,
          LOOKER_BASE_URL: `${mock.url}/api/4.0/`,
          LOOKER_CLIENT_ID: "id",
          LOOKER_CLIENT_SECRET: "secret",
          LOOKER_ALLOWED_MODELS: "thelook,system__activity",
          LOOKER_DOWNLOAD_DIR: dir,
        },
        stderr: "ignore",
      }),
    );
  });
  after(async () => {
    await client?.close();
    await mock?.close();
  });

  test("tool list hides write and SQL tools by default", async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    for (const n of ["whoami", "list_models", "get_explore", "run_query", "run_dashboard", "export_query", "render_dashboard", "usage_analytics"]) {
      assert.ok(names.includes(n), `missing ${n}`);
    }
    for (const n of ["create_look", "create_dashboard", "run_sql", "send_now", "delete_schedule"]) {
      assert.ok(!names.includes(n), `should hide ${n}`);
    }
    const rq = tools.find((t) => t.name === "run_query");
    assert.equal(rq.annotations.readOnlyHint, true);
    assert.ok(rq.inputSchema.properties.fields);
  });

  test("whoami survives an expired token (re-login on 401)", async () => {
    const { res, data } = await call(client, "whoami");
    assert.ok(!res.isError, JSON.stringify(data));
    assert.equal(data.user.email, "bot@example.com");
    assert.equal(data.looker_version, "25.0.0");
    assert.equal(mock.log.filter((l) => l.path === "/login").length, 2);
  });

  test("list_models filters by allowlist and hides hidden explores", async () => {
    const { data } = await call(client, "list_models");
    assert.deepEqual(data.models.map((m) => m.model), ["thelook"]);
    assert.deepEqual(data.models[0].explores.map((e) => e.name), ["orders"]);
  });

  test("get_explore groups fields, reports required filters, supports search", async () => {
    const { data } = await call(client, "get_explore", { model: "thelook", explore: "orders" });
    assert.equal(data.required_filters[0].name, "orders.created_date");
    assert.ok(data.views.Orders.dimensions.some((d) => d.name === "orders.status"));
    assert.ok(!JSON.stringify(data).includes("orders.secret"));
    const s = await call(client, "get_explore", { model: "thelook", explore: "orders", search: "revenue" });
    assert.equal(s.data.field_count, 1);
  });

  test("disallowed model is rejected", async () => {
    const { res, data } = await call(client, "get_explore", { model: "secret_model", explore: "x" });
    assert.equal(res.isError, true);
    assert.match(data, /LOOKER_ALLOWED_MODELS/);
  });

  test("get_field_values", async () => {
    const { data } = await call(client, "get_field_values", { model: "thelook", explore: "orders", field: "orders.status" });
    assert.deepEqual(data.values, ["complete", "pending"]);
  });

  test("run_query returns columnar rows, stats, SQL and explore link", async () => {
    const { res, data } = await call(client, "run_query", {
      model: "thelook",
      explore: "orders",
      fields: ["users.region", "orders.total_revenue"],
      filters: { "orders.created_date": "last 30 days" },
      sorts: ["orders.total_revenue desc"],
      limit: 99999,
      include_stats: true,
      include_sql: true,
    });
    assert.ok(!res.isError, JSON.stringify(data));
    assert.equal(data.explore_url, "https://looker.test/x/abc");
    assert.equal(data.row_count, 3);
    assert.equal(data.columns[0], "users.region");
    assert.equal(data.stats["orders.total_revenue"].max, 3400);
    assert.equal(data.stats["orders.total_revenue"].nulls, 1);
    assert.equal(data.sql, "SELECT 1");
    const created = mock.log.filter((l) => l.method === "POST" && l.path === "/queries").at(-1);
    assert.equal(created.body.view, "orders");
    assert.equal(created.body.limit, "5000", "limit clamped to max");
  });

  test("Looker query errors surface as tool errors", async () => {
    const { res, data } = await call(client, "run_query", { model: "thelook", explore: "orders", fields: ["bad.field"] });
    assert.equal(res.isError, true);
    assert.match(data, /Unknown field bad.field/);
  });

  test("get_query resolves qid links and expanded explore URLs", async () => {
    const a = await call(client, "get_query", { url: "https://looker.test/explore/thelook/orders?qid=abc" });
    assert.equal(a.data.query.model, "thelook");
    const b = await call(client, "get_query", {
      url: "https://looker.test/explore/thelook/orders?fields=orders.count,users.region&f[users.region]=EMEA&limit=10",
    });
    assert.deepEqual(b.data.query.fields, ["orders.count", "users.region"]);
    assert.equal(b.data.query.filters["users.region"], "EMEA");
  });

  test("search_content wildcards the term and returns links", async () => {
    const { data } = await call(client, "search_content", { query: "revenue" });
    assert.equal(data.looks[0].url, `${mock.url}/looks/7`);
    assert.equal(data.dashboards[0].id, "5");
    const req = mock.log.find((l) => l.path === "/looks/search");
    assert.equal(req.query.title, "%revenue%");
  });

  test("run_look with filter override runs an inline merged query", async () => {
    const { data } = await call(client, "run_look", { look_id: 7, filters: { "users.region": "EMEA" } });
    const filters = JSON.parse(data.rows[0][2]);
    assert.deepEqual(filters, { "orders.created_date": "last 90 days", "users.region": "EMEA" });
  });

  test("run_dashboard applies defaults + overrides, skips text/merged/disallowed tiles", async () => {
    const { data } = await call(client, "run_dashboard", { dashboard_id: "5", filters: { Region: "EMEA" } });
    const byId = Object.fromEntries(data.tiles.map((t) => [t.tile_id, t]));
    assert.deepEqual(byId.e1.dashboard_filters_applied, { "orders.created_date": "last 30 days", "users.region": "EMEA" });
    assert.equal(byId.e2.text, "Notes\nHello");
    assert.match(byId.e3.skipped, /Merged/);
    assert.match(byId.e4.skipped, /not allowed/);
    assert.match(data.url, /region=EMEA/);
  });

  test("run_dashboard rejects unknown filters with the available list", async () => {
    const { res, data } = await call(client, "run_dashboard", { dashboard_id: "5", filters: { Country: "US" } });
    assert.equal(res.isError, true);
    assert.match(data, /Available: Date, Region/);
  });

  test("export_query saves CSV and PNG (PNG also inline)", async () => {
    const csv = await call(client, "export_query", { query_id: 101, format: "csv", file_name: "../../etc/evil" });
    assert.ok(csv.data.saved_to.startsWith(dir), "file stays inside download dir");
    assert.match(fs.readFileSync(csv.data.saved_to, "utf8"), /EMEA,1200.5/);
    const png = await call(client, "export_query", {
      query: { model: "thelook", explore: "orders", fields: ["orders.count"] },
      format: "png",
      vis_type: "looker_column",
    });
    assert.ok(png.res.content.some((c) => c.type === "image" && c.mimeType === "image/png"));
  });

  test("render_dashboard refuses dashboards that use disallowed models", async () => {
    const { res, data } = await call(client, "render_dashboard", { dashboard_id: "5" });
    assert.equal(res.isError, true);
    assert.match(data, /secret_model/);
  });

  test("usage_analytics queries system__activity", async () => {
    const { res } = await call(client, "usage_analytics", { report: "top_dashboards", days: 7 });
    assert.ok(!res.isError);
    const q = mock.log.filter((l) => l.path === "/queries/run/json").at(-1);
    assert.equal(q.body.model, "system__activity");
    assert.equal(q.body.filters["history.created_date"], "7 days");
  });

  test("prompts are listed", async () => {
    const { prompts } = await client.listPrompts();
    assert.deepEqual(prompts.map((p) => p.name).sort(), ["analyze_question", "summarize_dashboard", "usage_review"]);
  });
});

describe("http, write + sql enabled, per-user header credentials", () => {
  let mock;
  let proc;
  let base;
  let client;
  let dir;
  const TOKEN = "s3cret-token";

  before(async () => {
    mock = await startMockLooker();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "looker-mcp-http-"));
    const port = 39000 + Math.floor(Math.random() * 1000);
    base = `http://127.0.0.1:${port}`;
    proc = spawn(process.execPath, [entry, "--http", "--port", String(port)], {
      env: {
        PATH: process.env.PATH,
        LOOKER_BASE_URL: mock.url,
        LOOKER_ALLOW_HEADER_CREDENTIALS: "true",
        LOOKER_ALLOW_WRITE: "true",
        LOOKER_ALLOW_SQL: "true",
        MCP_HTTP_AUTH_TOKEN: TOKEN,
        LOOKER_DOWNLOAD_DIR: dir,
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    for (let i = 0; i < 50; i++) {
      try {
        if ((await fetch(`${base}/healthz`)).ok) break;
      } catch {
        /* not up yet */
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    client = new Client({ name: "test-http", version: "1" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
        requestInit: {
          headers: { Authorization: `Bearer ${TOKEN}`, "X-Looker-Client-Id": "id", "X-Looker-Client-Secret": "secret" },
        },
      }),
    );
  });
  after(async () => {
    await client?.close();
    proc?.kill();
    await mock?.close();
  });

  test("rejects requests without the bearer token", async () => {
    const r = await fetch(`${base}/mcp`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    assert.equal(r.status, 401);
  });

  test("write and SQL tools are exposed", async () => {
    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const n of ["create_look", "create_dashboard", "add_dashboard_tile", "create_schedule", "send_now", "run_sql", "describe_connection"]) {
      assert.ok(names.includes(n), `missing ${n}`);
    }
  });

  test("run_sql allows SELECT and blocks writes / stacked statements", async () => {
    const okRes = await call(client, "run_sql", { connection: "wh", sql: "-- hi\nselect 1" });
    assert.ok(!okRes.res.isError, JSON.stringify(okRes.data));
    assert.equal(okRes.data.row_count, 2);
    const del = await call(client, "run_sql", { connection: "wh", sql: "delete from users" });
    assert.equal(del.res.isError, true);
    const stacked = await call(client, "run_sql", { connection: "wh", sql: "select 1; drop table users" });
    assert.equal(stacked.res.isError, true);
    const quoted = await call(client, "run_sql", { connection: "wh", sql: "select ';' as semi" });
    assert.ok(!quoted.res.isError);
  });

  test("create_look defaults to the personal folder", async () => {
    const { data } = await call(client, "create_look", {
      title: "Rev",
      query: { model: "thelook", explore: "orders", fields: ["orders.total_revenue"] },
      vis_type: "single_value",
    });
    assert.equal(data.look_id, "300");
    assert.equal(data.folder_id, "99");
    const q = mock.log.filter((l) => l.path === "/queries" && l.method === "POST").at(-1);
    assert.equal(q.body.vis_config.type, "single_value");
  });

  test("create_dashboard creates filters and wires tiles", async () => {
    const { res, data } = await call(client, "create_dashboard", {
      title: "AI Dash",
      filters: [{ title: "Date", model: "thelook", explore: "orders", dimension: "orders.created_date", default_value: "last 7 days" }],
      tiles: [
        { title: "Revenue", query: { model: "thelook", explore: "orders", fields: ["orders.total_revenue"] }, listen: { Date: "orders.created_date" } },
        { title: "Notes", text: "Revenue is up" },
      ],
    });
    assert.ok(!res.isError, JSON.stringify(data));
    assert.equal(data.dashboard_id, "400");
    assert.ok(data.tiles.every((t) => !t.error), JSON.stringify(data.tiles));
    const els = mock.log.filter((l) => l.path === "/dashboard_elements");
    assert.deepEqual(els[0].body.result_maker.filterables[0].listen, [{ dashboard_filter_name: "Date", field: "orders.created_date" }]);
    assert.equal(els[1].body.type, "text");
  });

  test("list_schedules and render_dashboard (pdf)", async () => {
    const s = await call(client, "list_schedules");
    assert.equal(s.data[0].destinations[0].address, "a@b.c");
    const r = await call(client, "render_dashboard", { dashboard_id: "5", format: "pdf", filters: { Date: "last 7 days" } });
    assert.ok(!r.res.isError, JSON.stringify(r.data));
    assert.match(fs.readFileSync(r.data.saved_to, "utf8"), /%PDF/);
    const task = mock.log.find((l) => l.path === "/render_tasks/dashboards/5/pdf");
    assert.equal(task.body.dashboard_filters, "date=last%207%20days");
  });
});

describe("config and error messages", () => {
  test("normalizeBaseUrl reduces any pasted Looker URL to its origin", async () => {
    const { normalizeBaseUrl } = await import("../dist/config.js");
    assert.equal(normalizeBaseUrl("acme.cloud.looker.com"), "https://acme.cloud.looker.com");
    assert.equal(normalizeBaseUrl("https://acme.cloud.looker.com/api/4.0/"), "https://acme.cloud.looker.com");
    assert.equal(normalizeBaseUrl("https://looker.acme.io:19999/dashboards/12?x=1"), "https://looker.acme.io:19999");
    assert.throws(() => normalizeBaseUrl("http://"), /Invalid Looker URL/);
  });

  test("columnStats handles large columns without blowing the stack", async () => {
    const { columnStats } = await import("../dist/util.js");
    const rows = Array.from({ length: 300000 }, (_, i) => ({ n: i }));
    const s = columnStats(rows);
    assert.equal(s.n.min, 0);
    assert.equal(s.n.max, 299999);
  });

  test("--check explains an unreachable Looker instead of 'fetch failed'", async () => {
    const net = await import("node:net");
    const port = await new Promise((resolve) => {
      const srv = net.createServer().listen(0, "127.0.0.1", () => {
        const p = srv.address().port;
        srv.close(() => resolve(p));
      });
    });
    const out = await new Promise((resolve) => {
      const p = spawn(process.execPath, [entry, "--check"], {
        env: { PATH: process.env.PATH, LOOKER_BASE_URL: `http://127.0.0.1:${port}`, LOOKER_CLIENT_ID: "x", LOOKER_CLIENT_SECRET: "y" },
      });
      let err = "";
      p.stderr.on("data", (d) => (err += d));
      p.on("close", (code) => resolve({ code, err }));
    });
    assert.equal(out.code, 1);
    assert.match(out.err, new RegExp(`Cannot reach Looker at http://127\\.0\\.0\\.1:${port} \\(ECONNREFUSED\\)`));
    assert.match(out.err, /connection refused/);
  });
});
