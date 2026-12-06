import { z } from "zod";
import { assertModelAllowed, clampLimit, ok, pick } from "../util.js";
import { executeQuery } from "./query.js";
import { type Ctx, defineTool, type LookerQuery, outputFormat, READ } from "./shared.js";

/**
 * Presets over Looker's System Activity model. Field names follow the standard system__activity
 * LookML; if an instance differs, the error names the bad field and the agent can fall back to
 * get_explore('system__activity', 'history') + run_query.
 */
const PRESETS: Record<string, { description: string; build: (days: number) => Omit<LookerQuery, "limit"> }> = {
  top_dashboards: {
    description: "Most used dashboards (query runs, distinct users)",
    build: (d) => ({
      model: "system__activity",
      view: "history",
      fields: ["dashboard.id", "dashboard.title", "history.query_run_count", "user.count"],
      filters: { "history.created_date": `${d} days`, "history.source": "dashboard" },
      sorts: ["history.query_run_count desc"],
    }),
  },
  top_looks: {
    description: "Most used Looks",
    build: (d) => ({
      model: "system__activity",
      view: "history",
      fields: ["look.id", "look.title", "history.query_run_count", "user.count"],
      filters: { "history.created_date": `${d} days`, "history.source": "look" },
      sorts: ["history.query_run_count desc"],
    }),
  },
  top_explores: {
    description: "Most queried explores",
    build: (d) => ({
      model: "system__activity",
      view: "history",
      fields: ["query.model", "query.view", "history.query_run_count", "user.count"],
      filters: { "history.created_date": `${d} days` },
      sorts: ["history.query_run_count desc"],
    }),
  },
  active_users: {
    description: "Most active users by query runs",
    build: (d) => ({
      model: "system__activity",
      view: "history",
      fields: ["user.id", "user.name", "user.email", "history.query_run_count"],
      filters: { "history.created_date": `${d} days` },
      sorts: ["history.query_run_count desc"],
    }),
  },
  daily_activity: {
    description: "Query runs and active users per day",
    build: (d) => ({
      model: "system__activity",
      view: "history",
      fields: ["history.created_date", "history.query_run_count", "user.count"],
      filters: { "history.created_date": `${d} days` },
      sorts: ["history.created_date"],
    }),
  },
  slow_queries: {
    description: "Explores/sources with the slowest average runtime (seconds)",
    build: (d) => ({
      model: "system__activity",
      view: "history",
      fields: ["query.model", "query.view", "history.source", "history.average_runtime", "history.query_run_count"],
      filters: { "history.created_date": `${d} days` },
      sorts: ["history.average_runtime desc"],
    }),
  },
  query_errors: {
    description: "Where queries are failing",
    build: (d) => ({
      model: "system__activity",
      view: "history",
      fields: ["query.model", "query.view", "history.source", "history.query_run_count"],
      filters: { "history.created_date": `${d} days`, "history.status": "error" },
      sorts: ["history.query_run_count desc"],
    }),
  },
  source_breakdown: {
    description: "Query volume by source (dashboard, explore, api, scheduler, ...)",
    build: (d) => ({
      model: "system__activity",
      view: "history",
      fields: ["history.source", "history.query_run_count", "user.count"],
      filters: { "history.created_date": `${d} days` },
      sorts: ["history.query_run_count desc"],
    }),
  },
};

export function registerAdminTools(ctx: Ctx): void {
  const { client, cfg } = ctx;

  defineTool(
    ctx,
    "usage_analytics",
    {
      title: "Looker usage analytics (System Activity)",
      description:
        "Analyze how Looker itself is used: " +
        Object.entries(PRESETS)
          .map(([k, v]) => `${k} (${v.description})`)
          .join("; ") +
        ". Requires the 'see_system_activity' permission. For custom cuts, use run_query with model 'system__activity'.",
      inputSchema: {
        report: z.enum(Object.keys(PRESETS) as [string, ...string[]]),
        days: z.number().int().min(1).max(3650).optional().describe("Lookback window, default 30"),
        limit: z.number().int().optional().describe("Default 25"),
        output: outputFormat,
      },
      annotations: READ,
    },
    async ({ report, days, limit, output }) => {
      assertModelAllowed(cfg, "system__activity");
      const lim = clampLimit(cfg, limit ?? 25);
      const body = { ...PRESETS[report].build(days ?? 30), limit: String(lim) };
      const result = await executeQuery(ctx, { body }, { format: output, limit: lim });
      return ok({ report, days: days ?? 30, ...result });
    },
  );

  defineTool(
    ctx,
    "search_users",
    {
      title: "Search Looker users",
      description: "Find Looker users by name or email (e.g. to pick schedule recipients). Requires user-admin permission on most instances.",
      inputSchema: {
        query: z.string().describe("Name or email fragment"),
        limit: z.number().int().min(1).max(200).optional(),
      },
      annotations: READ,
    },
    async ({ query, limit }) => {
      const t = `%${query}%`;
      const users = await client.get<Array<Record<string, unknown>>>("/users/search", {
        first_name: t,
        last_name: t,
        email: t,
        filter_or: true,
        limit: limit ?? 25,
        fields: "id,display_name,email,is_disabled,role_ids,group_ids",
      });
      return ok(users.map((u) => pick(u, ["id", "display_name", "email", "is_disabled", "role_ids", "group_ids"])));
    },
  );

  defineTool(
    ctx,
    "list_projects",
    {
      title: "List LookML projects",
      description: "List LookML projects (for validation and governance tasks).",
      inputSchema: {},
      annotations: READ,
    },
    async () => {
      const projects = await client.get<Array<Record<string, unknown>>>("/projects");
      return ok(projects.map((p) => pick(p, ["id", "name", "git_service_name", "pull_request_mode", "validation_required"])));
    },
  );

  defineTool(
    ctx,
    "validate_lookml",
    {
      title: "Validate a LookML project",
      description: "Run the LookML validator on a project and summarize errors and warnings (does not change anything).",
      inputSchema: {
        project_id: z.string(),
        max_issues: z.number().int().min(1).max(500).optional().describe("Default 50"),
      },
      annotations: READ,
    },
    async ({ project_id, max_issues }) => {
      const res = await client.post<{
        errors?: Array<Record<string, unknown>>;
        models_not_validated?: unknown[];
        computation_time?: number;
      }>(`/projects/${encodeURIComponent(project_id)}/validate`);
      const issues = res.errors ?? [];
      const bySeverity: Record<string, number> = {};
      for (const e of issues) bySeverity[String(e.severity ?? "unknown")] = (bySeverity[String(e.severity ?? "unknown")] ?? 0) + 1;
      return ok({
        project_id,
        valid: !issues.some((e) => e.severity === "error" || e.severity === "fatal"),
        counts: bySeverity,
        issues: issues
          .slice(0, max_issues ?? 50)
          .map((e) => pick(e, ["severity", "kind", "message", "file_path", "line_number", "model_id", "explore", "field_name"])),
        ...(res.models_not_validated?.length ? { models_not_validated: res.models_not_validated } : {}),
      });
    },
  );

  defineTool(
    ctx,
    "validate_content",
    {
      title: "Find broken Looks and dashboards",
      description:
        "Run Looker's Content Validator to find Looks, dashboard tiles, filters and schedules that reference missing fields/explores. Can take a while on large instances.",
      inputSchema: { max_items: z.number().int().min(1).max(500).optional().describe("Default 50") },
      annotations: READ,
    },
    async ({ max_items }) => {
      const res = await client.get<{
        content_with_errors?: Array<Record<string, any>>;
        computation_time?: number;
        total_looks_validated?: number;
        total_dashboard_elements_validated?: number;
        total_dashboard_filters_validated?: number;
        total_scheduled_plans_validated?: number;
        total_explores_validated?: number;
      }>("/content_validation", undefined, { timeoutMs: Math.max(cfg.timeoutMs, 600_000) });
      const items = res.content_with_errors ?? [];
      return ok({
        broken_items: items.length,
        validated: pick(res, [
          "total_looks_validated",
          "total_dashboard_elements_validated",
          "total_dashboard_filters_validated",
          "total_scheduled_plans_validated",
          "total_explores_validated",
          "computation_time",
        ]),
        items: items.slice(0, max_items ?? 50).map((c) => ({
          look: c.look ? { id: c.look.id, title: c.look.title } : undefined,
          dashboard: c.dashboard ? { id: c.dashboard.id, title: c.dashboard.title } : undefined,
          tile: c.dashboard_element ? { id: c.dashboard_element.id, title: c.dashboard_element.title } : undefined,
          filter: c.dashboard_filter ? { name: c.dashboard_filter.name } : undefined,
          schedule: c.scheduled_plan ? { id: c.scheduled_plan.id, name: c.scheduled_plan.name } : undefined,
          errors: (c.errors ?? []).map((e: Record<string, unknown>) =>
            pick(e, ["message", "field_name", "model_name", "explore_name", "removable"]),
          ),
        })),
      });
    },
  );
}
