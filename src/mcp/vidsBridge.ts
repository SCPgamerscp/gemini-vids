import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { config, PROJECT_ROOT } from "../config.js";
import { activityStore, type ActivitySource } from "../events/activityStore.js";

export interface VidsToolCallMeta {
  source?: ActivitySource;
  planId?: string;
  stepId?: string;
}

export interface ParsedToolResponse {
  raw: {
    content: Array<{ type: string; text?: string; [k: string]: unknown }>;
    isError?: boolean;
  };
  parsed: unknown;
  isError: boolean;
}

export class VidsMcpBridge {
  private client: Client | null = null;
  private transport: StdioClientTransport | null = null;
  private connecting: Promise<void> | null = null;
  private cachedTools: Tool[] = [];
  private lastError: string | null = null;
  private connectedAt: string | null = null;

  getStatus() {
    return {
      connected: Boolean(this.client),
      connectedAt: this.connectedAt,
      entryPath: config.vidsMcpEntry,
      entryExists: existsSync(config.vidsMcpEntry),
      toolCount: this.cachedTools.length,
      lastError: this.lastError,
    };
  }

  async ensureReady(): Promise<void> {
    if (this.client) return;
    if (this.connecting) return this.connecting;

    this.connecting = this.connectInternal().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  private ensureBinaryExists(): void {
    if (existsSync(config.vidsMcpEntry)) return;
    if (!config.autoSetupVidsMcp) {
      throw new Error(
        `vids-mcp binary not found at ${config.vidsMcpEntry}. Run "npm run setup:vids" first.`,
      );
    }

    const scriptPath = resolve(PROJECT_ROOT, "scripts", "setup-vids-mcp.mjs");
    const res = spawnSync(process.execPath, [scriptPath, "--if-missing"], {
      cwd: PROJECT_ROOT,
      stdio: "inherit",
      env: process.env,
    });
    if (res.status !== 0 || !existsSync(config.vidsMcpEntry)) {
      throw new Error(`Automatic setup of GTAI-1/vids-mcp failed (exit=${res.status}).`);
    }
  }

  private async connectInternal(): Promise<void> {
    try {
      this.ensureBinaryExists();

      const childEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (typeof v === "string") childEnv[k] = v;
      }
      childEnv.VIDS_MCP_HOME = config.vidsHomeDir;
      childEnv.VIDS_MCP_OUTPUT = config.vidsOutputDir;
      childEnv.VIDS_MCP_PROFILE = config.vidsProfileDir;
      childEnv.VIDS_MCP_CDP_PORT = String(config.vidsCdpPort);
      if (config.vidsChromePath) {
        childEnv.VIDS_MCP_CHROME = config.vidsChromePath;
      }
      if (!childEnv.DISPLAY && process.platform === "linux") {
        childEnv.DISPLAY = ":99";
      }

      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [config.vidsMcpEntry],
        cwd: config.vidsMcpDir,
        env: childEnv,
        stderr: "pipe",
      });

      transport.stderr?.on("data", (chunk: Buffer) => {
        const msg = chunk.toString("utf8").trim();
        if (msg) {
          console.error(`[vids-mcp stderr] ${msg}`);
          activityStore.emitEvent("vids_stderr", { message: msg });
        }
      });

      transport.onclose = () => {
        console.warn("[vids-bridge] vids-mcp stdio process closed; will reconnect on next call.");
        this.client = null;
        this.transport = null;
        activityStore.emitEvent("bridge_status", this.getStatus());
      };

      const client = new Client(
        { name: "gemini-vids-gateway", version: "1.0.0" },
        { capabilities: {} },
      );

      await client.connect(transport);
      const list = await client.listTools();

      this.client = client;
      this.transport = transport;
      this.cachedTools = list.tools ?? [];
      this.lastError = null;
      this.connectedAt = new Date().toISOString();

      console.log(`[vids-bridge] Connected to GTAI-1/vids-mcp (${this.cachedTools.length} tools loaded).`);
      activityStore.emitEvent("bridge_status", this.getStatus());
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.client = null;
      this.transport = null;
      activityStore.emitEvent("bridge_status", this.getStatus());
      throw err;
    }
  }

  async listTools(): Promise<Tool[]> {
    await this.ensureReady();
    if (this.cachedTools.length === 0 && this.client) {
      const list = await this.client.listTools();
      this.cachedTools = list.tools ?? [];
    }
    return this.cachedTools;
  }

  async callTool(
    name: string,
    args: Record<string, unknown> = {},
    meta: VidsToolCallMeta = {},
  ): Promise<ParsedToolResponse> {
    const log = activityStore.startTool({
      tool: name,
      source: meta.source ?? "gemini",
      args,
      planId: meta.planId,
      stepId: meta.stepId,
    });

    try {
      await this.ensureReady();
      if (!this.client) throw new Error("vids-mcp bridge is not connected.");

      const response = (await this.client.callTool({
        name,
        arguments: args,
      })) as ParsedToolResponse["raw"];

      const parsed = parseToolContent(response.content);
      const isError = Boolean(response.isError);

      activityStore.finishTool(log.id, {
        status: isError ? "error" : "success",
        result: parsed,
        error: isError ? extractErrorText(parsed) : undefined,
      });

      return { raw: response, parsed, isError };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      activityStore.finishTool(log.id, {
        status: "error",
        error: message,
      });
      throw err;
    }
  }

  async restart(): Promise<void> {
    try {
      await this.transport?.close();
    } catch {
      // ignore
    }
    this.client = null;
    this.transport = null;
    this.cachedTools = [];
    await this.ensureReady();
  }

  async shutdown(): Promise<void> {
    try {
      await this.transport?.close();
    } catch {
      // ignore
    }
    this.client = null;
    this.transport = null;
  }
}

function parseToolContent(content: Array<{ type: string; text?: string }> | undefined): unknown {
  if (!Array.isArray(content) || content.length === 0) return null;
  const textParts = content.filter((c) => c.type === "text" && typeof c.text === "string").map((c) => c.text as string);
  if (textParts.length === 1) {
    try {
      return JSON.parse(textParts[0]);
    } catch {
      return textParts[0];
    }
  }
  return textParts.join("\n");
}

function extractErrorText(parsed: unknown): string {
  if (typeof parsed === "string") return parsed;
  if (parsed && typeof parsed === "object" && "error" in parsed) {
    return String((parsed as Record<string, unknown>).error);
  }
  return JSON.stringify(parsed);
}

export const vidsBridge = new VidsMcpBridge();
