const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

let state = {
  mcpUrl: "",
  status: null,
  plans: [],
  logs: [],
  screenshots: [],
  outputs: [],
  templates: [],
  eventSource: null,
  vncOpen: false,
};

function showToast(msg) {
  const el = $("#toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.add("hidden"), 2600);
}

async function copyText(text, label = "コピーしました") {
  try {
    await navigator.clipboard.writeText(text);
    showToast(label);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
    showToast(label);
  }
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    credentials: "include",
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || data.message || `HTTP ${res.status}`);
  }
  return data;
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatTime(iso) {
  if (!iso) return "";
  try {
    return new Date(iso).toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  } catch {
    return iso;
  }
}

function formatSize(bytes) {
  if (!bytes) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// Tabs
function switchTab(tabName) {
  $$(".tab").forEach((btn) => btn.classList.toggle("active", btn.dataset.tab === tabName));
  $$(".tab-panel").forEach((panel) => panel.classList.toggle("active", panel.id === `tab-${tabName}`));
  if (location.hash !== `#${tabName}`) {
    history.replaceState(null, "", `#${tabName}`);
  }
}

$$(".tab").forEach((btn) => {
  btn.addEventListener("click", () => switchTab(btn.dataset.tab));
});

// Auth Boot
async function boot() {
  const auth = await api("/api/auth/status");
  if (!auth.authenticated) {
    $("#login-screen").classList.remove("hidden");
    $("#app-shell").classList.add("hidden");
    return;
  }
  $("#login-screen").classList.add("hidden");
  $("#app-shell").classList.remove("hidden");
  if (auth.passcodeRequired) {
    $("#logout-btn").classList.remove("hidden");
  }

  const hashTab = location.hash.replace(/^#/, "");
  if (["setup", "plans", "monitor", "templates"].includes(hashTab)) {
    switchTab(hashTab);
  }

  await refreshAll();
  connectSSE();
}

$("#login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const errEl = $("#login-error");
  errEl.classList.add("hidden");
  try {
    await api("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ passcode: $("#login-passcode").value }),
    });
    $("#login-passcode").value = "";
    await boot();
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove("hidden");
  }
});

$("#logout-btn").addEventListener("click", async () => {
  await api("/api/auth/logout", { method: "POST" });
  state.eventSource?.close();
  location.reload();
});

async function refreshAll() {
  await Promise.all([
    loadStatus(),
    loadPlans(),
    loadLogs(),
    loadScreenshots(),
    loadOutputs(),
    loadTemplates(),
  ]);
}

async function loadStatus() {
  try {
    const s = await api("/api/status");
    state.status = s;
    state.mcpUrl = s.mcpUrl;
    $("#mcp-url-display").textContent = s.mcpUrl;

    const authMap = { oauth: "OAuth 2.1 (推奨)", token: "Bearerトークン", none: "認証なし (テスト)" };
    $("#auth-mode-pill").textContent = authMap[s.authMode] || s.authMode;

    const bridgePill = $("#bridge-pill");
    if (s.bridge.connected) {
      bridgePill.textContent = `vids-mcp 接続済 (${s.bridge.toolCount})`;
      bridgePill.className = "pill ok";
    } else {
      bridgePill.textContent = "vids-mcp 待機中";
      bridgePill.className = "pill warn";
    }

    $("#stat-tools").textContent = `${(s.bridge.toolCount || 0) + 6}`;
    $("#stat-clients").textContent = `${s.oauth.registeredClients} 件`;
    $("#stat-chrome").textContent = s.chrome.cdpAlive ? "起動中" : "停止中";

    const loginPill = $("#vids-login-pill");
    if (s.chrome.signedInLikely) {
      loginPill.textContent = "Google Vids ログイン済";
      loginPill.className = "pill ok";
    } else if (s.chrome.cdpAlive) {
      loginPill.textContent = "Chrome起動中 (要ログイン)";
      loginPill.className = "pill warn";
    } else {
      loginPill.textContent = "Chrome未起動";
      loginPill.className = "pill muted";
    }

    $("#vnc-unavailable").classList.toggle("hidden", Boolean(s.chrome.novncAvailable));
  } catch (err) {
    console.error("Failed to load status:", err);
  }
}

async function loadPlans() {
  const data = await api("/api/plans");
  state.plans = data.plans || [];
  renderPlans();
}

function renderPlans() {
  const pendingCount = state.plans.filter((p) => p.status === "pending_approval").length;
  const badge = $("#pending-badge");
  badge.textContent = String(pendingCount);
  badge.classList.toggle("hidden", pendingCount === 0);

  const root = $("#plans-list");
  if (state.plans.length === 0) {
    root.innerHTML = `<div class="empty-state">まだ編集プランはありません。Geminiアプリ（Web / スマホ）から「テンプレートを使って動画プランを提案して」と話しかけると、承認待ちプランがここに表示されます。</div>`;
    return;
  }

  const statusLabels = {
    pending_approval: { text: "承認待ち (枠消費前)", cls: "warn" },
    running: { text: "自動編集中…", cls: "info" },
    completed: { text: "完了", cls: "ok" },
    failed: { text: "失敗", cls: "err" },
    cancelled: { text: "キャンセル済", cls: "muted" },
  };

  root.innerHTML = state.plans
    .map((plan) => {
      const st = statusLabels[plan.status] || { text: plan.status, cls: "muted" };
      const done = plan.steps.filter((s) => s.status === "completed").length;
      const pct = plan.steps.length ? Math.round((done / plan.steps.length) * 100) : 0;
      const quota = plan.estimatedQuota || {};
      const quotaTags = [];
      if (quota.aiClipSeconds != null) quotaTags.push(`AI動画: 約${quota.aiClipSeconds}秒`);
      if (quota.avatarCount != null) quotaTags.push(`アバター: ${quota.avatarCount}本`);
      if (quota.usesMusic) quotaTags.push("BGM生成あり");
      if (quota.notes) quotaTags.push(quota.notes);

      const scenesHtml = (plan.scenes || []).length
        ? `<div class="code-box">${plan.scenes
            .map((sc) => `#${sc.order} ${escapeHtml(sc.title)} ${sc.durationSec ? `(${sc.durationSec}s)` : ""}${sc.narration ? `\n  台詞: ${escapeHtml(sc.narration)}` : ""}`)
            .join("\n")}</div>`
        : "";

      const stepsHtml = plan.steps
        .map((step) => {
          const icon = { pending: "⏳", running: "⚙️", completed: "✅", failed: "❌", skipped: "⏭️" }[step.status] || "•";
          return `
            <div class="plan-step">
              <div>
                <div>${icon} <strong>${escapeHtml(step.label)}</strong></div>
                <div class="plan-step-tool">${escapeHtml(step.tool)} ${step.durationMs ? `(${(step.durationMs / 1000).toFixed(1)}s)` : ""}</div>
                ${step.error ? `<div style="color:#fca5a5;font-size:12px;margin-top:4px">${escapeHtml(step.error)}</div>` : ""}
              </div>
              <span class="pill ${step.status === "completed" ? "ok" : step.status === "failed" ? "err" : step.status === "running" ? "info" : "muted"}">${escapeHtml(step.status)}</span>
            </div>`;
        })
        .join("");

      const actions = [];
      if (plan.status === "pending_approval" || plan.status === "failed") {
        actions.push(`<button class="btn primary small" data-approve="${escapeHtml(plan.id)}">${plan.status === "failed" ? "再実行する" : "承認して自動編集を開始"}</button>`);
      }
      if (plan.status === "pending_approval" || plan.status === "running") {
        actions.push(`<button class="btn danger small" data-cancel="${escapeHtml(plan.id)}">キャンセル</button>`);
      }
      if (plan.videoUrl) {
        actions.push(`<a class="btn secondary small" href="${escapeHtml(plan.videoUrl)}" target="_blank" rel="noopener">Google Vids で開く ↗</a>`);
      }

      return `
        <article class="plan-card ${escapeHtml(plan.status)}">
          <div class="plan-head">
            <div>
              <h3 class="plan-title">${escapeHtml(plan.title)}</h3>
              <div class="plan-meta">
                <span>ID: <code>${escapeHtml(plan.id)}</code></span>
                <span>比率: ${plan.aspect === "portrait" ? "9:16 縦型" : "16:9 横型"}</span>
                <span>作成: ${formatTime(plan.createdAt)}</span>
              </div>
            </div>
            <span class="pill ${st.cls}">${st.text}</span>
          </div>
          <p class="muted-text">${escapeHtml(plan.summary)}</p>
          ${quotaTags.length ? `<div class="btn-row">${quotaTags.map((t) => `<span class="pill muted">${escapeHtml(t)}</span>`).join("")}</div>` : ""}
          ${plan.error ? `<div class="alert error">${escapeHtml(plan.error)}</div>` : ""}
          ${scenesHtml}
          <div class="progress-bar"><div class="progress-fill" style="width:${pct}%"></div></div>
          <div class="plan-steps">${stepsHtml}</div>
          ${actions.length ? `<div class="btn-row" style="margin-top:14px;margin-bottom:0">${actions.join("")}</div>` : ""}
        </article>`;
    })
    .join("");

  root.querySelectorAll("[data-approve]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      btn.disabled = true;
      try {
        await api(`/api/plans/${btn.dataset.approve}/approve`, { method: "POST" });
        showToast("自動編集を開始しました！");
        await loadPlans();
      } catch (err) {
        showToast(`エラー: ${err.message}`);
        btn.disabled = false;
      }
    });
  });

  root.querySelectorAll("[data-cancel]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      btn.disabled = true;
      try {
        await api(`/api/plans/${btn.dataset.cancel}/cancel`, { method: "POST" });
        showToast("プランをキャンセルしました");
        await loadPlans();
      } catch (err) {
        showToast(`エラー: ${err.message}`);
        btn.disabled = false;
      }
    });
  });
}

async function loadLogs() {
  const data = await api("/api/logs?limit=80");
  state.logs = data.logs || [];
  renderLogs();
}

function renderLogs() {
  const root = $("#logs-list");
  if (state.logs.length === 0) {
    root.innerHTML = `<div class="empty-state">まだツール実行ログはありません。Geminiからツールを呼ぶとリアルタイムでここに表示されます。</div>`;
    return;
  }

  root.innerHTML = state.logs
    .map((log) => {
      const cls = log.status === "success" ? "ok" : log.status === "error" ? "err" : "info";
      const dur = log.durationMs != null ? `${(log.durationMs / 1000).toFixed(1)}s` : "実行中";
      return `
        <div class="log-item">
          <div class="log-top">
            <span class="log-tool">${escapeHtml(log.tool)}</span>
            <div style="display:flex;gap:6px;align-items:center">
              <span class="pill muted">${escapeHtml(log.source)}</span>
              <span class="pill ${cls}">${escapeHtml(log.status)} · ${dur}</span>
              <span style="font-size:11px;color:var(--muted)">${formatTime(log.startedAt)}</span>
            </div>
          </div>
          <div class="log-summary">${escapeHtml(log.error || log.summary || "")}</div>
          <details class="log-details">
            <summary>詳細 (引数・レスポンス)</summary>
            <pre>${escapeHtml(JSON.stringify({ args: log.args, result: log.result, error: log.error }, null, 2))}</pre>
          </details>
        </div>`;
    })
    .join("");
}

async function loadScreenshots() {
  const data = await api("/api/screenshots");
  state.screenshots = data.screenshots || [];
  const root = $("#screenshots-grid");
  if (state.screenshots.length === 0) {
    root.innerHTML = `<div class="empty-state" style="grid-column:1/-1">スクリーンショットはまだありません。「今のVids画面を撮影」または自動編集実行で自動収集されます。</div>`;
    return;
  }
  root.innerHTML = state.screenshots
    .map(
      (s) => `
      <div class="shot-card" data-img="${escapeHtml(s.url)}" data-caption="${escapeHtml(s.name)} (${formatTime(s.mtimeIso)})">
        <img src="${escapeHtml(s.url)}" loading="lazy" alt="${escapeHtml(s.name)}" />
        <div class="shot-caption">${escapeHtml(s.name)}</div>
      </div>`,
    )
    .join("");

  root.querySelectorAll(".shot-card").forEach((card) => {
    card.addEventListener("click", () => {
      $("#lightbox-img").src = card.dataset.img;
      $("#lightbox-caption").textContent = card.dataset.caption;
      $("#lightbox").classList.remove("hidden");
    });
  });
}

async function loadOutputs() {
  const data = await api("/api/outputs");
  state.outputs = data.outputs || [];
  const root = $("#outputs-list");
  if (state.outputs.length === 0) {
    root.innerHTML = `<div class="empty-state">書き出された MP4 / GIF / 音声ファイルはまだありません。</div>`;
    return;
  }
  root.innerHTML = state.outputs
    .map(
      (o) => `
      <div class="output-item">
        <div>
          <strong>${escapeHtml(o.name)}</strong>
          <div style="font-size:11.5px;color:var(--muted)">${escapeHtml(o.kind)} · ${formatSize(o.size)} · ${formatTime(o.mtimeIso)}</div>
        </div>
        <a class="btn small secondary" href="${escapeHtml(o.url)}" target="_blank" download="${escapeHtml(o.name)}">開く / 保存</a>
      </div>`,
    )
    .join("");
}

async function loadTemplates() {
  const data = await api("/api/templates");
  state.templates = data.templates || [];
  const root = $("#templates-grid");
  root.innerHTML = state.templates
    .map(
      (t) => `
      <div class="template-card">
        <div>
          <div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap">
            <span class="pill info">${escapeHtml(t.category)}</span>
            <span class="pill ${t.freePlanFriendly ? "ok" : "warn"}">${t.freePlanFriendly ? "無料プラン対応" : "AI Pro推奨"}</span>
          </div>
          <h3>${escapeHtml(t.name)}</h3>
          <p class="muted-text">${escapeHtml(t.description)}</p>
          <div style="font-size:12px;color:#cbd5e1;margin-bottom:10px"><strong>目安枠:</strong> ${escapeHtml(t.quotaNotes)}</div>
          <div class="template-prompt">${escapeHtml(t.geminiPromptExample)}</div>
        </div>
        <button class="btn primary full" data-copy-prompt="${escapeHtml(t.geminiPromptExample)}">Gemini用プロンプトをコピー</button>
      </div>`,
    )
    .join("");

  root.querySelectorAll("[data-copy-prompt]").forEach((btn) => {
    btn.addEventListener("click", () => copyText(btn.dataset.copyPrompt, "Gemini用プロンプトをコピーしました！"));
  });
}

// SSE Real-time connection
function connectSSE() {
  state.eventSource?.close();
  const es = new EventSource("/api/events");
  state.eventSource = es;

  es.onopen = () => {
    const p = $("#sse-pill");
    p.textContent = "リアルタイム接続中";
    p.className = "pill ok";
  };

  es.onerror = () => {
    const p = $("#sse-pill");
    p.textContent = "再接続中…";
    p.className = "pill warn";
  };

  es.onmessage = (evt) => {
    try {
      const msg = JSON.parse(evt.data);
      if (msg.type === "tool_start" || msg.type === "tool_end") {
        loadLogs();
        if (msg.type === "tool_end") {
          loadScreenshots();
          loadOutputs();
          loadStatus();
        }
      } else if (msg.type === "plan_update") {
        loadPlans();
        loadStatus();
      } else if (msg.type === "screenshot_added") {
        loadScreenshots();
      } else if (msg.type === "bridge_status" || msg.type === "chrome_status") {
        loadStatus();
      }
    } catch {
      // ignore
    }
  };
}

// Action Buttons
$("#copy-mcp-btn").addEventListener("click", () => copyText(state.mcpUrl, "HTTPS MCP URL をコピーしました！"));
$("#copy-mcp-top").addEventListener("click", () => copyText(state.mcpUrl, "HTTPS MCP URL をコピーしました！"));

$("#btn-launch-chrome").addEventListener("click", async () => {
  const btn = $("#btn-launch-chrome");
  btn.disabled = true;
  try {
    await api("/api/chrome/launch", { method: "POST" });
    showToast("Chrome を起動しました。リモートブラウザからGoogleログインしてください。");
    await loadStatus();
  } catch (err) {
    showToast(`起動失敗: ${err.message}`);
  } finally {
    btn.disabled = false;
  }
});

async function runVidsCheck(endpoint, btnId) {
  const btn = $(btnId);
  const box = $("#vids-status-output");
  btn.disabled = true;
  box.classList.remove("hidden");
  box.textContent = "Google Vids を確認中…";
  try {
    const res = await api(endpoint, { method: "POST" });
    box.textContent = JSON.stringify(res.result, null, 2);
    await loadStatus();
  } catch (err) {
    box.textContent = `エラー: ${err.message}`;
  } finally {
    btn.disabled = false;
  }
}

$("#btn-check-vids").addEventListener("click", () => runVidsCheck("/api/vids/status", "#btn-check-vids"));
$("#btn-check-plan").addEventListener("click", () => runVidsCheck("/api/vids/plan", "#btn-check-plan"));

async function captureNow() {
  try {
    const res = await api("/api/screenshots/capture", { method: "POST" });
    showToast("Vids画面をキャプチャしました！");
    await loadScreenshots();
    if (res.screenshot?.url) {
      $("#lightbox-img").src = res.screenshot.url;
      $("#lightbox-caption").textContent = res.screenshot.tabUrl || "Google Vids Capture";
      $("#lightbox").classList.remove("hidden");
    }
  } catch (err) {
    showToast(`キャプチャ失敗: ${err.message}`);
  }
}

$("#btn-capture-shot").addEventListener("click", captureNow);
$("#btn-capture-shot-2").addEventListener("click", captureNow);

$("#btn-toggle-vnc").addEventListener("click", () => {
  state.vncOpen = !state.vncOpen;
  const wrap = $("#vnc-container");
  const iframe = $("#vnc-iframe");
  const btn = $("#btn-toggle-vnc");
  if (state.vncOpen) {
    iframe.src = "/vnc/vnc.html?autoconnect=true&resize=scale&path=vnc/websockify";
    wrap.classList.remove("hidden");
    btn.textContent = "リモートブラウザを閉じる";
  } else {
    iframe.src = "about:blank";
    wrap.classList.add("hidden");
    btn.textContent = "リモートブラウザを開く";
  }
});

$("#btn-refresh-plans").addEventListener("click", loadPlans);
$("#btn-refresh-logs").addEventListener("click", loadLogs);
$("#btn-refresh-outputs").addEventListener("click", loadOutputs);

$("#lightbox-close").addEventListener("click", () => $("#lightbox").classList.add("hidden"));
$("#lightbox").addEventListener("click", (e) => {
  if (e.target.id === "lightbox") $("#lightbox").classList.add("hidden");
});

boot();
