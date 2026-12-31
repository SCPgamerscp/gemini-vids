import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { NextFunction, Request, Response, Router } from "express";
import express from "express";
import { config, resolveBaseUrl } from "../config.js";

export type OAuthClientSource = "dcr" | "manual";

export interface OAuthClient {
  client_id: string;
  client_secret?: string;
  client_name: string;
  redirect_uris: string[];
  token_endpoint_auth_method: string;
  source: OAuthClientSource;
  created_at: number;
}

export interface SanitizedOAuthClient {
  client_id: string;
  has_client_secret: boolean;
  client_name: string;
  redirect_uris: string[];
  token_endpoint_auth_method: string;
  source: OAuthClientSource;
  created_at: number;
  active_access_tokens: number;
  active_refresh_tokens: number;
}

interface AuthCodeRecord {
  code: string;
  client_id: string;
  redirect_uri: string;
  code_challenge?: string;
  code_challenge_method?: string;
  scope: string;
  resource?: string;
  expires_at: number;
}

interface AccessTokenRecord {
  token: string;
  client_id: string;
  scope: string;
  resource?: string;
  expires_at: number;
  created_at: number;
}

interface RefreshTokenRecord {
  token: string;
  client_id: string;
  scope: string;
  resource?: string;
  expires_at: number;
  created_at: number;
  last_used_at?: number;
}

interface PersistedOAuthState {
  signingSecret: string;
  clients: Record<string, OAuthClient>;
  accessTokens: Record<string, AccessTokenRecord>;
  refreshTokens: Record<string, RefreshTokenRecord>;
}

const STORE_PATH = join(config.dataDir, "oauth-store.json");
const ACCESS_TOKEN_TTL_SEC = 60 * 60 * 24 * 30; // 30 days
const REFRESH_TOKEN_TTL_SEC = 60 * 60 * 24 * 180; // 180 days (sliding on persistent refresh)
const AUTH_CODE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const DASHBOARD_COOKIE = "gv_session";

/**
 * Official Google Gemini Connected Apps redirect URI prefixes (Google OAuth 2.1 guide).
 */
export const GEMINI_REDIRECT_PATTERNS = [
  "https://oauth-redirect.googleusercontent.com/r/*",
  "https://oauth-redirect-sandbox.googleusercontent.com/r/*",
  "https://oauth-redirect-test.googleusercontent.com/r/*",
  "https://oauth-redirect.googleusercontent.com/a/*",
  "https://oauth-redirect-sandbox.googleusercontent.com/a/*",
  "https://oauth-redirect-test.googleusercontent.com/a/*",
  "https://vertexaisearch.cloud.google.com/oauth-redirect",
] as const;

const ALLOWED_REDIRECT_EXACT = new Set([
  "https://vertexaisearch.cloud.google.com/oauth-redirect",
  "https://claude.ai/api/mcp/auth_callback",
  "https://claude.com/api/mcp/auth_callback",
  "https://chatgpt.com/connector_platform_oauth_redirect",
]);

const ALLOWED_REDIRECT_PREFIXES = [
  "https://oauth-redirect.googleusercontent.com/r/",
  "https://oauth-redirect-sandbox.googleusercontent.com/r/",
  "https://oauth-redirect-test.googleusercontent.com/r/",
  "https://oauth-redirect.googleusercontent.com/a/",
  "https://oauth-redirect-sandbox.googleusercontent.com/a/",
  "https://oauth-redirect-test.googleusercontent.com/a/",
  "https://chatgpt.com/connector/oauth/",
  // Allow Gemini web callback variations under googleusercontent.com / gemini.google.com
  "https://gemini.google.com/",
];

const VALID_AUTH_METHODS = new Set(["none", "client_secret_post", "client_secret_basic"]);

/**
 * Validates that a redirect URI belongs to Gemini (6 official prefixes + Enterprise),
 * Claude, ChatGPT, or localhost (for local MCP Inspector debugging).
 */
export function isAllowedRedirectUri(rawUri: string): boolean {
  if (!rawUri || typeof rawUri !== "string") return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUri);
  } catch {
    return false;
  }

  // OAuth 2.1 forbids fragments in redirect URIs
  if (parsed.hash) return false;

  const isLocalhost =
    parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]";
  if (isLocalhost) {
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  }

  if (parsed.protocol !== "https:") return false;

  // Reject path traversal tricks
  if (parsed.pathname.includes("..")) return false;

  const normalized = `${parsed.origin}${parsed.pathname}`;
  if (ALLOWED_REDIRECT_EXACT.has(normalized) && !parsed.search) return true;

  for (const prefix of ALLOWED_REDIRECT_PREFIXES) {
    if (normalized.startsWith(prefix)) {
      return true;
    }
  }

  return false;
}

export function classifyRedirectApp(rawUri: string): { app: string; host: string } {
  try {
    const u = new URL(rawUri);
    const h = u.hostname.toLowerCase();
    if (h.endsWith(".googleusercontent.com") || h === "gemini.google.com") {
      return { app: "Google Gemini", host: u.host };
    }
    if (h === "vertexaisearch.cloud.google.com") {
      return { app: "Gemini Enterprise", host: u.host };
    }
    if (h === "claude.ai" || h === "claude.com") {
      return { app: "Claude", host: u.host };
    }
    if (h === "chatgpt.com") {
      return { app: "ChatGPT", host: u.host };
    }
    if (h === "localhost" || h === "127.0.0.1" || h === "[::1]") {
      return { app: "Localhost (Debug)", host: u.host };
    }
    return { app: "OAuth Client", host: u.host };
  } catch {
    return { app: "Unknown", host: rawUri };
  }
}

/**
 * Matches a candidate redirect_uri against registered URIs, supporting both exact matches
 * and trailing wildcard patterns like "https://oauth-redirect.googleusercontent.com/r/*".
 */
export function matchesRegisteredRedirectUri(registeredUris: string[], candidate: string): boolean {
  if (!registeredUris || registeredUris.length === 0) return false;
  let parsedCandidate: URL;
  try {
    parsedCandidate = new URL(candidate);
  } catch {
    return false;
  }
  if (parsedCandidate.hash) return false;

  for (const pattern of registeredUris) {
    if (pattern === candidate) return true;
    if (pattern.endsWith("/*")) {
      const prefix = pattern.slice(0, -1); // keep trailing "/"
      const candidateWithoutQuery = `${parsedCandidate.origin}${parsedCandidate.pathname}`;
      if (candidateWithoutQuery.startsWith(prefix) && !parsedCandidate.pathname.includes("..")) {
        return true;
      }
    }
  }
  return false;
}

class OAuthStore {
  private state: PersistedOAuthState;
  private authCodes = new Map<string, AuthCodeRecord>();

  constructor() {
    this.state = this.load();
    this.pruneExpired();
  }

  private load(): PersistedOAuthState {
    if (existsSync(STORE_PATH)) {
      try {
        const parsed = JSON.parse(readFileSync(STORE_PATH, "utf8")) as Partial<PersistedOAuthState>;
        const clients: Record<string, OAuthClient> = {};
        for (const [id, c] of Object.entries(parsed.clients ?? {})) {
          clients[id] = {
            ...c,
            source: c.source ?? "dcr",
          };
        }
        return {
          signingSecret: parsed.signingSecret || randomBytes(32).toString("hex"),
          clients,
          accessTokens: parsed.accessTokens ?? {},
          refreshTokens: parsed.refreshTokens ?? {},
        };
      } catch {
        // Fall through to fresh store
      }
    }
    const fresh: PersistedOAuthState = {
      signingSecret: randomBytes(32).toString("hex"),
      clients: {},
      accessTokens: {},
      refreshTokens: {},
    };
    this.save(fresh);
    return fresh;
  }

  private save(state: PersistedOAuthState = this.state): void {
    try {
      writeFileSync(STORE_PATH, JSON.stringify(state, null, 2), "utf8");
    } catch (err) {
      console.error("[oauth] Failed to persist oauth store:", err);
    }
  }

  private pruneExpired(): void {
    const now = Date.now();
    let dirty = false;
    for (const [k, v] of Object.entries(this.state.accessTokens)) {
      if (v.expires_at < now) {
        delete this.state.accessTokens[k];
        dirty = true;
      }
    }
    for (const [k, v] of Object.entries(this.state.refreshTokens)) {
      if (v.expires_at < now) {
        delete this.state.refreshTokens[k];
        dirty = true;
      }
    }
    for (const [k, v] of this.authCodes.entries()) {
      if (v.expires_at < now) this.authCodes.delete(k);
    }
    if (dirty) this.save();
  }

  getSigningSecret(): string {
    return this.state.signingSecret;
  }

  registerClient(input: {
    client_name?: string;
    redirect_uris?: string[];
    token_endpoint_auth_method?: string;
    source?: OAuthClientSource;
  }): OAuthClient {
    // Per RFC 7591 Section 2 & Google Connected Apps guide: default to confidential client
    // (issuing client_secret) unless the client explicitly asks for "none".
    const requestedMethod =
      typeof input.token_endpoint_auth_method === "string" && VALID_AUTH_METHODS.has(input.token_endpoint_auth_method)
        ? input.token_endpoint_auth_method
        : "client_secret_post";

    const client_id = `gv_cli_${randomBytes(12).toString("hex")}`;
    const client_secret = requestedMethod === "none" ? undefined : `gv_sec_${randomBytes(24).toString("hex")}`;
    const client: OAuthClient = {
      client_id,
      client_secret,
      client_name: input.client_name?.trim() || "Gemini Custom MCP Client",
      redirect_uris: Array.isArray(input.redirect_uris) ? input.redirect_uris : [],
      token_endpoint_auth_method: requestedMethod,
      source: input.source ?? "dcr",
      created_at: Math.floor(Date.now() / 1000),
    };
    this.state.clients[client_id] = client;
    this.save();
    return client;
  }

  createManualGeminiClient(name?: string, authMethod: "client_secret_post" | "client_secret_basic" | "none" = "client_secret_post"): OAuthClient {
    return this.registerClient({
      client_name: name?.trim() || "Google Gemini (手動登録)",
      redirect_uris: [...GEMINI_REDIRECT_PATTERNS],
      token_endpoint_auth_method: authMethod,
      source: "manual",
    });
  }

  getClient(clientId: string): OAuthClient | undefined {
    return this.state.clients[clientId];
  }

  listClients(): SanitizedOAuthClient[] {
    this.pruneExpired();
    const accessCounts = new Map<string, number>();
    const refreshCounts = new Map<string, number>();
    for (const rec of Object.values(this.state.accessTokens)) {
      accessCounts.set(rec.client_id, (accessCounts.get(rec.client_id) ?? 0) + 1);
    }
    for (const rec of Object.values(this.state.refreshTokens)) {
      refreshCounts.set(rec.client_id, (refreshCounts.get(rec.client_id) ?? 0) + 1);
    }
    return Object.values(this.state.clients)
      .map((c) => ({
        client_id: c.client_id,
        has_client_secret: Boolean(c.client_secret),
        client_name: c.client_name,
        redirect_uris: c.redirect_uris,
        token_endpoint_auth_method: c.token_endpoint_auth_method,
        source: c.source ?? "dcr",
        created_at: c.created_at,
        active_access_tokens: accessCounts.get(c.client_id) ?? 0,
        active_refresh_tokens: refreshCounts.get(c.client_id) ?? 0,
      }))
      .sort((a, b) => b.created_at - a.created_at);
  }

  revokeClientGrants(clientId: string): { revokedAccess: number; revokedRefresh: number } {
    let revokedAccess = 0;
    let revokedRefresh = 0;
    for (const [token, rec] of Object.entries(this.state.accessTokens)) {
      if (rec.client_id === clientId) {
        delete this.state.accessTokens[token];
        revokedAccess++;
      }
    }
    for (const [token, rec] of Object.entries(this.state.refreshTokens)) {
      if (rec.client_id === clientId) {
        delete this.state.refreshTokens[token];
        revokedRefresh++;
      }
    }
    if (revokedAccess > 0 || revokedRefresh > 0) this.save();
    return { revokedAccess, revokedRefresh };
  }

  deleteClient(clientId: string): boolean {
    if (!this.state.clients[clientId]) return false;
    this.revokeClientGrants(clientId);
    delete this.state.clients[clientId];
    this.save();
    return true;
  }

  revokeToken(token: string, clientId?: string): boolean {
    let changed = false;
    const at = this.state.accessTokens[token];
    if (at && (!clientId || at.client_id === clientId)) {
      delete this.state.accessTokens[token];
      changed = true;
    }
    const rt = this.state.refreshTokens[token];
    if (rt && (!clientId || rt.client_id === clientId)) {
      delete this.state.refreshTokens[token];
      // Also revoke access tokens belonging to this client on refresh-token revocation
      for (const [accKey, accRec] of Object.entries(this.state.accessTokens)) {
        if (accRec.client_id === rt.client_id) {
          delete this.state.accessTokens[accKey];
        }
      }
      changed = true;
    }
    if (changed) this.save();
    return changed;
  }

  createAuthCode(params: Omit<AuthCodeRecord, "code" | "expires_at">): string {
    const code = `gv_code_${randomBytes(24).toString("base64url")}`;
    this.authCodes.set(code, {
      ...params,
      code,
      expires_at: Date.now() + AUTH_CODE_TTL_MS,
    });
    return code;
  }

  consumeAuthCode(code: string): AuthCodeRecord | undefined {
    const rec = this.authCodes.get(code);
    if (!rec) return undefined;
    this.authCodes.delete(code);
    if (rec.expires_at < Date.now()) return undefined;
    return rec;
  }

  issueTokens(params: { client_id: string; scope: string; resource?: string }) {
    const now = Date.now();
    const accessToken = `gv_at_${randomBytes(32).toString("base64url")}`;
    const refreshToken = `gv_rt_${randomBytes(32).toString("base64url")}`;

    this.state.accessTokens[accessToken] = {
      token: accessToken,
      client_id: params.client_id,
      scope: params.scope,
      resource: params.resource,
      created_at: now,
      expires_at: now + ACCESS_TOKEN_TTL_SEC * 1000,
    };
    this.state.refreshTokens[refreshToken] = {
      token: refreshToken,
      client_id: params.client_id,
      scope: params.scope,
      resource: params.resource,
      created_at: now,
      expires_at: now + REFRESH_TOKEN_TTL_SEC * 1000,
    };
    this.save();

    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_TTL_SEC,
      refresh_token: refreshToken,
      scope: params.scope,
    };
  }

  /**
   * Persistent Linking refresh (required by Google Connected Apps OAuth 2.1 guide):
   * Issues a new access token while returning the EXACT SAME refresh token and extending its expiry,
   * preventing Gemini from unlinking the integration on refresh.
   */
  refreshPersistentTokens(refreshToken: string, clientId?: string) {
    const rec = this.state.refreshTokens[refreshToken];
    if (!rec) return undefined;
    if (rec.expires_at < Date.now()) {
      delete this.state.refreshTokens[refreshToken];
      this.save();
      return undefined;
    }
    if (clientId && rec.client_id !== clientId) {
      return undefined;
    }

    const now = Date.now();
    const accessToken = `gv_at_${randomBytes(32).toString("base64url")}`;
    this.state.accessTokens[accessToken] = {
      token: accessToken,
      client_id: rec.client_id,
      scope: rec.scope,
      resource: rec.resource,
      created_at: now,
      expires_at: now + ACCESS_TOKEN_TTL_SEC * 1000,
    };

    // Extend the SAME refresh token instead of rotating it
    rec.last_used_at = now;
    rec.expires_at = now + REFRESH_TOKEN_TTL_SEC * 1000;
    this.save();

    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_TTL_SEC,
      refresh_token: rec.token,
      scope: rec.scope,
    };
  }

  validateAccessToken(token: string): AccessTokenRecord | undefined {
    const rec = this.state.accessTokens[token];
    if (!rec) return undefined;
    if (rec.expires_at < Date.now()) {
      delete this.state.accessTokens[token];
      this.save();
      return undefined;
    }
    return rec;
  }

  getStats() {
    this.pruneExpired();
    return {
      registeredClients: Object.keys(this.state.clients).length,
      activeTokens: Object.keys(this.state.accessTokens).length,
      activeRefreshTokens: Object.keys(this.state.refreshTokens).length,
    };
  }
}

export const oauthStore = new OAuthStore();

// Simple per-IP sliding-window rate limiter for unauthenticated DCR endpoint
const dcrRateBuckets = new Map<string, number[]>();
const DCR_WINDOW_MS = 60_000;
const DCR_MAX_PER_WINDOW = 20;

function checkDcrRateLimit(ip: string): boolean {
  const now = Date.now();
  const timestamps = (dcrRateBuckets.get(ip) ?? []).filter((t) => now - t < DCR_WINDOW_MS);
  if (timestamps.length >= DCR_MAX_PER_WINDOW) {
    dcrRateBuckets.set(ip, timestamps);
    return false;
  }
  timestamps.push(now);
  dcrRateBuckets.set(ip, timestamps);
  return true;
}

export function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function verifyPasscode(input: string): boolean {
  return safeEqual(input.trim(), config.adminPasscode);
}

function verifyPkceS256(verifier: string, challenge: string): boolean {
  const computed = createHash("sha256").update(verifier).digest("base64url");
  return safeEqual(computed, challenge);
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

export function createDashboardSessionValue(): string {
  const payload = `admin:${Date.now()}`;
  const sig = createHmac("sha256", oauthStore.getSigningSecret()).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

export function isDashboardAuthenticated(req: Request): boolean {
  if (config.authMode === "none") return true;

  // Also allow Bearer MCP token for API tools
  const auth = req.headers.authorization;
  if (auth?.startsWith("Bearer ")) {
    const token = auth.slice(7).trim();
    if (isValidMcpToken(token)) return true;
  }

  const cookies = parseCookies(req.headers.cookie);
  const raw = cookies[DASHBOARD_COOKIE];
  if (!raw) return false;
  const dot = raw.lastIndexOf(".");
  if (dot === -1) return false;
  const payload = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  const expected = createHmac("sha256", oauthStore.getSigningSecret()).update(payload).digest("base64url");
  return safeEqual(sig, expected);
}

export function setDashboardSessionCookie(res: Response, req: Request): void {
  const isHttps = resolveBaseUrl(req).startsWith("https://");
  const parts = [
    `${DASHBOARD_COOKIE}=${encodeURIComponent(createDashboardSessionValue())}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${60 * 60 * 24 * 14}`,
  ];
  if (isHttps) parts.push("Secure");
  res.setHeader("Set-Cookie", parts.join("; "));
}

export function clearDashboardSessionCookie(res: Response): void {
  res.setHeader("Set-Cookie", `${DASHBOARD_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}

export function isValidMcpToken(token: string): boolean {
  if (!token) return false;
  if (config.mcpApiToken && safeEqual(token, config.mcpApiToken)) return true;
  return Boolean(oauthStore.validateAccessToken(token));
}

function extractClientCredentials(req: Request, body: Record<string, string>): { clientId: string; clientSecret: string } {
  let clientId = body.client_id || "";
  let clientSecret = body.client_secret || "";
  const authHeader = req.headers.authorization || "";
  if (authHeader.startsWith("Basic ")) {
    try {
      const decoded = Buffer.from(authHeader.slice(6).trim(), "base64").toString("utf8");
      const colon = decoded.indexOf(":");
      if (colon !== -1) {
        const basicId = decodeURIComponent(decoded.slice(0, colon));
        const basicSecret = decodeURIComponent(decoded.slice(colon + 1));
        clientId = clientId || basicId;
        clientSecret = clientSecret || basicSecret;
      }
    } catch {
      // ignore malformed basic header
    }
  }
  return { clientId, clientSecret };
}

/**
 * Express middleware protecting /mcp according to AUTH_MODE (oauth | token | none).
 */
export function verifyMcpAuth(req: Request, res: Response, next: NextFunction): void {
  if (config.authMode === "none") {
    next();
    return;
  }

  const authHeader = req.headers.authorization || "";
  const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  const queryToken = typeof req.query.token === "string" ? req.query.token.trim() : "";
  const candidate = bearer || (config.authMode === "token" ? queryToken : "");

  if (config.authMode === "token") {
    const expected = config.mcpApiToken || config.adminPasscode;
    if (candidate && safeEqual(candidate, expected)) {
      next();
      return;
    }
    res.setHeader("WWW-Authenticate", `Bearer realm="gemini-vids"`);
    if (req.method === "HEAD") {
      res.status(401).end();
      return;
    }
    res.status(401).json({ error: "unauthorized", message: "Valid Bearer token required." });
    return;
  }

  // OAuth 2.1 mode
  if (candidate && isValidMcpToken(candidate)) {
    next();
    return;
  }

  const baseUrl = resolveBaseUrl(req);
  res.setHeader(
    "WWW-Authenticate",
    `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource/mcp", scope="mcp:tools"`,
  );
  if (req.method === "HEAD") {
    res.status(401).end();
    return;
  }
  res.status(401).json({
    error: "unauthorized",
    error_description: "OAuth 2.1 Bearer token required for /mcp.",
  });
}

export function verifyDashboardAuth(req: Request, res: Response, next: NextFunction): void {
  if (isDashboardAuthenticated(req)) {
    next();
    return;
  }
  res.status(401).json({ error: "unauthorized", message: "Dashboard login required." });
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderConsentPage(params: {
  clientName: string;
  clientId: string;
  redirectUri: string;
  state: string;
  scope: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  resource: string;
  error?: string;
}): string {
  const dest = classifyRedirectApp(params.redirectUri);
  return `<!DOCTYPE html>
<html lang="ja">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Gemini × Google Vids MCP 認可</title>
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 20px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Hiragino Sans", sans-serif;
      background: radial-gradient(circle at top, #1b2848 0%, #0b1020 60%);
      color: #edf2ff;
    }
    .card {
      width: 100%; max-width: 460px; padding: 28px; border-radius: 20px;
      background: rgba(19, 26, 46, 0.94); border: 1px solid rgba(148, 163, 184, 0.22);
      box-shadow: 0 24px 60px rgba(0, 0, 0, 0.5);
    }
    .badge {
      display: inline-flex; align-items: center; gap: 6px; font-size: 12px; font-weight: 600;
      padding: 4px 10px; border-radius: 999px; background: rgba(96, 165, 250, 0.16); color: #93c5fd;
    }
    h1 { margin: 14px 0 8px; font-size: 22px; line-height: 1.3; }
    p { margin: 0 0 16px; color: #cbd5e1; font-size: 14px; line-height: 1.6; }
    .meta {
      background: rgba(15, 23, 42, 0.72); border: 1px solid rgba(148, 163, 184, 0.16);
      border-radius: 12px; padding: 12px 14px; margin-bottom: 18px; font-size: 13px;
    }
    .meta div { margin: 5px 0; word-break: break-all; }
    .meta strong { color: #e2e8f0; }
    .host-pill {
      display: inline-block; padding: 2px 8px; border-radius: 6px;
      background: rgba(34, 197, 94, 0.16); color: #86efac; font-family: ui-monospace, monospace; font-size: 12px;
    }
    label { display: block; font-size: 13px; font-weight: 600; margin-bottom: 6px; color: #e2e8f0; }
    input[type="password"] {
      width: 100%; padding: 12px 14px; border-radius: 12px; font-size: 16px;
      background: #0f172a; border: 1px solid rgba(148, 163, 184, 0.3); color: #fff;
      margin-bottom: 16px; outline: none;
    }
    input[type="password"]:focus { border-color: #60a5fa; box-shadow: 0 0 0 3px rgba(96, 165, 250, 0.2); }
    .err {
      background: rgba(239, 68, 68, 0.16); border: 1px solid rgba(248, 113, 113, 0.4);
      color: #fecaca; padding: 10px 12px; border-radius: 10px; font-size: 13px; margin-bottom: 14px;
    }
    .actions { display: flex; gap: 10px; }
    button {
      flex: 1; padding: 12px 16px; border-radius: 12px; border: 0; font-size: 15px;
      font-weight: 700; cursor: pointer;
    }
    .approve { background: linear-gradient(135deg, #3b82f6, #8b5cf6); color: #fff; }
    .deny { background: rgba(148, 163, 184, 0.16); color: #cbd5e1; }
  </style>
</head>
<body>
  <div class="card">
    <span class="badge">OAuth 2.1 · ${escapeHtml(dest.app)}</span>
    <h1>${escapeHtml(dest.app)} からの接続を許可しますか？</h1>
    <p>許可すると、このサーバー経由で Google Vids の企画提案・自動編集 MCP ツールを呼び出せるようになります。</p>
    <div class="meta">
      <div><strong>クライアント名:</strong> ${escapeHtml(params.clientName)}</div>
      <div><strong>リダイレクト先:</strong> <span class="host-pill">${escapeHtml(dest.host)}</span></div>
      <div><strong>権限スコープ:</strong> ${escapeHtml(params.scope || "mcp:tools")}</div>
    </div>
    ${params.error ? `<div class="err">${escapeHtml(params.error)}</div>` : ""}
    <form method="POST" action="/oauth/authorize">
      <input type="hidden" name="client_id" value="${escapeHtml(params.clientId)}" />
      <input type="hidden" name="redirect_uri" value="${escapeHtml(params.redirectUri)}" />
      <input type="hidden" name="state" value="${escapeHtml(params.state)}" />
      <input type="hidden" name="scope" value="${escapeHtml(params.scope)}" />
      <input type="hidden" name="code_challenge" value="${escapeHtml(params.codeChallenge)}" />
      <input type="hidden" name="code_challenge_method" value="${escapeHtml(params.codeChallengeMethod)}" />
      <input type="hidden" name="resource" value="${escapeHtml(params.resource)}" />
      <label for="passcode">管理パスコード (ADMIN_PASSCODE)</label>
      <input id="passcode" name="passcode" type="password" placeholder="サーバーに設定したパスコードを入力" required autofocus />
      <div class="actions">
        <button class="deny" type="submit" name="decision" value="deny" formnovalidate>拒否</button>
        <button class="approve" type="submit" name="decision" value="approve">接続を許可</button>
      </div>
    </form>
  </div>
</body>
</html>`;
}

export function createOAuthRouter(): Router {
  const router = express.Router();

  // RFC 9728 Protected Resource Metadata (root and /mcp path-scoped forms)
  const sendProtectedResource = (req: Request, res: Response) => {
    const baseUrl = resolveBaseUrl(req);
    res.setHeader("Cache-Control", "public, max-age=300");
    res.json({
      resource: `${baseUrl}/mcp`,
      authorization_servers: [baseUrl],
      bearer_methods_supported: ["header"],
      scopes_supported: ["mcp:tools"],
      resource_name: "Gemini × Google Vids MCP",
    });
  };
  router.get("/.well-known/oauth-protected-resource", sendProtectedResource);
  router.get("/.well-known/oauth-protected-resource/mcp", sendProtectedResource);

  // RFC 8414 Authorization Server Metadata (all root & path-nested discovery variants Gemini probes)
  const sendAuthServerMetadata = (req: Request, res: Response) => {
    const baseUrl = resolveBaseUrl(req);
    res.setHeader("Cache-Control", "public, max-age=300");
    res.json({
      issuer: baseUrl,
      authorization_endpoint: `${baseUrl}/oauth/authorize`,
      token_endpoint: `${baseUrl}/oauth/token`,
      registration_endpoint: `${baseUrl}/oauth/register`,
      revocation_endpoint: `${baseUrl}/oauth/revoke`,
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic", "none"],
      revocation_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic", "none"],
      code_challenge_methods_supported: ["S256"],
      scopes_supported: ["mcp:tools"],
    });
  };
  router.get("/.well-known/oauth-authorization-server", sendAuthServerMetadata);
  router.get("/.well-known/oauth-authorization-server/mcp", sendAuthServerMetadata);
  router.get("/mcp/.well-known/oauth-authorization-server", sendAuthServerMetadata);
  router.get("/.well-known/openid-configuration", sendAuthServerMetadata);
  router.get("/.well-known/openid-configuration/mcp", sendAuthServerMetadata);
  router.get("/mcp/.well-known/openid-configuration", sendAuthServerMetadata);

  // RFC 7591 Dynamic Client Registration (DCR)
  router.post("/oauth/register", express.json(), (req: Request, res: Response) => {
    const clientIp = req.ip || req.socket.remoteAddress || "unknown";
    if (!checkDcrRateLimit(clientIp)) {
      res.status(429).json({
        error: "too_many_requests",
        error_description: "Dynamic client registration rate limit exceeded. Try again shortly.",
      });
      return;
    }

    const body = (req.body ?? {}) as {
      client_name?: string;
      redirect_uris?: string[];
      token_endpoint_auth_method?: string;
      scope?: string;
    };

    const redirectUris = Array.isArray(body.redirect_uris)
      ? body.redirect_uris.filter((u): u is string => typeof u === "string" && u.trim().length > 0)
      : [];

    if (redirectUris.length === 0) {
      res.status(400).json({
        error: "invalid_redirect_uri",
        error_description: "At least one redirect_uri is required.",
      });
      return;
    }

    const rejected = redirectUris.filter((u) => !isAllowedRedirectUri(u));
    if (rejected.length > 0) {
      res.status(400).json({
        error: "invalid_redirect_uri",
        error_description: `Redirect URI not in allowlist: ${rejected.join(", ")}`,
      });
      return;
    }

    const authMethod =
      typeof body.token_endpoint_auth_method === "string" && VALID_AUTH_METHODS.has(body.token_endpoint_auth_method)
        ? body.token_endpoint_auth_method
        : "client_secret_post";

    const client = oauthStore.registerClient({
      client_name: typeof body.client_name === "string" ? body.client_name : "Gemini App",
      redirect_uris: redirectUris,
      token_endpoint_auth_method: authMethod,
      source: "dcr",
    });

    res.status(201).json({
      client_id: client.client_id,
      ...(client.client_secret ? { client_secret: client.client_secret, client_secret_expires_at: 0 } : {}),
      client_name: client.client_name,
      redirect_uris: client.redirect_uris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: client.token_endpoint_auth_method,
      scope: typeof body.scope === "string" && body.scope.trim() ? body.scope.trim() : "mcp:tools",
      client_id_issued_at: client.created_at,
    });
  });

  // Authorization consent page (GET)
  router.get("/oauth/authorize", (req: Request, res: Response) => {
    const responseType = String(req.query.response_type || "code");
    const clientId = String(req.query.client_id || "");
    const redirectUri = String(req.query.redirect_uri || "");
    const state = String(req.query.state || "");
    const scope = String(req.query.scope || "mcp:tools");
    const codeChallenge = String(req.query.code_challenge || "");
    const codeChallengeMethod = String(req.query.code_challenge_method || "S256");
    const resource = String(req.query.resource || "");

    if (responseType !== "code") {
      res.status(400).send("Unsupported response_type (only 'code' is supported)");
      return;
    }

    if (!clientId || !redirectUri) {
      res.status(400).send("Missing required parameters: client_id and redirect_uri");
      return;
    }

    if (!isAllowedRedirectUri(redirectUri)) {
      res.status(400).send("Redirect URI is not in the server's allowlist.");
      return;
    }

    const client = oauthStore.getClient(clientId);
    if (!client) {
      res
        .status(400)
        .send(
          "Unknown client_id. サーバー再起動等でクライアント登録が消えた場合は、Gemini 側で再度カスタムアプリを追加するか、ダッシュボードから手動クライアントを発行してください。",
        );
      return;
    }

    if (client.redirect_uris.length > 0 && !matchesRegisteredRedirectUri(client.redirect_uris, redirectUri)) {
      res.status(400).send("Invalid redirect_uri for registered client_id");
      return;
    }

    res.type("html").send(
      renderConsentPage({
        clientName: client.client_name,
        clientId,
        redirectUri,
        state,
        scope,
        codeChallenge,
        codeChallengeMethod,
        resource,
      }),
    );
  });

  // Authorization consent submission (POST)
  router.post("/oauth/authorize", express.urlencoded({ extended: false }), (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, string>;
    const clientId = body.client_id || "";
    const redirectUri = body.redirect_uri || "";
    const state = body.state || "";
    const scope = body.scope || "mcp:tools";
    const codeChallenge = body.code_challenge || "";
    const codeChallengeMethod = body.code_challenge_method || "S256";
    const resource = body.resource || "";
    const decision = body.decision || "deny";
    const passcode = body.passcode || "";

    if (!clientId || !redirectUri) {
      res.status(400).send("Missing client_id or redirect_uri");
      return;
    }

    if (!isAllowedRedirectUri(redirectUri)) {
      res.status(400).send("Redirect URI is not allowed");
      return;
    }

    const client = oauthStore.getClient(clientId);
    if (!client || (client.redirect_uris.length > 0 && !matchesRegisteredRedirectUri(client.redirect_uris, redirectUri))) {
      res.status(400).send("Invalid client_id or redirect_uri");
      return;
    }

    let redirect: URL;
    try {
      redirect = new URL(redirectUri);
    } catch {
      res.status(400).send("Malformed redirect_uri");
      return;
    }

    if (decision !== "approve") {
      redirect.searchParams.set("error", "access_denied");
      if (state) redirect.searchParams.set("state", state);
      res.redirect(302, redirect.toString());
      return;
    }

    if (!verifyPasscode(passcode)) {
      res.status(401).type("html").send(
        renderConsentPage({
          clientName: client.client_name,
          clientId,
          redirectUri,
          state,
          scope,
          codeChallenge,
          codeChallengeMethod,
          resource,
          error: "パスコードが一致しません。環境変数 ADMIN_PASSCODE を確認してください。",
        }),
      );
      return;
    }

    const code = oauthStore.createAuthCode({
      client_id: clientId,
      redirect_uri: redirectUri,
      code_challenge: codeChallenge || undefined,
      code_challenge_method: codeChallengeMethod || undefined,
      scope,
      resource: resource || undefined,
    });

    redirect.searchParams.set("code", code);
    if (state) redirect.searchParams.set("state", state);
    res.redirect(302, redirect.toString());
  });

  // Token exchange & Persistent Linking refresh endpoint
  router.post(
    "/oauth/token",
    express.urlencoded({ extended: false }),
    express.json(),
    (req: Request, res: Response) => {
      const body = (req.body ?? {}) as Record<string, string>;
      const grantType = body.grant_type;
      const { clientId, clientSecret } = extractClientCredentials(req, body);

      if (grantType === "authorization_code") {
        const code = body.code || "";
        const redirectUri = body.redirect_uri || "";
        const codeVerifier = body.code_verifier || "";

        const record = oauthStore.consumeAuthCode(code);
        if (!record) {
          res.status(400).json({ error: "invalid_grant", error_description: "Invalid or expired authorization code." });
          return;
        }
        if (clientId && record.client_id !== clientId) {
          res.status(400).json({ error: "invalid_grant", error_description: "client_id mismatch." });
          return;
        }
        if (redirectUri && record.redirect_uri !== redirectUri) {
          res.status(400).json({ error: "invalid_grant", error_description: "redirect_uri mismatch." });
          return;
        }
        const registered = oauthStore.getClient(record.client_id);
        if (registered?.client_secret && (!clientSecret || !safeEqual(clientSecret, registered.client_secret))) {
          res.status(401).json({ error: "invalid_client", error_description: "Invalid client_secret." });
          return;
        }
        if (record.code_challenge) {
          if (!codeVerifier || !verifyPkceS256(codeVerifier, record.code_challenge)) {
            res.status(400).json({ error: "invalid_grant", error_description: "PKCE code_verifier verification failed." });
            return;
          }
        }

        const tokens = oauthStore.issueTokens({
          client_id: record.client_id,
          scope: record.scope,
          resource: record.resource,
        });
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("Pragma", "no-cache");
        res.json(tokens);
        return;
      }

      if (grantType === "refresh_token") {
        const refreshToken = body.refresh_token || "";
        if (!refreshToken) {
          res.status(400).json({ error: "invalid_request", error_description: "Missing refresh_token." });
          return;
        }

        if (clientId) {
          const registered = oauthStore.getClient(clientId);
          if (registered?.client_secret && (!clientSecret || !safeEqual(clientSecret, registered.client_secret))) {
            res.status(401).json({ error: "invalid_client", error_description: "Invalid client_secret." });
            return;
          }
        }

        const tokens = oauthStore.refreshPersistentTokens(refreshToken, clientId || undefined);
        if (!tokens) {
          res.status(400).json({ error: "invalid_grant", error_description: "Invalid or expired refresh_token." });
          return;
        }
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("Pragma", "no-cache");
        res.json(tokens);
        return;
      }

      res.status(400).json({ error: "unsupported_grant_type", error_description: `Unsupported grant_type: ${grantType}` });
    },
  );

  // RFC 7009 Token Revocation Endpoint (called by Gemini when unlinking)
  router.post(
    "/oauth/revoke",
    express.urlencoded({ extended: false }),
    express.json(),
    (req: Request, res: Response) => {
      const body = (req.body ?? {}) as Record<string, string>;
      const token = body.token || "";
      const { clientId, clientSecret } = extractClientCredentials(req, body);

      if (clientId) {
        const registered = oauthStore.getClient(clientId);
        if (registered?.client_secret && (!clientSecret || !safeEqual(clientSecret, registered.client_secret))) {
          res.status(401).json({ error: "invalid_client", error_description: "Invalid client_secret." });
          return;
        }
      }

      if (token) {
        oauthStore.revokeToken(token, clientId || undefined);
      }
      res.status(200).json({ ok: true });
    },
  );

  return router;
}
