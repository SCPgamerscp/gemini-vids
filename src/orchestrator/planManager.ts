import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "../config.js";
import { activityStore } from "../events/activityStore.js";
import { vidsBridge } from "../mcp/vidsBridge.js";
import { captureVidsTabScreenshot, getChromeStatus } from "../browser/chromeControl.js";

export type PlanStatus = "pending_approval" | "running" | "completed" | "failed" | "cancelled";
export type StepStatus = "pending" | "running" | "completed" | "failed" | "skipped";

export interface PlanScene {
  order: number;
  title: string;
  durationSec?: number;
  narration?: string;
  visualPrompt?: string;
}

export interface PlanStep {
  id: string;
  label: string;
  tool: string;
  args: Record<string, unknown>;
  captureScreenshot?: boolean;
  status: StepStatus;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  result?: unknown;
  error?: string;
  screenshots: string[];
}

export interface QuotaEstimate {
  aiClipSeconds?: number;
  avatarCount?: number;
  usesMusic?: boolean;
  usesEditOrExtendUpload?: boolean;
  notes?: string;
}

export interface EditPlan {
  id: string;
  title: string;
  templateId?: string;
  summary: string;
  aspect: "landscape" | "portrait";
  status: PlanStatus;
  estimatedQuota: QuotaEstimate;
  scenes: PlanScene[];
  steps: PlanStep[];
  createdAt: string;
  approvedAt?: string;
  approvedBy?: "gemini" | "dashboard";
  finishedAt?: string;
  videoUrl?: string;
  exportedFiles: string[];
  error?: string;
}

export interface ProposePlanInput {
  title: string;
  templateId?: string;
  summary: string;
  aspect?: "landscape" | "portrait";
  estimatedQuota?: QuotaEstimate;
  scenes?: PlanScene[];
  steps: Array<{
    id?: string;
    label: string;
    tool: string;
    args?: Record<string, unknown>;
    captureScreenshot?: boolean;
  }>;
}

const PLANS_FILE = join(config.dataDir, "edit-plans.json");
const VISUAL_SCREENSHOT_TOOLS = new Set([
  "vids_new_video",
  "vids_open",
  "vids_insert_clip",
  "vids_corner_presenter",
  "vids_place",
  "vids_captions",
  "vids_split_scene",
  "vids_upload",
]);

class PlanManager {
  private plans: EditPlan[] = [];
  private activeCancelFlags = new Set<string>();

  constructor() {
    this.plans = this.load();
    // Mark any plans left "running" from a prior crash as failed
    let dirty = false;
    for (const p of this.plans) {
      if (p.status === "running") {
        p.status = "failed";
        p.error = "サーバー再起動により中断されました。";
        dirty = true;
      }
    }
    if (dirty) this.save();
  }

  private load(): EditPlan[] {
    if (!existsSync(PLANS_FILE)) return [];
    try {
      const parsed = JSON.parse(readFileSync(PLANS_FILE, "utf8"));
      return Array.isArray(parsed) ? (parsed as EditPlan[]) : [];
    } catch {
      return [];
    }
  }

  private save(): void {
    try {
      writeFileSync(PLANS_FILE, JSON.stringify(this.plans.slice(0, 50), null, 2), "utf8");
    } catch (err) {
      console.error("[planManager] Failed to save edit plans:", err);
    }
  }

  listPlans(limit = 30): EditPlan[] {
    return this.plans.slice(0, limit);
  }

  getPlan(planId: string): EditPlan | undefined {
    return this.plans.find((p) => p.id === planId);
  }

  proposePlan(input: ProposePlanInput): EditPlan {
    const id = `plan-${randomUUID().slice(0, 8)}`;
    const steps: PlanStep[] = input.steps.map((s, idx) => ({
      id: s.id?.trim() || `step_${idx + 1}`,
      label: s.label,
      tool: s.tool,
      args: s.args ?? {},
      captureScreenshot: s.captureScreenshot,
      status: "pending",
      screenshots: [],
    }));

    const plan: EditPlan = {
      id,
      title: input.title,
      templateId: input.templateId,
      summary: input.summary,
      aspect: input.aspect ?? "landscape",
      status: "pending_approval",
      estimatedQuota: input.estimatedQuota ?? {},
      scenes: input.scenes ?? [],
      steps,
      createdAt: new Date().toISOString(),
      exportedFiles: [],
    };

    this.plans.unshift(plan);
    this.save();
    activityStore.emitEvent("plan_update", plan);
    return plan;
  }

  cancelPlan(planId: string): EditPlan {
    const plan = this.getPlan(planId);
    if (!plan) throw new Error(`編集プラン "${planId}" が見つかりません。`);
    if (plan.status === "completed") {
      throw new Error(`編集プラン "${planId}" はすでに完了しています。`);
    }

    if (plan.status === "running") {
      this.activeCancelFlags.add(planId);
    }
    plan.status = "cancelled";
    plan.finishedAt = new Date().toISOString();
    for (const step of plan.steps) {
      if (step.status === "pending") step.status = "skipped";
    }
    this.save();
    activityStore.emitEvent("plan_update", plan);
    return plan;
  }

  async approveAndExecute(
    planId: string,
    approvedBy: "gemini" | "dashboard",
    waitMs = 12_000,
  ): Promise<EditPlan> {
    const plan = this.getPlan(planId);
    if (!plan) throw new Error(`編集プラン "${planId}" が見つかりません。`);
    if (plan.status === "running") return plan;
    if (plan.status === "completed") return plan;
    if (plan.status === "cancelled") {
      throw new Error(`編集プラン "${planId}" はキャンセル済みです。新しく提案してください。`);
    }

    // Reset failed steps if re-running a previously failed plan
    for (const s of plan.steps) {
      if (s.status === "failed" || s.status === "skipped") {
        s.status = "pending";
        s.error = undefined;
      }
    }

    plan.status = "running";
    plan.approvedAt = new Date().toISOString();
    plan.approvedBy = approvedBy;
    plan.error = undefined;
    this.activeCancelFlags.delete(planId);
    this.save();
    activityStore.emitEvent("plan_update", plan);

    const execPromise = this.runPlanLoop(plan);

    if (waitMs > 0) {
      await Promise.race([execPromise, new Promise((r) => setTimeout(r, waitMs))]);
    }
    return plan;
  }

  private async runPlanLoop(plan: EditPlan): Promise<void> {
    const stepResults = new Map<string, unknown>();
    let prevResult: unknown = undefined;

    try {
      for (const step of plan.steps) {
        if (this.activeCancelFlags.has(plan.id)) {
          step.status = "skipped";
          continue;
        }
        if (step.status === "completed") {
          stepResults.set(step.id, step.result);
          prevResult = step.result;
          continue;
        }

        step.status = "running";
        step.startedAt = new Date().toISOString();
        step.error = undefined;
        this.save();
        activityStore.emitEvent("plan_update", plan);

        const resolvedArgs = interpolateArgs(step.args, {
          steps: stepResults,
          prev: prevResult,
          videoUrl: plan.videoUrl,
        });

        // Auto-inject open video URL if step expects a video and wasn't explicitly set
        if (plan.videoUrl && resolvedArgs.video === undefined && step.tool !== "vids_new_video" && step.tool !== "vids_status" && step.tool !== "vids_account" && step.tool !== "vids_blur") {
          // Only inject if the step is a Vids editor tool
          if (step.tool.startsWith("vids_")) {
            resolvedArgs.video = plan.videoUrl;
          }
        }

        try {
          const outcome = await this.executeStepWithWait(step, resolvedArgs, plan.id);
          step.result = outcome;
          step.status = "completed";
          step.finishedAt = new Date().toISOString();
          step.durationMs = Math.max(0, new Date(step.finishedAt).getTime() - new Date(step.startedAt).getTime());

          stepResults.set(step.id, outcome);
          prevResult = outcome;

          // Capture discovered video URL or exported files
          const maybeUrl = extractStringField(outcome, ["url", "video", "link", "editor_url"]);
          if (maybeUrl && maybeUrl.includes("docs.google.com/videos")) {
            plan.videoUrl = maybeUrl;
          }
          const maybeFile = extractStringField(outcome, ["file", "output", "mp4", "path"]);
          if (maybeFile && /\.(mp4|gif|wav)$/i.test(maybeFile) && !plan.exportedFiles.includes(maybeFile)) {
            plan.exportedFiles.push(maybeFile);
          }

          // Capture live screenshot after key visual editing steps
          const shouldShot = step.captureScreenshot ?? VISUAL_SCREENSHOT_TOOLS.has(step.tool);
          if (shouldShot) {
            try {
              const chromeSt = await getChromeStatus();
              if (chromeSt.cdpAlive) {
                const shot = await captureVidsTabScreenshot();
                if (!step.screenshots.includes(shot.url)) {
                  step.screenshots.push(shot.url);
                }
              }
            } catch {
              // Non-fatal screenshot capture failure
            }
          }

          this.save();
          activityStore.emitEvent("plan_update", plan);
        } catch (err) {
          step.status = "failed";
          step.finishedAt = new Date().toISOString();
          step.durationMs = Math.max(0, new Date(step.finishedAt).getTime() - new Date(step.startedAt).getTime());
          step.error = err instanceof Error ? err.message : String(err);
          plan.status = "failed";
          plan.finishedAt = new Date().toISOString();
          plan.error = `ステップ「${step.label}」(${step.tool}) で失敗しました: ${step.error}`;
          this.save();
          activityStore.emitEvent("plan_update", plan);
          return;
        }
      }

      if (this.activeCancelFlags.has(plan.id)) {
        plan.status = "cancelled";
      } else {
        plan.status = "completed";
      }
      plan.finishedAt = new Date().toISOString();
      this.save();
      activityStore.emitEvent("plan_update", plan);
    } finally {
      this.activeCancelFlags.delete(plan.id);
    }
  }

  private async executeStepWithWait(
    step: PlanStep,
    args: Record<string, unknown>,
    planId: string,
  ): Promise<unknown> {
    const res = await vidsBridge.callTool(step.tool, args, {
      source: "auto-edit",
      planId,
      stepId: step.id,
    });
    if (res.isError) {
      throw new Error(extractErrorMessage(res.parsed));
    }

    let current = res.parsed;
    let polls = 0;
    const maxPolls = 30; // ~20 minutes max for long renders/exports

    while (
      current &&
      typeof current === "object" &&
      (current as Record<string, unknown>).still_working === true &&
      typeof (current as Record<string, unknown>).task_id === "string"
    ) {
      if (this.activeCancelFlags.has(planId)) {
        throw new Error("ユーザーによりキャンセルされました。");
      }
      if (++polls > maxPolls) {
        throw new Error(`タイムアウト: task_id=${String((current as Record<string, unknown>).task_id)} が完了しませんでした。`);
      }

      const taskId = String((current as Record<string, unknown>).task_id);
      const waitRes = await vidsBridge.callTool(
        "vids_wait",
        { task_id: taskId },
        { source: "auto-edit", planId, stepId: step.id },
      );
      if (waitRes.isError) {
        throw new Error(extractErrorMessage(waitRes.parsed));
      }
      const waitObj = waitRes.parsed as Record<string, unknown> | null;
      if (waitObj && typeof waitObj === "object") {
        if (waitObj.status === "done") {
          return waitObj.result ?? waitObj;
        }
        if (waitObj.status === "failed") {
          throw new Error(String(waitObj.error ?? "Background task failed"));
        }
        if (waitObj.status === "running") {
          current = { still_working: true, task_id: taskId };
          continue;
        }
      }
      return waitRes.parsed;
    }

    return current;
  }
}

function interpolateArgs(
  value: unknown,
  ctx: { steps: Map<string, unknown>; prev: unknown; videoUrl?: string },
): Record<string, unknown> {
  const result = interpolateValue(value, ctx);
  return result && typeof result === "object" && !Array.isArray(result)
    ? (result as Record<string, unknown>)
    : {};
}

function interpolateValue(
  value: unknown,
  ctx: { steps: Map<string, unknown>; prev: unknown; videoUrl?: string },
): unknown {
  if (typeof value === "string") {
    // Exact placeholder preserves non-string types
    const exact = value.match(/^\{\{\s*([^}]+?)\s*\}\}$/);
    if (exact) {
      const resolved = resolvePath(exact[1], ctx);
      return resolved !== undefined ? resolved : value;
    }
    return value.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (full, expr: string) => {
      const resolved = resolvePath(expr, ctx);
      return resolved !== undefined ? String(resolved) : full;
    });
  }
  if (Array.isArray(value)) {
    return value.map((item) => interpolateValue(item, ctx));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = interpolateValue(v, ctx);
    }
    return out;
  }
  return value;
}

function resolvePath(
  expr: string,
  ctx: { steps: Map<string, unknown>; prev: unknown; videoUrl?: string },
): unknown {
  const parts = expr.split(".").map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) return undefined;

  if (parts[0] === "videoUrl" || parts[0] === "video_url") return ctx.videoUrl;

  let cur: unknown;
  let startIdx = 1;
  if (parts[0] === "prev") {
    cur = ctx.prev;
  } else if (ctx.steps.has(parts[0])) {
    cur = ctx.steps.get(parts[0]);
  } else {
    return undefined;
  }

  for (let i = startIdx; i < parts.length; i++) {
    if (cur == null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[parts[i]];
  }
  return cur;
}

function extractStringField(obj: unknown, keys: string[]): string | undefined {
  if (!obj || typeof obj !== "object") return undefined;
  const rec = obj as Record<string, unknown>;
  for (const k of keys) {
    if (typeof rec[k] === "string" && rec[k]) return rec[k] as string;
  }
  return undefined;
}

function extractErrorMessage(parsed: unknown): string {
  if (typeof parsed === "string") return parsed;
  if (parsed && typeof parsed === "object" && "error" in parsed) {
    return String((parsed as Record<string, unknown>).error);
  }
  return JSON.stringify(parsed);
}

export const planManager = new PlanManager();
