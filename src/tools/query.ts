import { z } from "zod";
import type { Query } from "../looker/client.js";
import { assertModelAllowed, clampLimit, ok } from "../util.js";
import {
  apiFormat,
  checkLookerRowError,
  type Ctx,
  defineTool,
  exploreUrl,
  type LookerQuery,
  outputFormat,
  queryShape,
  READ,
  shapeRows,
  shapeText,
  summarizeQuery,
  toWriteQuery,
} from "./shared.js";

export interface RunOpts {
  format?: "json" | "csv" | "markdown";
  limit: number;
  includeStats?: boolean;
  maxChars?: number;
}

const runParams = (limit: number): Query => ({
  limit,
  apply_formatting: false,
  server_table_calcs: true,
  cache: true,
});

/** Run a saved query id (GET) or an inline query body (POST) and shape the result for the model. */
export async function executeQuery(
  ctx: Ctx,
  target: { queryId: string | number } | { body: LookerQuery } | { lookId: string | number },
  opts: RunOpts,
): Promise<Record<string, unknown>> {
  const fmt = apiFormat(opts.format);
  const maxChars = opts.maxChars ?? ctx.cfg.maxResponseChars;
  const responseType = fmt === "json" ? "json" : "text";
  let raw: unknown;
  if ("queryId" in target) {
    raw = await ctx.client.get(`/queries/${target.queryId}/run/${fmt}`, runParams(opts.limit), { responseType });
  } else if ("lookId" in target) {
    raw = await ctx.client.get(`/looks/${target.lookId}/run/${fmt}`, runParams(opts.limit), { responseType });
  } else {
    raw = await ctx.client.post(`/queries/run/${fmt}`, target.body, runParams(opts.limit), { responseType });
  }
  if (fmt === "json") {
    return shapeRows(checkLookerRowError(raw), { limit: opts.limit, maxChars, includeStats: opts.includeStats });
  }
  return shapeText(String(raw ?? ""), maxChars);
}

export async function createQuery(ctx: Ctx, body: LookerQuery): Promise<LookerQuery> {
  return ctx.client.post<LookerQuery>("/queries", body, {
    fields: "id,slug,client_id,share_url,expanded_share_url,model,view",
  });
}

/** Parse a Looker explore/share URL into something we can fetch. */
function parseLookerUrl(url: string): { slug?: string; lookId?: string; dashboardId?: string; expanded?: LookerQuery } {
  const u = new URL(url);
  const qid = u.searchParams.get("qid");
  if (qid) return { slug: qid };
  const x = u.pathname.match(/\/x\/([A-Za-z0-9]+)/);
  if (x) return { slug: x[1] };
  const look = u.pathname.match(/\/looks\/(\d+)/);
  if (look) return { lookId: look[1] };
  const dash = u.pathname.match(/\/(?:embed\/)?dashboards(?:-next)?\/([\w:]+)/);
  if (dash) return { dashboardId: dash[1] };
  const ex = u.pathname.match(/\/explore\/([^/]+)\/([^/?#]+)/);
  if (ex) {
    const p = u.searchParams;
    const filters: Record<string, string> = {};
    for (const [k, v] of p.entries()) {
      const m = k.match(/^f\[(.+)\]$/);
      if (m) filters[m[1]] = v;
    }
    const csv = (k: string) => p.get(k)?.split(",").filter(Boolean);
    return {
      expanded: {
        model: ex[1],
        view: ex[2],
        fields: csv("fields"),
        filters: Object.keys(filters).length ? filters : undefined,
        sorts: csv("sorts"),
        pivots: csv("pivots"),
        fill_fields: csv("fill_fields"),
        limit: p.get("limit") ?? undefined,
        dynamic_fields: p.get("dynamic_fields") ?? undefined,
        filter_expression: p.get("filter_expression") ?? undefined,
        query_timezone: p.get("query_timezone") ?? undefined,
      },
    };
  }
  throw new Error("Unrecognized Looker URL. Expected an Explore URL (with qid= or fields=), a /x/ short link, a Look, or a Dashboard URL.");
}

export function registerQueryTools(ctx: Ctx): void {
  const { client, cfg } = ctx;

  defineTool(
    ctx,
    "run_query",
    {
      title: "Run a Looker query",
      description:
        "Run an ad-hoc query against an explore (the core analytics tool). Returns rows plus an explore_url the user can open in Looker. " +
        "Workflow: list_models -> get_explore (pick exact field names) -> run_query. Prefer aggregated queries (dimensions + measures) and sorts over pulling raw rows. " +
        "Set include_stats for a per-column profile (min/max/mean/top values).",
      inputSchema: {
        ...queryShape,
        limit: z.number().int().optional().describe(`Row limit (default ${cfg.defaultRowLimit}, max ${cfg.maxRowLimit})`),
        output: outputFormat,
        include_stats: z.boolean().optional(),
        include_sql: z.boolean().optional().describe("Also return the SQL Looker generated"),
      },
      annotations: READ,
    },
    async (args) => {
      assertModelAllowed(cfg, args.model);
      const limit = clampLimit(cfg, args.limit);
      const created = await createQuery(ctx, toWriteQuery(args, limit));
      const [result, sql] = await Promise.all([
        executeQuery(ctx, { queryId: created.id! }, { format: args.output, limit, includeStats: args.include_stats }),
        args.include_sql
          ? client.get<string>(`/queries/${created.id}/run/sql`, undefined, { responseType: "text" })
          : Promise.resolve(undefined),
      ]);
      return ok({
        query_id: created.id,
        explore_url: exploreUrl(ctx, created),
        ...result,
        ...(sql ? { sql } : {}),
      });
    },
  );

  defineTool(
    ctx,
    "get_query",
    {
      title: "Inspect a query or Looker link",
      description:
        "Resolve a query by id, slug, or a pasted Looker URL (Explore link, /x/ short link, Look or Dashboard URL) into its definition (model, explore, fields, filters...). Use it to reuse or tweak what the user is looking at.",
      inputSchema: {
        query_id: z.union([z.string(), z.number()]).optional(),
        slug: z.string().optional().describe("Query slug (the qid= value in Explore URLs)"),
        url: z.string().url().optional().describe("Any Looker URL the user pasted"),
      },
      annotations: READ,
    },
    async ({ query_id, slug, url }) => {
      let q: LookerQuery | undefined;
      if (url) {
        const parsed = parseLookerUrl(url);
        if (parsed.dashboardId) {
          return ok({ type: "dashboard", dashboard_id: parsed.dashboardId, hint: "Use get_dashboard / run_dashboard." });
        }
        if (parsed.lookId) {
          const look = await client.get<{ id: string; title: string; query: LookerQuery }>(`/looks/${parsed.lookId}`);
          return ok({ type: "look", look_id: look.id, title: look.title, query: summarizeQuery(look.query) });
        }
        if (parsed.expanded) {
          return ok({ type: "explore", query: summarizeQuery(parsed.expanded), hint: "Pass these to run_query." });
        }
        slug = parsed.slug;
      }
      if (slug) q = await client.get<LookerQuery>(`/queries/slug/${encodeURIComponent(slug)}`);
      else if (query_id !== undefined) q = await client.get<LookerQuery>(`/queries/${query_id}`);
      else throw new Error("Provide one of query_id, slug or url.");
      return ok({ type: "query", query: summarizeQuery(q), explore_url: exploreUrl(ctx, q), hint: "Pass these to run_query." });
    },
  );
}

// ---------------------------------------------------------------------------------------------
// SQL Runner (opt-in via LOOKER_ALLOW_SQL)
// ---------------------------------------------------------------------------------------------

const READ_ONLY_SQL = /^(select|with|show|describe|desc|explain|values)\b/i;

function stripSqlComments(sql: string): string {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\n]*/g, " ")
    .trim();
}

export function assertReadOnlySql(sql: string): void {
  const s = stripSqlComments(sql);
  if (!READ_ONLY_SQL.test(s)) {
    throw new Error("Only read-only SQL is allowed (SELECT / WITH / SHOW / DESCRIBE / EXPLAIN).");
  }
  // a second statement after a semicolon is not allowed
  const body = s.replace(/'(?:[^']|'')*'/g, "''").replace(/"(?:[^"]|"")*"/g, '""');
  if (/;\s*\S/.test(body)) throw new Error("Only a single SQL statement is allowed.");
}

export function registerSqlTools(ctx: Ctx): void {
  const { client, cfg } = ctx;

  defineTool(
    ctx,
    "list_connections",
    {
      title: "List database connections",
      description: "List the database connections configured in Looker (names to use with run_sql / describe_connection).",
      inputSchema: {},
      annotations: READ,
    },
    async () => {
      const conns = await client.get<Array<Record<string, unknown>>>("/connections", {
        fields: "name,dialect_name,dialect,database,schema",
      });
      return ok(
        conns.map((c) => ({
          name: c.name,
          dialect: (c.dialect as { label?: string } | undefined)?.label ?? c.dialect_name,
          database: c.database,
          schema: c.schema,
        })),
      );
    },
  );

  defineTool(
    ctx,
    "describe_connection",
    {
      title: "Browse database schema",
      description:
        "Browse a connection's warehouse metadata: with only 'connection' lists schemas; add 'schema' to list tables; add 'table' to list columns.",
      inputSchema: {
        connection: z.string(),
        database: z.string().optional().describe("Needed for multi-database dialects such as BigQuery/Snowflake"),
        schema: z.string().optional(),
        table: z.string().optional(),
      },
      annotations: READ,
    },
    async ({ connection, database, schema, table }) => {
      const c = encodeURIComponent(connection);
      if (schema && table) {
        const cols = await client.get<Array<{ name: string; columns?: Array<Record<string, unknown>> }>>(
          `/connections/${c}/columns`,
          { database, schema_name: schema, table_names: table },
        );
        return ok(
          cols.map((t) => ({
            table: t.name,
            columns: (t.columns ?? []).map((col) => ({ name: col.name, type: col.data_type_database ?? col.data_type })),
          })),
        );
      }
      if (schema) {
        const tables = await client.get<Array<{ name: string; tables?: Array<{ name: string }> }>>(
          `/connections/${c}/tables`,
          { database, schema_name: schema },
        );
        return ok(tables.map((s) => ({ schema: s.name, tables: (s.tables ?? []).map((t) => t.name) })));
      }
      const schemas = await client.get<Array<{ name: string; is_default?: boolean }>>(`/connections/${c}/schemas`, {
        database,
      });
      return ok(schemas.map((s) => ({ schema: s.name, ...(s.is_default ? { default: true } : {}) })));
    },
  );

  defineTool(
    ctx,
    "run_sql",
    {
      title: "Run SQL (SQL Runner)",
      description:
        "Run a read-only SQL statement through Looker's SQL Runner against a connection (or a model's connection). Use only when the question cannot be answered from an explore. Database permissions of the Looker connection apply.",
      inputSchema: {
        sql: z.string(),
        connection: z.string().optional().describe("Connection name (see list_connections)"),
        model: z.string().optional().describe("Alternatively, run against this model's connection"),
        limit: z.number().int().optional().describe(`Max rows returned to you (default ${cfg.defaultRowLimit})`),
        output: outputFormat,
        include_stats: z.boolean().optional(),
      },
      annotations: READ,
    },
    async ({ sql, connection, model, limit, output, include_stats }) => {
      if (!connection && !model) throw new Error("Provide 'connection' or 'model'.");
      if (model) assertModelAllowed(cfg, model);
      assertReadOnlySql(sql);
      const lim = clampLimit(cfg, limit);
      const created = await client.post<{ slug: string }>("/sql_queries", {
        sql,
        ...(connection ? { connection_name: connection } : { model_name: model }),
      });
      const fmt = apiFormat(output);
      if (fmt === "json") {
        const raw = await client.post(`/sql_queries/${created.slug}/run/json`);
        const rows = checkLookerRowError(raw);
        return ok({
          sql_runner_url: `${client.webBase}/sql/${created.slug}`,
          ...shapeRows(rows.slice(0, lim), { limit: lim, maxChars: cfg.maxResponseChars, includeStats: include_stats }),
          ...(rows.length > lim ? { total_rows_fetched: rows.length } : {}),
        });
      }
      const text = await client.post<string>(`/sql_queries/${created.slug}/run/${fmt}`, undefined, undefined, {
        responseType: "text",
      });
      return ok({ sql_runner_url: `${client.webBase}/sql/${created.slug}`, ...shapeText(text, cfg.maxResponseChars) });
    },
  );
}
