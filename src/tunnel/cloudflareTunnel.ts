import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { config } from "../config.js";
import { activityStore } from "../events/activityStore.js";

export type TunnelState = "stopped" | "starting" | "running" | "error";

export interface TunnelStatus {
  state: TunnelState;
  mode: "quick" | "named";
  installed: boolean;
  publicUrl: string | null;
  mcpUrl: string | null;
  startedAt: string | null;
  lastError: string | null;
  recentLogs: string[];
}

const TRYCLOUDFLARE_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;

class CloudflareTunnelManager {
  private proc: ChildProcess | null = null;
  private state: TunnelState = "stopped";
  private mode: "quick" | "named" = config.cloudflareTunnelToken ? "named" : "quick";
  private publicUrl: string | null = config.cloudflareTunnelUrl || null;
  private startedAt: string | null = null;
  private lastError: string | null = null;
  private recentLogs: string[] = [];
  private installedCache: boolean | null = null;

  isInstalled(): boolean {
    if (this.installedCache !== null) return this.installedCache;
    try {
      const res = spawnSync(config.cloudflaredBin, ["--version"], {
        stdio: "ignore",
        timeout: 3000,
      });
      this.installedCache = res.status === 0;
    } catch {
      this.installedCache = false;
    }
    return this.installedCache;
  }

  getStatus(): TunnelStatus {
    return {
      state: this.state,
      mode: this.mode,
      installed: this.isInstalled(),
      publicUrl: this.publicUrl,
      mcpUrl: this.publicUrl ? `${this.publicUrl}/mcp` : null,
      startedAt: this.startedAt,
      lastError: this.lastError,
      recentLogs: this.recentLogs.slice(0, 15),
    };
  }

  private pushLog(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    this.recentLogs.unshift(trimmed.slice(0, 260));
    if (this.recentLogs.length > 30) this.recentLogs.length = 30;
  }

  private broadcast(): void {
    activityStore.emitEvent("tunnel_status", this.getStatus());
  }

  async start(options?: { token?: string; namedUrl?: string }): Promise<TunnelStatus> {
    if (this.proc && (this.state === "running" || this.state === "starting")) {
      return this.getStatus();
    }

    // Re-check installation in case it was added at runtime
    this.installedCache = null;
    if (!this.isInstalled()) {
      this.state = "error";
      this.lastError =
        "cloudflared が見つかりません。Docker イメージを再ビルドするか、cloudflared をインストールしてください。";
      this.broadcast();
      throw new Error(this.lastError);
    }

    const token = (options?.token ?? config.cloudflareTunnelToken).trim();
    const namedUrl = (options?.namedUrl ?? config.cloudflareTunnelUrl).replace(/\/+$/, "");

    this.mode = token ? "named" : "quick";
    this.state = "starting";
    this.lastError = null;
    this.publicUrl = token && namedUrl ? namedUrl : null;
    this.recentLogs = [];
    this.broadcast();

    const args = token
      ? ["tunnel", "--no-autoupdate", "run", "--token", token]
      : ["tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${config.port}`];

    const child = spawn(config.cloudflaredBin, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
    });
    this.proc = child;

    return new Promise<TunnelStatus>((resolvePromise, rejectPromise) => {
      let settled = false;
      const timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        if (this.mode === "named" && this.proc) {
          this.state = "running";
          this.startedAt = new Date().toISOString();
          this.broadcast();
          resolvePromise(this.getStatus());
          return;
        }
        this.lastError = "Cloudflare Quick Tunnel の URL 取得がタイムアウトしました。";
        this.state = "error";
        this.stop();
        rejectPromise(new Error(this.lastError));
      }, 25_000);

      const handleOutput = (chunk: Buffer) => {
        const text = chunk.toString("utf8");
        for (const line of text.split(/\r?\n/)) {
          this.pushLog(line);
          if (this.mode === "quick") {
            const match = line.match(TRYCLOUDFLARE_RE);
            if (match && !settled) {
              this.publicUrl = match[0].replace(/\/+$/, "");
              this.state = "running";
              this.startedAt = new Date().toISOString();
              this.lastError = null;
              settled = true;
              clearTimeout(timeout);
              console.log(`[tunnel] Cloudflare Quick Tunnel ready: ${this.publicUrl}/mcp`);
              this.broadcast();
              resolvePromise(this.getStatus());
            }
          } else if (this.mode === "named" && /Registered tunnel connection/i.test(line) && !settled) {
            this.state = "running";
            this.startedAt = new Date().toISOString();
            this.lastError = null;
            settled = true;
            clearTimeout(timeout);
            console.log(`[tunnel] Cloudflare Named Tunnel connected${this.publicUrl ? `: ${this.publicUrl}/mcp` : ""}`);
            this.broadcast();
            resolvePromise(this.getStatus());
          }
        }
      };

      child.stdout?.on("data", handleOutput);
      child.stderr?.on("data", handleOutput);

      child.on("error", (err) => {
        this.lastError = err.message;
        this.state = "error";
        this.proc = null;
        this.broadcast();
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          rejectPromise(err);
        }
      });

      child.on("exit", (code, signal) => {
        const wasStopping = this.state === "stopped";
        this.proc = null;
        if (!wasStopping) {
          this.state = code === 0 ? "stopped" : "error";
          if (code !== 0) {
            this.lastError = `cloudflared が終了しました (code=${code}, signal=${signal ?? "none"})`;
          }
        }
        if (this.mode === "quick") {
          this.publicUrl = null;
        }
        this.startedAt = null;
        this.broadcast();
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          rejectPromise(new Error(this.lastError || "cloudflared exited unexpectedly"));
        }
      });
    });
  }

  stop(): TunnelStatus {
    this.state = "stopped";
    this.startedAt = null;
    if (this.mode === "quick") {
      this.publicUrl = null;
    }
    const p = this.proc;
    this.proc = null;
    if (p && !p.killed) {
      try {
        p.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
    this.broadcast();
    return this.getStatus();
  }
}

export const cloudflareTunnel = new CloudflareTunnelManager();
