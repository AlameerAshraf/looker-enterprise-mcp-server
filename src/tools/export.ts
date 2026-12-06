import { z } from "zod";
import type { Query } from "../looker/client.js";
import {
  assertModelAllowed,
  encodeFilters,
  IMAGE_MIME,
  isModelAllowed,
  MAX_INLINE_IMAGE_BYTES,
  ok,
  saveFile,
  sleep,
  type ToolResult,
} from "../util.js";
import { elementQuery, getDashboard, resolveDashboardFilters } from "./content.js";
import { type Ctx, defineTool, type LookerQuery, querySchema, READ, toWriteQuery } from "./shared.js";

const EXPORT_FORMATS = ["csv", "xlsx", "json", "md", "html", "txt", "png", "jpg", "sql"] as const;
type ExportFormat = (typeof EXPORT_FORMATS)[number];
const TEXT_FORMATS = new Set<ExportFormat>(["csv", "json", "md", "html", "txt", "sql"]);

function fileResult(
  saved: { path: string; bytes: number },
  format: string,
  data: Buffer,
  extra: Record<string, unknown> = {},
): ToolResult {
  const info: Record<string, unknown> = { saved_to: saved.path, bytes: saved.bytes, format, ...extra };
  const content: ToolResult["content"] = [];
  if (TEXT_FORMATS.has(format as ExportFormat)) {
    const lines = data.toString("utf8").split("\n");
    info.line_count = lines.length;
    info.preview = lines.slice(0, 15).join("\n").slice(0, 4000);
  }
  if (IMAGE_MIME[format]) {
    if (data.length <= MAX_INLINE_IMAGE_BYTES) {
      content.push({ type: "image", data: data.toString("base64"), mimeType: IMAGE_MIME[format] });
    } else {
      info.note = "Image too large to display inline; open the saved file.";
    }
  }
  return ok(info, content);
}

const exportCommon = {
  format: z.enum(EXPORT_FORMATS).optional().describe("File format, default csv. png/jpg render the visualization."),
  limit: z.number().int().min(1).optional().describe("Row limit (default 5000, capped by LOOKER_MAX_EXPORT_ROWS)"),
  file_name: z.string().optional().describe("Base file name (saved in the server's download folder)"),
  apply_formatting: z.boolean().optional().describe("Apply Looker value formatting (default true)"),
  apply_vis: z.boolean().optional().describe("Apply visualization settings such as column labels/hidden fields (default true)"),
  image_width: z.number().int().optional().describe("For png/jpg, default 1200"),
  image_height: z.number().int().optional().describe("For png/jpg, default 800"),
};

export function registerExportTools(ctx: Ctx): void {
  const { client, cfg } = ctx;

  const runParams = (a: {
    format?: ExportFormat;
    limit?: number;
    apply_formatting?: boolean;
    apply_vis?: boolean;
    image_width?: number;
    image_height?: number;
  }): Query => {
    const limit = Math.min(a.limit ?? 5000, cfg.maxExportRows);
    const isImage = a.format === "png" || a.format === "jpg";
    return {
      limit,
      apply_formatting: a.apply_formatting ?? true,
      apply_vis: a.apply_vis ?? true,
      server_table_calcs: true,
      image_width: isImage ? (a.image_width ?? 1200) : undefined,
      image_height: isImage ? (a.image_height ?? 800) : undefined,
    };
  };

  defineTool(
    ctx,
    "export_query",
    {
      title: "Download query results to a file",
      description:
        "Run a query and save the results as a file (csv, xlsx, json, md, html, txt) or render its chart (png/jpg). Provide either 'query' (same shape as run_query) or an existing 'query_id'. Returns the saved file path and a preview.",
      inputSchema: {
        query: querySchema.optional(),
        query_id: z.union([z.string(), z.number()]).optional(),
        vis_type: z.string().optional().describe("For png/jpg with an inline query: chart type, e.g. looker_column, looker_line, looker_pie"),
        ...exportCommon,
      },
      annotations: READ,
    },
    async (a) => {
      const fmt = a.format ?? "csv";
      const params = runParams({ ...a, format: fmt });
      let data: Buffer;
      let model: string;
      if (a.query_id !== undefined) {
        const q = await client.get<LookerQuery>(`/queries/${a.query_id}`, { fields: "model,view" });
        model = q.model;
        assertModelAllowed(cfg, model);
        data = await client.get<Buffer>(`/queries/${a.query_id}/run/${fmt}`, params, { responseType: "buffer" });
      } else if (a.query) {
        model = a.query.model;
        assertModelAllowed(cfg, model);
        const body = toWriteQuery(a.query, Number(params.limit), a.vis_type ? { type: a.vis_type } : undefined);
        data = await client.post<Buffer>(`/queries/run/${fmt}`, body, params, { responseType: "buffer" });
      } else {
        throw new Error("Provide 'query' or 'query_id'.");
      }
      const saved = await saveFile(cfg, a.file_name ?? `${model}_query`, fmt, data);
      return fileResult(saved, fmt, data);
    },
  );

  defineTool(
    ctx,
    "export_look",
    {
      title: "Download a Look to a file",
      description: "Run a saved Look and save its results as csv/xlsx/json/md/html/txt, or render its chart as png/jpg.",
      inputSchema: { look_id: z.union([z.string(), z.number()]), ...exportCommon },
      annotations: READ,
    },
    async (a) => {
      const fmt = a.format ?? "csv";
      const look = await client.get<{ id: string; title: string; query?: LookerQuery }>(`/looks/${a.look_id}`, {
        fields: "id,title,query",
      });
      assertModelAllowed(cfg, look.query?.model);
      const data = await client.get<Buffer>(`/looks/${look.id}/run/${fmt}`, runParams({ ...a, format: fmt }), {
        responseType: "buffer",
      });
      const saved = await saveFile(cfg, a.file_name ?? look.title ?? `look_${look.id}`, fmt, data);
      return fileResult(saved, fmt, data, { look_id: look.id, title: look.title });
    },
  );

  defineTool(
    ctx,
    "render_dashboard",
    {
      title: "Download a dashboard as PDF/PNG/JPG",
      description:
        "Render a whole dashboard (optionally with filter overrides) to PDF, PNG or JPG and save it. PNG/JPG are also shown inline. Rendering can take 10-120s on large dashboards.",
      inputSchema: {
        dashboard_id: z.union([z.string(), z.number()]),
        format: z.enum(["pdf", "png", "jpg"]).optional().describe("Default pdf"),
        filters: z.record(z.string(), z.string()).optional().describe("Dashboard filter overrides keyed by filter name or title"),
        style: z.enum(["tiled", "single_column"]).optional().describe("Default tiled"),
        width: z.number().int().optional().describe("Pixels, default 1280"),
        height: z.number().int().optional().describe("Pixels, default 1800"),
        pdf_paper_size: z
          .enum(["letter", "legal", "tabloid", "a0", "a1", "a2", "a3", "a4", "a5"])
          .optional()
          .describe("Omit to fit the dashboard on one page"),
        pdf_landscape: z.boolean().optional(),
        expand_tables: z.boolean().optional().describe("Expand table tiles to show all rows (PDF)"),
        file_name: z.string().optional(),
        timeout_seconds: z.number().int().min(10).max(900).optional().describe("Default 300"),
      },
      annotations: READ,
    },
    async (a) => {
      const fmt = a.format ?? "pdf";
      const dash = await getDashboard(ctx, String(a.dashboard_id));
      const blocked = (dash.dashboard_elements ?? [])
        .map((e) => elementQuery(e)?.model)
        .filter((m): m is string => !!m && !isModelAllowed(cfg, m));
      if (blocked.length) throw new Error(`Dashboard uses models not allowed by server config: ${[...new Set(blocked)].join(", ")}`);
      const values = resolveDashboardFilters(dash, a.filters);

      const task = await client.post<{ id: string; status: string }>(
        `/render_tasks/dashboards/${encodeURIComponent(dash.id)}/${fmt}`,
        {
          dashboard_style: a.style ?? "tiled",
          dashboard_filters: encodeFilters(values),
        },
        {
          width: a.width ?? 1280,
          height: a.height ?? 1800,
          pdf_paper_size: fmt === "pdf" ? a.pdf_paper_size : undefined,
          pdf_landscape: fmt === "pdf" ? a.pdf_landscape : undefined,
          long_tables: fmt === "pdf" ? a.expand_tables : undefined,
        },
      );

      const deadline = Date.now() + (a.timeout_seconds ?? 300) * 1000;
      let status = task.status;
      let wait = 1000;
      while (status !== "success") {
        if (status === "failure") throw new Error("Looker failed to render the dashboard.");
        if (Date.now() > deadline) {
          throw new Error(`Render still '${status}' after timeout. Render task id ${task.id}; try again with a longer timeout.`);
        }
        await sleep(wait);
        wait = Math.min(wait * 1.5, 5000);
        const t = await client.get<{ status: string; status_detail?: string }>(`/render_tasks/${task.id}`);
        status = t.status;
        if (status === "failure" && t.status_detail) throw new Error(`Render failed: ${t.status_detail}`);
      }
      const data = await client.get<Buffer>(`/render_tasks/${task.id}/results`, undefined, { responseType: "buffer" });
      const saved = await saveFile(cfg, a.file_name ?? dash.title ?? `dashboard_${dash.id}`, fmt, data);
      return fileResult(saved, fmt, data, { dashboard_id: dash.id, title: dash.title, filters_used: values });
    },
  );
}
