import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import type { LookerConfig } from "../config.js";
import type { LookerClient } from "../looker/client.js";
import { columnStats, fail, packRows, truncateText, type ToolResult } from "../util.js";

export interface Ctx {
  server: McpServer;
  client: LookerClient;
  cfg: LookerConfig;
}

/** Register a tool with typed args and uniform error handling. */
export function defineTool<S extends z.ZodRawShape>(
  ctx: Ctx,
  name: string,
  config: { title: string; description: string; inputSchema: S; annotations?: ToolAnnotations },
  handler: (args: z.infer<z.ZodObject<S>>) => Promise<ToolResult>,
): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ctx.server.registerTool(name, config as any, (async (args: any) => {
    try {
      return await handler(args);
    } catch (e) {
      return fail(e);
    }
  }) as any);
}

export const READ: ToolAnnotations = { readOnlyHint: true, openWorldHint: false };
export const WRITE: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
export const DESTRUCTIVE: ToolAnnotations = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

// ---------------------------------------------------------------------------------------------
// Query definition shared by run/export/create tools
// ---------------------------------------------------------------------------------------------

export const queryShape = {
  model: z.string().describe("LookML model name, e.g. 'thelook'. Use list_models to discover."),
  explore: z.string().describe("Explore name inside the model, e.g. 'order_items'. Use get_explore to see its fields."),
  fields: z
    .array(z.string())
    .min(1)
    .describe("Fully-qualified fields 'view.field', e.g. ['orders.created_month','orders.total_revenue']"),
  filters: z
    .record(z.string(), z.string())
    .optional()
    .describe(
      "Field -> Looker filter expression. Examples: {'orders.created_date':'last 30 days', 'orders.status':'complete,shipped', 'orders.amount':'>100', 'users.state':'-California', 'products.name':'%shirt%'}",
    ),
  filter_expression: z
    .string()
    .optional()
    .describe("Advanced custom filter in Looker expression syntax, e.g. '${orders.amount} > 100 AND ${users.country} = \"US\"'"),
  sorts: z.array(z.string()).optional().describe("e.g. ['orders.total_revenue desc', 'orders.created_month']"),
  pivots: z.array(z.string()).optional().describe("Dimensions to pivot on (must also be in fields)"),
  fill_fields: z.array(z.string()).optional().describe("Date/time dimensions to fill gaps for"),
  dynamic_fields: z
    .union([z.string(), z.array(z.record(z.string(), z.unknown()))])
    .optional()
    .describe(
      "Table calculations / custom measures, Looker dynamic_fields JSON. e.g. [{\"table_calculation\":\"pct\",\"label\":\"% of total\",\"expression\":\"${orders.count}/sum(${orders.count})\",\"value_format_name\":\"percent_1\"}]",
    ),
  total: z.boolean().optional().describe("Include column totals"),
  row_total: z.string().optional().describe("'right' to include row totals for pivoted queries"),
  query_timezone: z.string().optional().describe("IANA timezone, e.g. 'America/New_York'"),
};

export const querySchema = z.object(queryShape);
export type QueryInput = z.infer<typeof querySchema>;

export interface LookerQuery {
  id?: string | number;
  slug?: string;
  client_id?: string;
  share_url?: string;
  expanded_share_url?: string;
  model: string;
  view: string;
  fields?: string[];
  filters?: Record<string, string> | null;
  filter_expression?: string | null;
  sorts?: string[] | null;
  pivots?: string[] | null;
  fill_fields?: string[] | null;
  dynamic_fields?: string | null;
  limit?: string | null;
  column_limit?: string | null;
  total?: boolean | null;
  row_total?: string | null;
  subtotals?: string[] | null;
  query_timezone?: string | null;
  vis_config?: Record<string, unknown> | null;
}

export function toWriteQuery(q: QueryInput, limit?: number, visConfig?: Record<string, unknown>): LookerQuery {
  const body: LookerQuery = { model: q.model, view: q.explore, fields: q.fields };
  if (q.filters && Object.keys(q.filters).length) body.filters = q.filters;
  if (q.filter_expression) body.filter_expression = q.filter_expression;
  if (q.sorts?.length) body.sorts = q.sorts;
  if (q.pivots?.length) body.pivots = q.pivots;
  if (q.fill_fields?.length) body.fill_fields = q.fill_fields;
  if (q.dynamic_fields) {
    body.dynamic_fields = typeof q.dynamic_fields === "string" ? q.dynamic_fields : JSON.stringify(q.dynamic_fields);
  }
  if (q.total !== undefined) body.total = q.total;
  if (q.row_total) body.row_total = q.row_total;
  if (q.query_timezone) body.query_timezone = q.query_timezone;
  if (limit !== undefined) body.limit = String(limit);
  if (visConfig) body.vis_config = visConfig;
  return body;
}

/** Copy a stored query (from a look/tile) into a writable body, dropping read-only fields. */
export function cloneQuery(q: LookerQuery, overrides: Partial<LookerQuery> = {}): LookerQuery {
  const keep: Array<keyof LookerQuery> = [
    "model",
    "view",
    "fields",
    "filters",
    "filter_expression",
    "sorts",
    "pivots",
    "fill_fields",
    "dynamic_fields",
    "limit",
    "column_limit",
    "total",
    "row_total",
    "subtotals",
    "query_timezone",
    "vis_config",
  ];
  const out: Record<string, unknown> = {};
  for (const k of keep) if (q[k] !== undefined && q[k] !== null) out[k] = q[k];
  return { ...(out as unknown as LookerQuery), ...overrides };
}

export function summarizeQuery(q: LookerQuery | null | undefined): Record<string, unknown> | undefined {
  if (!q) return undefined;
  const out: Record<string, unknown> = { model: q.model, explore: q.view, fields: q.fields };
  if (q.filters && Object.keys(q.filters).length) out.filters = q.filters;
  if (q.filter_expression) out.filter_expression = q.filter_expression;
  if (q.sorts?.length) out.sorts = q.sorts;
  if (q.pivots?.length) out.pivots = q.pivots;
  if (q.dynamic_fields) out.dynamic_fields = q.dynamic_fields;
  if (q.limit) out.limit = q.limit;
  if (q.id) out.query_id = q.id;
  if (q.share_url) out.explore_url = q.share_url;
  return out;
}

export function exploreUrl(ctx: Ctx, q: LookerQuery): string | undefined {
  if (q.share_url) return q.share_url;
  if (q.client_id) return `${ctx.client.webBase}/explore/${q.model}/${q.view}?qid=${q.client_id}`;
  return undefined;
}

// ---------------------------------------------------------------------------------------------
// Result shaping
// ---------------------------------------------------------------------------------------------

export type Row = Record<string, unknown>;

export function checkLookerRowError(rows: unknown): Row[] {
  if (!Array.isArray(rows)) {
    if (rows && typeof rows === "object" && "looker_error" in rows) {
      throw new Error(`Looker query error: ${(rows as { looker_error: string }).looker_error}`);
    }
    throw new Error(`Unexpected query result: ${String(rows).slice(0, 300)}`);
  }
  if (rows.length === 1 && rows[0] && typeof rows[0] === "object" && "looker_error" in rows[0]) {
    throw new Error(`Looker query error: ${(rows[0] as { looker_error: string }).looker_error}`);
  }
  return rows as Row[];
}

/** Columnar, token-efficient result payload. */
export function shapeRows(
  rows: Row[],
  opts: { limit: number; maxChars: number; includeStats?: boolean },
): Record<string, unknown> {
  const columns = new Set<string>();
  for (const r of rows.slice(0, 100)) Object.keys(r).forEach((k) => columns.add(k));
  const cols = [...columns];
  const packed = packRows(rows, opts.maxChars);
  const out: Record<string, unknown> = {
    row_count: rows.length,
    columns: cols,
    rows: packed.rows.map((r) => cols.map((c) => r[c] ?? null)),
  };
  if (rows.length >= opts.limit) {
    out.note = `Result hit the row limit (${opts.limit}); more rows may exist. Aggregate further, add filters, or raise limit.`;
  }
  if (packed.truncated_for_size) {
    out.truncated = `Only the first ${packed.returned} of ${rows.length} rows are shown to stay within the response size budget.`;
  }
  if (opts.includeStats) out.stats = columnStats(rows);
  return out;
}

export function shapeText(text: string, maxChars: number): Record<string, unknown> {
  const t = truncateText(text, maxChars);
  return t.truncated ? { data: t.text, truncated: "Output truncated to fit the response budget." } : { data: t.text };
}

export const outputFormat = z
  .enum(["json", "csv", "markdown"])
  .optional()
  .describe("How rows are returned to you. 'json' (default) is columnar; 'markdown' renders a table; 'csv' is compact text.");

export function apiFormat(fmt: "json" | "csv" | "markdown" | undefined): "json" | "csv" | "md" {
  return fmt === "markdown" ? "md" : fmt ?? "json";
}

/** Run async jobs with bounded concurrency. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

export const visTypeSchema = z
  .string()
  .optional()
  .describe(
    "Visualization type: looker_column, looker_bar, looker_line, looker_area, looker_pie, looker_donut_multiples, looker_scatter, looker_grid (table), single_value, looker_funnel, looker_timeline, looker_google_map, looker_wordcloud",
  );

export function visConfig(visType?: string, extra?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!visType && !extra) return undefined;
  return { ...(visType ? { type: visType } : {}), ...(extra ?? {}) };
}
