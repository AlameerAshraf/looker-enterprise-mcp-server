import fs from "node:fs/promises";
import path from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { LookerConfig } from "./config.js";
import { LookerApiError } from "./looker/client.js";

export type ToolResult = CallToolResult;

export function json(data: unknown): string {
  return JSON.stringify(data, null, 1);
}

export function ok(data: unknown, extra: ToolResult["content"] = []): ToolResult {
  const text = typeof data === "string" ? data : json(data);
  return { content: [{ type: "text", text }, ...extra] };
}

export function fail(err: unknown): ToolResult {
  let msg: string;
  if (err instanceof LookerApiError) {
    msg = err.message;
    if (err.status === 403) msg += " (the Looker user behind these API credentials lacks permission for this action)";
    if (err.status === 404) msg += " (not found, or not visible to this Looker user)";
  } else if (err instanceof Error) {
    msg = err.name === "TimeoutError" ? `Request timed out: ${err.message}` : err.message;
  } else {
    msg = String(err);
  }
  return { isError: true, content: [{ type: "text", text: `Error: ${msg}` }] };
}

/** Wrap a tool handler so thrown errors become MCP tool errors instead of protocol errors. */
export function safe<A>(fn: (args: A) => Promise<ToolResult>): (args: A) => Promise<ToolResult> {
  return async (args: A) => {
    try {
      return await fn(args);
    } catch (e) {
      return fail(e);
    }
  };
}

export function pick<T extends object>(obj: T | null | undefined, keys: string[]): Record<string, unknown> {
  if (!obj) return {};
  const out: Record<string, unknown> = {};
  for (const k of keys) {
    const v = (obj as Record<string, unknown>)[k];
    if (v !== undefined && v !== null && v !== "" && !(Array.isArray(v) && v.length === 0)) out[k] = v;
  }
  return out;
}

export function clampLimit(cfg: LookerConfig, requested?: number): number {
  const n = requested ?? cfg.defaultRowLimit;
  if (n <= 0) return cfg.maxRowLimit;
  return Math.min(n, cfg.maxRowLimit);
}

export function assertModelAllowed(cfg: LookerConfig, model: string | undefined | null): void {
  if (!cfg.allowedModels || !model) return;
  if (!cfg.allowedModels.includes(model)) {
    throw new Error(
      `Model "${model}" is not in LOOKER_ALLOWED_MODELS (${cfg.allowedModels.join(", ")}). Ask your admin to allow it.`,
    );
  }
}

export function isModelAllowed(cfg: LookerConfig, model: string | undefined | null): boolean {
  return !cfg.allowedModels || !model || cfg.allowedModels.includes(model);
}

type Row = Record<string, unknown>;

/** Unwrap json_detail-like cells ({value, rendered}) to plain values. */
function cellValue(v: unknown): unknown {
  if (v && typeof v === "object" && !Array.isArray(v) && "value" in (v as object)) return (v as { value: unknown }).value;
  return v;
}

export interface ColumnStats {
  type: "number" | "string" | "mixed" | "empty";
  non_null: number;
  nulls: number;
  distinct?: number;
  min?: number | string;
  max?: number | string;
  sum?: number;
  mean?: number;
  top_values?: Array<{ value: unknown; count: number }>;
}

/** Lightweight per-column profile so agents can reason about large results without reading every row. */
export function columnStats(rows: Row[]): Record<string, ColumnStats> {
  const cols = new Set<string>();
  for (const r of rows.slice(0, 50)) Object.keys(r).forEach((k) => cols.add(k));
  const out: Record<string, ColumnStats> = {};
  for (const col of cols) {
    let nulls = 0;
    const nums: number[] = [];
    const counts = new Map<string, number>();
    let strings = 0;
    for (const r of rows) {
      const v = cellValue(r[col]);
      if (v === null || v === undefined || v === "") {
        nulls++;
        continue;
      }
      if (typeof v === "number" && Number.isFinite(v)) nums.push(v);
      else if (typeof v === "object") {
        // pivoted measure: {pivotValue: number}
        strings++;
      } else {
        strings++;
        const key = String(v);
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
    const nonNull = rows.length - nulls;
    if (nonNull === 0) {
      out[col] = { type: "empty", non_null: 0, nulls };
    } else if (nums.length === nonNull) {
      let sum = 0;
      let min = Infinity;
      let max = -Infinity;
      for (const n of nums) {
        sum += n;
        if (n < min) min = n;
        if (n > max) max = n;
      }
      out[col] = {
        type: "number",
        non_null: nonNull,
        nulls,
        min,
        max,
        sum: Number(sum.toFixed(6)),
        mean: Number((sum / nums.length).toFixed(6)),
      };
    } else {
      const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]);
      const keys = [...counts.keys()].sort();
      out[col] = {
        type: nums.length ? "mixed" : "string",
        non_null: nonNull,
        nulls,
        distinct: counts.size,
        min: keys[0],
        max: keys[keys.length - 1],
        top_values: sorted.slice(0, 10).map(([value, count]) => ({ value, count })),
      };
    }
  }
  return out;
}

/**
 * Serialize rows for the model, trimming rows (not characters mid-JSON) to stay under the response budget.
 */
export function packRows(
  rows: Row[],
  maxChars: number,
): { rows: Row[]; returned: number; truncated_for_size: boolean } {
  let slice = rows;
  let text = JSON.stringify(slice);
  if (text.length <= maxChars) return { rows: slice, returned: slice.length, truncated_for_size: false };
  // binary search the largest prefix that fits
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    text = JSON.stringify(rows.slice(0, mid));
    if (text.length <= maxChars) lo = mid;
    else hi = mid - 1;
  }
  slice = rows.slice(0, lo);
  return { rows: slice, returned: slice.length, truncated_for_size: true };
}

export function truncateText(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  const cut = text.lastIndexOf("\n", maxChars);
  return { text: text.slice(0, cut > 0 ? cut : maxChars), truncated: true };
}

export function sanitizeFileName(name: string): string {
  const base = path.basename(name).replace(/[^\w.\- ]+/g, "_").replace(/\s+/g, "_").replace(/^\.+/, "");
  return base.slice(0, 150) || "looker_export";
}

export async function saveFile(
  cfg: LookerConfig,
  baseName: string,
  ext: string,
  data: Buffer | string,
): Promise<{ path: string; bytes: number }> {
  await fs.mkdir(cfg.downloadDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  let name = sanitizeFileName(baseName);
  if (!name.toLowerCase().endsWith(`.${ext}`)) name = `${name}_${stamp}.${ext}`;
  const full = path.join(cfg.downloadDir, name);
  const buf = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  await fs.writeFile(full, buf);
  return { path: full, bytes: buf.length };
}

export const IMAGE_MIME: Record<string, string> = { png: "image/png", jpg: "image/jpeg" };

/** Max raw image bytes to inline back to the chat (base64 inflates ~33%). */
export const MAX_INLINE_IMAGE_BYTES = 3_500_000;

/** Encode filters as a query string using %20 for spaces, which every Looker endpoint decodes. */
export function encodeFilters(filters: Record<string, string>): string {
  return Object.entries(filters)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join("&");
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
