import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { LookerConfig } from "./config.js";
import type { LookerClient } from "./looker/client.js";
import { registerAdminTools } from "./tools/admin.js";
import { registerContentTools } from "./tools/content.js";
import { registerExportTools } from "./tools/export.js";
import { registerMetadataTools } from "./tools/metadata.js";
import { registerQueryTools, registerSqlTools } from "./tools/query.js";
import type { Ctx } from "./tools/shared.js";
import { registerScheduleReadTools, registerScheduleWriteTools, registerWriteTools } from "./tools/write.js";

export const VERSION: string = (() => {
  try {
    return JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
  } catch {
    return "0.0.0";
  }
})();

function instructions(cfg: LookerConfig): string {
  return `Looker MCP server connected to ${cfg.baseUrl}. Use it to answer business questions with governed Looker data.

Workflow:
1. Reuse before building: search_content finds existing Looks/dashboards; run_look / run_dashboard return their data.
2. Find data: list_models -> get_explore (exact field names, required filters). search_fields finds a business term (e.g. "revenue") across explores. get_field_values returns exact values for filters.
3. Ask: run_query with fully-qualified fields (view.field). Group by dimensions, aggregate with measures, sort, and keep limits small. Use include_stats for a quick profile of larger results.
4. Share: results include explore_url / url links; give them to the user. export_query, export_look and render_dashboard save CSV/XLSX/PDF/PNG files.

Looker filter syntax: "last 30 days", "this month", "2024-01-01 to 2024-03-31", ">=100", "[0,100]", "NULL", "-NULL", "a,b" (OR), "-a" (NOT), "%foo%" (contains), "foo%" (starts with).
Always include required_filters reported by get_explore. Never invent field names; check get_explore first.${
    cfg.allowWrite
      ? "\nWrite tools are enabled: confirm with the user before creating schedules, sending deliveries, or trashing content."
      : ""
  }`;
}

function registerPrompts(server: McpServer): void {
  server.registerPrompt(
    "analyze_question",
    {
      title: "Answer a business question with Looker",
      description: "Guided workflow: find the right explore, query it, and explain the answer with links.",
      argsSchema: {
        question: z.string().describe("The business question, e.g. 'Which regions grew revenue fastest last quarter?'"),
        model: z.string().optional().describe("Optional LookML model to focus on"),
      },
    },
    ({ question, model }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Answer this question using Looker: "${question}".${model ? ` Focus on the '${model}' model.` : ""}
Steps: (1) search_content for an existing Look/dashboard that already answers it; (2) otherwise list_models/search_fields and get_explore to choose exact fields; (3) run_query with sensible filters, sorts and a small limit; (4) if useful, run a second query to break down or compare periods.
Answer with: the direct answer first, key numbers, notable drivers or outliers, caveats (filters used, row limits), and the explore_url links.`,
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "summarize_dashboard",
    {
      title: "Summarize a dashboard",
      description: "Run a dashboard's tiles and write an executive summary.",
      argsSchema: {
        dashboard: z.string().describe("Dashboard id, URL, or title"),
        filters: z.string().optional().describe("Optional filter overrides, e.g. 'Date=last 7 days; Region=EMEA'"),
      },
    },
    ({ dashboard, filters }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Summarize the Looker dashboard "${dashboard}"${filters ? ` with filters ${filters}` : ""}.
If it is not an id, find it with search_content (or get_query for a URL). Call run_dashboard, then write: a 3-bullet executive summary, notable trends/anomalies per tile, and suggested follow-up questions. Include the dashboard URL.`,
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "usage_review",
    {
      title: "Review Looker adoption",
      description: "Use System Activity to review how Looker is being used.",
      argsSchema: { days: z.string().optional().describe("Lookback window in days, default 30") },
    },
    ({ days }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Review Looker usage for the last ${days ?? "30"} days with usage_analytics: run daily_activity, top_dashboards, top_explores, active_users, slow_queries and query_errors. Summarize adoption trends, most valuable content, performance hotspots, and recommended actions.`,
          },
        },
      ],
    }),
  );
}

export function createServer(client: LookerClient, cfg: LookerConfig): McpServer {
  const server = new McpServer({ name: "looker-mcp", version: VERSION }, { instructions: instructions(cfg) });
  const ctx: Ctx = { server, client, cfg };

  registerMetadataTools(ctx);
  registerQueryTools(ctx);
  registerContentTools(ctx);
  registerExportTools(ctx);
  registerScheduleReadTools(ctx);
  registerAdminTools(ctx);
  if (cfg.allowSql) registerSqlTools(ctx);
  if (cfg.allowWrite) {
    registerWriteTools(ctx);
    registerScheduleWriteTools(ctx);
  }
  registerPrompts(server);
  return server;
}
