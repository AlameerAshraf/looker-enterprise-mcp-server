import { z } from "zod";
import { assertModelAllowed, isModelAllowed, ok, pick } from "../util.js";
import { dashboardUrl, elementQuery, getDashboard } from "./content.js";
import { createQuery } from "./query.js";
import {
  type Ctx,
  defineTool,
  DESTRUCTIVE,
  type LookerQuery,
  querySchema,
  READ,
  toWriteQuery,
  visConfig,
  visTypeSchema,
  WRITE,
} from "./shared.js";

async function defaultFolder(ctx: Ctx, folderId?: string): Promise<string> {
  if (folderId) return folderId;
  const me = await ctx.client.get<{ personal_folder_id?: string }>("/user", { fields: "personal_folder_id" });
  if (!me.personal_folder_id) throw new Error("No folder_id given and the API user has no personal folder.");
  return String(me.personal_folder_id);
}

/** When LOOKER_ALLOWED_MODELS is set, make sure a look/dashboard only touches allowed models. */
async function assertContentAllowed(ctx: Ctx, ref: { look_id?: string | number; dashboard_id?: string | number }) {
  if (!ctx.cfg.allowedModels) return;
  if (ref.look_id !== undefined) {
    const look = await ctx.client.get<{ query?: LookerQuery }>(`/looks/${ref.look_id}`, { fields: "query" });
    assertModelAllowed(ctx.cfg, look.query?.model);
  }
  if (ref.dashboard_id !== undefined) {
    const d = await getDashboard(ctx, String(ref.dashboard_id));
    for (const el of d.dashboard_elements ?? []) {
      const m = elementQuery(el)?.model;
      if (m && !isModelAllowed(ctx.cfg, m)) assertModelAllowed(ctx.cfg, m);
    }
  }
}

const tileSchema = z.object({
  title: z.string(),
  query: querySchema.optional().describe("New query for the tile (same shape as run_query)"),
  query_id: z.union([z.string(), z.number()]).optional().describe("Or reuse an existing query id"),
  look_id: z.union([z.string(), z.number()]).optional().describe("Or embed a saved Look"),
  text: z.string().optional().describe("Or create a text/markdown tile with this body"),
  limit: z.number().int().optional().describe("Row limit for the tile query, default 500"),
  vis_type: visTypeSchema,
  vis_config: z.record(z.string(), z.unknown()).optional().describe("Advanced Looker vis_config overrides"),
  listen: z
    .record(z.string(), z.string())
    .optional()
    .describe("Dashboard filter name -> field this tile filters on, e.g. {'Date':'orders.created_date'}"),
});
type TileSpec = z.infer<typeof tileSchema>;

const filterSchema = z.object({
  title: z.string().describe("Label shown on the dashboard, e.g. 'Date'"),
  name: z.string().optional().describe("Internal name; defaults to title. Tiles listen by this name."),
  model: z.string(),
  explore: z.string(),
  dimension: z.string().describe("Field to filter, e.g. 'orders.created_date'"),
  type: z.enum(["field_filter", "date_filter", "number_filter", "string_filter"]).optional(),
  default_value: z.string().optional().describe("Looker filter expression, e.g. 'last 30 days'"),
  allow_multiple_values: z.boolean().optional(),
  required: z.boolean().optional(),
});
type FilterSpec = z.infer<typeof filterSchema>;

async function createTile(ctx: Ctx, dashboardId: string, t: TileSpec): Promise<Record<string, unknown>> {
  const { client, cfg } = ctx;
  if (t.text !== undefined) {
    const el = await client.post<{ id: string }>("/dashboard_elements", {
      dashboard_id: dashboardId,
      type: "text",
      title_text: t.title,
      body_text: t.text,
    });
    return { id: el.id, title: t.title, type: "text" };
  }
  if (t.look_id !== undefined) {
    await assertContentAllowed(ctx, { look_id: t.look_id });
    const el = await client.post<{ id: string }>("/dashboard_elements", {
      dashboard_id: dashboardId,
      type: "vis",
      look_id: String(t.look_id),
      title: t.title,
    });
    return { id: el.id, title: t.title, look_id: t.look_id };
  }
  let queryId: string;
  let model: string;
  let view: string;
  if (t.query) {
    assertModelAllowed(cfg, t.query.model);
    const q = await createQuery(ctx, toWriteQuery(t.query, t.limit ?? 500, visConfig(t.vis_type ?? "looker_column", t.vis_config)));
    queryId = String(q.id);
    model = t.query.model;
    view = t.query.explore;
  } else if (t.query_id !== undefined) {
    const q = await client.get<LookerQuery>(`/queries/${t.query_id}`, { fields: "id,model,view" });
    assertModelAllowed(cfg, q.model);
    queryId = String(t.query_id);
    model = q.model;
    view = q.view;
  } else {
    throw new Error(`Tile '${t.title}' needs one of: query, query_id, look_id, text.`);
  }
  const body: Record<string, unknown> = { dashboard_id: dashboardId, type: "vis", title: t.title, query_id: queryId };
  if (t.listen && Object.keys(t.listen).length) {
    body.result_maker = {
      query_id: queryId,
      filterables: [
        {
          model,
          view,
          listen: Object.entries(t.listen).map(([dashboard_filter_name, field]) => ({ dashboard_filter_name, field })),
        },
      ],
    };
  }
  const el = await client.post<{ id: string }>("/dashboard_elements", body);
  return { id: el.id, title: t.title, query_id: queryId };
}

async function createFilter(ctx: Ctx, dashboardId: string, f: FilterSpec): Promise<Record<string, unknown>> {
  assertModelAllowed(ctx.cfg, f.model);
  const created = await ctx.client.post<{ id: string; name: string }>("/dashboard_filters", {
    dashboard_id: dashboardId,
    name: f.name ?? f.title,
    title: f.title,
    type: f.type ?? "field_filter",
    model: f.model,
    explore: f.explore,
    dimension: f.dimension,
    default_value: f.default_value,
    allow_multiple_values: f.allow_multiple_values ?? true,
    required: f.required ?? false,
  });
  return { id: created.id, name: created.name, title: f.title };
}

export function registerWriteTools(ctx: Ctx): void {
  const { client, cfg } = ctx;
  const web = client.webBase;

  defineTool(
    ctx,
    "create_look",
    {
      title: "Save a query as a Look",
      description:
        "Save a query as a Look (saved report) so the user can reopen, share or schedule it. Defaults to the API user's personal folder.",
      inputSchema: {
        title: z.string(),
        description: z.string().optional(),
        folder_id: z.string().optional(),
        query: querySchema.optional(),
        query_id: z.union([z.string(), z.number()]).optional(),
        limit: z.number().int().optional().describe("Row limit saved with the Look, default 500"),
        vis_type: visTypeSchema,
        vis_config: z.record(z.string(), z.unknown()).optional(),
      },
      annotations: WRITE,
    },
    async (a) => {
      let queryId: string;
      if (a.query) {
        assertModelAllowed(cfg, a.query.model);
        const q = await createQuery(ctx, toWriteQuery(a.query, a.limit ?? 500, visConfig(a.vis_type, a.vis_config)));
        queryId = String(q.id);
      } else if (a.query_id !== undefined) {
        queryId = String(a.query_id);
      } else {
        throw new Error("Provide 'query' or 'query_id'.");
      }
      const folder_id = await defaultFolder(ctx, a.folder_id);
      const look = await client.post<{ id: string; title: string }>("/looks", {
        title: a.title,
        description: a.description,
        query_id: queryId,
        folder_id,
      });
      return ok({ look_id: look.id, title: look.title, folder_id, url: `${web}/looks/${look.id}` });
    },
  );

  defineTool(
    ctx,
    "create_dashboard",
    {
      title: "Create a dashboard",
      description:
        "Create a dashboard with optional filters and tiles in one call. Tiles can be new queries, existing Looks, or text/markdown notes (great for writing up insights). Use 'listen' on a tile to wire it to a dashboard filter.",
      inputSchema: {
        title: z.string(),
        description: z.string().optional(),
        folder_id: z.string().optional().describe("Defaults to the API user's personal folder"),
        filters: z.array(filterSchema).optional(),
        tiles: z.array(tileSchema).optional(),
      },
      annotations: WRITE,
    },
    async (a) => {
      const folder_id = await defaultFolder(ctx, a.folder_id);
      const dash = await client.post<{ id: string; title: string }>("/dashboards", {
        title: a.title,
        description: a.description,
        folder_id,
      });
      const filters: Record<string, unknown>[] = [];
      for (const f of a.filters ?? []) {
        try {
          filters.push(await createFilter(ctx, dash.id, f));
        } catch (e) {
          filters.push({ title: f.title, error: (e as Error).message });
        }
      }
      const tiles: Record<string, unknown>[] = [];
      for (const t of a.tiles ?? []) {
        try {
          tiles.push(await createTile(ctx, dash.id, t));
        } catch (e) {
          tiles.push({ title: t.title, error: (e as Error).message });
        }
      }
      return ok({ dashboard_id: dash.id, title: dash.title, url: dashboardUrl(ctx, dash.id), folder_id, filters, tiles });
    },
  );

  defineTool(
    ctx,
    "add_dashboard_tile",
    {
      title: "Add a tile to a dashboard",
      description: "Add a query, Look, or text tile to an existing dashboard.",
      inputSchema: { dashboard_id: z.union([z.string(), z.number()]), ...tileSchema.shape },
      annotations: WRITE,
    },
    async ({ dashboard_id, ...tile }) => {
      const res = await createTile(ctx, String(dashboard_id), tile);
      return ok({ ...res, url: dashboardUrl(ctx, String(dashboard_id)) });
    },
  );

  defineTool(
    ctx,
    "add_dashboard_filter",
    {
      title: "Add a filter to a dashboard",
      description:
        "Add a filter control to an existing dashboard. Existing tiles are not wired automatically; create new tiles with 'listen' or wire them in the Looker UI.",
      inputSchema: { dashboard_id: z.union([z.string(), z.number()]), ...filterSchema.shape },
      annotations: WRITE,
    },
    async ({ dashboard_id, ...f }) => {
      const res = await createFilter(ctx, String(dashboard_id), f);
      return ok({ ...res, url: dashboardUrl(ctx, String(dashboard_id)) });
    },
  );

  defineTool(
    ctx,
    "update_content",
    {
      title: "Rename, move or trash a Look/dashboard",
      description:
        "Update a Look or dashboard: rename, change description, move to another folder, or move to trash / restore (trash is recoverable by Looker admins).",
      inputSchema: {
        type: z.enum(["look", "dashboard"]),
        id: z.union([z.string(), z.number()]),
        title: z.string().optional(),
        description: z.string().optional(),
        folder_id: z.string().optional(),
        trash: z.boolean().optional().describe("true = move to trash, false = restore"),
      },
      annotations: DESTRUCTIVE,
    },
    async ({ type, id, title, description, folder_id, trash }) => {
      const body: Record<string, unknown> = {};
      if (title !== undefined) body.title = title;
      if (description !== undefined) body.description = description;
      if (folder_id !== undefined) body.folder_id = folder_id;
      if (trash !== undefined) body.deleted = trash;
      if (!Object.keys(body).length) throw new Error("Nothing to update.");
      const path = type === "look" ? `/looks/${id}` : `/dashboards/${encodeURIComponent(String(id))}`;
      const res = await client.patch<Record<string, unknown>>(path, body);
      return ok({ type, ...pick(res, ["id", "title", "description", "folder_id", "deleted"]) });
    },
  );
}

// ---------------------------------------------------------------------------------------------
// Schedules
// ---------------------------------------------------------------------------------------------

interface ScheduledPlan {
  id: string;
  name?: string;
  enabled?: boolean;
  crontab?: string;
  timezone?: string;
  look_id?: string;
  dashboard_id?: string;
  lookml_dashboard_id?: string;
  filters_string?: string;
  run_as_recipient?: boolean;
  next_run_at?: string;
  last_run_at?: string;
  user?: { display_name?: string };
  scheduled_plan_destination?: Array<{ type?: string; address?: string; format?: string }>;
}

function summarizePlan(p: ScheduledPlan): Record<string, unknown> {
  return {
    ...pick(p, [
      "id",
      "name",
      "enabled",
      "crontab",
      "timezone",
      "look_id",
      "dashboard_id",
      "lookml_dashboard_id",
      "filters_string",
      "next_run_at",
      "last_run_at",
    ]),
    owner: p.user?.display_name,
    destinations: (p.scheduled_plan_destination ?? []).map((d) => pick(d, ["type", "address", "format"])),
  };
}

const destinationSchema = z.object({
  type: z.enum(["email", "webhook"]).optional().describe("Default email"),
  address: z.string().describe("Email address or webhook URL"),
  format: z
    .string()
    .optional()
    .describe(
      "Look: csv, xlsx, json, txt, html, inline_table, wysiwyg_png. Dashboard: wysiwyg_pdf (default), assembled_pdf, wysiwyg_png, csv_zip",
    ),
  message: z.string().optional().describe("Custom message included in the email"),
});

const planShape = {
  name: z.string().optional(),
  look_id: z.union([z.string(), z.number()]).optional(),
  dashboard_id: z.union([z.string(), z.number()]).optional().describe("User-defined id or LookML 'model::name'"),
  destinations: z.array(destinationSchema).min(1),
  filters: z
    .record(z.string(), z.string())
    .optional()
    .describe("Filter overrides: dashboard filter names, or fields for Looks"),
  run_as_recipient: z.boolean().optional(),
  require_results: z.boolean().optional().describe("Only send if there are results (alert-style)"),
  require_no_results: z.boolean().optional(),
  require_change: z.boolean().optional().describe("Only send if results changed since last run"),
  send_all_results: z.boolean().optional(),
  pdf_paper_size: z.string().optional(),
  pdf_landscape: z.boolean().optional(),
};

function planBody(a: {
  name?: string;
  look_id?: string | number;
  dashboard_id?: string | number;
  destinations: Array<z.infer<typeof destinationSchema>>;
  filters?: Record<string, string>;
  run_as_recipient?: boolean;
  require_results?: boolean;
  require_no_results?: boolean;
  require_change?: boolean;
  send_all_results?: boolean;
  pdf_paper_size?: string;
  pdf_landscape?: boolean;
  crontab?: string;
  timezone?: string;
}): Record<string, unknown> {
  if ((a.look_id === undefined) === (a.dashboard_id === undefined)) {
    throw new Error("Provide exactly one of look_id or dashboard_id.");
  }
  const isDash = a.dashboard_id !== undefined;
  const dashId = isDash ? String(a.dashboard_id) : undefined;
  const body: Record<string, unknown> = {
    name: a.name ?? "Scheduled via MCP",
    crontab: a.crontab,
    timezone: a.timezone,
    run_as_recipient: a.run_as_recipient,
    require_results: a.require_results,
    require_no_results: a.require_no_results,
    require_change: a.require_change,
    send_all_results: a.send_all_results,
    pdf_paper_size: a.pdf_paper_size,
    pdf_landscape: a.pdf_landscape,
    scheduled_plan_destination: a.destinations.map((d) => ({
      type: d.type ?? "email",
      address: d.address,
      format: d.format ?? (isDash ? "wysiwyg_pdf" : "csv"),
      message: d.message,
      apply_formatting: true,
      apply_vis: true,
    })),
  };
  if (a.look_id !== undefined) body.look_id = String(a.look_id);
  else if (dashId!.includes("::")) body.lookml_dashboard_id = dashId;
  else body.dashboard_id = dashId;
  if (a.filters && Object.keys(a.filters).length) body.filters_string = `?${new URLSearchParams(a.filters).toString()}`;
  for (const k of Object.keys(body)) if (body[k] === undefined) delete body[k];
  return body;
}

export function registerScheduleReadTools(ctx: Ctx): void {
  defineTool(
    ctx,
    "list_schedules",
    {
      title: "List schedules",
      description: "List scheduled deliveries (email/webhook) for a Look, a dashboard, or overall.",
      inputSchema: {
        look_id: z.union([z.string(), z.number()]).optional(),
        dashboard_id: z.union([z.string(), z.number()]).optional(),
        all_users: z.boolean().optional().describe("Include other users' schedules (admin)"),
      },
      annotations: READ,
    },
    async ({ look_id, dashboard_id, all_users }) => {
      const q = { all_users };
      const plans =
        look_id !== undefined
          ? await ctx.client.get<ScheduledPlan[]>(`/scheduled_plans/look/${look_id}`, q)
          : dashboard_id !== undefined
            ? await ctx.client.get<ScheduledPlan[]>(`/scheduled_plans/dashboard/${encodeURIComponent(String(dashboard_id))}`, q)
            : await ctx.client.get<ScheduledPlan[]>("/scheduled_plans", q);
      return ok(plans.map(summarizePlan));
    },
  );
}

export function registerScheduleWriteTools(ctx: Ctx): void {
  const { client } = ctx;

  defineTool(
    ctx,
    "create_schedule",
    {
      title: "Schedule a Look/dashboard delivery",
      description:
        "Create a recurring delivery of a Look or dashboard by email or webhook. crontab uses 5 fields, e.g. '0 9 * * 1' = Mondays 09:00. Confirm recipients with the user before calling.",
      inputSchema: {
        ...planShape,
        crontab: z.string().regex(/^\S+(\s+\S+){4}$/, "crontab must have 5 fields"),
        timezone: z.string().optional().describe("IANA timezone, e.g. 'Europe/London'"),
      },
      annotations: { ...WRITE, openWorldHint: true },
    },
    async (a) => {
      await assertContentAllowed(ctx, a);
      const plan = await client.post<ScheduledPlan>("/scheduled_plans", planBody(a));
      return ok(summarizePlan(plan));
    },
  );

  defineTool(
    ctx,
    "send_now",
    {
      title: "Send a Look/dashboard now",
      description:
        "Deliver a Look or dashboard immediately (one-off) by email/webhook, or re-run an existing schedule once via scheduled_plan_id. This sends messages to real recipients; confirm with the user first.",
      inputSchema: {
        scheduled_plan_id: z.union([z.string(), z.number()]).optional(),
        ...planShape,
        destinations: planShape.destinations.optional(),
      },
      annotations: { ...WRITE, openWorldHint: true },
    },
    async (a) => {
      if (a.scheduled_plan_id !== undefined) {
        const res = await client.post<ScheduledPlan>(`/scheduled_plans/${a.scheduled_plan_id}/run_once`);
        return ok({ sent: true, ...summarizePlan(res) });
      }
      if (!a.destinations?.length) throw new Error("Provide 'destinations' or 'scheduled_plan_id'.");
      await assertContentAllowed(ctx, a);
      const res = await client.post<ScheduledPlan>("/scheduled_plans/run_once", planBody({ ...a, destinations: a.destinations }));
      return ok({ sent: true, ...summarizePlan(res) });
    },
  );

  defineTool(
    ctx,
    "delete_schedule",
    {
      title: "Delete a schedule",
      description: "Permanently delete a scheduled delivery. Confirm with the user first.",
      inputSchema: { scheduled_plan_id: z.union([z.string(), z.number()]) },
      annotations: DESTRUCTIVE,
    },
    async ({ scheduled_plan_id }) => {
      await client.delete(`/scheduled_plans/${scheduled_plan_id}`);
      return ok({ deleted: true, scheduled_plan_id });
    },
  );
}
