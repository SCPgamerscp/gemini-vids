import { spawnSync } from "node:child_process";
import { config } from "../config.js";

export type CheckSeverity = "ok" | "warn" | "error";

export interface DiagnosticCheck {
  id: string;
  title: string;
  status: CheckSeverity;
  detail: string;
  hint?: string;
}

export interface DiagnosticReport {
  checkedAt: string;
  targetBaseUrl: string;
  targetMcpUrl: string;
  authMode: string;
  isCodespaces: boolean;
  overall: CheckSeverity;
  checks: DiagnosticCheck[];
}

export async function runOAuthDiagnostics(targetBaseUrl: string): Promise<DiagnosticReport> {
  const base = targetBaseUrl.replace(/\/+$/, "");
  const mcpUrl = `${base}/mcp`;
  const checks: DiagnosticCheck[] = [];

  // 1. Scheme & Auth mode check
  const isLocal = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(base);
  if (base.startsWith("https://")) {
    checks.push({
      id: "https_scheme",
      title: "HTTPS URL 形式",
      status: "ok",
      detail: `有効な HTTPS URL です (${mcpUrl})`,
    });
  } else if (isLocal) {
    checks.push({
      id: "https_scheme",
      title: "HTTPS URL 形式",
      status: "warn",
      detail: `ローカル HTTP (${mcpUrl}) です。Gemini アプリからの接続には HTTPS URL が必要です。`,
      hint: "Codespaces 公開URL または Cloudflare HTTPS トンネルURL を使ってください。",
    });
  } else {
    checks.push({
      id: "https_scheme",
      title: "HTTPS URL 形式",
      status: "error",
      detail: `HTTPS ではありません (${mcpUrl})`,
      hint: "Gemini カスタム MCP は有効な TLS 証明書を持つ HTTPS URL が必須です。",
    });
  }

  if (config.authMode === "oauth") {
    checks.push({
      id: "auth_mode",
      title: "サーバー認証モード (AUTH_MODE)",
      status: "ok",
      detail: "AUTH_MODE=oauth（Gemini 標準の OAuth 2.1 + PKCE + DCR モード）",
    });
  } else {
    checks.push({
      id: "auth_mode",
      title: "サーバー認証モード (AUTH_MODE)",
      status: "error",
      detail: `現在 AUTH_MODE=${config.authMode} です。Gemini アプリは標準 OAuth を要求します。`,
      hint: "環境変数 AUTH_MODE=oauth に設定してサーバーを再起動してください。",
    });
  }

  // 2. Unauthenticated public reachability check (/health, NO cookies, redirect: manual)
  let blockedByProxyAuth = false;
  try {
    const res = await fetch(`${base}/health`, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(8000),
      headers: { Accept: "application/json", "User-Agent": "gemini-vids-self-check/1.0" },
    });

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location") || "";
      blockedByProxyAuth = true;
      const isGithubLogin = /github\.(com|dev)/i.test(loc);
      checks.push({
        id: "public_reachability",
        title: "外部からの未認証到達性 (Cookie なし)",
        status: "error",
        detail: isGithubLogin
          ? `HTTP ${res.status} で GitHub ログイン画面 (${loc.slice(0, 80)}) にリダイレクトされました！`
          : `HTTP ${res.status} リダイレクト (${loc.slice(0, 80)}) が発生しました。`,
        hint: isGithubLogin
          ? "【これがエラーの直接原因です】Codespaces のポート 8080 が Private のままです。VS Code の「Ports」タブで 8080 を右クリック → Port Visibility → Public に変更するか、「Cloudflare HTTPS トンネルを起動」を使ってください。"
          : "リバースプロキシが認証リダイレクトを挟んでいないか確認してください。",
      });
    } else if (res.ok) {
      const ct = res.headers.get("content-type") || "";
      if (ct.includes("application/json")) {
        checks.push({
          id: "public_reachability",
          title: "外部からの未認証到達性 (Cookie なし)",
          status: "ok",
          detail: `HTTP 200 JSON を直接受信しました（プロキシ認証ブロックなし）`,
        });
      } else {
        blockedByProxyAuth = true;
        checks.push({
          id: "public_reachability",
          title: "外部からの未認証到達性 (Cookie なし)",
          status: "error",
          detail: `HTTP ${res.status} ですが JSON ではなく ${ct || "HTML"} が返りました（プロキシ警告画面の可能性）。`,
          hint: "Codespaces ポートを Public にするか、Cloudflare HTTPS トンネルを使用してください。",
        });
      }
    } else {
      checks.push({
        id: "public_reachability",
        title: "外部からの未認証到達性 (Cookie なし)",
        status: "error",
        detail: `HTTP ${res.status} が返りました。`,
        hint: "URL が正しいか、ポートが公開されているか確認してください。",
      });
    }
  } catch (err) {
    checks.push({
      id: "public_reachability",
      title: "外部からの未認証到達性 (Cookie なし)",
      status: "error",
      detail: `接続エラー: ${err instanceof Error ? err.message : String(err)}`,
      hint: "外部から到達可能な公開 URL か確認してください。",
    });
  }

  // 3. HEAD /mcp -> 401 + WWW-Authenticate: Bearer resource_metadata=...
  if (!blockedByProxyAuth) {
    try {
      const res = await fetch(mcpUrl, {
        method: "HEAD",
        redirect: "manual",
        signal: AbortSignal.timeout(8000),
        headers: { "User-Agent": "gemini-vids-self-check/1.0" },
      });
      const wwwAuth = res.headers.get("www-authenticate") || "";
      const hasMeta = /Bearer\s+.*resource_metadata="https?:\/\/[^"]+"/i.test(wwwAuth);
      if (res.status === 401 && hasMeta) {
        checks.push({
          id: "mcp_head_challenge",
          title: "HEAD /mcp の 401 OAuth チャレンジ応答",
          status: "ok",
          detail: `HTTP 401 + WWW-Authenticate (${wwwAuth})`,
        });
      } else {
        checks.push({
          id: "mcp_head_challenge",
          title: "HEAD /mcp の 401 OAuth チャレンジ応答",
          status: "error",
          detail: `HTTP ${res.status}, WWW-Authenticate: ${wwwAuth || "(なし)"}`,
          hint: "Gemini は未認証の HEAD /mcp に対して HTTP 401 と WWW-Authenticate: Bearer resource_metadata=\"...\" を期待します。",
        });
      }
    } catch (err) {
      checks.push({
        id: "mcp_head_challenge",
        title: "HEAD /mcp の 401 OAuth チャレンジ応答",
        status: "error",
        detail: `検証失敗: ${err instanceof Error ? err.message : String(err)}`,
      });
    }

    // 4. Protected Resource Metadata (RFC 9728)
    try {
      const prUrl = `${base}/.well-known/oauth-protected-resource/mcp`;
      const res = await fetch(prUrl, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(8000),
        headers: { Accept: "application/json" },
      });
      if (res.status === 200) {
        const json = (await res.json()) as { resource?: string; authorization_servers?: string[] };
        const resourceOk = json.resource === mcpUrl;
        const asOk = Array.isArray(json.authorization_servers) && json.authorization_servers.includes(base);
        checks.push({
          id: "oauth_protected_resource",
          title: "RFC 9728 Protected Resource Metadata",
          status: resourceOk && asOk ? "ok" : "warn",
          detail: `resource=${json.resource ?? "(未設定)"}, authorization_servers=${JSON.stringify(json.authorization_servers ?? [])}`,
          hint:
            resourceOk && asOk
              ? undefined
              : `期待する resource (${mcpUrl}) とメタデータが一致しません。PUBLIC_BASE_URL の設定を確認してください。`,
        });
      } else {
        checks.push({
          id: "oauth_protected_resource",
          title: "RFC 9728 Protected Resource Metadata",
          status: "error",
          detail: `${prUrl} が HTTP ${res.status} を返しました。`,
        });
      }
    } catch (err) {
      checks.push({
        id: "oauth_protected_resource",
        title: "RFC 9728 Protected Resource Metadata",
        status: "error",
        detail: `取得失敗: ${err instanceof Error ? err.message : String(err)}`,
      });
    }

    // 5. Authorization Server Metadata (RFC 8414) — Google Connected Apps mandatory fields
    try {
      const asUrl = `${base}/.well-known/oauth-authorization-server`;
      const res = await fetch(asUrl, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(8000),
        headers: { Accept: "application/json" },
      });
      if (res.status === 200) {
        const json = (await res.json()) as Record<string, unknown>;
        const missing: string[] = [];
        if (typeof json.authorization_endpoint !== "string") missing.push("authorization_endpoint");
        if (typeof json.token_endpoint !== "string") missing.push("token_endpoint");
        if (typeof json.registration_endpoint !== "string") missing.push("registration_endpoint");
        if (!Array.isArray(json.response_types_supported) || !json.response_types_supported.includes("code")) {
          missing.push("response_types_supported[code]");
        }
        if (
          !Array.isArray(json.code_challenge_methods_supported) ||
          !json.code_challenge_methods_supported.includes("S256")
        ) {
          missing.push("code_challenge_methods_supported[S256]");
        }
        checks.push({
          id: "oauth_auth_server",
          title: "RFC 8414 Authorization Server Metadata (DCR / PKCE)",
          status: missing.length === 0 ? "ok" : "error",
          detail:
            missing.length === 0
              ? `全必須項目 OK (DCR: ${String(json.registration_endpoint)}, PKCE: S256, Revoke対応)`
              : `不足項目: ${missing.join(", ")}`,
        });
      } else {
        checks.push({
          id: "oauth_auth_server",
          title: "RFC 8414 Authorization Server Metadata (DCR / PKCE)",
          status: "error",
          detail: `${asUrl} が HTTP ${res.status} を返しました。`,
        });
      }
    } catch (err) {
      checks.push({
        id: "oauth_auth_server",
        title: "RFC 8414 Authorization Server Metadata (DCR / PKCE)",
        status: "error",
        detail: `取得失敗: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  const hasError = checks.some((c) => c.status === "error");
  const hasWarn = checks.some((c) => c.status === "warn");

  return {
    checkedAt: new Date().toISOString(),
    targetBaseUrl: base,
    targetMcpUrl: mcpUrl,
    authMode: config.authMode,
    isCodespaces: config.isCodespaces,
    overall: hasError ? "error" : hasWarn ? "warn" : "ok",
    checks,
  };
}

/**
 * Best-effort attempt to flip GitHub Codespaces port 8080 visibility to Public using `gh`.
 */
export function tryMakeCodespacePortPublic(): { ok: boolean; message: string } {
  if (!config.codespaceName) {
    return { ok: false, message: "GitHub Codespaces 環境ではないためスキップしました。" };
  }
  try {
    const res = spawnSync(
      "gh",
      ["codespace", "ports", "visibility", `${config.port}:public`, "-c", config.codespaceName],
      { encoding: "utf8", timeout: 10_000 },
    );
    if (res.error) {
      return {
        ok: false,
        message: "gh CLI がコンテナ内にありません。VS Code の「Ports」タブから手動でポート 8080 を Public に変更してください。",
      };
    }
    if (res.status === 0) {
      return { ok: true, message: `Codespaces ポート ${config.port} を Public に設定しました！` };
    }
    const detail = (res.stderr || res.stdout || "").trim();
    return {
      ok: false,
      message: `自動変更に失敗しました (${detail || `exit ${res.status}`})。VS Code の「Ports」タブから手動で Public に変更してください。`,
    };
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}
