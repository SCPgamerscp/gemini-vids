import { EventEmitter } from "node:events";
import { existsSync, readdirSync, statSync, type Stats } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { config } from "../config.js";

export type ActivitySource = "gemini" | "auto-edit" | "dashboard";
export type ActivityStatus = "running" | "success" | "error";

export interface ActivityLogEntry {
  id: string;
  tool: string;
  source: ActivitySource;
  planId?: string;
  stepId?: string;
  args: Record<string, unknown>;
  status: ActivityStatus;
  startedAt: string;
  finishedAt?: string;
  durationMs?: number;
  summary?: string;
  result?: unknown;
  error?: string;
  screenshots: string[];
}

export interface HttpRequestLogEntry {
  id: string;
  timestamp: string;
  method: string;
  path: string;
  status: number;
  durationMs: number;
  host: string;
  userAgent: string;
  authKind: "none" | "bearer" | "basic" | "cookie";
  note?: string;
}

export interface MediaAsset {
  id: string;
  name: string;
  kind: "screenshot" | "video" | "audio" | "other";
  path: string;
  size: number;
  mtimeMs: number;
  mtimeIso: string;
  url: string;
}

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp"]);
const VIDEO_EXTS = new Set([".mp4", ".gif", ".webm", ".mov"]);
const AUDIO_EXTS = new Set([".wav", ".mp3", ".m4a", ".ogg"]);

export class ActivityStore extends EventEmitter {
  private logs: ActivityLogEntry[] = [];
  private httpLogs: HttpRequestLogEntry[] = [];
  private readonly maxLogs = 200;
  private readonly maxHttpLogs = 120;
  private knownAssetPaths = new Map<string, string>(); // assetId -> absolutePath

  startTool(params: {
    tool: string;
    source: ActivitySource;
    args: Record<string, unknown>;
    planId?: string;
    stepId?: string;
  }): ActivityLogEntry {
    const entry: ActivityLogEntry = {
      id: `log-${randomUUID().slice(0, 8)}`,
      tool: params.tool,
      source: params.source,
      planId: params.planId,
      stepId: params.stepId,
      args: sanitizeArgs(params.args),
      status: "running",
      startedAt: new Date().toISOString(),
      screenshots: [],
    };
    this.logs.unshift(entry);
    if (this.logs.length > this.maxLogs) {
      this.logs.length = this.maxLogs;
    }
    this.emit("event", { type: "tool_start", entry });
    return entry;
  }

  finishTool(
    id: string,
    outcome: { status: "success" | "error"; result?: unknown; error?: string; summary?: string },
  ): ActivityLogEntry | undefined {
    const entry = this.logs.find((l) => l.id === id);
    if (!entry) return undefined;

    entry.status = outcome.status;
    entry.finishedAt = new Date().toISOString();
    entry.durationMs = Math.max(0, new Date(entry.finishedAt).getTime() - new Date(entry.startedAt).getTime());
    entry.result = outcome.result;
    entry.error = outcome.error;
    entry.summary = outcome.summary ?? buildSummary(outcome.result, outcome.error);

    const detectedPaths = extractFilePaths(outcome.result);
    const screenshotUrls: string[] = [];
    for (const p of detectedPaths) {
      if (existsSync(p) && IMAGE_EXTS.has(extname(p).toLowerCase())) {
        const assetId = this.registerAssetPath(p);
        screenshotUrls.push(`/api/media/${assetId}`);
      }
    }
    entry.screenshots = screenshotUrls;

    this.emit("event", { type: "tool_end", entry });
    return entry;
  }

  recordHttpRequest(params: Omit<HttpRequestLogEntry, "id" | "timestamp">): HttpRequestLogEntry {
    const entry: HttpRequestLogEntry = {
      id: `req-${randomUUID().slice(0, 8)}`,
      timestamp: new Date().toISOString(),
      ...params,
    };
    this.httpLogs.unshift(entry);
    if (this.httpLogs.length > this.maxHttpLogs) {
      this.httpLogs.length = this.maxHttpLogs;
    }
    this.emit("event", { type: "http_request", entry });
    return entry;
  }

  getHttpLogs(limit = 60): HttpRequestLogEntry[] {
    return this.httpLogs.slice(0, limit);
  }

  clearHttpLogs(): void {
    this.httpLogs = [];
    this.emit("event", { type: "http_request_cleared" });
  }

  getLogs(limit = 80): ActivityLogEntry[] {
    return this.logs.slice(0, limit);
  }

  emitEvent(type: string, payload: unknown): void {
    this.emit("event", { type, payload, timestamp: new Date().toISOString() });
  }

  registerAssetPath(absPath: string): string {
    const normalized = resolve(absPath);
    const id = Buffer.from(normalized, "utf8").toString("base64url");
    this.knownAssetPaths.set(id, normalized);
    return id;
  }

  resolveAssetPath(id: string): string | null {
    const cached = this.knownAssetPaths.get(id);
    if (cached && existsSync(cached)) return cached;

    try {
      const decoded = resolve(Buffer.from(id, "base64url").toString("utf8"));
      if (this.isAllowedMediaPath(decoded) && existsSync(decoded)) {
        this.knownAssetPaths.set(id, decoded);
        return decoded;
      }
    } catch {
      return null;
    }
    return null;
  }

  private isAllowedMediaPath(absPath: string): boolean {
    const allowedRoots = [
      config.vidsHomeDir,
      config.vidsOutputDir,
      config.dataDir,
      config.legacyVidsHomeDir,
      config.legacyVidsOutputDir,
    ].map((d) => resolve(d));

    const target = resolve(absPath);
    return allowedRoots.some((root) => target === root || target.startsWith(root + "/"));
  }

  listScreenshots(limit = 30): MediaAsset[] {
    const roots = uniqueExistingDirs([config.vidsHomeDir, config.legacyVidsHomeDir, config.vidsOutputDir]);
    const items: MediaAsset[] = [];
    for (const root of roots) {
      walkFiles(root, 3, (filePath, stat) => {
        const ext = extname(filePath).toLowerCase();
        if (!IMAGE_EXTS.has(ext)) return;
        const id = this.registerAssetPath(filePath);
        items.push({
          id,
          name: basename(filePath),
          kind: "screenshot",
          path: filePath,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          mtimeIso: new Date(stat.mtimeMs).toISOString(),
          url: `/api/media/${id}`,
        });
      });
    }
    items.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return dedupeByPath(items).slice(0, limit);
  }

  listOutputs(limit = 40): MediaAsset[] {
    const roots = uniqueExistingDirs([config.vidsOutputDir, config.legacyVidsOutputDir]);
    const items: MediaAsset[] = [];
    for (const root of roots) {
      walkFiles(root, 4, (filePath, stat) => {
        const ext = extname(filePath).toLowerCase();
        let kind: MediaAsset["kind"] = "other";
        if (VIDEO_EXTS.has(ext)) kind = "video";
        else if (AUDIO_EXTS.has(ext)) kind = "audio";
        else if (IMAGE_EXTS.has(ext)) kind = "screenshot";
        else return;

        const id = this.registerAssetPath(filePath);
        items.push({
          id,
          name: basename(filePath),
          kind,
          path: filePath,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          mtimeIso: new Date(stat.mtimeMs).toISOString(),
          url: `/api/media/${id}`,
        });
      });
    }
    items.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return dedupeByPath(items).slice(0, limit);
  }
}

function uniqueExistingDirs(dirs: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const d of dirs) {
    const r = resolve(d);
    if (!seen.has(r) && existsSync(r)) {
      seen.add(r);
      out.push(r);
    }
  }
  return out;
}

function walkFiles(dir: string, maxDepth: number, onFile: (filePath: string, stat: Stats) => void): void {
  if (maxDepth < 0) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, maxDepth - 1, onFile);
    } else if (entry.isFile()) {
      try {
        onFile(full, statSync(full));
      } catch {
        // Ignore vanished files
      }
    }
  }
}

function dedupeByPath(items: MediaAsset[]): MediaAsset[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    if (seen.has(item.path)) return false;
    seen.add(item.path);
    return true;
  });
}

function sanitizeArgs(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args || {})) {
    if (typeof v === "string" && v.length > 500) {
      out[k] = `${v.slice(0, 500)}… (${v.length} chars)`;
    } else {
      out[k] = v;
    }
  }
  return out;
}

function buildSummary(result: unknown, error?: string): string {
  if (error) return error.slice(0, 220);
  if (result == null) return "OK";
  if (typeof result === "string") return result.slice(0, 220);
  if (typeof result === "object") {
    const obj = result as Record<string, unknown>;
    if (obj.still_working) return `処理中 (task_id: ${String(obj.task_id ?? "")})`;
    if (typeof obj.status === "string") return `status: ${obj.status}`;
    if (typeof obj.error === "string") return obj.error.slice(0, 220);
    if (typeof obj.note === "string") return obj.note.slice(0, 220);
    if (typeof obj.file === "string") return `file: ${basename(obj.file)}`;
    if (typeof obj.video === "string") return `video: ${obj.video}`;
    const keys = Object.keys(obj);
    return keys.length > 0 ? `{ ${keys.slice(0, 5).join(", ")} }` : "OK";
  }
  return String(result).slice(0, 220);
}

function extractFilePaths(value: unknown, found: Set<string> = new Set()): string[] {
  if (typeof value === "string") {
    const matches = value.match(/(?:\/[\w.\-@ ]+)+\.(?:png|jpe?g|webp|mp4|gif|wav)/gi);
    if (matches) {
      for (const m of matches) found.add(m.trim());
    }
  } else if (Array.isArray(value)) {
    for (const item of value) extractFilePaths(item, found);
  } else if (value && typeof value === "object") {
    for (const v of Object.values(value as Record<string, unknown>)) {
      extractFilePaths(v, found);
    }
  }
  return [...found];
}

export const activityStore = new ActivityStore();
