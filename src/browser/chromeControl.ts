import { spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "../config.js";
import { activityStore } from "../events/activityStore.js";

const VIDS_HOME_URL = "https://docs.google.com/videos/u/0/?hl=en";

const CHROME_CANDIDATES = [
  config.vidsChromePath,
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
].filter((p): p is string => Boolean(p));

export interface ChromeStatus {
  cdpAlive: boolean;
  cdpPort: number;
  chromePath: string | null;
  novncAvailable: boolean;
  tabs: Array<{ id: string; title: string; url: string; type: string }>;
  vidsTabUrl: string | null;
  signedInLikely: boolean;
}

export function findChromeExecutable(): string | null {
  return CHROME_CANDIDATES.find((p) => existsSync(p)) ?? null;
}

export async function isNovncReachable(): Promise<boolean> {
  try {
    const res = await fetch(`${config.novncTarget}/`, { signal: AbortSignal.timeout(1200) });
    return res.ok || res.status === 301 || res.status === 302;
  } catch {
    return false;
  }
}

export async function getChromeStatus(): Promise<ChromeStatus> {
  const cdpBase = `http://127.0.0.1:${config.vidsCdpPort}`;
  const chromePath = findChromeExecutable();
  const novncAvailable = await isNovncReachable();

  try {
    const verRes = await fetch(`${cdpBase}/json/version`, { signal: AbortSignal.timeout(1200) });
    if (!verRes.ok) {
      return { cdpAlive: false, cdpPort: config.vidsCdpPort, chromePath, novncAvailable, tabs: [], vidsTabUrl: null, signedInLikely: false };
    }
    const listRes = await fetch(`${cdpBase}/json/list`, { signal: AbortSignal.timeout(1500) });
    const rawTabs = (listRes.ok ? await listRes.json() : []) as Array<{
      id: string;
      title?: string;
      url?: string;
      type?: string;
    }>;

    const tabs = rawTabs
      .filter((t) => t.type === "page")
      .map((t) => ({ id: t.id, title: t.title ?? "", url: t.url ?? "", type: t.type ?? "page" }));

    const vidsTab =
      tabs.find((t) => /^https:\/\/docs\.google\.com\/videos\//.test(t.url)) ??
      tabs.find((t) => /accounts\.google\.com/.test(t.url)) ??
      null;

    const signedInLikely = Boolean(vidsTab && /^https:\/\/docs\.google\.com\/videos\//.test(vidsTab.url));

    return {
      cdpAlive: true,
      cdpPort: config.vidsCdpPort,
      chromePath,
      novncAvailable,
      tabs,
      vidsTabUrl: vidsTab?.url ?? null,
      signedInLikely,
    };
  } catch {
    return { cdpAlive: false, cdpPort: config.vidsCdpPort, chromePath, novncAvailable, tabs: [], vidsTabUrl: null, signedInLikely: false };
  }
}

export async function launchChromeForVids(): Promise<ChromeStatus> {
  const current = await getChromeStatus();
  if (current.cdpAlive) return current;

  const chromePath = findChromeExecutable();
  if (!chromePath) {
    throw new Error("Chrome / Chromium が見つかりません。Dockerイメージ内、または VIDS_MCP_CHROME を設定して起動してください。");
  }

  mkdirSync(config.vidsProfileDir, { recursive: true });

  const args = [
    `--user-data-dir=${config.vidsProfileDir}`,
    `--remote-debugging-port=${config.vidsCdpPort}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--window-size=1280,800",
    "--window-position=0,0",
  ];

  // Container-friendly flags when running inside Docker/Linux cloud VM
  if (process.platform === "linux") {
    args.push("--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu-sandbox");
  }

  args.push(VIDS_HOME_URL);

  const env = { ...process.env };
  if (!env.DISPLAY && process.platform === "linux") {
    env.DISPLAY = ":99";
  }

  const child = spawn(chromePath, args, {
    detached: true,
    stdio: "ignore",
    env,
  });
  child.unref();

  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 500));
    const st = await getChromeStatus();
    if (st.cdpAlive) {
      activityStore.emitEvent("chrome_status", st);
      return st;
    }
  }

  throw new Error(`Chrome を起動しましたが CDP ポート ${config.vidsCdpPort} に接続できませんでした。`);
}

/**
 * Captures a PNG screenshot of the currently active Google Vids tab via Chrome DevTools Protocol
 * and saves it into VIDS_MCP_HOME so the Web Dashboard can render it live.
 */
export async function captureVidsTabScreenshot(): Promise<{ path: string; url: string; tabUrl: string }> {
  const cdpBase = `http://127.0.0.1:${config.vidsCdpPort}`;
  const listRes = await fetch(`${cdpBase}/json/list`, { signal: AbortSignal.timeout(2000) });
  if (!listRes.ok) {
    throw new Error("Chrome が起動していません。先に「Chromeを起動」を実行してください。");
  }
  const targets = (await listRes.json()) as Array<{
    type?: string;
    url?: string;
    webSocketDebuggerUrl?: string;
  }>;

  const target =
    targets.find((t) => t.type === "page" && /^https:\/\/docs\.google\.com\/videos\//.test(t.url ?? "")) ??
    targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);

  if (!target?.webSocketDebuggerUrl) {
    throw new Error("キャプチャ可能なChromeタブが見つかりませんでした。");
  }

  const pngBase64 = await cdpSendSingleCommand<string>(target.webSocketDebuggerUrl, "Page.captureScreenshot", {
    format: "png",
  });

  const filename = `live-vids-${Date.now()}.png`;
  const filePath = join(config.vidsHomeDir, filename);
  writeFileSync(filePath, Buffer.from(pngBase64, "base64"));

  const assetId = activityStore.registerAssetPath(filePath);
  const url = `/api/media/${assetId}`;
  activityStore.emitEvent("screenshot_added", { url, name: filename, tabUrl: target.url ?? "" });
  return { path: filePath, url, tabUrl: target.url ?? "" };
}

async function cdpSendSingleCommand<T>(wsUrl: string, method: string, params: Record<string, unknown>): Promise<T> {
  return new Promise((resolvePromise, rejectPromise) => {
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => {
      try {
        ws.close();
      } catch {
        // ignore
      }
      rejectPromise(new Error(`CDP timeout calling ${method}`));
    }, 8000);

    ws.addEventListener("open", () => {
      ws.send(JSON.stringify({ id: 1, method, params }));
    });

    ws.addEventListener("message", (event) => {
      try {
        const msg = JSON.parse(String(event.data)) as {
          id?: number;
          result?: { data?: T };
          error?: { message?: string };
        };
        if (msg.id !== 1) return;
        clearTimeout(timer);
        ws.close();
        if (msg.error) {
          rejectPromise(new Error(msg.error.message ?? "CDP error"));
        } else if (msg.result && "data" in msg.result) {
          resolvePromise(msg.result.data as T);
        } else {
          rejectPromise(new Error("Unexpected CDP response"));
        }
      } catch (err) {
        clearTimeout(timer);
        ws.close();
        rejectPromise(err);
      }
    });

    ws.addEventListener("error", () => {
      clearTimeout(timer);
      rejectPromise(new Error("CDP WebSocket error"));
    });
  });
}
