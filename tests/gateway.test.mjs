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

test("Health, all OAuth 2.1 discovery endpoints, and proxy HTTPS enforcement work", async () => {
  const healthRes = await fetch(`${baseUrl}/health`);
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.ok, true);
  assert.equal(health.authMode, "oauth");

  for (const path of [
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/mcp",
  ]) {
    const prRes = await fetch(`${baseUrl}${path}`);
    assert.equal(prRes.status, 200, `${path} should return 200`);
    const pr = await prRes.json();
    assert.equal(pr.resource, `${baseUrl}/mcp`);
    assert.deepEqual(pr.authorization_servers, [baseUrl]);
  }

  for (const path of [
    "/.well-known/oauth-authorization-server",
    "/.well-known/oauth-authorization-server/mcp",
    "/mcp/.well-known/oauth-authorization-server",
    "/.well-known/openid-configuration",
    "/mcp/.well-known/openid-configuration",
  ]) {
    const asRes = await fetch(`${baseUrl}${path}`);
    assert.equal(asRes.status, 200, `${path} should return 200`);
    const asMeta = await asRes.json();
    assert.equal(asMeta.registration_endpoint, `${baseUrl}/oauth/register`);
    assert.equal(asMeta.authorization_endpoint, `${baseUrl}/oauth/authorize`);
    assert.equal(asMeta.token_endpoint, `${baseUrl}/oauth/token`);
    assert.equal(asMeta.revocation_endpoint, `${baseUrl}/oauth/revoke`);
    assert.ok(asMeta.response_types_supported.includes("code"));
    assert.ok(asMeta.code_challenge_methods_supported.includes("S256"));
  }

  // Simulate Codespaces / Cloudflare proxy header without x-forwarded-proto -> MUST force https://
  const csRes = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`, {
    headers: { "X-Forwarded-Host": "demo-8080.app.github.dev" },
  });
  const csMeta = await csRes.json();
  assert.equal(csMeta.issuer, "https://demo-8080.app.github.dev");
  assert.equal(csMeta.token_endpoint, "https://demo-8080.app.github.dev/oauth/token");
});

test("Unauthenticated HEAD /mcp and POST /mcp return 401 with WWW-Authenticate resource_metadata", async () => {
  const headRes = await fetch(`${baseUrl}/mcp`, { method: "HEAD" });
  assert.equal(headRes.status, 401);
  const headWww = headRes.headers.get("www-authenticate") || "";
  assert.match(headWww, /Bearer resource_metadata="[^"]+\/\.well-known\/oauth-protected-resource\/mcp"/);

  const postRes = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
  });
  assert.equal(postRes.status, 401);
  const postWww = postRes.headers.get("www-authenticate") || "";
  assert.match(postWww, /resource_metadata="/);
});

test("DCR rejects disallowed redirect URIs and defaults to confidential client_secret issuance", async () => {
  const evilRes = await fetch(`${baseUrl}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Untrusted App",
      redirect_uris: ["https://evil.example.com/steal"],
    }),
  });
  assert.equal(evilRes.status, 400);
  const evilJson = await evilRes.json();
  assert.equal(evilJson.error, "invalid_redirect_uri");

  // Omitting token_endpoint_auth_method must issue client_secret per RFC 7591 / Gemini guide
  const okRes = await fetch(`${baseUrl}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Google Gemini",
      redirect_uris: ["https://oauth-redirect.googleusercontent.com/r/project-123"],
    }),
  });
  assert.equal(okRes.status, 201);
  const client = await okRes.json();
  assert.ok(client.client_id);
  assert.ok(client.client_secret, "DCR should issue client_secret when auth method is omitted");
  assert.equal(client.client_secret_expires_at, 0);
  assert.equal(client.token_endpoint_auth_method, "client_secret_post");
});

test("Full OAuth 2.1 DCR + PKCE + Persistent Refresh + Revoke + MCP Annotations & Tools", async () => {
  const redirectUri = "https://oauth-redirect.googleusercontent.com/r/gemini-test";

  // 1. Dynamic Client Registration (default confidential client with secret)
  const regRes = await fetch(`${baseUrl}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Gemini App Test",
      redirect_uris: [redirectUri],
    }),
  });
  assert.equal(regRes.status, 201);
  const client = await regRes.json();
  assert.ok(client.client_id);
  assert.ok(client.client_secret);

  // 2. PKCE S256 challenge
  const codeVerifier = randomBytes(32).toString("base64url");
  const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");

  // 3. Consent screen GET shows redirect host & passcode form
  const authUrl = new URL(`${baseUrl}/oauth/authorize`);
  authUrl.searchParams.set("client_id", client.client_id);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("code_challenge", codeChallenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("state", "xyz123");
  const consentPage = await fetch(authUrl);
  assert.equal(consentPage.status, 200);
  const consentHtml = await consentPage.text();
  assert.match(consentHtml, /ADMIN_PASSCODE/);
  assert.match(consentHtml, /oauth-redirect\.googleusercontent\.com/);

  // 4. Approve consent with passcode
  const approveRes = await fetch(`${baseUrl}/oauth/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: client.client_id,
      redirect_uri: redirectUri,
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

  // 5. Exchange code + PKCE verifier + client_secret for Bearer tokens
  const tokenRes = await fetch(`${baseUrl}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: authCode,
      redirect_uri: redirectUri,
      client_id: client.client_id,
      client_secret: client.client_secret,
      code_verifier: codeVerifier,
    }),
  });
  assert.equal(tokenRes.status, 200);
  const tokens = await tokenRes.json();
  assert.ok(tokens.access_token);
  assert.ok(tokens.refresh_token);
  assert.equal(tokens.token_type, "Bearer");

  // 5b. Authenticated HEAD /mcp returns 200
  const authHead = await fetch(`${baseUrl}/mcp`, {
    method: "HEAD",
    headers: { Authorization: `Bearer ${tokens.access_token}` },
  });
  assert.equal(authHead.status, 200);

  // 5c. Persistent Linking refresh MUST return the EXACT SAME refresh_token (Google guide requirement)
  const refreshRes = await fetch(`${baseUrl}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id: client.client_id,
      client_secret: client.client_secret,
    }),
  });
  assert.equal(refreshRes.status, 200);
  const refreshed = await refreshRes.json();
  assert.equal(refreshed.refresh_token, tokens.refresh_token, "Refresh token must NOT rotate for Gemini persistent linking");
  assert.notEqual(refreshed.access_token, tokens.access_token);

  const mcpCall = async (body, token = refreshed.access_token) => {
    const r = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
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

  // 7. MCP tools/list includes bridged + custom tools AND proper annotations
  const listResp = await mcpCall({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/list",
    params: {},
  });
  const toolsByName = new Map(listResp.result.tools.map((t) => [t.name, t]));
  assert.ok(toolsByName.has("vids_status"));
  assert.ok(toolsByName.has("vids_generate_clip"));
  assert.ok(toolsByName.has("vids_propose_edit_plan"));
  assert.ok(toolsByName.has("vids_approve_and_execute_plan"));
  assert.equal(toolsByName.get("vids_status").annotations?.readOnlyHint, true);
  assert.equal(toolsByName.get("vids_list_templates").annotations?.readOnlyHint, true);
  assert.equal(toolsByName.get("vids_propose_edit_plan").annotations?.destructiveHint, false);
  assert.equal(toolsByName.get("vids_generate_clip").annotations?.destructiveHint, true);
  assert.equal(toolsByName.get("vids_generate_clip").annotations?.openWorldHint, true);
  assert.equal(toolsByName.get("vids_approve_and_execute_plan").annotations?.destructiveHint, true);

  // 8. Propose and cancel edit plan
  const proposeResp = await mcpCall({
    jsonrpc: "2.0",
    id: 3,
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

  const cancelResp = await mcpCall({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "vids_cancel_edit_plan", arguments: { plan_id: proposed.plan_id } },
  });
  assert.equal(JSON.parse(cancelResp.result.content[0].text).status, "cancelled");

  // 9. RFC 7009 Revoke invalidates tokens
  const revokeRes = await fetch(`${baseUrl}/oauth/revoke`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      token: refreshed.refresh_token,
      client_id: client.client_id,
      client_secret: client.client_secret,
    }),
  });
  assert.equal(revokeRes.status, 200);

  const afterRevoke = await fetch(`${baseUrl}/mcp`, {
    method: "HEAD",
    headers: { Authorization: `Bearer ${refreshed.access_token}` },
  });
  assert.equal(afterRevoke.status, 401, "Revoked token must no longer be accepted");
});

test("Dashboard manual Gemini client lifecycle, OAuth self-diagnostics, and live HTTP request logs", async () => {
  // Login to dashboard
  const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ passcode: "test-secret-999" }),
  });
  assert.equal(loginRes.status, 200);
  const cookie = loginRes.headers.get("set-cookie")?.split(";")[0];
  assert.ok(cookie);

  // Create manual Gemini client (pre-configured with Google's 6 redirect URI prefixes)
  const createRes = await fetch(`${baseUrl}/api/oauth/clients`, {
    method: "POST",
    headers: { Cookie: cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ name: "My Manual Gemini" }),
  });
  assert.equal(createRes.status, 201);
  const created = await createRes.json();
  assert.ok(created.client.client_id);
  assert.ok(created.client.client_secret);

  // Verify wildcard prefix matching on /oauth/authorize for manual Gemini client
  const sandboxRedirect = "https://oauth-redirect-sandbox.googleusercontent.com/a/callback-99";
  const authCheck = await fetch(
    `${baseUrl}/oauth/authorize?client_id=${encodeURIComponent(created.client.client_id)}&redirect_uri=${encodeURIComponent(sandboxRedirect)}&response_type=code&state=s1`,
  );
  assert.equal(authCheck.status, 200);

  // List clients and delete manual client
  const listRes = await fetch(`${baseUrl}/api/oauth/clients`, { headers: { Cookie: cookie } });
  const listData = await listRes.json();
  assert.ok(listData.clients.some((c) => c.client_id === created.client.client_id));

  const delRes = await fetch(`${baseUrl}/api/oauth/clients/${created.client.client_id}`, {
    method: "DELETE",
    headers: { Cookie: cookie },
  });
  assert.equal(delRes.status, 200);

  // Run OAuth self-diagnostics against local server URL
  const diagRes = await fetch(`${baseUrl}/api/diagnostics/oauth`, {
    method: "POST",
    headers: { Cookie: cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ targetBaseUrl: baseUrl }),
  });
  assert.equal(diagRes.status, 200);
  const diag = await diagRes.json();
  assert.equal(diag.ok, true);
  const byId = new Map(diag.report.checks.map((c) => [c.id, c]));
  assert.equal(byId.get("public_reachability").status, "ok");
  assert.equal(byId.get("mcp_head_challenge").status, "ok");
  assert.equal(byId.get("oauth_protected_resource").status, "ok");
  assert.equal(byId.get("oauth_auth_server").status, "ok");

  // Live incoming OAuth/MCP request logs captured traffic from tests & diagnostics
  const httpLogsRes = await fetch(`${baseUrl}/api/http-logs`, { headers: { Cookie: cookie } });
  assert.equal(httpLogsRes.status, 200);
  const httpLogs = await httpLogsRes.json();
  assert.ok(httpLogs.logs.length > 0, "Should capture OAuth and MCP HTTP requests");
  assert.ok(httpLogs.logs.some((l) => l.path === "/mcp" && l.method === "HEAD"));

  // Remote Chrome paste/key/clipboard endpoints require auth and validate input
  const unauthPaste = await fetch(`${baseUrl}/api/chrome/paste`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: "secret" }),
  });
  assert.equal(unauthPaste.status, 401);

  const emptyPaste = await fetch(`${baseUrl}/api/chrome/paste`, {
    method: "POST",
    headers: { Cookie: cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ text: "" }),
  });
  assert.equal(emptyPaste.status, 400);

  const badKey = await fetch(`${baseUrl}/api/chrome/key`, {
    method: "POST",
    headers: { Cookie: cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ action: "invalid_key" }),
  });
  assert.equal(badKey.status, 400);

  const clipOut = await fetch(`${baseUrl}/api/chrome/clipboard`, {
    headers: { Cookie: cookie },
  });
  assert.equal(clipOut.status, 200);
  const clipData = await clipOut.json();
  assert.equal(clipData.ok, true);
  assert.equal(typeof clipData.text, "string");
});
