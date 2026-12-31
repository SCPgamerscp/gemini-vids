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

export interface PasteResult {
  method: "cdp_insertText" | "cdp_dom_fallback" | "x11_clipboard" | "xdotool";
  verified: boolean;
  clipboardSynced: boolean;
  field?: string;
  tabTitle?: string;
  tabUrl?: string;
}

interface CdpPageTarget {
  id: string;
  type?: string;
  title?: string;
  url?: string;
  webSocketDebuggerUrl?: string;
}

type CdpSender = <T = Record<string, unknown>>(method: string, params?: Record<string, unknown>) => Promise<T>;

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
  let listRes: Response;
  try {
    listRes = await fetch(`${cdpBase}/json/list`, { signal: AbortSignal.timeout(2000) });
  } catch {
    throw new Error("Chrome が起動していません。先に「Chromeを起動」ボタンを押してください。");
  }
  if (!listRes.ok) {
    throw new Error("Chrome が起動していません。先に「Chromeを起動」ボタンを押してください。");
  }
  const targets = (await listRes.json()) as CdpPageTarget[];
  return targets.filter((t) => t.type === "page" && Boolean(t.webSocketDebuggerUrl));
}

const INSPECT_TAB_EXPRESSION = `(() => {
  const NON_TEXT = new Set(["button","submit","reset","checkbox","radio","file","hidden","image","range","color"]);
  const isEditable = (el) => {
    if (!el || el.disabled || el.readOnly) return false;
    if (el.isContentEditable) return true;
    if (el.tagName === "TEXTAREA") return true;
    if (el.tagName === "INPUT") {
      const t = (el.type || "text").toLowerCase();
      return !NON_TEXT.has(t);
    }
    return false;
  };
  const isVisible = (el) => {
    if (!el || !el.getBoundingClientRect) return false;
    const st = getComputedStyle(el);
    if (st.visibility === "hidden" || st.display === "none" || Number(st.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 4 && r.height > 4;
  };
  const focused = document.hasFocus();
  let active = document.activeElement;
  while (active && active.shadowRoot && active.shadowRoot.activeElement) {
    active = active.shadowRoot.activeElement;
  }
  const activeEditable = isEditable(active) && isVisible(active);
  const activeIframe = Boolean(active && active.tagName === "IFRAME");
  const hasVisibleInput = Array.from(document.querySelectorAll("input, textarea, [contenteditable='true'], [contenteditable='']")).some((el) => isEditable(el) && isVisible(el));
  return { focused, activeEditable, activeIframe, hasVisibleInput };
})()`;

/**
 * Picks the best target tab (preferring a tab with focus + active input, or visible login inputs).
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
      const url = p.url ?? "";
      if (/^(chrome|devtools|about):/i.test(url)) score -= 20;
      if (/accounts\.google\.com/i.test(url)) score += 6;
      else if (/docs\.google\.com\/videos/i.test(url)) score += 4;

      try {
        const res = await withCdpSession(p.webSocketDebuggerUrl!, (send) =>
          send<{ result?: { value?: { focused?: boolean; activeEditable?: boolean; activeIframe?: boolean; hasVisibleInput?: boolean } } }>(
            "Runtime.evaluate",
            { expression: INSPECT_TAB_EXPRESSION, returnByValue: true },
          ),
        );
        const info = res?.result?.value;
        if (info?.focused) score += 20;
        if (info?.activeEditable) score += 15;
        if (info?.activeIframe) score += 10;
        if (info?.hasVisibleInput) score += 8;
      } catch {
        // ignore inspection failure
      }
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

  const res = await withCdpSession(target.webSocketDebuggerUrl, (send) =>
    send<{ data?: string }>("Page.captureScreenshot", { format: "png" }),
  );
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
 * Sets X11 CLIPBOARD and PRIMARY selections via xclip WITHOUT hanging on daemonized stdout/stderr pipes.
 * Never logs the clipboard text so passwords and 2FA codes stay private.
 */
export function setX11Clipboard(text: string): boolean {
  if (process.platform !== "linux") return false;
  let ok = false;
  for (const selection of ["clipboard", "primary"] as const) {
    try {
      const res = spawnSync("xclip", ["-selection", selection, "-in"], {
        input: text,
        stdio: ["pipe", "ignore", "ignore"],
        env: getDisplayEnv(),
        timeout: 800,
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
        stdio: ["ignore", "pipe", "ignore"],
        env: getDisplayEnv(),
        timeout: 800,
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
      stdio: ["ignore", "ignore", "ignore"],
      env: getDisplayEnv(),
      timeout: 1500,
    });
    return res.status === 0;
  } catch {
    return false;
  }
}

const ENSURE_FOCUS_EXPRESSION = `(() => {
  const NON_TEXT = new Set(["button","submit","reset","checkbox","radio","file","hidden","image","range","color"]);
  const isEditable = (el) => {
    if (!el || el.disabled || el.readOnly) return false;
    if (el.isContentEditable) return true;
    if (el.tagName === "TEXTAREA") return true;
    if (el.tagName === "INPUT") {
      const t = (el.type || "text").toLowerCase();
      return !NON_TEXT.has(t);
    }
    return false;
  };
  const isVisible = (el) => {
    if (!el || !el.getBoundingClientRect) return false;
    const st = getComputedStyle(el);
    if (st.visibility === "hidden" || st.display === "none" || Number(st.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 4 && r.height > 4;
  };
  const getLength = (el) => {
    if (!el) return 0;
    if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") return String(el.value || "").length;
    return String(el.textContent || "").length;
  };
  const describe = (el) => {
    if (!el) return "";
    const tag = el.tagName.toLowerCase();
    const t = el.type ? "[type=" + el.type + "]" : "";
    const name = el.name ? "[name=" + el.name + "]" : "";
    return tag + t + name;
  };

  // 1. Check current activeElement (piercing shadow DOM and same-origin iframes)
  let cur = document.activeElement;
  let inCrossOriginIframe = false;
  for (let depth = 0; depth < 6 && cur; depth++) {
    if (cur.shadowRoot && cur.shadowRoot.activeElement) {
      cur = cur.shadowRoot.activeElement;
      continue;
    }
    if (cur.tagName === "IFRAME") {
      try {
        if (cur.contentDocument && cur.contentDocument.activeElement) {
          cur = cur.contentDocument.activeElement;
          continue;
        }
      } catch {
        inCrossOriginIframe = true;
      }
    }
    break;
  }

  if (isEditable(cur) && isVisible(cur)) {
    window.__gvLastTarget = cur;
    cur.focus();
    return { found: true, autoFocused: false, inCrossOriginIframe: false, field: describe(cur), beforeLen: getLength(cur) };
  }

  if (inCrossOriginIframe) {
    return { found: false, autoFocused: false, inCrossOriginIframe: true, field: "iframe", beforeLen: 0 };
  }

  // 2. Auto-discover the best visible editable input (including Shadow DOM & same-origin iframes)
  const candidates = [];
  const collect = (root) => {
    if (!root || !root.querySelectorAll) return;
    for (const el of root.querySelectorAll("input, textarea, [contenteditable='true'], [contenteditable='']")) {
      if (isEditable(el) && isVisible(el)) candidates.push(el);
    }
    for (const host of root.querySelectorAll("*")) {
      if (host.shadowRoot) collect(host.shadowRoot);
      if (host.tagName === "IFRAME") {
        try {
          if (host.contentDocument) collect(host.contentDocument);
        } catch {
          // ignore cross-origin
        }
      }
    }
  };
  collect(document);

  if (candidates.length === 0) {
    return { found: false, autoFocused: false, inCrossOriginIframe: false, field: "", beforeLen: 0 };
  }

  const priority = (el) => {
    if (el.tagName === "INPUT") {
      const t = (el.type || "text").toLowerCase();
      const n = (el.name || el.id || "").toLowerCase();
      if (t === "password") return 100;
      if (t === "email" || n.includes("identifier") || n.includes("email")) return 95;
      if (t === "tel" || n.includes("pin") || n.includes("otp") || n.includes("code")) return 90;
      if (t === "text" || t === "search") return 70;
      return 60;
    }
    if (el.tagName === "TEXTAREA") return 50;
    return 40;
  };

  candidates.sort((a, b) => priority(b) - priority(a));
  const best = candidates[0];
  best.scrollIntoView({ block: "center", inline: "nearest" });
  best.focus();
  if ((best.tagName === "INPUT" || best.tagName === "TEXTAREA") && typeof best.setSelectionRange === "function") {
    try {
      const len = String(best.value || "").length;
      best.setSelectionRange(len, len);
    } catch {
      // some input types (email/number) disallow setSelectionRange
    }
  }
  window.__gvLastTarget = best;
  return { found: true, autoFocused: true, inCrossOriginIframe: false, field: describe(best), beforeLen: getLength(best) };
})()`;

const READ_TARGET_LEN_EXPRESSION = `(() => {
  const el = window.__gvLastTarget || document.activeElement;
  if (!el) return -1;
  if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") return String(el.value || "").length;
  return String(el.textContent || "").length;
})()`;

function buildDomInsertFallbackExpression(text: string): string {
  const serialized = JSON.stringify(text);
  return `(() => {
    const text = ${serialized};
    const el = window.__gvLastTarget || document.activeElement;
    if (!el) return { ok: false, len: -1 };
    el.focus();
    const getLen = () => (el.tagName === "INPUT" || el.tagName === "TEXTAREA") ? String(el.value || "").length : String(el.textContent || "").length;
    const before = getLen();
    try {
      document.execCommand("insertText", false, text);
    } catch {}
    if (getLen() > before) {
      return { ok: true, len: getLen() };
    }
    if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
      const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      const nextVal = String(el.value || "") + text;
      if (setter) setter.call(el, nextVal);
      else el.value = nextVal;
      el.dispatchEvent(new InputEvent("input", { bubbles: true, cancelable: false, inputType: "insertText", data: text }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return { ok: getLen() > before, len: getLen() };
    }
    if (el.isContentEditable) {
      el.textContent = String(el.textContent || "") + text;
      el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
      return { ok: getLen() > before, len: getLen() };
    }
    return { ok: false, len: getLen() };
  })()`;
}

/**
 * Inserts text directly into remote Chrome with Page.bringToFront, automatic visible-input focus,
 * CDP Input.insertText, length verification, and React/Google-Wiz-safe DOM fallback.
 */
export async function pasteTextToChrome(
  text: string,
  options: { pressEnter?: boolean; clipboardOnly?: boolean } = {},
): Promise<PasteResult> {
  const clipboardSynced = setX11Clipboard(text);

  if (options.clipboardOnly) {
    if (!clipboardSynced) {
      throw new Error(
        "X11 クリップボードツール (xclip) が未導入です。「リモートChromeへ入力」ボタンを使うと再ビルド不要で入力できます。",
      );
    }
    return { method: "x11_clipboard", verified: true, clipboardSynced: true };
  }

  const target = await findActivePageTarget();

  return withCdpSession(target.webSocketDebuggerUrl!, async (send) => {
    // Ensure tab is active in Chromium renderer before dispatching input
    await send("Page.bringToFront").catch(() => undefined);

    const focusEval = await send<{
      result?: {
        value?: {
          found: boolean;
          autoFocused: boolean;
          inCrossOriginIframe: boolean;
          field: string;
          beforeLen: number;
        };
      };
    }>("Runtime.evaluate", {
      expression: ENSURE_FOCUS_EXPRESSION,
      returnByValue: true,
      userGesture: true,
    });

    const focusInfo = focusEval?.result?.value ?? {
      found: false,
      autoFocused: false,
      inCrossOriginIframe: false,
      field: "",
      beforeLen: 0,
    };

    if (!focusInfo.found && !focusInfo.inCrossOriginIframe) {
      // No editable field in webpage — try xdotool Ctrl+V if X11 clipboard was synced (e.g. Chrome address bar)
      if (clipboardSynced && sendXdotoolKey("ctrl+v")) {
        if (options.pressEnter) sendXdotoolKey("Return");
        return {
          method: "xdotool",
          verified: false,
          clipboardSynced: true,
          field: "X11 active window",
          tabTitle: target.title,
          tabUrl: target.url,
        };
      }
      throw new Error(
        `対象タブ（${target.title || target.url || "Chrome"}）に入力欄が見つかりませんでした。リモートChrome内で入力欄をクリックするか、「URLを開く」で移動してください。`,
      );
    }

    // Primary method: native CDP Input.insertText
    await send("Input.insertText", { text });

    let method: PasteResult["method"] = "cdp_insertText";
    let verified = focusInfo.inCrossOriginIframe;

    if (focusInfo.found) {
      const afterEval = await send<{ result?: { value?: number } }>("Runtime.evaluate", {
        expression: READ_TARGET_LEN_EXPRESSION,
        returnByValue: true,
      });
      const afterLen = Number(afterEval?.result?.value ?? -1);
      if (afterLen > focusInfo.beforeLen) {
        verified = true;
      } else {
        // Fallback: execCommand / native prototype value setter + InputEvent
        const fbEval = await send<{ result?: { value?: { ok: boolean; len: number } } }>("Runtime.evaluate", {
          expression: buildDomInsertFallbackExpression(text),
          returnByValue: true,
          userGesture: true,
        });
        if (fbEval?.result?.value?.ok) {
          method = "cdp_dom_fallback";
          verified = true;
        } else {
          throw new Error(
            `対象要素 (${focusInfo.field || "input"}) への文字反映を確認できませんでした。リモートChrome画面で入力欄を直接クリックしてから再度お試しください。`,
          );
        }
      }
    }

    if (options.pressEnter) {
      await dispatchEnterKey(send);
    }

    return {
      method,
      verified,
      clipboardSynced,
      field: focusInfo.field,
      tabTitle: target.title,
      tabUrl: target.url,
    };
  });
}

export async function navigateChromeUrl(rawUrl: string): Promise<{ ok: boolean; url: string }> {
  const trimmed = rawUrl.trim();
  if (!trimmed) throw new Error("URL を入力してください。");
  const url = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    new URL(url);
  } catch {
    throw new Error(`有効な URL ではありません: ${trimmed}`);
  }

  const target = await findActivePageTarget();
  await withCdpSession(target.webSocketDebuggerUrl!, async (send) => {
    await send("Page.bringToFront").catch(() => undefined);
    await send("Page.navigate", { url });
  });
  return { ok: true, url };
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

  if (action === "enter") {
    await withCdpSession(target.webSocketDebuggerUrl!, async (send) => {
      await send("Page.bringToFront").catch(() => undefined);
      await dispatchEnterKey(send);
    });
    return { ok: true, action };
  }

  if (action === "select_all_clear") {
    await withCdpSession(target.webSocketDebuggerUrl!, async (send) => {
      await send("Page.bringToFront").catch(() => undefined);
      await send("Runtime.evaluate", {
        expression: ENSURE_FOCUS_EXPRESSION,
        returnByValue: true,
        userGesture: true,
      }).catch(() => undefined);

      await send("Input.dispatchKeyEvent", {
        type: "keyDown",
        modifiers: 2, // Ctrl
        windowsVirtualKeyCode: 65,
        key: "a",
        code: "KeyA",
      });
      await send("Input.dispatchKeyEvent", {
        type: "keyUp",
        modifiers: 2,
        windowsVirtualKeyCode: 65,
        key: "a",
        code: "KeyA",
      });
      await send("Input.dispatchKeyEvent", {
        type: "keyDown",
        windowsVirtualKeyCode: 8,
        key: "Backspace",
        code: "Backspace",
      });
      await send("Input.dispatchKeyEvent", {
        type: "keyUp",
        windowsVirtualKeyCode: 8,
        key: "Backspace",
        code: "Backspace",
      });
      // Also clear programmatically if value remains
      await send("Runtime.evaluate", {
        expression: `(() => {
          const el = window.__gvLastTarget || document.activeElement;
          if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA") && el.value) {
            const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
            if (setter) setter.call(el, "");
            else el.value = "";
            el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "deleteContentBackward" }));
            el.dispatchEvent(new Event("change", { bubbles: true }));
          }
        })()`,
        userGesture: true,
      }).catch(() => undefined);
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
    const evalRes = await withCdpSession(target.webSocketDebuggerUrl!, (send) =>
      send<{ result?: { value?: string } }>("Runtime.evaluate", {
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
      }),
    );
    const text = String(evalRes?.result?.value ?? "");
    if (text) return { text, source: "chrome_selection" };
  } catch {
    // ignore
  }

  return { text: "", source: "empty" };
}

async function dispatchEnterKey(send: CdpSender): Promise<void> {
  await send("Input.dispatchKeyEvent", {
    type: "rawKeyDown",
    windowsVirtualKeyCode: 13,
    nativeVirtualKeyCode: 13,
    key: "Enter",
    code: "Enter",
  });
  await send("Input.dispatchKeyEvent", {
    type: "char",
    text: "\r",
    unmodifiedText: "\r",
  });
  await send("Input.dispatchKeyEvent", {
    type: "keyUp",
    windowsVirtualKeyCode: 13,
    nativeVirtualKeyCode: 13,
    key: "Enter",
    code: "Enter",
  });
}

async function withCdpSession<T>(wsUrl: string, fn: (send: CdpSender) => Promise<T>): Promise<T> {
  return new Promise<T>((resolveSession, rejectSession) => {
    const ws = new WebSocket(wsUrl);
    let nextId = 1;
    const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();

    const cleanup = () => {
      for (const [, p] of pending) {
        clearTimeout(p.timer);
        p.reject(new Error("CDP session closed"));
      }
      pending.clear();
      try {
        ws.close();
      } catch {
        // ignore
      }
    };

    const connectTimer = setTimeout(() => {
      cleanup();
      rejectSession(new Error("CDP WebSocket 接続がタイムアウトしました。"));
    }, 5000);

    const send: CdpSender = <R = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}) =>
      new Promise<R>((res, rej) => {
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          rej(new Error(`CDP timeout calling ${method}`));
        }, 8000);
        pending.set(id, { resolve: res as (v: unknown) => void, reject: rej, timer });
        ws.send(JSON.stringify({ id, method, params }));
      });

    ws.addEventListener("open", async () => {
      clearTimeout(connectTimer);
      try {
        const out = await fn(send);
        cleanup();
        resolveSession(out);
      } catch (err) {
        cleanup();
        rejectSession(err);
      }
    });

    ws.addEventListener("message", (event) => {
      try {
        const msg = JSON.parse(String(event.data)) as {
          id?: number;
          result?: unknown;
          error?: { message?: string };
        };
        if (typeof msg.id !== "number") return;
        const entry = pending.get(msg.id);
        if (!entry) return;
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(new Error(msg.error.message ?? "CDP error"));
        } else {
          entry.resolve(msg.result ?? {});
        }
      } catch {
        // ignore unrelated CDP events
      }
    });

    ws.addEventListener("error", () => {
      clearTimeout(connectTimer);
      cleanup();
      rejectSession(new Error("CDP WebSocket 接続エラー（Chrome を再起動してみてください）。"));
    });
  });
}
