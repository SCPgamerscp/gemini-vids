import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = resolve(__dirname, "..");

function loadDotEnv(): void {
  const envPath = resolve(PROJECT_ROOT, ".env");
  if (!existsSync(envPath)) return;
  const content = readFileSync(envPath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    let value = line.slice(eqIdx + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

loadDotEnv();

export type AuthMode = "oauth" | "token" | "none";

function parseAuthMode(raw: string | undefined): AuthMode {
  const normalized = (raw ?? "oauth").trim().toLowerCase();
  if (normalized === "none" || normalized === "token" || normalized === "oauth") {
    return normalized;
  }
  return "oauth";
}

const port = Number(process.env.PORT || 8080);
const dataDir = resolve(PROJECT_ROOT, process.env.DATA_DIR || "./data");
const vidsMcpDir = resolve(PROJECT_ROOT, process.env.VIDS_MCP_DIR || "./vendor/vids-mcp");
const vidsHomeDir = resolve(process.env.VIDS_MCP_HOME || resolve(dataDir, "vids-home"));
const vidsOutputDir = resolve(process.env.VIDS_MCP_OUTPUT || resolve(dataDir, "vids-out"));
const vidsProfileDir = resolve(process.env.VIDS_MCP_PROFILE || resolve(dataDir, "chrome-profile"));

const codespaceName = (process.env.CODESPACE_NAME || "").trim();
const codespaceDomain = (process.env.GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN || "app.github.dev").trim();
const codespacePublicUrl = codespaceName ? `https://${codespaceName}-${port}.${codespaceDomain}` : "";

mkdirSync(dataDir, { recursive: true });
mkdirSync(vidsHomeDir, { recursive: true });
mkdirSync(vidsOutputDir, { recursive: true });
mkdirSync(vidsProfileDir, { recursive: true });

export const config = {
  port,
  host: process.env.HOST || "0.0.0.0",
  publicBaseUrl: (process.env.PUBLIC_BASE_URL || "").replace(/\/+$/, ""),
  authMode: parseAuthMode(process.env.AUTH_MODE),
  adminPasscode: process.env.ADMIN_PASSCODE || "gemini-vids",
  mcpApiToken: process.env.MCP_API_TOKEN || "",
  dataDir,
  vidsMcpDir,
  vidsMcpEntry: resolve(vidsMcpDir, "dist", "index.js"),
  vidsHomeDir,
  vidsOutputDir,
  vidsProfileDir,
  vidsCdpPort: Number(process.env.VIDS_MCP_CDP_PORT || 9333),
  vidsChromePath: process.env.VIDS_MCP_CHROME || "",
  novncTarget: (process.env.NOVNC_TARGET || "http://127.0.0.1:6080").replace(/\/+$/, ""),
  autoSetupVidsMcp: (process.env.AUTO_SETUP_VIDS_MCP ?? "true").toLowerCase() !== "false",
  legacyVidsHomeDir: resolve(homedir(), ".vids-mcp"),
  legacyVidsOutputDir: resolve(homedir(), "vids-mcp-out"),
  // GitHub Codespaces detection
  codespaceName,
  codespaceDomain,
  codespacePublicUrl,
  isCodespaces: Boolean(codespaceName),
  // Cloudflare Tunnel (HTTPS Streamable HTTP MCP alternate entry)
  enableCloudflareTunnel: (process.env.ENABLE_CLOUDFLARE_TUNNEL ?? "false").toLowerCase() === "true",
  cloudflareTunnelToken: (process.env.CLOUDFLARE_TUNNEL_TOKEN || "").trim(),
  cloudflareTunnelUrl: (process.env.CLOUDFLARE_TUNNEL_URL || "").replace(/\/+$/, ""),
  cloudflaredBin: (process.env.CLOUDFLARED_BIN || "cloudflared").trim(),
} as const;

const ALWAYS_HTTPS_SUFFIXES = [
  ".app.github.dev",
  ".githubpreview.dev",
  ".trycloudflare.com",
  ".onrender.com",
  ".up.railway.app",
  ".fly.dev",
  ".run.app",
];

/**
 * Resolves the externally reachable HTTPS base URL for this request,
 * honoring PUBLIC_BASE_URL and reverse-proxy headers (Codespaces, Cloudflare Tunnel, Render, Railway, Fly.io, Cloud Run).
 */
export function resolveBaseUrl(req?: {
  protocol?: string;
  headers?: Record<string, string | string[] | undefined>;
  get?: (name: string) => string | undefined;
}): string {
  if (config.publicBaseUrl) return config.publicBaseUrl;
  if (!req) return `http://localhost:${config.port}`;

  const header = (name: string): string => {
    const val = req.get?.(name) ?? req.headers?.[name.toLowerCase()];
    if (Array.isArray(val)) return val[0] ?? "";
    return val ?? "";
  };

  const forwardedHost = header("x-forwarded-host").split(",")[0]?.trim();
  const host = forwardedHost || header("host") || `localhost:${config.port}`;
  const hostNoPort = host.split(":")[0]?.toLowerCase() ?? "";
  const isLocal = hostNoPort === "localhost" || hostNoPort === "127.0.0.1" || hostNoPort === "::1";
  const forceHttps = ALWAYS_HTTPS_SUFFIXES.some((suffix) => hostNoPort.endsWith(suffix));

  const forwardedProto = header("x-forwarded-proto").split(",")[0]?.trim().toLowerCase();
  const proto = forceHttps ? "https" : forwardedProto || (isLocal ? req.protocol || "http" : "https");
  return `${proto}://${host}`;
}
