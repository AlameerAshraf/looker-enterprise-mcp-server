import { z } from "zod";
import { assertModelAllowed, isModelAllowed, json, ok, pick } from "../util.js";
import { type Ctx, defineTool, mapLimit, READ } from "./shared.js";

interface LookmlModel {
  name: string;
  label?: string;
  project_name?: string;
  explores?: Array<{ name: string; label?: string; description?: string; hidden?: boolean; group_label?: string }>;
}

interface ExploreField {
  name: string;
  label?: string;
  label_short?: string;
  view_label?: string;
  type?: string;
  description?: string;
  hidden?: boolean;
  group_label?: string;
  field_group_label?: string;
  primary_key?: boolean;
  enumerations?: Array<{ label: string; value: unknown }> | null;
  sql?: string;
  tags?: string[];
  suggestable?: boolean;
  value_format?: string;
  measure?: boolean;
  is_timeframe?: boolean;
}

interface Explore {
  name: string;
  label?: string;
  description?: string;
  model_name?: string;
  always_filter?: Array<{ name: string; value: string }>;
  conditionally_filter?: Array<{ name: string; value: string }>;
  fields?: {
    dimensions?: ExploreField[];
    measures?: ExploreField[];
    filters?: ExploreField[];
    parameters?: ExploreField[];
  };
  joins?: Array<{ name: string; relationship?: string; type?: string }>;
}

export async function fetchModels(ctx: Ctx): Promise<LookmlModel[]> {
  const models = await ctx.client.get<LookmlModel[]>("/lookml_models");
  return models.filter((m) => isModelAllowed(ctx.cfg, m.name));
}

function compactField(f: ExploreField, includeSql: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = { name: f.name, label: f.label_short ?? f.label, type: f.type };
  if (f.description) out.description = f.description;
  const group = f.field_group_label ?? f.group_label;
  if (group) out.group = group;
  if (f.primary_key) out.primary_key = true;
  if (f.hidden) out.hidden = true;
  if (f.tags?.length) out.tags = f.tags;
  if (f.enumerations?.length && f.enumerations.length <= 25) out.allowed_values = f.enumerations.map((e) => e.value);
  if (includeSql && f.sql) out.sql = f.sql;
  return out;
}

function matches(f: ExploreField, term: string): boolean {
  const t = term.toLowerCase();
  return [f.name, f.label, f.label_short, f.view_label, f.description, f.group_label, ...(f.tags ?? [])]
    .filter(Boolean)
    .some((s) => String(s).toLowerCase().includes(t));
}

export function registerMetadataTools(ctx: Ctx): void {
  const { client, cfg } = ctx;

  defineTool(
    ctx,
    "whoami",
    {
      title: "Who am I / connection test",
      description:
        "Verify the Looker connection and show the current API user (id, email, personal folder), the Looker version, and which capabilities this MCP server has enabled. Call this first if anything fails.",
      inputSchema: {},
      annotations: READ,
    },
    async () => {
      const [user, versions] = await Promise.all([
        client.get<Record<string, unknown>>("/user"),
        client.get<Record<string, unknown>>("/versions").catch(() => ({})),
      ]);
      return ok({
        instance: cfg.baseUrl,
        looker_version: (versions as Record<string, unknown>).looker_release_version,
        user: pick(user, [
          "id",
          "display_name",
          "email",
          "first_name",
          "last_name",
          "personal_folder_id",
          "home_folder_id",
          "role_ids",
          "group_ids",
          "locale",
        ]),
        server_capabilities: {
          write_tools: cfg.allowWrite,
          sql_runner: cfg.allowSql,
          allowed_models: cfg.allowedModels ?? "all",
          default_row_limit: cfg.defaultRowLimit,
          max_row_limit: cfg.maxRowLimit,
          download_dir: cfg.downloadDir,
          access_gateway: cfg.gateway.mode,
        },
      });
    },
  );

  defineTool(
    ctx,
    "list_models",
    {
      title: "List LookML models and explores",
      description:
        "List the LookML models and their explores (the queryable datasets). Start here to find where data lives. Hidden explores are omitted unless include_hidden is true.",
      inputSchema: {
        model: z.string().optional().describe("Only return this model"),
        search: z.string().optional().describe("Case-insensitive text to match against explore name/label/description"),
        include_hidden: z.boolean().optional(),
      },
      annotations: READ,
    },
    async ({ model, search, include_hidden }) => {
      let models = await fetchModels(ctx);
      if (model) models = models.filter((m) => m.name === model);
      const term = search?.toLowerCase();
      const out = models
        .map((m) => ({
          model: m.name,
          label: m.label,
          project: m.project_name,
          explores: (m.explores ?? [])
            .filter((e) => include_hidden || !e.hidden)
            .filter(
              (e) =>
                !term ||
                [e.name, e.label, e.description, e.group_label, m.name, m.label]
                  .filter(Boolean)
                  .some((s) => String(s).toLowerCase().includes(term)),
            )
            .map((e) => pick(e, ["name", "label", "description", "group_label"])),
        }))
        .filter((m) => m.explores.length > 0);
      return ok({ model_count: out.length, models: out });
    },
  );

  defineTool(
    ctx,
    "get_explore",
    {
      title: "Get explore fields",
      description:
        "Describe an explore: its dimensions, measures, filter-only fields and parameters (grouped by view), required filters, and joins. Use the field 'name' values (view.field) in run_query. Use 'search' to narrow big explores.",
      inputSchema: {
        model: z.string(),
        explore: z.string(),
        search: z.string().optional().describe("Only fields whose name/label/description/tags contain this text"),
        field_kinds: z
          .array(z.enum(["dimensions", "measures", "filters", "parameters"]))
          .optional()
          .describe("Default: all kinds"),
        include_hidden: z.boolean().optional(),
        include_sql: z.boolean().optional().describe("Include LookML SQL for each field (requires developer permission)"),
        names_only: z.boolean().optional().describe("Return only field names (compact, for very large explores)"),
      },
      annotations: READ,
    },
    async ({ model, explore, search, field_kinds, include_hidden, include_sql, names_only }) => {
      assertModelAllowed(cfg, model);
      const ex = await client.get<Explore>(
        `/lookml_models/${encodeURIComponent(model)}/explores/${encodeURIComponent(explore)}`,
      );
      const kinds = field_kinds ?? (["dimensions", "measures", "filters", "parameters"] as const);
      const build = (namesOnly: boolean) => {
        const views: Record<string, Record<string, unknown[]>> = {};
        let total = 0;
        for (const kind of kinds) {
          for (const f of ex.fields?.[kind] ?? []) {
            if (f.hidden && !include_hidden) continue;
            if (search && !matches(f, search)) continue;
            const view = f.view_label ?? f.name.split(".")[0];
            views[view] ??= {};
            views[view][kind] ??= [];
            views[view][kind].push(namesOnly ? f.name : compactField(f, !!include_sql));
            total++;
          }
        }
        return { views, total };
      };
      let { views, total } = build(!!names_only);
      const result: Record<string, unknown> = {
        model,
        explore: ex.name,
        label: ex.label,
        description: ex.description,
      };
      if (ex.always_filter?.length) result.required_filters = ex.always_filter;
      if (ex.conditionally_filter?.length) result.conditional_filters = ex.conditionally_filter;
      if (ex.joins?.length) result.joined_views = ex.joins.map((j) => j.name);
      result.field_count = total;
      result.views = views;
      if (json(result).length > cfg.maxResponseChars && !names_only) {
        ({ views } = build(true));
        result.views = views;
        result.note =
          "Explore is large, so only field names are shown. Call again with 'search' or 'field_kinds' to get labels/descriptions for specific fields.";
      }
      return ok(result);
    },
  );

  defineTool(
    ctx,
    "search_fields",
    {
      title: "Search fields across explores",
      description:
        "Find which explores contain fields matching a business term (e.g. 'revenue', 'churn', 'region'). Scans explores of one model (or all models, capped) and returns matching fields grouped by explore.",
      inputSchema: {
        term: z.string().min(2),
        model: z.string().optional().describe("Restrict to one model (recommended on big instances)"),
        max_explores: z.number().int().min(1).max(100).optional().describe("Default 40"),
      },
      annotations: READ,
    },
    async ({ term, model, max_explores }) => {
      let models = await fetchModels(ctx);
      if (model) models = models.filter((m) => m.name === model);
      const targets = models.flatMap((m) =>
        (m.explores ?? []).filter((e) => !e.hidden).map((e) => ({ model: m.name, explore: e.name })),
      );
      const cap = max_explores ?? 40;
      const scanned = targets.slice(0, cap);
      const results = await mapLimit(scanned, 6, async (t) => {
        try {
          const ex = await client.get<Explore>(
            `/lookml_models/${encodeURIComponent(t.model)}/explores/${encodeURIComponent(t.explore)}`,
          );
          const hits: Record<string, unknown>[] = [];
          for (const kind of ["dimensions", "measures", "filters", "parameters"] as const) {
            for (const f of ex.fields?.[kind] ?? []) {
              if (!f.hidden && matches(f, term)) {
                hits.push({ ...compactField(f, false), kind: kind.slice(0, -1) });
              }
            }
          }
          return hits.length ? { ...t, matches: hits.slice(0, 30), match_count: hits.length } : null;
        } catch (e) {
          return { ...t, error: (e as Error).message };
        }
      });
      const found = results.filter(Boolean);
      return ok({
        term,
        explores_scanned: scanned.length,
        explores_total: targets.length,
        ...(targets.length > cap ? { note: `Only the first ${cap} explores were scanned. Pass 'model' to narrow.` } : {}),
        results: found,
      });
    },
  );

  defineTool(
    ctx,
    "get_field_values",
    {
      title: "Get dimension values",
      description:
        "Get suggested/distinct values for a dimension (e.g. statuses, regions, product categories) so filters use exact values. Optionally narrow with a search term.",
      inputSchema: {
        model: z.string(),
        explore: z.string(),
        field: z.string().describe("Fully-qualified dimension, e.g. 'orders.status'"),
        term: z.string().optional().describe("Only values containing this text"),
      },
      annotations: READ,
    },
    async ({ model, explore, field, term }) => {
      assertModelAllowed(cfg, model);
      const res = await client.get<{
        suggestions?: Array<{ value: string; label?: string }>;
        error?: string;
        hit_limit?: boolean;
      }>(
        `/models/${encodeURIComponent(model)}/views/${encodeURIComponent(explore)}/fields/${encodeURIComponent(field)}/suggestions`,
        { term },
      );
      if (res.error) throw new Error(res.error);
      return ok({
        field,
        values: (res.suggestions ?? []).map((s) => s.value),
        ...(res.hit_limit ? { note: "Suggestion limit reached; refine with 'term'." } : {}),
      });
    },
  );
}
