import { z } from "zod";
import { assertModelAllowed, clampLimit, isModelAllowed, ok, pick } from "../util.js";
import { executeQuery } from "./query.js";
import {
  cloneQuery,
  type Ctx,
  defineTool,
  type LookerQuery,
  mapLimit,
  outputFormat,
  READ,
  summarizeQuery,
} from "./shared.js";

// ---------------------------------------------------------------------------------------------
// Types (subset of Looker API 4.0)
// ---------------------------------------------------------------------------------------------

interface Folder {
  id: string;
  name: string;
  parent_id?: string | null;
  child_count?: number;
  is_personal?: boolean;
  is_shared_root?: boolean;
}

interface Look {
  id: string;
  title: string;
  description?: string;
  query?: LookerQuery;
  query_id?: string;
  folder?: Folder;
  folder_id?: string;
  updated_at?: string;
  created_at?: string;
  view_count?: number;
  favorite_count?: number;
  last_viewed_at?: string;
  user_id?: string;
  short_url?: string;
  model?: { id: string; label?: string };
}

interface Filterable {
  model?: string;
  view?: string;
  name?: string;
  listen?: Array<{ dashboard_filter_name: string; field: string }>;
}

export interface DashboardElement {
  id: string;
  type?: string;
  title?: string;
  title_text?: string;
  subtitle_text?: string;
  body_text?: string;
  note_text?: string;
  look_id?: string;
  look?: Look;
  query_id?: string;
  query?: LookerQuery;
  merge_result_id?: string;
  result_maker?: {
    query?: LookerQuery;
    query_id?: string;
    merge_result_id?: string;
    sql_query_id?: string;
    filterables?: Filterable[];
  };
}

export interface DashboardFilter {
  id: string;
  name: string;
  title?: string;
  type?: string;
  default_value?: string;
  model?: string;
  explore?: string;
  dimension?: string;
  required?: boolean;
  allow_multiple_values?: boolean;
}

export interface Dashboard {
  id: string;
  title: string;
  description?: string;
  folder?: Folder;
  dashboard_elements?: DashboardElement[];
  dashboard_filters?: DashboardFilter[];
  view_count?: number;
  updated_at?: string;
  query_timezone?: string;
}

// ---------------------------------------------------------------------------------------------
// Dashboard helpers
// ---------------------------------------------------------------------------------------------

export function elementQuery(el: DashboardElement): LookerQuery | undefined {
  return el.result_maker?.query ?? el.query ?? el.look?.query;
}

function elementListens(el: DashboardElement): Record<string, string> {
  const out: Record<string, string> = {};
  for (const fb of el.result_maker?.filterables ?? []) {
    for (const l of fb.listen ?? []) out[l.dashboard_filter_name] = l.field;
  }
  return out;
}

/** Map user-supplied filter keys (name or title, case-insensitive) to dashboard filter names, merging defaults. */
export function resolveDashboardFilters(
  dash: Dashboard,
  overrides: Record<string, string> | undefined,
): Record<string, string> {
  const filters = dash.dashboard_filters ?? [];
  const values: Record<string, string> = {};
  const unknown: string[] = [];
  for (const [k, v] of Object.entries(overrides ?? {})) {
    const lk = k.toLowerCase();
    const f =
      filters.find((x) => x.name === k) ??
      filters.find((x) => x.name.toLowerCase() === lk || x.title?.toLowerCase() === lk);
    if (!f) unknown.push(k);
    else values[f.name] = v;
  }
  if (unknown.length) {
    throw new Error(
      `Unknown dashboard filter(s): ${unknown.join(", ")}. Available: ${filters.map((f) => f.title ?? f.name).join(", ") || "(none)"}`,
    );
  }
  for (const f of filters) if (!(f.name in values) && f.default_value) values[f.name] = f.default_value;
  return values;
}

export function dashboardUrl(ctx: Ctx, id: string, filters?: Record<string, string>): string {
  const qs = filters && Object.keys(filters).length ? `?${new URLSearchParams(filters).toString()}` : "";
  return `${ctx.client.webBase}/dashboards/${id}${qs}`;
}

function summarizeTile(el: DashboardElement): Record<string, unknown> {
  const out: Record<string, unknown> = { id: el.id, title: el.title ?? el.title_text ?? el.look?.title, type: el.type };
  if (el.type === "text" || el.type === "button") {
    const text = [el.title_text, el.subtitle_text, el.body_text].filter(Boolean).join("\n");
    if (text) out.text = text.slice(0, 2000);
    return out;
  }
  if (el.look_id) out.look_id = el.look_id;
  if (el.result_maker?.merge_result_id || el.merge_result_id) out.merged_results = true;
  const q = elementQuery(el);
  if (q) out.query = summarizeQuery({ ...q, share_url: undefined, id: undefined });
  const listens = elementListens(el);
  if (Object.keys(listens).length) out.listens_to = listens;
  if (el.note_text) out.note = el.note_text;
  return out;
}

export async function getDashboard(ctx: Ctx, id: string): Promise<Dashboard> {
  return ctx.client.get<Dashboard>(`/dashboards/${encodeURIComponent(id)}`);
}

// ---------------------------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------------------------

export function registerContentTools(ctx: Ctx): void {
  const { client, cfg } = ctx;
  const web = client.webBase;

  defineTool(
    ctx,
    "search_content",
    {
      title: "Search Looks and dashboards",
      description:
        "Find saved Looks (saved reports) and dashboards by title/description. Use '%' as wildcard. Returns ids, folders, view counts and URLs. Empty 'query' lists the most viewed content.",
      inputSchema: {
        query: z.string().optional().describe("Text to search in title/description, e.g. 'revenue'"),
        types: z.array(z.enum(["look", "dashboard"])).optional().describe("Default: both"),
        folder_id: z.string().optional(),
        limit: z.number().int().min(1).max(200).optional().describe("Per type, default 25"),
        sort: z.string().optional().describe("Looker sort, default 'view_count desc'. e.g. 'updated_at desc', 'title'"),
      },
      annotations: READ,
    },
    async ({ query, types, folder_id, limit, sort }) => {
      const want = new Set(types ?? ["look", "dashboard"]);
      const term = query ? (query.includes("%") ? query : `%${query}%`) : undefined;
      const params = {
        title: term,
        description: term,
        filter_or: term ? true : undefined,
        folder_id,
        deleted: false,
        limit: limit ?? 25,
        sorts: sort ?? "view_count desc",
      };
      const [looks, dashboards] = await Promise.all([
        want.has("look")
          ? client.get<Look[]>("/looks/search", {
              ...params,
              fields: "id,title,description,folder,updated_at,view_count,favorite_count,last_viewed_at,model",
            })
          : Promise.resolve([]),
        want.has("dashboard")
          ? client.get<Dashboard[]>("/dashboards/search", {
              ...params,
              fields: "id,title,description,folder,updated_at,view_count,favorite_count,last_viewed_at",
            })
          : Promise.resolve([]),
      ]);
      return ok({
        looks: looks.map((l) => ({
          id: l.id,
          title: l.title,
          ...pick(l, ["description", "view_count", "updated_at"]),
          model: l.model?.id,
          folder: l.folder?.name,
          url: `${web}/looks/${l.id}`,
        })),
        dashboards: dashboards.map((d) => ({
          id: d.id,
          title: d.title,
          ...pick(d, ["description", "view_count", "updated_at"]),
          folder: d.folder?.name,
          url: `${web}/dashboards/${d.id}`,
        })),
      });
    },
  );

  defineTool(
    ctx,
    "get_look",
    {
      title: "Get a Look",
      description: "Get a saved Look's metadata and its underlying query (model, explore, fields, filters).",
      inputSchema: { look_id: z.union([z.string(), z.number()]) },
      annotations: READ,
    },
    async ({ look_id }) => {
      const l = await client.get<Look>(`/looks/${look_id}`);
      return ok({
        id: l.id,
        title: l.title,
        ...pick(l, ["description", "view_count", "favorite_count", "created_at", "updated_at", "last_viewed_at"]),
        folder: l.folder ? { id: l.folder.id, name: l.folder.name } : undefined,
        url: `${web}/looks/${l.id}`,
        query: summarizeQuery(l.query),
      });
    },
  );

  defineTool(
    ctx,
    "run_look",
    {
      title: "Run a Look",
      description:
        "Run a saved Look and return its data. Optionally override/add filters (e.g. a different date range) without changing the saved Look.",
      inputSchema: {
        look_id: z.union([z.string(), z.number()]),
        filters: z.record(z.string(), z.string()).optional().describe("Filter overrides, field -> Looker filter expression"),
        limit: z.number().int().optional(),
        output: outputFormat,
        include_stats: z.boolean().optional(),
      },
      annotations: READ,
    },
    async ({ look_id, filters, limit, output, include_stats }) => {
      const look = await client.get<Look>(`/looks/${look_id}`);
      if (!look.query) throw new Error("This Look has no query.");
      assertModelAllowed(cfg, look.query.model);
      const lim = clampLimit(cfg, limit);
      const opts = { format: output, limit: lim, includeStats: include_stats };
      const result =
        filters && Object.keys(filters).length
          ? await executeQuery(
              ctx,
              { body: cloneQuery(look.query, { filters: { ...(look.query.filters ?? {}), ...filters }, limit: String(lim) }) },
              opts,
            )
          : await executeQuery(ctx, { lookId: look.id }, opts);
      return ok({ look_id: look.id, title: look.title, url: `${web}/looks/${look.id}`, ...result });
    },
  );

  defineTool(
    ctx,
    "get_dashboard",
    {
      title: "Get a dashboard",
      description:
        "Describe a dashboard: its filters (with defaults) and tiles (title, type, underlying query, which filters each tile listens to). Works with user-defined ids (e.g. '42') and LookML dashboards ('model::name').",
      inputSchema: { dashboard_id: z.union([z.string(), z.number()]) },
      annotations: READ,
    },
    async ({ dashboard_id }) => {
      const d = await getDashboard(ctx, String(dashboard_id));
      return ok({
        id: d.id,
        title: d.title,
        description: d.description,
        folder: d.folder?.name,
        url: dashboardUrl(ctx, d.id),
        filters: (d.dashboard_filters ?? []).map((f) => ({
          name: f.name,
          ...pick(f, ["title", "type", "default_value", "required", "allow_multiple_values"]),
          field: f.dimension ? `${f.model}::${f.explore} ${f.dimension}` : undefined,
        })),
        tiles: (d.dashboard_elements ?? []).map(summarizeTile),
      });
    },
  );

  defineTool(
    ctx,
    "run_dashboard",
    {
      title: "Run a dashboard's tiles",
      description:
        "Fetch the data behind a dashboard: runs every tile's query (or selected tiles) with the dashboard's filter defaults or your overrides, and returns each tile's rows. Ideal for 'summarize this dashboard' or 'what changed last week' questions. Merged-result and SQL Runner tiles are skipped.",
      inputSchema: {
        dashboard_id: z.union([z.string(), z.number()]),
        filters: z
          .record(z.string(), z.string())
          .optional()
          .describe("Dashboard filter overrides keyed by filter name or title, e.g. {'Date':'last 7 days','Region':'EMEA'}"),
        tile_ids: z.array(z.string()).optional().describe("Only run these tile ids (see get_dashboard)"),
        limit_per_tile: z.number().int().optional().describe("Row limit per tile, default 50"),
        output: outputFormat,
        include_stats: z.boolean().optional(),
      },
      annotations: READ,
    },
    async ({ dashboard_id, filters, tile_ids, limit_per_tile, output, include_stats }) => {
      const d = await getDashboard(ctx, String(dashboard_id));
      const values = resolveDashboardFilters(d, filters);
      const elements = (d.dashboard_elements ?? []).filter((e) => !tile_ids || tile_ids.includes(String(e.id)));
      const runnable = elements.filter((e) => e.type !== "text" && e.type !== "button");
      const lim = clampLimit(cfg, limit_per_tile ?? 50);
      const perTileChars = Math.max(2000, Math.floor(cfg.maxResponseChars / Math.max(1, runnable.length)));

      const tiles = await mapLimit(elements, 4, async (el) => {
        const base: Record<string, unknown> = { tile_id: el.id, title: el.title ?? el.title_text ?? el.look?.title };
        if (el.type === "text" || el.type === "button") {
          return { ...base, type: el.type, text: [el.title_text, el.body_text].filter(Boolean).join("\n").slice(0, 1000) };
        }
        if (el.result_maker?.merge_result_id || el.merge_result_id) {
          return { ...base, skipped: "Merged-results tile; not runnable via API. Open the dashboard in Looker." };
        }
        const q = elementQuery(el);
        if (!q) return { ...base, skipped: "Tile has no query (e.g. SQL Runner or extension tile)." };
        if (!isModelAllowed(cfg, q.model)) return { ...base, skipped: `Model '${q.model}' not allowed by server config.` };

        const merged = { ...(q.filters ?? {}) };
        const applied: Record<string, string> = {};
        for (const [filterName, field] of Object.entries(elementListens(el))) {
          const v = values[filterName];
          if (v !== undefined && v !== "") {
            merged[field] = v;
            applied[field] = v;
          }
        }
        try {
          const result = await executeQuery(
            ctx,
            { body: cloneQuery(q, { filters: merged, limit: String(lim) }) },
            { format: output, limit: lim, includeStats: include_stats, maxChars: perTileChars },
          );
          return {
            ...base,
            model: q.model,
            explore: q.view,
            ...(Object.keys(applied).length ? { dashboard_filters_applied: applied } : {}),
            ...result,
          };
        } catch (e) {
          return { ...base, error: (e as Error).message };
        }
      });

      return ok({
        dashboard_id: d.id,
        title: d.title,
        url: dashboardUrl(ctx, d.id, values),
        filters_used: values,
        tiles,
      });
    },
  );

  defineTool(
    ctx,
    "list_folders",
    {
      title: "List folders",
      description:
        "Search folders by name, or list the sub-folders of a parent folder. Your personal folder id is available from whoami.",
      inputSchema: {
        name: z.string().optional().describe("Text to match in folder names"),
        parent_id: z.string().optional().describe("List children of this folder ('1' is usually the Shared root)"),
        limit: z.number().int().min(1).max(500).optional(),
      },
      annotations: READ,
    },
    async ({ name, parent_id, limit }) => {
      const fields = "id,name,parent_id,child_count,is_personal,is_shared_root";
      const folders = parent_id
        ? await client.get<Folder[]>(`/folders/${encodeURIComponent(parent_id)}/children`, {
            fields,
            limit: limit ?? 100,
          })
        : await client.get<Folder[]>("/folders/search", {
            name: name ? (name.includes("%") ? name : `%${name}%`) : undefined,
            fields,
            limit: limit ?? 100,
            sorts: "name",
          });
      return ok(
        folders.map((f) => ({
          ...pick(f, ["id", "name", "parent_id", "child_count", "is_personal", "is_shared_root"]),
          url: `${web}/folders/${f.id}`,
        })),
      );
    },
  );

  defineTool(
    ctx,
    "get_folder_contents",
    {
      title: "Get folder contents",
      description: "List the sub-folders, Looks and dashboards inside a folder.",
      inputSchema: { folder_id: z.string() },
      annotations: READ,
    },
    async ({ folder_id }) => {
      const id = encodeURIComponent(folder_id);
      const [folder, children, looks, dashboards] = await Promise.all([
        client.get<Folder>(`/folders/${id}`, { fields: "id,name,parent_id" }),
        client.get<Folder[]>(`/folders/${id}/children`, { fields: "id,name,child_count" }),
        client.get<Look[]>(`/folders/${id}/looks`, { fields: "id,title,description,updated_at,view_count" }),
        client.get<Dashboard[]>(`/folders/${id}/dashboards`, { fields: "id,title,description,updated_at,view_count" }),
      ]);
      return ok({
        folder: { ...pick(folder, ["id", "name", "parent_id"]), url: `${web}/folders/${folder.id}` },
        subfolders: children.map((c) => pick(c, ["id", "name", "child_count"])),
        looks: looks.map((l) => ({ ...pick(l, ["id", "title", "description", "view_count"]), url: `${web}/looks/${l.id}` })),
        dashboards: dashboards.map((d) => ({
          ...pick(d, ["id", "title", "description", "view_count"]),
          url: `${web}/dashboards/${d.id}`,
        })),
      });
    },
  );
}
