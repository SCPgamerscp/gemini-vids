import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tempDataDir = mkdtempSync(join(tmpdir(), "gemini-vids-test-"));
process.env.GEMINI_VIDS_NO_AUTOSTART = "1";
process.env.DATA_DIR = tempDataDir;
process.env.AUTH_MODE = "oauth";
process.env.ADMIN_PASSCODE = "test-secret-999";

const { createApp } = await import("../dist/server.js");
const { vidsBridge } = await import("../dist/mcp/vidsBridge.js");

let httpServer;
let baseUrl;

test.before(async () => {
  const created = createApp();
  httpServer = created.httpServer;
  await new Promise((resolve) => {
    httpServer.listen(0, "127.0.0.1", () => {
      const addr = httpServer.address();
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

test.after(async () => {
  await vidsBridge.shutdown();
  await new Promise((resolve) => httpServer.close(() => resolve()));
  rmSync(tempDataDir, { recursive: true, force: true });
});

test("Health and OAuth 2.1 discovery metadata work properly", async () => {
  const healthRes = await fetch(`${baseUrl}/health`);
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.ok, true);
  assert.equal(health.authMode, "oauth");

  const prRes = await fetch(`${baseUrl}/.well-known/oauth-protected-resource`);
  assert.equal(prRes.status, 200);
  const pr = await prRes.json();
  assert.equal(pr.resource, `${baseUrl}/mcp`);
  assert.deepEqual(pr.authorization_servers, [baseUrl]);

  const asRes = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`);
  assert.equal(asRes.status, 200);
  const asMeta = await asRes.json();
  assert.equal(asMeta.registration_endpoint, `${baseUrl}/oauth/register`);
  assert.equal(asMeta.authorization_endpoint, `${baseUrl}/oauth/authorize`);
  assert.equal(asMeta.token_endpoint, `${baseUrl}/oauth/token`);
  assert.ok(asMeta.code_challenge_methods_supported.includes("S256"));
});

test("Unauthenticated /mcp returns 401 with WWW-Authenticate resource_metadata", async () => {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
  });
  assert.equal(res.status, 401);
  const wwwAuth = res.headers.get("www-authenticate") || "";
  assert.match(wwwAuth, /resource_metadata="/);
});

test("Full OAuth 2.1 DCR + PKCE flow and Streamable HTTP MCP bridging GTAI-1/vids-mcp", async () => {
  // 1. Dynamic Client Registration
  const regRes = await fetch(`${baseUrl}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Gemini App Test",
      redirect_uris: ["https://gemini.google.com/oauth/callback"],
      token_endpoint_auth_method: "none",
    }),
  });
  assert.equal(regRes.status, 201);
  const client = await regRes.json();
  assert.ok(client.client_id);

  // 2. PKCE S256 challenge
  const codeVerifier = randomBytes(32).toString("base64url");
  const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");

  // 3. Consent screen GET
  const authUrl = new URL(`${baseUrl}/oauth/authorize`);
  authUrl.searchParams.set("client_id", client.client_id);
  authUrl.searchParams.set("redirect_uri", "https://gemini.google.com/oauth/callback");
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("code_challenge", codeChallenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("state", "xyz123");
  const consentPage = await fetch(authUrl);
  assert.equal(consentPage.status, 200);
  const consentHtml = await consentPage.text();
  assert.match(consentHtml, /ADMIN_PASSCODE/);

  // 4. Approve consent with passcode
  const approveRes = await fetch(`${baseUrl}/oauth/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: client.client_id,
      redirect_uri: "https://gemini.google.com/oauth/callback",
      state: "xyz123",
      scope: "mcp:tools",
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      decision: "approve",
      passcode: "test-secret-999",
    }),
  });
  assert.equal(approveRes.status, 302);
  const loc = new URL(approveRes.headers.get("location"));
  assert.equal(loc.searchParams.get("state"), "xyz123");
  const authCode = loc.searchParams.get("code");
  assert.ok(authCode);

  // 5. Exchange code + PKCE verifier for Bearer access token
  const tokenRes = await fetch(`${baseUrl}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: authCode,
      redirect_uri: "https://gemini.google.com/oauth/callback",
      client_id: client.client_id,
      code_verifier: codeVerifier,
    }),
  });
  assert.equal(tokenRes.status, 200);
  const tokens = await tokenRes.json();
  assert.ok(tokens.access_token);
  assert.equal(tokens.token_type, "Bearer");

  const mcpCall = async (body) => {
    const r = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tokens.access_token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(body),
    });
    assert.equal(r.status, 200);
    return r.json();
  };

  // 6. MCP initialize
  const initResp = await mcpCall({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "gemini-test", version: "1.0.0" },
    },
  });
  assert.equal(initResp.result.serverInfo.name, "gemini-vids-mcp");

  // 7. MCP tools/list includes BOTH bridged vids-mcp tools and custom orchestration tools
  const listResp = await mcpCall({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/list",
    params: {},
  });
  const toolNames = listResp.result.tools.map((t) => t.name);
  assert.ok(toolNames.includes("vids_status"), "Should bridge vids_status from GTAI-1/vids-mcp");
  assert.ok(toolNames.includes("vids_generate_clip"), "Should bridge vids_generate_clip from GTAI-1/vids-mcp");
  assert.ok(toolNames.includes("vids_corner_presenter"), "Should bridge vids_corner_presenter");
  assert.ok(toolNames.includes("vids_export"), "Should bridge vids_export");
  assert.ok(toolNames.includes("vids_list_templates"), "Should expose vids_list_templates");
  assert.ok(toolNames.includes("vids_propose_edit_plan"), "Should expose vids_propose_edit_plan");
  assert.ok(toolNames.includes("vids_approve_and_execute_plan"), "Should expose vids_approve_and_execute_plan");
  assert.ok(toolNames.length >= 25, `Expected 25+ combined tools, got ${toolNames.length}`);

  // 8. Call vids_list_templates
  const tplResp = await mcpCall({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "vids_list_templates", arguments: {} },
  });
  const tplData = JSON.parse(tplResp.result.content[0].text);
  assert.equal(tplData.templates.length, 5);

  // 9. Propose an edit plan (pending_approval) without spending quota
  const proposeResp = await mcpCall({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: {
      name: "vids_propose_edit_plan",
      arguments: {
        title: "テスト解説動画",
        template_id: "explainer_corner",
        summary: "AIエージェントの仕組みを30秒で解説する動画プラン",
        aspect: "landscape",
        estimated_quota: { aiClipSeconds: 10, avatarCount: 1, usesMusic: false },
        scenes: [{ order: 1, title: "導入", durationSec: 10, narration: "こんにちは！" }],
        steps: [
          { id: "step_1", label: "新規動画作成", tool: "vids_new_video", args: { title: "テスト解説動画" } },
          { id: "step_2", label: "MP4書き出し", tool: "vids_export", args: { video: "{{step_1.video}}", format: "mp4" } },
        ],
      },
    },
  });
  const proposed = JSON.parse(proposeResp.result.content[0].text);
  assert.equal(proposed.status, "pending_approval");
  assert.ok(proposed.plan_id);

  // 10. Verify plan appears in status and can be cancelled
  const statusResp = await mcpCall({
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: { name: "vids_get_edit_plan_status", arguments: { plan_id: proposed.plan_id } },
  });
  const stData = JSON.parse(statusResp.result.content[0].text);
  assert.equal(stData.plan.status, "pending_approval");

  const cancelResp = await mcpCall({
    jsonrpc: "2.0",
    id: 6,
    method: "tools/call",
    params: { name: "vids_cancel_edit_plan", arguments: { plan_id: proposed.plan_id } },
  });
  const cancelled = JSON.parse(cancelResp.result.content[0].text);
  assert.equal(cancelled.status, "cancelled");
});

test("Web Dashboard passcode auth, status API, and HTML serving", async () => {
  // Unauthenticated API returns 401
  const unauthRes = await fetch(`${baseUrl}/api/status`);
  assert.equal(unauthRes.status, 401);

  // Login with passcode
  const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ passcode: "test-secret-999" }),
  });
  assert.equal(loginRes.status, 200);
  const cookie = loginRes.headers.get("set-cookie")?.split(";")[0];
  assert.ok(cookie);

  // Authenticated status API succeeds
  const statusRes = await fetch(`${baseUrl}/api/status`, {
    headers: { Cookie: cookie },
  });
  assert.equal(statusRes.status, 200);
  const st = await statusRes.json();
  assert.equal(st.mcpUrl, `${baseUrl}/mcp`);
  assert.equal(st.bridge.connected, true);

  // Dashboard HTML loads
  const htmlRes = await fetch(`${baseUrl}/`);
  assert.equal(htmlRes.status, 200);
  const html = await htmlRes.text();
  assert.match(html, /Gemini × Google Vids/);
});
