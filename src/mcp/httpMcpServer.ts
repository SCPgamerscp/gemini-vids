import type { Request, Response, Router } from "express";
import express from "express";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListToolsRequestSchema,
  type Tool,
  type ToolAnnotations,
} from "@modelcontextprotocol/sdk/types.js";
import { resolveBaseUrl } from "../config.js";
import { verifyMcpAuth } from "../auth/oauth.js";
import { vidsBridge } from "./vidsBridge.js";
import { planManager, type ProposePlanInput } from "../orchestrator/planManager.js";
import { VIDEO_TEMPLATES, getTemplateById } from "../templates/presets.js";
import { activityStore } from "../events/activityStore.js";
import { getChromeStatus } from "../browser/chromeControl.js";
import { cloudflareTunnel } from "../tunnel/cloudflareTunnel.js";

const SERVER_INSTRUCTIONS = `You are connected to Google Vids via gemini-vids (powered by GTAI-1/vids-mcp).
Follow this mandatory approval-first auto-editing workflow:
1. First call vids_status and vids_plan to verify Google Vids login and remaining monthly quota. If not signed in, call vids_dashboard_info and give the user the Web Dashboard / Remote Chrome login link so they can sign in from their browser or phone.
2. Call vids_list_templates when helpful to pick a video structure (explainer_corner, short_vertical, product_demo, cinematic_story, voiceover_narrated).
3. NEVER call quota-spending generation tools (vids_generate_clip, vids_extend_clip, vids_avatar, vids_music, etc.) before the user approves!
4. Instead, call vids_propose_edit_plan with a clear title, summary, scene storyboard, quota estimate, and ordered vids_* tool steps. Present the plan clearly to the user (in the user's language) and wait for their explicit approval (or let them click Approve in the Web Dashboard).
5. Once the user approves, call vids_approve_and_execute_plan with the plan_id, then monitor progress with vids_get_edit_plan_status until completed. Always share the Web Dashboard URL so the user can watch live logs, screenshots, and download the finished MP4.`;

const READ_ONLY_ANNOTATION: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const SAFE_PLAN_ANNOTATION: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};

const QUOTA_OR_WRITE_ANNOTATION: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};

const NAVIGATE_ANNOTATION: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

const BRIDGED_READ_ONLY_TOOLS = new Set([
  "vids_status",
  "vids_plan",
  "vids_avatars",
  "vids_voices",
  "vids_clips",
  "vids_wait",
  "vids_prepare_clip",
  "vids_prepare_script",
]);

const BRIDGED_NAVIGATE_TOOLS = new Set(["vids_open", "vids_seek", "vids_account"]);

function annotateBridgedTool(tool: Tool): Tool {
  if (tool.annotations) return tool;
  if (BRIDGED_READ_ONLY_TOOLS.has(tool.name)) {
    return { ...tool, annotations: READ_ONLY_ANNOTATION };
  }
  if (BRIDGED_NAVIGATE_TOOLS.has(tool.name)) {
    return { ...tool, annotations: NAVIGATE_ANNOTATION };
  }
  return { ...tool, annotations: QUOTA_OR_WRITE_ANNOTATION };
}

const CUSTOM_TOOLS: Tool[] = [
  {
    name: "vids_dashboard_info",
    description:
      "Get the Web Dashboard URL, remote Chrome login URL (for signing into Google Vids from a browser or smartphone without a local PC), bridge status, and recent exported videos/screenshots. Free.",
    annotations: READ_ONLY_ANNOTATION,
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "vids_list_templates",
    description:
      "List built-in video editing templates/presets (Corner Presenter Explainer 16:9, Vertical Short 9:16, Product Demo, Continuous Cinematic Story, Quota-Saver Voiceover) with scene blueprints and quota notes. Free.",
    annotations: READ_ONLY_ANNOTATION,
    inputSchema: {
      type: "object",
      properties: {
        template_id: {
          type: "string",
          description: "Optional template ID to inspect a single preset in detail.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "vids_propose_edit_plan",
    description:
      "Register a structured Google Vids auto-editing plan in pending_approval state WITHOUT spending any AI quota. Use this to propose the storyboard, quota estimate, and exact sequence of vids_* steps to the user first. The plan also appears in the Web Dashboard for 1-tap approval. Supports placeholders like {{step_1.video}}, {{step_2.file}}, {{prev.file}} in step args.",
    annotations: SAFE_PLAN_ANNOTATION,
    inputSchema: {
      type: "object",
      required: ["title", "summary", "steps"],
      properties: {
        title: { type: "string", description: "Video / project title." },
        template_id: { type: "string", description: "Optional template ID from vids_list_templates." },
        summary: { type: "string", description: "Clear human-readable summary of the video plan." },
        aspect: { type: "string", enum: ["landscape", "portrait"], default: "landscape" },
        estimated_quota: {
          type: "object",
          properties: {
            aiClipSeconds: { type: "number", description: "Estimated AI video clip seconds to spend." },
            avatarCount: { type: "number", description: "Estimated avatar videos to generate." },
            usesMusic: { type: "boolean", description: "Whether Lyria music generation is used." },
            usesEditOrExtendUpload: { type: "boolean", description: "Whether Edit or uploaded-video Extend is used." },
            notes: { type: "string", description: "Quota compatibility notes (e.g. Free vs Google AI Pro)." },
          },
        },
        scenes: {
          type: "array",
          description: "Human-readable storyboard scenes shown to the user before approval.",
          items: {
            type: "object",
            required: ["order", "title"],
            properties: {
              order: { type: "number" },
              title: { type: "string" },
              durationSec: { type: "number" },
              narration: { type: "string" },
              visualPrompt: { type: "string" },
            },
          },
        },
        steps: {
          type: "array",
          minItems: 1,
          description: "Ordered list of vids_* tool calls to run after approval.",
          items: {
            type: "object",
            required: ["label", "tool"],
            properties: {
              id: { type: "string", description: "Optional step key (e.g. step_1) for {{step_1.file}} interpolation." },
              label: { type: "string", description: "Human-readable step title shown in the progress UI." },
              tool: { type: "string", description: "Exact vids_* tool name (e.g. vids_new_video, vids_generate_clip, vids_corner_presenter, vids_captions, vids_export)." },
              args: { type: "object", description: "Arguments passed to the tool. May reference {{step_1.file}} or {{prev.video}}." },
              captureScreenshot: { type: "boolean", description: "Capture a live Vids tab screenshot right after this step." },
            },
          },
        },
      },
    },
  },
  {
    name: "vids_approve_and_execute_plan",
    description:
      "Approve a pending edit plan ONLY AFTER the user explicitly confirms it, and begin executing all editing steps automatically in the background (with automatic vids_wait polling and live dashboard screenshots).",
    annotations: QUOTA_OR_WRITE_ANNOTATION,
    inputSchema: {
      type: "object",
      required: ["plan_id"],
      properties: {
        plan_id: { type: "string", description: "The plan_id returned by vids_propose_edit_plan." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "vids_get_edit_plan_status",
    description:
      "Get the real-time status, step-by-step progress, logs, screenshots, and exported MP4/GIF download links of an auto-editing plan (or list recent plans if plan_id is omitted). Free.",
    annotations: READ_ONLY_ANNOTATION,
    inputSchema: {
      type: "object",
      properties: {
        plan_id: { type: "string", description: "Optional plan_id. Omit to list recent plans." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "vids_cancel_edit_plan",
    description: "Cancel a pending or running auto-editing plan safely. Free.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      required: ["plan_id"],
      properties: {
        plan_id: { type: "string", description: "The plan_id to cancel." },
      },
      additionalProperties: false,
    },
  },
];

const CUSTOM_TOOL_NAMES = new Set(CUSTOM_TOOLS.map((t) => t.name));

function jsonText(data: unknown, isError = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

function createMcpServerInstance(baseUrl: string): Server {
  const server = new Server(
    { name: "gemini-vids-mcp", version: "1.1.0" },
    {
      capabilities: {
        tools: {},
        prompts: {},
      },
      instructions: SERVER_INSTRUCTIONS,
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    let bridgedTools: Tool[] = [];
    try {
      bridgedTools = await vidsBridge.listTools();
    } catch (err) {
      console.warn("[mcp] vids-mcp tools temporarily unavailable during tools/list:", err instanceof Error ? err.message : err);
    }

    const dedupedBridged = bridgedTools
      .filter((t) => !CUSTOM_TOOL_NAMES.has(t.name))
      .map(annotateBridgedTool);
    return {
      tools: [...CUSTOM_TOOLS, ...dedupedBridged],
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const toolName = request.params.name;
    const args = (request.params.arguments ?? {}) as Record<string, unknown>;

    if (CUSTOM_TOOL_NAMES.has(toolName)) {
      return handleCustomTool(toolName, args, baseUrl);
    }

    try {
      const response = await vidsBridge.callTool(toolName, args, { source: "gemini" });
      return response.raw;
    } catch (err) {
      return jsonText(
        {
          error: err instanceof Error ? err.message : String(err),
          dashboard_url: baseUrl,
          hint: "Google Vids のログイン状態やChromeの起動状態を Web Dashboard から確認してください。",
        },
        true,
      );
    }
  });

  server.setRequestHandler(ListPromptsRequestSchema, async () => {
    return {
      prompts: VIDEO_TEMPLATES.map((t) => ({
        name: `template_${t.id}`,
        description: `${t.name} — ${t.description}`,
        arguments: [
          {
            name: "topic",
            description: "動画のテーマや伝えたい内容",
            required: true,
          },
          {
            name: "duration",
            description: `目安尺（例: ${t.durationHint}）`,
            required: false,
          },
        ],
      })),
    };
  });

  server.setRequestHandler(GetPromptRequestSchema, async (request) => {
    const id = request.params.name.replace(/^template_/, "");
    const template = getTemplateById(id);
    if (!template) {
      throw new Error(`Unknown prompt template: ${request.params.name}`);
    }
    const topic = String(request.params.arguments?.topic ?? "未指定（ユーザーに確認）");
    const duration = String(request.params.arguments?.duration ?? template.durationHint);

    return {
      description: template.name,
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              `テンプレート「${template.name} (${template.id})」を使って Google Vids で自動編集動画を作成したいです。`,
              `テーマ: ${topic}`,
              `目標尺: ${duration}`,
              "",
              "進め方:",
              "1. まず vids_status と vids_plan を確認してください。",
              "2. AI枠を消費する前に vids_propose_edit_plan で台本・シーン構成・消費枠見積もり・実行ステップを登録し、私に提案してください。",
              "3. 私が承認したら vids_approve_and_execute_plan で自動編集〜書き出しまで進めてください。",
            ].join("\n"),
          },
        },
      ],
    };
  });

  return server;
}

async function handleCustomTool(toolName: string, args: Record<string, unknown>, baseUrl: string) {
  const log = activityStore.startTool({ tool: toolName, source: "gemini", args });

  try {
    let result: unknown;

    switch (toolName) {
      case "vids_dashboard_info": {
        const chrome = await getChromeStatus();
        const bridge = vidsBridge.getStatus();
        const tunnel = cloudflareTunnel.getStatus();
        const screenshots = activityStore.listScreenshots(5).map((s) => ({
          name: s.name,
          url: `${baseUrl}${s.url}`,
          updatedAt: s.mtimeIso,
        }));
        const outputs = activityStore.listOutputs(10).map((o) => ({
          name: o.name,
          kind: o.kind,
          url: `${baseUrl}${o.url}`,
          updatedAt: o.mtimeIso,
        }));
        result = {
          dashboard_url: baseUrl,
          mcp_url: `${baseUrl}/mcp`,
          tunnel_mcp_url: tunnel.mcpUrl,
          remote_chrome_login_url: `${baseUrl}/#setup`,
          bridge,
          chrome,
          recent_screenshots: screenshots,
          recent_outputs: outputs,
        };
        break;
      }

      case "vids_list_templates": {
        const templateId = typeof args.template_id === "string" ? args.template_id : undefined;
        if (templateId) {
          const found = getTemplateById(templateId);
          if (!found) throw new Error(`テンプレート "${templateId}" は存在しません。`);
          result = found;
        } else {
          result = { templates: VIDEO_TEMPLATES };
        }
        break;
      }

      case "vids_propose_edit_plan": {
        const rawSteps = Array.isArray(args.steps) ? args.steps : [];
        if (rawSteps.length === 0) {
          throw new Error("steps には1つ以上の vids_* ステップを指定してください。");
        }
        const input: ProposePlanInput = {
          title: String(args.title || "Untitled Vids Plan"),
          templateId: typeof args.template_id === "string" ? args.template_id : undefined,
          summary: String(args.summary || ""),
          aspect: args.aspect === "portrait" ? "portrait" : "landscape",
          estimatedQuota: (args.estimated_quota as ProposePlanInput["estimatedQuota"]) ?? {},
          scenes: Array.isArray(args.scenes) ? (args.scenes as ProposePlanInput["scenes"]) : [],
          steps: rawSteps.map((s) => {
            const rec = (s ?? {}) as Record<string, unknown>;
            return {
              id: typeof rec.id === "string" ? rec.id : undefined,
              label: String(rec.label || rec.tool || "Step"),
              tool: String(rec.tool || ""),
              args: (rec.args && typeof rec.args === "object" ? rec.args : {}) as Record<string, unknown>,
              captureScreenshot: typeof rec.captureScreenshot === "boolean" ? rec.captureScreenshot : undefined,
            };
          }),
        };
        const plan = planManager.proposePlan(input);
        result = {
          plan_id: plan.id,
          status: plan.status,
          dashboard_approval_url: `${baseUrl}/#plans`,
          note: "プランを承認待ちで登録しました（まだAI枠は消費されていません）。ユーザーに内容を提示し、承認後に vids_approve_and_execute_plan を呼んでください。ユーザーはWebダッシュボードからワンタップ承認することもできます。",
          plan,
        };
        break;
      }

      case "vids_approve_and_execute_plan": {
        const planId = String(args.plan_id || "");
        if (!planId) throw new Error("plan_id は必須です。");
        const plan = await planManager.approveAndExecute(planId, "gemini", 12_000);
        result = {
          plan_id: plan.id,
          status: plan.status,
          dashboard_monitor_url: `${baseUrl}/#monitor`,
          note:
            plan.status === "running"
              ? "自動編集をバックグラウンドで実行中です。進捗は vids_get_edit_plan_status または Webダッシュボードで確認できます。"
              : `自動編集のステータス: ${plan.status}`,
          plan: enrichPlanUrls(plan, baseUrl),
        };
        break;
      }

      case "vids_get_edit_plan_status": {
        const planId = typeof args.plan_id === "string" ? args.plan_id : undefined;
        if (planId) {
          const plan = planManager.getPlan(planId);
          if (!plan) throw new Error(`プラン "${planId}" が見つかりません。`);
          result = {
            dashboard_url: `${baseUrl}/#monitor`,
            plan: enrichPlanUrls(plan, baseUrl),
          };
        } else {
          result = {
            dashboard_url: `${baseUrl}/#plans`,
            plans: planManager.listPlans(15).map((p) => ({
              id: p.id,
              title: p.title,
              status: p.status,
              createdAt: p.createdAt,
              stepCount: p.steps.length,
              completedSteps: p.steps.filter((s) => s.status === "completed").length,
              videoUrl: p.videoUrl,
            })),
          };
        }
        break;
      }

      case "vids_cancel_edit_plan": {
        const planId = String(args.plan_id || "");
        if (!planId) throw new Error("plan_id は必須です。");
        const plan = planManager.cancelPlan(planId);
        result = { plan_id: plan.id, status: plan.status };
        break;
      }

      default:
        throw new Error(`Unknown custom tool: ${toolName}`);
    }

    activityStore.finishTool(log.id, { status: "success", result });
    return jsonText(result);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    activityStore.finishTool(log.id, { status: "error", error: msg });
    return jsonText({ error: msg }, true);
  }
}

function enrichPlanUrls<T extends { steps: Array<{ screenshots: string[] }>; exportedFiles: string[] }>(
  plan: T,
  baseUrl: string,
) {
  return {
    ...plan,
    steps: plan.steps.map((s) => ({
      ...s,
      screenshots: s.screenshots.map((u) => (u.startsWith("http") ? u : `${baseUrl}${u}`)),
    })),
    exportedDownloadUrls: plan.exportedFiles.map((f) => {
      const id = activityStore.registerAssetPath(f);
      return { file: f, url: `${baseUrl}/api/media/${id}` };
    }),
  };
}

export function createMcpRouter(): Router {
  const router = express.Router();

  // Explicit HEAD /mcp probe handler:
  // - Unauthenticated -> verifyMcpAuth returns 401 + WWW-Authenticate: Bearer resource_metadata="..."
  // - Authenticated   -> 200 OK
  router.head("/mcp", verifyMcpAuth, (_req: Request, res: Response) => {
    res.status(200).end();
  });

  // Handle POST /mcp (Stateless Streamable HTTP transport — compatible with Gemini Web/Mobile & Cloud hosting)
  router.post("/mcp", verifyMcpAuth, express.json({ limit: "10mb" }), async (req: Request, res: Response) => {
    const baseUrl = resolveBaseUrl(req);
    const mcpServer = createMcpServerInstance(baseUrl);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    res.on("close", () => {
      transport.close().catch(() => undefined);
      mcpServer.close().catch(() => undefined);
    });

    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      console.error("[mcp] Error handling POST /mcp:", err);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message: err instanceof Error ? err.message : "Internal MCP server error" },
          id: null,
        });
      }
    }
  });

  // Per Streamable HTTP spec & Google Connected Apps guide, stateless servers return 405 on GET /mcp SSE requests
  router.get("/mcp", verifyMcpAuth, (_req: Request, res: Response) => {
    res.status(405).set("Allow", "HEAD, POST, DELETE, OPTIONS").json({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Stateless Streamable HTTP server: use POST /mcp." },
      id: null,
    });
  });

  router.delete("/mcp", verifyMcpAuth, (_req: Request, res: Response) => {
    res.status(200).json({ ok: true });
  });

  return router;
}
