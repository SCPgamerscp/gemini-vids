import { createServer, type IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import { resolve } from "node:path";
import cors from "cors";
import express, { type NextFunction, type Request, type Response } from "express";
import httpProxy from "http-proxy";
import { config, PROJECT_ROOT, resolveBaseUrl } from "./config.js";
import {
  clearDashboardSessionCookie,
  createOAuthRouter,
  GEMINI_REDIRECT_PATTERNS,
  isDashboardAuthenticated,
  oauthStore,
  setDashboardSessionCookie,
  verifyDashboardAuth,
  verifyPasscode,
} from "./auth/oauth.js";
import { createMcpRouter } from "./mcp/httpMcpServer.js";
import { vidsBridge } from "./mcp/vidsBridge.js";
import { activityStore } from "./events/activityStore.js";
import { planManager, type ProposePlanInput } from "./orchestrator/planManager.js";
import { VIDEO_TEMPLATES } from "./templates/presets.js";
import {
  captureVidsTabScreenshot,
  getChromeStatus,
  launchChromeForVids,
  navigateChromeUrl,
  pasteTextToChrome,
  readFromRemoteChrome,
  sendChromeShortcut,
  type ChromeShortcutAction,
} from "./browser/chromeControl.js";
import { cloudflareTunnel } from "./tunnel/cloudflareTunnel.js";
import { runOAuthDiagnostics, tryMakeCodespacePortPublic } from "./diagnostics/oauthDiagnostics.js";

function isObservedOAuthOrMcpPath(pathname: string): boolean {
  return (
    pathname === "/mcp" ||
    pathname.startsWith("/mcp/") ||
    pathname.startsWith("/.well-known/") ||
    pathname.startsWith("/oauth/")
  );
}

function describeObservedRequest(req: Request, res: Response): string {
  const path = req.path;
  const status = res.statusCode;
  if (path.startsWith("/.well-known/")) return `OAuth Discovery (${status})`;
  if (path === "/oauth/register") return status === 201 ? "DCR クライアント登録成功" : `DCR 応答 (${status})`;
  if (path === "/oauth/authorize") return req.method === "GET" ? "認可同意画面表示" : `認可処理 (${status})`;
  if (path === "/oauth/token") return status === 200 ? "トークン発行/更新成功" : `トークンエラー (${status})`;
  if (path === "/oauth/revoke") return "トークン失効 (Revoke)";
  if (path === "/mcp") {
    if (status === 401) {
      const www = res.getHeader("www-authenticate");
      return www ? "401 + WWW-Authenticate チャレンジ返却" : "401 未認証";
    }
    if (req.method === "HEAD") return `MCP HEAD プローブ (${status})`;
    if (req.method === "GET" && status === 405) return "405 Stateless 通知 (仕様準拠)";
    return `MCP リクエスト (${status})`;
  }
  return `${req.method} ${path} (${status})`;
}

function observeOAuthAndMcpRequests(req: Request, res: Response, next: NextFunction): void {
  if (!isObservedOAuthOrMcpPath(req.path)) {
    next();
    return;
  }

  const started = Date.now();
  res.on("finish", () => {
    const authHeader = req.headers.authorization || "";
    let authKind: "none" | "bearer" | "basic" | "cookie" = "none";
    if (authHeader.startsWith("Bearer ")) authKind = "bearer";
    else if (authHeader.startsWith("Basic ")) authKind = "basic";
    else if (req.headers.cookie) authKind = "cookie";

    const host = (req.get("x-forwarded-host") || req.get("host") || "").split(",")[0]?.trim() || "";
    const userAgent = (req.get("user-agent") || "").slice(0, 140);

    activityStore.recordHttpRequest({
      method: req.method,
      path: req.path,
      status: res.statusCode,
      durationMs: Math.max(0, Date.now() - started),
      host,
      userAgent,
      authKind,
      note: describeObservedRequest(req, res),
    });
  });

  next();
}

export function createApp() {
  const app = express();
  app.set("trust proxy", true);

  app.use(
    cors({
      origin: true,
      credentials: true,
      exposedHeaders: ["Mcp-Session-Id", "WWW-Authenticate"],
    }),
  );

  // Record incoming /.well-known/*, /oauth/*, and /mcp traffic for live Gemini debugging
  app.use(observeOAuthAndMcpRequests);

  // Health check for Render / Railway / Fly.io / Cloud Run / Codespaces self-diagnostics
  app.get("/health", (_req, res) => {
    res.json({
      ok: true,
      service: "gemini-vids",
      authMode: config.authMode,
      bridge: vidsBridge.getStatus(),
      tunnel: {
        state: cloudflareTunnel.getStatus().state,
        mcpUrl: cloudflareTunnel.getStatus().mcpUrl,
      },
      uptimeSec: Math.round(process.uptime()),
    });
  });

  // OAuth 2.1 + PKCE + DCR + Revoke endpoints
  app.use(createOAuthRouter());

  // Streamable HTTP MCP endpoint (/mcp)
  app.use(createMcpRouter());

  // Dashboard auth endpoints
  app.get("/api/auth/status", (req, res) => {
    res.json({
      authenticated: isDashboardAuthenticated(req),
      authMode: config.authMode,
      passcodeRequired: config.authMode !== "none",
    });
  });

  app.post("/api/auth/login", express.json(), (req, res) => {
    const passcode = String((req.body as { passcode?: string } | undefined)?.passcode ?? "");
    if (config.authMode === "none" || verifyPasscode(passcode)) {
      setDashboardSessionCookie(res, req);
      res.json({ ok: true, authenticated: true });
      return;
    }
    res.status(401).json({ ok: false, error: "パスコードが正しくありません。" });
  });

  app.post("/api/auth/logout", (_req, res) => {
    clearDashboardSessionCookie(res);
    res.json({ ok: true });
  });

  // Protected Web Dashboard APIs
  app.get("/api/status", verifyDashboardAuth, async (req, res) => {
    const baseUrl = resolveBaseUrl(req);
    const chrome = await getChromeStatus();
    const tunnel = cloudflareTunnel.getStatus();
    res.json({
      baseUrl,
      mcpUrl: `${baseUrl}/mcp`,
      authMode: config.authMode,
      codespaces: {
        active: config.isCodespaces,
        name: config.codespaceName,
        publicUrl: config.codespacePublicUrl || null,
        mcpUrl: config.codespacePublicUrl ? `${config.codespacePublicUrl}/mcp` : null,
      },
      tunnel,
      bridge: vidsBridge.getStatus(),
      chrome,
      oauth: oauthStore.getStats(),
      counts: {
        plans: planManager.listPlans(50).length,
        pendingPlans: planManager.listPlans(50).filter((p) => p.status === "pending_approval").length,
        logs: activityStore.getLogs(100).length,
        httpLogs: activityStore.getHttpLogs(60).length,
        screenshots: activityStore.listScreenshots(30).length,
        outputs: activityStore.listOutputs(40).length,
      },
    });
  });

  // Real-time SSE stream for live progress, tool logs, OAuth/MCP request logs, tunnel status, and screenshots
  app.get("/api/events", verifyDashboardAuth, (req, res) => {
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders?.();

    const send = (payload: unknown) => {
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };

    send({ type: "connected", timestamp: new Date().toISOString() });

    const onEvent = (evt: unknown) => send(evt);
    activityStore.on("event", onEvent);

    const keepAlive = setInterval(() => {
      res.write(": ping\n\n");
    }, 20_000);

    req.on("close", () => {
      clearInterval(keepAlive);
      activityStore.off("event", onEvent);
    });
  });

  // OAuth / MCP incoming HTTP request logs
  app.get("/api/http-logs", verifyDashboardAuth, (req, res) => {
    const limit = Math.min(120, Math.max(1, Number(req.query.limit || 60)));
    res.json({ logs: activityStore.getHttpLogs(limit) });
  });

  app.delete("/api/http-logs", verifyDashboardAuth, (_req, res) => {
    activityStore.clearHttpLogs();
    res.json({ ok: true });
  });

  // OAuth & public reachability self-diagnostics
  app.post("/api/diagnostics/oauth", verifyDashboardAuth, express.json(), async (req, res) => {
    const requested = typeof req.body?.targetBaseUrl === "string" ? req.body.targetBaseUrl.trim() : "";
    const target = requested || resolveBaseUrl(req);
    try {
      const report = await runOAuthDiagnostics(target);
      res.json({ ok: true, report });
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Best-effort Codespaces port public toggle via gh CLI
  app.post("/api/codespaces/make-public", verifyDashboardAuth, (_req, res) => {
    const result = tryMakeCodespacePortPublic();
    res.status(result.ok ? 200 : 400).json(result);
  });

  // Cloudflare HTTPS Tunnel controls
  app.get("/api/tunnel/status", verifyDashboardAuth, (_req, res) => {
    res.json({ tunnel: cloudflareTunnel.getStatus() });
  });

  app.post("/api/tunnel/start", verifyDashboardAuth, express.json(), async (req, res) => {
    try {
      const token = typeof req.body?.token === "string" ? req.body.token : undefined;
      const namedUrl = typeof req.body?.namedUrl === "string" ? req.body.namedUrl : undefined;
      const tunnel = await cloudflareTunnel.start({ token, namedUrl });
      res.json({ ok: true, tunnel });
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err), tunnel: cloudflareTunnel.getStatus() });
    }
  });

  app.post("/api/tunnel/stop", verifyDashboardAuth, (_req, res) => {
    const tunnel = cloudflareTunnel.stop();
    res.json({ ok: true, tunnel });
  });

  // Manual OAuth Client management & revocation (fallback + grant cleanup)
  app.get("/api/oauth/clients", verifyDashboardAuth, (_req, res) => {
    res.json({
      clients: oauthStore.listClients(),
      geminiRedirectPatterns: GEMINI_REDIRECT_PATTERNS,
    });
  });

  app.post("/api/oauth/clients", verifyDashboardAuth, express.json(), (req, res) => {
    const name = typeof req.body?.name === "string" ? req.body.name : undefined;
    const rawMethod = typeof req.body?.authMethod === "string" ? req.body.authMethod : "client_secret_post";
    const authMethod: "client_secret_post" | "client_secret_basic" | "none" =
      rawMethod === "none" || rawMethod === "client_secret_basic" ? rawMethod : "client_secret_post";

    const created = oauthStore.createManualGeminiClient(name, authMethod);
    activityStore.emitEvent("oauth_clients_updated", oauthStore.getStats());
    res.status(201).json({
      ok: true,
      client: {
        client_id: created.client_id,
        client_secret: created.client_secret ?? null,
        client_name: created.client_name,
        redirect_uris: created.redirect_uris,
        token_endpoint_auth_method: created.token_endpoint_auth_method,
        source: created.source,
        created_at: created.created_at,
      },
    });
  });

  app.post("/api/oauth/clients/:id/revoke", verifyDashboardAuth, (req, res) => {
    const id = String(req.params.id || "");
    if (!oauthStore.getClient(id)) {
      res.status(404).json({ ok: false, error: "クライアントが見つかりません。" });
      return;
    }
    const revoked = oauthStore.revokeClientGrants(id);
    activityStore.emitEvent("oauth_clients_updated", oauthStore.getStats());
    res.json({ ok: true, ...revoked });
  });

  app.delete("/api/oauth/clients/:id", verifyDashboardAuth, (req, res) => {
    const id = String(req.params.id || "");
    const deleted = oauthStore.deleteClient(id);
    if (!deleted) {
      res.status(404).json({ ok: false, error: "クライアントが見つかりません。" });
      return;
    }
    activityStore.emitEvent("oauth_clients_updated", oauthStore.getStats());
    res.json({ ok: true });
  });

  app.get("/api/logs", verifyDashboardAuth, (req, res) => {
    const limit = Math.min(200, Math.max(1, Number(req.query.limit || 80)));
    res.json({ logs: activityStore.getLogs(limit) });
  });

  app.get("/api/screenshots", verifyDashboardAuth, (_req, res) => {
    res.json({ screenshots: activityStore.listScreenshots(30) });
  });

  app.post("/api/screenshots/capture", verifyDashboardAuth, async (_req, res) => {
    try {
      const shot = await captureVidsTabScreenshot();
      res.json({ ok: true, screenshot: shot });
    } catch (err) {
      res.status(400).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get("/api/outputs", verifyDashboardAuth, (_req, res) => {
    res.json({ outputs: activityStore.listOutputs(40) });
  });

  app.get("/api/media/:id", verifyDashboardAuth, (req, res) => {
    const id = String(req.params.id || "");
    const absPath = activityStore.resolveAssetPath(id);
    if (!absPath) {
      res.status(404).json({ error: "Media file not found" });
      return;
    }
    res.sendFile(absPath);
  });

  app.get("/api/templates", verifyDashboardAuth, (_req, res) => {
    res.json({ templates: VIDEO_TEMPLATES });
  });

  app.get("/api/plans", verifyDashboardAuth, (_req, res) => {
    res.json({ plans: planManager.listPlans(30) });
  });

  app.post("/api/plans", verifyDashboardAuth, express.json(), (req, res) => {
    try {
      const input = req.body as ProposePlanInput;
      if (!input?.title || !Array.isArray(input.steps) || input.steps.length === 0) {
        res.status(400).json({ error: "title と1つ以上の steps が必要です。" });
        return;
      }
      const plan = planManager.proposePlan(input);
      res.status(201).json({ ok: true, plan });
    } catch (err) {
      res.status(400).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post("/api/plans/:id/approve", verifyDashboardAuth, async (req, res) => {
    try {
      const plan = await planManager.approveAndExecute(String(req.params.id), "dashboard", 1500);
      res.json({ ok: true, plan });
    } catch (err) {
      res.status(400).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post("/api/plans/:id/cancel", verifyDashboardAuth, (req, res) => {
    try {
      const plan = planManager.cancelPlan(String(req.params.id));
      res.json({ ok: true, plan });
    } catch (err) {
      res.status(400).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Remote Chrome & vids-mcp control endpoints
  app.post("/api/chrome/launch", verifyDashboardAuth, async (_req, res) => {
    try {
      const chrome = await launchChromeForVids();
      res.json({ ok: true, chrome });
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Direct text paste into focused input inside remote Chrome (CDP Input.insertText + X11 clipboard sync)
  // NOTE: Intentionally never logs `text` because users may paste passwords or 2FA codes.
  app.post("/api/chrome/paste", verifyDashboardAuth, express.json(), async (req, res) => {
    const text = typeof req.body?.text === "string" ? req.body.text : "";
    const pressEnter = Boolean(req.body?.pressEnter);
    const clipboardOnly = Boolean(req.body?.clipboardOnly);
    if (!text) {
      res.status(400).json({ ok: false, error: "入力するテキストが空です。" });
      return;
    }
    if (text.length > 20_000) {
      res.status(400).json({ ok: false, error: "テキストが長すぎます（上限 20,000 文字）。" });
      return;
    }
    try {
      const result = await pasteTextToChrome(text, { pressEnter, clipboardOnly });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post("/api/chrome/key", verifyDashboardAuth, express.json(), async (req, res) => {
    const raw = String(req.body?.action || "");
    const allowed: ChromeShortcutAction[] = ["enter", "select_all_clear", "ctrl_v", "ctrl_c"];
    if (!allowed.includes(raw as ChromeShortcutAction)) {
      res.status(400).json({ ok: false, error: `未対応のキー操作です: ${raw}` });
      return;
    }
    try {
      const result = await sendChromeShortcut(raw as ChromeShortcutAction);
      res.json(result);
    } catch (err) {
      res.status(400).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get("/api/chrome/clipboard", verifyDashboardAuth, async (_req, res) => {
    try {
      const result = await readFromRemoteChrome();
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post("/api/chrome/navigate", verifyDashboardAuth, express.json(), async (req, res) => {
    const url = typeof req.body?.url === "string" ? req.body.url : "";
    try {
      const result = await navigateChromeUrl(url);
      res.json(result);
    } catch (err) {
      res.status(400).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post("/api/vids/status", verifyDashboardAuth, async (_req, res) => {
    try {
      const result = await vidsBridge.callTool("vids_status", {}, { source: "dashboard" });
      res.json({ ok: !result.isError, result: result.parsed });
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post("/api/vids/plan", verifyDashboardAuth, async (_req, res) => {
    try {
      const result = await vidsBridge.callTool("vids_plan", {}, { source: "dashboard" });
      res.json({ ok: !result.isError, result: result.parsed });
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post("/api/bridge/restart", verifyDashboardAuth, async (_req, res) => {
    try {
      await vidsBridge.restart();
      res.json({ ok: true, bridge: vidsBridge.getStatus() });
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Reverse-proxy /vnc/* to internal noVNC (port 6080 in Docker) so users can sign into Google Vids from any browser/phone!
  const vncProxy = httpProxy.createProxyServer({
    target: config.novncTarget,
    ws: true,
    changeOrigin: true,
  });

  vncProxy.on("error", (err, _req, res) => {
    if (res && "writeHead" in res && !res.headersSent) {
      res.writeHead(502, { "Content-Type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          error: "noVNC が起動していません。Docker環境で起動するとブラウザから直接Chrome画面を操作できます。",
          detail: err.message,
        }),
      );
    }
  });

  app.use("/vnc", (req: Request, res: Response) => {
    if (!isDashboardAuthenticated(req)) {
      res.status(401).send("Webダッシュボードにログインしてからリモートブラウザを開いてください。");
      return;
    }
    vncProxy.web(req, res);
  });

  // Serve Web Dashboard static files (no-cache so updates reflect immediately after pull/restart)
  const publicDir = resolve(PROJECT_ROOT, "public");
  app.use(
    express.static(publicDir, {
      setHeaders: (res) => {
        res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
      },
    }),
  );

  // SPA fallback
  app.get("/", (_req, res) => {
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    res.sendFile(resolve(publicDir, "index.html"));
  });

  const httpServer = createServer(app);

  // WebSocket upgrade handler for noVNC (/vnc/websockify)
  httpServer.on("upgrade", (req: IncomingMessage, socket: Socket, head: Buffer) => {
    if (req.url?.startsWith("/vnc")) {
      if (!isDashboardAuthenticated(req as unknown as Request)) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }
      req.url = req.url.replace(/^\/vnc/, "") || "/";
      vncProxy.ws(req, socket, head);
    } else {
      socket.destroy();
    }
  });

  return { app, httpServer };
}

export async function startServer() {
  const { httpServer } = createApp();

  // Warm up vids-mcp bridge asynchronously (non-blocking so HTTP health check passes immediately!)
  vidsBridge.ensureReady().catch((err) => {
    console.warn("[startup] Initial vids-mcp warm-up deferred:", err instanceof Error ? err.message : err);
  });

  await new Promise<void>((resolveListen) => {
    httpServer.listen(config.port, config.host, () => {
      console.log(`
╔══════════════════════════════════════════════════════════╗
║   Gemini × Google Vids HTTPS MCP Server & Dashboard     ║
╠══════════════════════════════════════════════════════════╣
║  Dashboard : http://${config.host}:${config.port}/
║  MCP URL   : http://${config.host}:${config.port}/mcp
║  Auth Mode : ${config.authMode}
╚══════════════════════════════════════════════════════════╝
`);
      resolveListen();
    });
  });

  if (config.enableCloudflareTunnel || config.cloudflareTunnelToken) {
    cloudflareTunnel.start().catch((err) => {
      console.warn("[startup] Cloudflare Tunnel auto-start failed:", err instanceof Error ? err.message : err);
    });
  }

  const shutdown = async () => {
    console.log("\n[server] Shutting down...");
    cloudflareTunnel.stop();
    await vidsBridge.shutdown();
    httpServer.close(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  return httpServer;
}

// Run when invoked directly
const argvPath = process.argv[1] ? resolve(process.argv[1]) : "";
const isMain = argvPath.endsWith("server.js") || argvPath.endsWith("server.ts");
if (isMain && process.env.GEMINI_VIDS_NO_AUTOSTART !== "1") {
  startServer().catch((err) => {
    console.error("[server] Fatal startup error:", err);
    process.exit(1);
  });
}
