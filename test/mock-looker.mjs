// Minimal fake Looker API 4.0 for end-to-end tests. Not a full emulator: just enough surface
// to exercise every tool path (auth + token refresh, queries, content, rendering, writes).
import http from "node:http";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

export function startMockLooker() {
  const log = [];
  let tokenSeq = 0;
  let rejectedFirstToken = false;
  let renderPolls = 0;

  const explore = {
    name: "orders",
    label: "Orders",
    description: "Order lines",
    always_filter: [{ name: "orders.created_date", value: "last 90 days" }],
    joins: [{ name: "users" }],
    fields: {
      dimensions: [
        { name: "orders.status", label_short: "Status", view_label: "Orders", type: "string", enumerations: [{ value: "complete" }, { value: "pending" }] },
        { name: "orders.created_date", label_short: "Created Date", view_label: "Orders", type: "date_date" },
        { name: "users.region", label_short: "Region", view_label: "Users", type: "string", description: "Sales region" },
        { name: "orders.secret", label_short: "Secret", view_label: "Orders", type: "string", hidden: true },
      ],
      measures: [
        { name: "orders.count", label_short: "Count", view_label: "Orders", type: "count" },
        { name: "orders.total_revenue", label_short: "Total Revenue", view_label: "Orders", type: "sum", description: "Gross revenue" },
      ],
      filters: [],
      parameters: [],
    },
  };

  const look = {
    id: "7",
    title: "Revenue by Region",
    description: "Weekly",
    folder: { id: "12", name: "Sales" },
    query: { id: "55", model: "thelook", view: "orders", fields: ["users.region", "orders.total_revenue"], filters: { "orders.created_date": "last 90 days" } },
  };

  const dashboard = {
    id: "5",
    title: "Exec Overview",
    description: "KPIs",
    folder: { id: "12", name: "Sales" },
    dashboard_filters: [
      { id: "f1", name: "date", title: "Date", type: "field_filter", default_value: "last 30 days", model: "thelook", explore: "orders", dimension: "orders.created_date" },
      { id: "f2", name: "region", title: "Region", type: "field_filter", default_value: "", model: "thelook", explore: "orders", dimension: "users.region" },
    ],
    dashboard_elements: [
      {
        id: "e1",
        type: "vis",
        title: "Revenue",
        result_maker: {
          query: { model: "thelook", view: "orders", fields: ["orders.total_revenue"], filters: {} },
          filterables: [{ model: "thelook", view: "orders", listen: [
            { dashboard_filter_name: "date", field: "orders.created_date" },
            { dashboard_filter_name: "region", field: "users.region" },
          ] }],
        },
      },
      { id: "e2", type: "text", title_text: "Notes", body_text: "Hello" },
      { id: "e3", type: "vis", title: "Merged", result_maker: { merge_result_id: "m1" } },
      {
        id: "e4",
        type: "vis",
        title: "Secret model tile",
        result_maker: { query: { model: "secret_model", view: "x", fields: ["x.count"] } },
      },
    ],
  };

  const rowsFor = (body) => [
    { "users.region": "EMEA", "orders.total_revenue": 1200.5, echo_filters: JSON.stringify(body?.filters ?? {}) },
    { "users.region": "AMER", "orders.total_revenue": 3400, echo_filters: JSON.stringify(body?.filters ?? {}) },
    { "users.region": "APAC", "orders.total_revenue": null, echo_filters: JSON.stringify(body?.filters ?? {}) },
  ];

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString();
    let body;
    try {
      body = raw ? JSON.parse(raw) : undefined;
    } catch {
      body = raw;
    }
    const p = url.pathname.replace(/^\/api\/4\.0/, "");
    log.push({ method: req.method, path: p, query: Object.fromEntries(url.searchParams), body });

    const send = (status, data, type = "application/json") => {
      res.writeHead(status, { "Content-Type": type });
      res.end(Buffer.isBuffer(data) || typeof data === "string" ? data : JSON.stringify(data));
    };

    if (p === "/login" && req.method === "POST") {
      const form = new URLSearchParams(raw);
      if (form.get("client_id") !== "id" || form.get("client_secret") !== "secret") return send(403, { message: "bad creds" });
      tokenSeq++;
      return send(200, { access_token: `tok-${tokenSeq}`, token_type: "Bearer", expires_in: 3600 });
    }
    if (p === "/versions") return send(200, { looker_release_version: "25.0.0" });

    const auth = req.headers.authorization ?? "";
    if (!auth.startsWith("token tok-")) return send(401, { message: "Requires authentication." });
    if (auth === "token tok-1" && !rejectedFirstToken) {
      rejectedFirstToken = true;
      return send(401, { message: "token expired" });
    }

    const route = `${req.method} ${p}`;
    switch (true) {
      case route === "GET /user":
        return send(200, { id: "1", display_name: "API Bot", email: "bot@example.com", personal_folder_id: "99" });
      case route === "GET /lookml_models":
        return send(200, [
          { name: "thelook", label: "The Look", project_name: "ecom", explores: [{ name: "orders", label: "Orders" }, { name: "hidden_one", hidden: true }] },
          { name: "secret_model", label: "Secret", explores: [{ name: "x" }] },
        ]);
      case route === "GET /lookml_models/thelook/explores/orders":
        return send(200, explore);
      case route === "GET /models/thelook/views/orders/fields/orders.status/suggestions":
        return send(200, { suggestions: [{ value: "complete" }, { value: "pending" }] });
      case route === "POST /queries" && body?.fields?.includes("bad.field"):
        return send(200, { id: "102", slug: "bad", model: body.model, view: body.view });
      case route === "GET /queries/102/run/json":
        return send(200, [{ looker_error: "Unknown field bad.field" }]);
      case route === "POST /queries":
        return send(200, { id: "101", slug: "abc", client_id: "cid", share_url: "https://looker.test/x/abc", model: body.model, view: body.view });
      case route === "GET /queries/101/run/json":
        return send(200, rowsFor({ filters: { from: "saved" } }));
      case route === "GET /queries/101/run/sql":
        return send(200, "SELECT 1", "text/plain");
      case route === "GET /queries/101":
        return send(200, { id: "101", model: "thelook", view: "orders" });
      case route === "GET /queries/101/run/csv":
        return send(200, "region,revenue\nEMEA,1200.5\nAMER,3400\n", "text/csv");
      case route === "GET /queries/slug/abc":
        return send(200, { id: "101", slug: "abc", model: "thelook", view: "orders", fields: ["orders.count"], share_url: "https://looker.test/x/abc" });
      case route === "POST /queries/run/json":
        if (body?.fields?.includes("bad.field")) return send(200, [{ looker_error: "Unknown field bad.field" }]);
        return send(200, rowsFor(body));
      case route === "POST /queries/run/png":
        return send(200, PNG, "image/png");
      case route === "POST /queries/run/csv":
        return send(200, "a,b\n1,2\n", "text/csv");
      case route === "GET /looks/search":
        return send(200, [look]);
      case route === "GET /dashboards/search":
        return send(200, [dashboard]);
      case route === "GET /looks/7":
        return send(200, look);
      case route === "GET /looks/7/run/json":
        return send(200, rowsFor({}));
      case route === "GET /dashboards/5":
        return send(200, dashboard);
      case route === "POST /render_tasks/dashboards/5/pdf":
        renderPolls = 0;
        return send(200, { id: "rt1", status: "enqueued_for_query" });
      case route === "GET /render_tasks/rt1":
        renderPolls++;
        return send(200, { id: "rt1", status: renderPolls >= 2 ? "success" : "rendering" });
      case route === "GET /render_tasks/rt1/results":
        return send(200, Buffer.from("%PDF-1.4 fake"), "application/pdf");
      case route === "POST /looks":
        return send(200, { id: "300", title: body.title });
      case route === "POST /dashboards":
        return send(200, { id: "400", title: body.title });
      case route === "POST /dashboard_filters":
        return send(200, { id: "df1", name: body.name });
      case route === "POST /dashboard_elements":
        return send(200, { id: `el-${log.length}` });
      case route === "GET /scheduled_plans":
        return send(200, [{ id: "9", name: "Weekly", crontab: "0 9 * * 1", look_id: "7", scheduled_plan_destination: [{ type: "email", address: "a@b.c", format: "csv" }] }]);
      case route === "POST /sql_queries":
        return send(200, { slug: "sq1" });
      case route === "POST /sql_queries/sq1/run/json":
        return send(200, [{ n: 1 }, { n: 2 }]);
      default:
        return send(404, { message: `Not found: ${route}` });
    }
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ url: `http://127.0.0.1:${port}`, log, close: () => new Promise((r) => server.close(r)) });
    });
  });
}

/**
 * Fake zero-trust gateway (Cloudflare Access style) in front of a target URL.
 * `check(req)` decides per request: "ok" (proxy to target), "redirect" (302 to the login page on a separate
 * "team domain" origin, like <team>.cloudflareaccess.com) or "reject" (401 + cf-access-aud, like a bad token).
 * Paths under /api/4.0/moved/* answer with a same-origin 307 to /api/4.0/*.
 */
export async function startFakeGateway(target, check) {
  const log = [];
  const teamLog = [];

  const team = http.createServer((req, res) => {
    teamLog.push({ method: req.method, url: req.url, headers: { ...req.headers } });
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end("<html><body>Sign in to Cloudflare Access</body></html>");
  });
  await new Promise((r) => team.listen(0, "127.0.0.1", r));
  // A different origin than the gateway (different port), standing in for <team>.cloudflareaccess.com.
  const teamUrl = `http://127.0.0.1:${team.address().port}`;

  const gateway = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks);
    const verdict = check(req);
    log.push({ method: req.method, url: req.url, headers: { ...req.headers }, verdict });

    if (verdict === "redirect") {
      const self = `http://${req.headers.host}`;
      res.writeHead(302, {
        Location: `${teamUrl}/cdn-cgi/access/login/${req.headers.host}?kid=abc&redirect_url=${encodeURIComponent(req.url)}`,
        "WWW-Authenticate": `Cloudflare-Access resource_metadata="${self}/.well-known/cloudflare-access"`,
      });
      return res.end();
    }
    if (verdict === "reject") {
      res.writeHead(401, { "Content-Type": "text/html", "cf-access-aud": "aud123", "cf-access-domain": req.headers.host });
      return res.end("<html><body>Forbidden. You don't have permission to view this.</body></html>");
    }
    const moved = req.url.match(/^\/api\/4\.0\/moved(\/.*)$/);
    if (moved) {
      res.writeHead(307, { Location: `/api/4.0${moved[1]}` });
      return res.end();
    }
    const headers = { ...req.headers };
    for (const h of ["host", "connection", "content-length", "keep-alive", "transfer-encoding"]) delete headers[h];
    const upstream = await fetch(`${target}${req.url}`, {
      method: req.method,
      headers,
      body: raw.length ? raw : undefined,
      redirect: "manual",
    });
    const out = Buffer.from(await upstream.arrayBuffer());
    res.writeHead(upstream.status, { "Content-Type": upstream.headers.get("content-type") ?? "application/octet-stream" });
    res.end(out);
  });
  await new Promise((r) => gateway.listen(0, "127.0.0.1", r));

  return {
    url: `http://127.0.0.1:${gateway.address().port}`,
    teamUrl,
    log,
    teamLog,
    close: () => Promise.all([new Promise((r) => gateway.close(r)), new Promise((r) => team.close(r))]),
  };
}

/** Cloudflare Access service-token check: missing/unknown id -> login redirect, known id + wrong secret -> 401. */
export function cloudflareCheck(id, secret) {
  return (req) => {
    const gotId = req.headers["cf-access-client-id"];
    if (gotId !== id) return "redirect";
    return req.headers["cf-access-client-secret"] === secret ? "ok" : "reject";
  };
}
