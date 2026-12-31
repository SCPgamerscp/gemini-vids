import { spawn, spawnSync } from "node:child_process";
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

interface CdpPageTarget {
  id: string;
  type?: string;
  title?: string;
  url?: string;
  webSocketDebuggerUrl?: string;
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

function getDisplayEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  if (!env.DISPLAY && process.platform === "linux") {
    env.DISPLAY = ":99";
  }
  return env;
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
    const rawTabs = (listRes.ok ? await listRes.json() : []) as CdpPageTarget[];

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

  const child = spawn(chromePath, args, {
    detached: true,
    stdio: "ignore",
    env: getDisplayEnv(),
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

async function listPageTargets(): Promise<CdpPageTarget[]> {
  const cdpBase = `http://127.0.0.1:${config.vidsCdpPort}`;
  const listRes = await fetch(`${cdpBase}/json/list`, { signal: AbortSignal.timeout(2000) });
  if (!listRes.ok) {
    throw new Error("Chrome が起動していません。先に「Chromeを起動」を実行してください。");
  }
  const targets = (await listRes.json()) as CdpPageTarget[];
  return targets.filter((t) => t.type === "page" && Boolean(t.webSocketDebuggerUrl));
}

/**
 * Picks the tab currently focused by the user (preferring a tab with an active input element),
 * falling back to Google Sign-In, Google Vids, or the first open page tab.
 */
async function findActivePageTarget(): Promise<CdpPageTarget> {
  const pages = await listPageTargets();
  if (pages.length === 0) {
    throw new Error("操作可能なChromeタブが見つかりませんでした。");
  }
  if (pages.length === 1) return pages[0];

  const scored = await Promise.all(
    pages.map(async (p, idx) => {
      let score = 0;
      try {
        const evalRes = await cdpCall<{ result?: { value?: number } }>(p.webSocketDebuggerUrl!, "Runtime.evaluate", {
          expression: `(() => {
            const focused = document.hasFocus();
            const el = document.activeElement;
            const isInput = el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable || el.tagName === "IFRAME");
            return (focused ? 10 : 0) + (isInput ? 5 : 0);
          })()`,
          returnByValue: true,
        });
        score = Number(evalRes?.result?.value ?? 0);
      } catch {
        score = 0;
      }
      if (/accounts\.google\.com/i.test(p.url ?? "")) score += 3;
      else if (/docs\.google\.com\/videos/i.test(p.url ?? "")) score += 2;
      return { page: p, score, idx };
    }),
  );

  scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
  return scored[0].page;
}

/**
 * Captures a PNG screenshot of the currently active Google Vids tab via Chrome DevTools Protocol
 * and saves it into VIDS_MCP_HOME so the Web Dashboard can render it live.
 */
export async function captureVidsTabScreenshot(): Promise<{ path: string; url: string; tabUrl: string }> {
  const pages = await listPageTargets();
  const target =
    pages.find((t) => /^https:\/\/docs\.google\.com\/videos\//.test(t.url ?? "")) ??
    pages[0];

  if (!target?.webSocketDebuggerUrl) {
    throw new Error("キャプチャ可能なChromeタブが見つかりませんでした。");
  }

  const res = await cdpCall<{ data?: string }>(target.webSocketDebuggerUrl, "Page.captureScreenshot", {
    format: "png",
  });
  if (!res?.data) {
    throw new Error("スクリーンショットの取得に失敗しました。");
  }

  const filename = `live-vids-${Date.now()}.png`;
  const filePath = join(config.vidsHomeDir, filename);
  writeFileSync(filePath, Buffer.from(res.data, "base64"));

  const assetId = activityStore.registerAssetPath(filePath);
  const url = `/api/media/${assetId}`;
  activityStore.emitEvent("screenshot_added", { url, name: filename, tabUrl: target.url ?? "" });
  return { path: filePath, url, tabUrl: target.url ?? "" };
}

/**
 * Sets the X11 CLIPBOARD and PRIMARY selections via xclip (when running inside Linux/Docker).
 * Never logs the clipboard text so passwords and 2FA codes stay private.
 */
export function setX11Clipboard(text: string): boolean {
  if (process.platform !== "linux") return false;
  let ok = false;
  for (const selection of ["clipboard", "primary"] as const) {
    try {
      const res = spawnSync("xclip", ["-selection", selection, "-in"], {
        input: text,
        encoding: "utf8",
        env: getDisplayEnv(),
        timeout: 2000,
      });
      if (res.status === 0) ok = true;
    } catch {
      // xclip not installed or display unavailable
    }
  }
  return ok;
}

export function getX11Clipboard(): string | null {
  if (process.platform !== "linux") return null;
  for (const selection of ["clipboard", "primary"] as const) {
    try {
      const res = spawnSync("xclip", ["-selection", selection, "-out"], {
        encoding: "utf8",
        env: getDisplayEnv(),
        timeout: 2000,
      });
      if (res.status === 0 && typeof res.stdout === "string" && res.stdout.length > 0) {
        return res.stdout;
      }
    } catch {
      // ignore
    }
  }
  return null;
}

function sendXdotoolKey(keySpec: string): boolean {
  if (process.platform !== "linux") return false;
  try {
    const res = spawnSync("xdotool", ["key", "--clearmodifiers", keySpec], {
      env: getDisplayEnv(),
      timeout: 2000,
    });
    return res.status === 0;
  } catch {
    return false;
  }
}

/**
 * Inserts text directly into the currently focused field in remote Chrome via CDP `Input.insertText`
 * (works on PC and mobile without X11 clipboard issues, supports UTF-8 / passwords / 2FA codes),
 * and also syncs X11 clipboard when xclip is available.
 */
export async function pasteTextToChrome(
  text: string,
  options: { pressEnter?: boolean; clipboardOnly?: boolean } = {},
): Promise<{ method: "cdp" | "x11_clipboard" | "xdotool"; clipboardSynced: boolean; tabUrl?: string }> {
  const clipboardSynced = setX11Clipboard(text);

  if (options.clipboardOnly) {
    if (!clipboardSynced) {
      throw new Error(
        "X11 クリップボードツール (xclip) が未導入です。「そのまま入力 (貼り付け)」ボタンを使うとコンテナ再ビルド不要で入力できます。",
      );
    }
    return { method: "x11_clipboard", clipboardSynced: true };
  }

  try {
    const target = await findActivePageTarget();
    await cdpCall(target.webSocketDebuggerUrl!, "Input.insertText", { text });
    if (options.pressEnter) {
      await dispatchEnterKey(target.webSocketDebuggerUrl!);
    }
    return { method: "cdp", clipboardSynced, tabUrl: target.url };
  } catch (cdpErr) {
    // Fallback to X11 clipboard + Ctrl+V via xdotool (e.g. if Chrome address bar has focus)
    if (clipboardSynced && sendXdotoolKey("ctrl+v")) {
      if (options.pressEnter) sendXdotoolKey("Return");
      return { method: "xdotool", clipboardSynced: true };
    }
    throw cdpErr;
  }
}

export type ChromeShortcutAction = "enter" | "select_all_clear" | "ctrl_v" | "ctrl_c";

export async function sendChromeShortcut(action: ChromeShortcutAction): Promise<{ ok: boolean; action: ChromeShortcutAction }> {
  if (action === "ctrl_v") {
    const x11Text = getX11Clipboard();
    if (x11Text) {
      await pasteTextToChrome(x11Text, { pressEnter: false });
      return { ok: true, action };
    }
    if (sendXdotoolKey("ctrl+v")) {
      return { ok: true, action };
    }
    throw new Error("リモート側のクリップボードが空です。上の入力欄に貼ってから「リモートChromeへ入力」を押してください。");
  }

  const target = await findActivePageTarget();
  const wsUrl = target.webSocketDebuggerUrl!;

  if (action === "enter") {
    await dispatchEnterKey(wsUrl);
    return { ok: true, action };
  }

  if (action === "select_all_clear") {
    // Ctrl+A then Backspace via CDP
    await cdpCall(wsUrl, "Input.dispatchKeyEvent", {
      type: "keyDown",
      modifiers: 2, // Ctrl
      windowsVirtualKeyCode: 65,
      key: "a",
      code: "KeyA",
    });
    await cdpCall(wsUrl, "Input.dispatchKeyEvent", {
      type: "keyUp",
      modifiers: 2,
      windowsVirtualKeyCode: 65,
      key: "a",
      code: "KeyA",
    });
    await cdpCall(wsUrl, "Input.dispatchKeyEvent", {
      type: "keyDown",
      windowsVirtualKeyCode: 8,
      key: "Backspace",
      code: "Backspace",
    });
    await cdpCall(wsUrl, "Input.dispatchKeyEvent", {
      type: "keyUp",
      windowsVirtualKeyCode: 8,
      key: "Backspace",
      code: "Backspace",
    });
    return { ok: true, action };
  }

  if (action === "ctrl_c") {
    sendXdotoolKey("ctrl+c");
    return { ok: true, action };
  }

  return { ok: false, action };
}

/**
 * Reads text from the remote Chrome environment (X11 clipboard first, falling back to
 * the currently selected text in the active Chrome tab) so users can copy out of remote Chrome.
 */
export async function readFromRemoteChrome(): Promise<{ text: string; source: "x11_clipboard" | "chrome_selection" | "empty" }> {
  const x11 = getX11Clipboard();
  if (x11) {
    return { text: x11, source: "x11_clipboard" };
  }

  try {
    const target = await findActivePageTarget();
    const evalRes = await cdpCall<{ result?: { value?: string } }>(target.webSocketDebuggerUrl!, "Runtime.evaluate", {
      expression: `(() => {
        const sel = window.getSelection ? String(window.getSelection()) : "";
        if (sel) return sel;
        const el = document.activeElement;
        if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA") && el.type !== "password") {
          const start = el.selectionStart ?? 0;
          const end = el.selectionEnd ?? 0;
          if (end > start) return String(el.value || "").slice(start, end);
        }
        return "";
      })()`,
      returnByValue: true,
    });
    const text = String(evalRes?.result?.value ?? "");
    if (text) return { text, source: "chrome_selection" };
  } catch {
    // ignore
  }

  return { text: "", source: "empty" };
}

async function dispatchEnterKey(wsUrl: string): Promise<void> {
  await cdpCall(wsUrl, "Input.dispatchKeyEvent", {
    type: "rawKeyDown",
    windowsVirtualKeyCode: 13,
    nativeVirtualKeyCode: 13,
    key: "Enter",
    code: "Enter",
  });
  await cdpCall(wsUrl, "Input.dispatchKeyEvent", {
    type: "char",
    text: "\r",
    unmodifiedText: "\r",
  });
  await cdpCall(wsUrl, "Input.dispatchKeyEvent", {
    type: "keyUp",
    windowsVirtualKeyCode: 13,
    nativeVirtualKeyCode: 13,
    key: "Enter",
    code: "Enter",
  });
}

async function cdpCall<T = Record<string, unknown>>(
  wsUrl: string,
  method: string,
  params: Record<string, unknown> = {},
): Promise<T> {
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
          result?: T;
          error?: { message?: string };
        };
        if (msg.id !== 1) return;
        clearTimeout(timer);
        ws.close();
        if (msg.error) {
          rejectPromise(new Error(msg.error.message ?? "CDP error"));
        } else {
          resolvePromise((msg.result ?? {}) as T);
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
