import { createServer, type IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import { resolve } from "node:path";
import cors from "cors";
import express, { type Request, type Response } from "express";
import httpProxy from "http-proxy";
import { config, PROJECT_ROOT, resolveBaseUrl } from "./config.js";
import {
  clearDashboardSessionCookie,
  createOAuthRouter,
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
import { captureVidsTabScreenshot, getChromeStatus, launchChromeForVids } from "./browser/chromeControl.js";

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

  // Health check for Render / Railway / Fly.io / Cloud Run
  app.get("/health", (_req, res) => {
    res.json({
      ok: true,
      service: "gemini-vids",
      authMode: config.authMode,
      bridge: vidsBridge.getStatus(),
      uptimeSec: Math.round(process.uptime()),
    });
  });

  // OAuth 2.1 + PKCE + DCR endpoints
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
    res.json({
      baseUrl,
      mcpUrl: `${baseUrl}/mcp`,
      authMode: config.authMode,
      bridge: vidsBridge.getStatus(),
      chrome,
      oauth: oauthStore.getStats(),
      counts: {
        plans: planManager.listPlans(50).length,
        pendingPlans: planManager.listPlans(50).filter((p) => p.status === "pending_approval").length,
        logs: activityStore.getLogs(100).length,
        screenshots: activityStore.listScreenshots(30).length,
        outputs: activityStore.listOutputs(40).length,
      },
    });
  });

  // Real-time SSE stream for live progress, tool logs, and screenshots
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

  // Serve Web Dashboard static files
  const publicDir = resolve(PROJECT_ROOT, "public");
  app.use(express.static(publicDir));

  // SPA fallback
  app.get("/", (_req, res) => {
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

  const shutdown = async () => {
    console.log("\n[server] Shutting down...");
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
