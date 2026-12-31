const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

let state = {
  baseUrl: "",
  mcpUrl: "",
  tunnelBaseUrl: "",
  tunnelMcpUrl: "",
  status: null,
  plans: [],
  logs: [],
  httpLogs: [],
  clients: [],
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
  showToast._t = setTimeout(() => el.classList.add("hidden"), 3000);
}

async function copyText(text, label = "コピーしました") {
  if (!text) return;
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

function formatUnix(sec) {
  if (!sec) return "";
  try {
    return new Date(sec * 1000).toLocaleString("ja-JP", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return String(sec);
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
    loadOAuthClients(),
    loadPlans(),
    loadLogs(),
    loadHttpLogs(),
    loadScreenshots(),
    loadOutputs(),
    loadTemplates(),
  ]);
}

async function loadStatus() {
  try {
    const s = await api("/api/status");
    state.status = s;
    state.baseUrl = s.baseUrl;
    state.mcpUrl = s.mcpUrl;
    $("#mcp-url-display").textContent = s.mcpUrl;

    const authMap = { oauth: "OAuth 2.1 (推奨)", token: "Bearerトークン", none: "認証なし (テスト)" };
    $("#auth-mode-pill").textContent = authMap[s.authMode] || s.authMode;
    $("#auth-mode-pill").className = s.authMode === "oauth" ? "pill ok" : "pill warn";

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

    // Codespaces notice
    const isCsHost = Boolean(s.codespaces?.active) || /\.app\.github\.dev/i.test(s.baseUrl || "");
    $("#codespaces-box").classList.toggle("hidden", !isCsHost);

    // Cloudflare Tunnel status
    renderTunnelStatus(s.tunnel);
  } catch (err) {
    console.error("Failed to load status:", err);
  }
}

function renderTunnelStatus(tunnel) {
  if (!tunnel) return;
  state.tunnelBaseUrl = tunnel.publicUrl || "";
  state.tunnelMcpUrl = tunnel.mcpUrl || "";

  const pill = $("#tunnel-pill");
  const urlBox = $("#tunnel-url-box");
  const errBox = $("#tunnel-error");
  const startBtn = $("#btn-tunnel-start");
  const stopBtn = $("#btn-tunnel-stop");
  const diagTunnelBtn = $("#btn-run-diag-tunnel");

  const labelMap = {
    stopped: { text: tunnel.installed ? "停止中" : "cloudflared 未導入", cls: "muted" },
    starting: { text: "起動中…", cls: "info" },
    running: { text: tunnel.mode === "named" ? "稼働中 (固定URL)" : "稼働中 (Quick Tunnel)", cls: "ok" },
    error: { text: "エラー", cls: "err" },
  };
  const info = labelMap[tunnel.state] || labelMap.stopped;
  pill.textContent = info.text;
  pill.className = `pill ${info.cls}`;

  if (tunnel.mcpUrl) {
    $("#tunnel-mcp-display").textContent = tunnel.mcpUrl;
    urlBox.classList.remove("hidden");
    diagTunnelBtn.classList.remove("hidden");
  } else {
    urlBox.classList.add("hidden");
    diagTunnelBtn.classList.add("hidden");
  }

  if (tunnel.lastError) {
    errBox.textContent = tunnel.lastError;
    errBox.classList.remove("hidden");
  } else {
    errBox.classList.add("hidden");
  }

  const isRunning = tunnel.state === "running" || tunnel.state === "starting";
  startBtn.classList.toggle("hidden", isRunning);
  stopBtn.classList.toggle("hidden", !isRunning);
}

// OAuth Self-Diagnostics
async function runDiagnostics(targetBaseUrl, btnId) {
  const btn = $(btnId);
  const pill = $("#diag-overall-pill");
  const list = $("#diag-results");
  btn.disabled = true;
  pill.textContent = "診断中…";
  pill.className = "pill info";
  list.classList.remove("hidden");
  list.innerHTML = `<div class="empty-state">外部公開 URL へ未認証プローブを送信中…</div>`;

  try {
    const res = await api("/api/diagnostics/oauth", {
      method: "POST",
      body: JSON.stringify(targetBaseUrl ? { targetBaseUrl } : {}),
    });
    const report = res.report;
    const map = {
      ok: { text: "すべて正常 (Gemini 接続可)", cls: "ok" },
      warn: { text: "一部注意あり", cls: "warn" },
      error: { text: "エラー検出 (要対応)", cls: "err" },
    };
    const st = map[report.overall] || map.warn;
    pill.textContent = st.text;
    pill.className = `pill ${st.cls}`;

    const icons = { ok: "✅", warn: "⚠️", error: "❌" };
    list.innerHTML = report.checks
      .map(
        (c) => `
      <div class="diag-item ${escapeHtml(c.status)}">
        <div class="diag-title">
          <span>${icons[c.status] || "•"} ${escapeHtml(c.title)}</span>
          <span class="pill ${c.status === "ok" ? "ok" : c.status === "error" ? "err" : "warn"}">${escapeHtml(c.status.toUpperCase())}</span>
        </div>
        <div class="diag-detail">${escapeHtml(c.detail)}</div>
        ${c.hint ? `<div class="diag-hint">💡 ${escapeHtml(c.hint)}</div>` : ""}
      </div>`,
      )
      .join("");
  } catch (err) {
    pill.textContent = "診断失敗";
    pill.className = "pill err";
    list.innerHTML = `<div class="alert error">${escapeHtml(err.message)}</div>`;
  } finally {
    btn.disabled = false;
  }
}

// Manual OAuth Client Management
async function loadOAuthClients() {
  try {
    const data = await api("/api/oauth/clients");
    state.clients = data.clients || [];
    renderOAuthClients();
  } catch (err) {
    console.error("Failed to load OAuth clients:", err);
  }
}

function renderOAuthClients() {
  const root = $("#oauth-clients-list");
  if (state.clients.length === 0) {
    root.innerHTML = `<div class="empty-state">登録済みの OAuth クライアントはまだありません。Gemini で URL を追加すると自動登録（DCR）されるか、上のボタンから手動発行できます。</div>`;
    return;
  }
  root.innerHTML = state.clients
    .map(
      (c) => `
      <div class="client-item">
        <div class="client-top">
          <div>
            <strong>${escapeHtml(c.client_name)}</strong>
            <span class="pill ${c.source === "manual" ? "info" : "muted"}">${c.source === "manual" ? "手動発行" : "DCR自動"}</span>
          </div>
          <span class="pill ${c.active_access_tokens > 0 ? "ok" : "muted"}">トークン: ${c.active_access_tokens} / 更新: ${c.active_refresh_tokens}</span>
        </div>
        <div class="client-meta">
          ID: <code>${escapeHtml(c.client_id)}</code> · 方式: ${escapeHtml(c.token_endpoint_auth_method)} · 作成: ${formatUnix(c.created_at)}
        </div>
        <div class="btn-row compact">
          <button class="btn small secondary" data-revoke-client="${escapeHtml(c.client_id)}">トークン失効</button>
          <button class="btn small danger" data-delete-client="${escapeHtml(c.client_id)}">クライアント削除</button>
        </div>
      </div>`,
    )
    .join("");

  root.querySelectorAll("[data-revoke-client]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      btn.disabled = true;
      try {
        await api(`/api/oauth/clients/${btn.dataset.revokeClient}/revoke`, { method: "POST" });
        showToast("トークンを失効しました（Gemini 側の連携を解除）");
        await Promise.all([loadOAuthClients(), loadStatus()]);
      } catch (err) {
        showToast(`エラー: ${err.message}`);
        btn.disabled = false;
      }
    });
  });

  root.querySelectorAll("[data-delete-client]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      btn.disabled = true;
      try {
        await api(`/api/oauth/clients/${btn.dataset.deleteClient}`, { method: "DELETE" });
        showToast("OAuth クライアントを削除しました");
        await Promise.all([loadOAuthClients(), loadStatus()]);
      } catch (err) {
        showToast(`エラー: ${err.message}`);
        btn.disabled = false;
      }
    });
  });
}

// Incoming OAuth / MCP HTTP Logs
async function loadHttpLogs() {
  try {
    const data = await api("/api/http-logs?limit=60");
    state.httpLogs = data.logs || [];
    renderHttpLogs();
  } catch (err) {
    console.error("Failed to load HTTP logs:", err);
  }
}

function renderHttpLogs() {
  const root = $("#http-logs-list");
  if (state.httpLogs.length === 0) {
    root.innerHTML = `<div class="empty-state">まだ /.well-known/*・/oauth/*・/mcp への受信リクエストはありません。Gemini で「次へ」を押すとここに即座に表示されます。</div>`;
    return;
  }
  root.innerHTML = state.httpLogs
    .map((r) => {
      const cls = r.status >= 200 && r.status < 300 ? "ok" : r.status === 401 || r.status === 405 ? "info" : r.status >= 400 ? "err" : "warn";
      return `
        <div class="http-log-row">
          <div class="http-log-head">
            <span class="http-log-path">${escapeHtml(r.method)} ${escapeHtml(r.path)}</span>
            <div style="display:flex;gap:6px;align-items:center">
              <span class="pill ${cls}">${r.status}</span>
              <span style="font-size:11px;color:var(--muted)">${r.durationMs}ms · ${formatTime(r.timestamp)}</span>
            </div>
          </div>
          <div class="http-log-sub">
            <span>${escapeHtml(r.note || "")}</span>
            <span>Auth: ${escapeHtml(r.authKind)}</span>
            ${r.host ? `<span>Host: ${escapeHtml(r.host)}</span>` : ""}
            ${r.userAgent ? `<span>UA: ${escapeHtml(r.userAgent.slice(0, 60))}</span>` : ""}
          </div>
        </div>`;
    })
    .join("");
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
      } else if (msg.type === "http_request" || msg.type === "http_request_cleared") {
        loadHttpLogs();
        if (msg.entry?.path === "/oauth/register" || msg.entry?.path === "/oauth/token" || msg.entry?.path === "/oauth/revoke") {
          loadOAuthClients();
          loadStatus();
        }
      } else if (msg.type === "tunnel_status") {
        renderTunnelStatus(msg.payload);
      } else if (msg.type === "oauth_clients_updated") {
        loadOAuthClients();
        loadStatus();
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
$("#copy-mcp-top").addEventListener("click", () => copyText(state.tunnelMcpUrl || state.mcpUrl, "HTTPS MCP URL をコピーしました！"));
$("#copy-tunnel-btn").addEventListener("click", () => copyText(state.tunnelMcpUrl, "Cloudflare HTTPS MCP URL をコピーしました！"));

$("#btn-cs-public").addEventListener("click", async () => {
  const btn = $("#btn-cs-public");
  btn.disabled = true;
  try {
    const res = await api("/api/codespaces/make-public", { method: "POST" });
    showToast(res.message || "ポートを Public に設定しました！");
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
  }
});

$("#btn-tunnel-start").addEventListener("click", async () => {
  const btn = $("#btn-tunnel-start");
  btn.disabled = true;
  $("#tunnel-pill").textContent = "起動中…";
  $("#tunnel-pill").className = "pill info";
  try {
    const res = await api("/api/tunnel/start", { method: "POST", body: JSON.stringify({}) });
    renderTunnelStatus(res.tunnel);
    showToast("Cloudflare HTTPS トンネルが起動しました！");
  } catch (err) {
    showToast(`トンネル起動失敗: ${err.message}`);
    await loadStatus();
  } finally {
    btn.disabled = false;
  }
});

$("#btn-tunnel-stop").addEventListener("click", async () => {
  const btn = $("#btn-tunnel-stop");
  btn.disabled = true;
  try {
    const res = await api("/api/tunnel/stop", { method: "POST" });
    renderTunnelStatus(res.tunnel);
    showToast("Cloudflare トンネルを停止しました");
  } catch (err) {
    showToast(`停止失敗: ${err.message}`);
  } finally {
    btn.disabled = false;
  }
});

$("#btn-run-diag").addEventListener("click", () => runDiagnostics(state.baseUrl, "#btn-run-diag"));
$("#btn-run-diag-tunnel").addEventListener("click", () => runDiagnostics(state.tunnelBaseUrl, "#btn-run-diag-tunnel"));

$("#create-client-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = $("#manual-client-name");
  try {
    const res = await api("/api/oauth/clients", {
      method: "POST",
      body: JSON.stringify({ name: input.value.trim() || "Google Gemini (手動登録)" }),
    });
    input.value = "";
    $("#created-client-id").textContent = res.client.client_id;
    $("#created-client-secret").textContent = res.client.client_secret || "(none)";
    $("#new-client-secret-box").classList.remove("hidden");
    showToast("Gemini用 OAuth クライアントを発行しました！");
    await Promise.all([loadOAuthClients(), loadStatus()]);
  } catch (err) {
    showToast(`発行エラー: ${err.message}`);
  }
});

$("#btn-close-secret").addEventListener("click", () => $("#new-client-secret-box").classList.add("hidden"));
$("#copy-client-id").addEventListener("click", () => copyText($("#created-client-id").textContent, "Client ID をコピーしました"));
$("#copy-client-secret").addEventListener("click", () => copyText($("#created-client-secret").textContent, "Client Secret をコピーしました"));
$("#btn-refresh-clients").addEventListener("click", loadOAuthClients);

$("#btn-refresh-http-logs").addEventListener("click", loadHttpLogs);
$("#btn-clear-http-logs").addEventListener("click", async () => {
  await api("/api/http-logs", { method: "DELETE" });
  await loadHttpLogs();
});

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

// Remote Chrome Direct Paste & Clipboard Controls
function setPasteStatus(msg, kind = "info") {
  const box = $("#paste-status");
  box.textContent = msg;
  box.className = `paste-status ${kind}`;
}

$("#btn-toggle-paste-mask").addEventListener("click", () => {
  const input = $("#chrome-paste-input");
  const isPassword = input.type === "password";
  input.type = isPassword ? "text" : "password";
  $("#btn-toggle-paste-mask").textContent = isPassword ? "パスワード伏せ字" : "文字を表示";
});

async function sendTextToRemoteChrome(text, pressEnter = false) {
  if (!text) {
    setPasteStatus("入力するテキストを上欄に貼り付けてください。", "err");
    $("#chrome-paste-input").focus();
    return;
  }
  const btn = $("#btn-chrome-paste");
  const btnEnter = $("#btn-chrome-paste-enter");
  btn.disabled = true;
  btnEnter.disabled = true;
  setPasteStatus("⏳ リモートChromeへ送信中…", "info");
  try {
    const res = await api("/api/chrome/paste", {
      method: "POST",
      body: JSON.stringify({ text, pressEnter }),
    });
    $("#chrome-paste-input").value = "";
    const targetInfo = [res.field, res.tabTitle || res.tabUrl].filter(Boolean).join(" / ");
    const msg = `✅ ${pressEnter ? "入力＋Enter完了" : "入力完了"}${targetInfo ? ` (${targetInfo})` : ""}`;
    setPasteStatus(msg, "ok");
    showToast(msg);
  } catch (err) {
    const msg = `❌ 入力エラー: ${err.message}`;
    setPasteStatus(msg, "err");
    showToast(msg);
  } finally {
    btn.disabled = false;
    btnEnter.disabled = false;
  }
}

$("#chrome-paste-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  await sendTextToRemoteChrome($("#chrome-paste-input").value, false);
});

$("#btn-chrome-paste-enter").addEventListener("click", async () => {
  await sendTextToRemoteChrome($("#chrome-paste-input").value, true);
});

$("#btn-chrome-clipboard-paste").addEventListener("click", async () => {
  try {
    if (!navigator.clipboard?.readText) {
      throw new Error("このブラウザでは自動読み取り非対応です");
    }
    const text = await navigator.clipboard.readText();
    if (!text) {
      setPasteStatus("クリップボードが空です。", "err");
      return;
    }
    await sendTextToRemoteChrome(text, false);
  } catch {
    $("#chrome-paste-input").focus();
    setPasteStatus("ブラウザ制限のため自動読み取りできませんでした。上の入力欄に手動ペーストして「リモートChromeへ入力」を押してください。", "info");
  }
});

$("#btn-chrome-open-url").addEventListener("click", async () => {
  const url = $("#chrome-paste-input").value.trim();
  if (!url) {
    setPasteStatus("移動したい URL を上の入力欄に貼り付けてください。", "err");
    $("#chrome-paste-input").focus();
    return;
  }
  setPasteStatus("⏳ リモートChromeで URL を開いています…", "info");
  try {
    const res = await api("/api/chrome/navigate", {
      method: "POST",
      body: JSON.stringify({ url }),
    });
    $("#chrome-paste-input").value = "";
    setPasteStatus(`✅ 移動しました: ${res.url}`, "ok");
  } catch (err) {
    setPasteStatus(`❌ URL移動エラー: ${err.message}`, "err");
  }
});

async function sendRemoteChromeKey(action, label) {
  setPasteStatus(`⏳ ${label} を送信中…`, "info");
  try {
    await api("/api/chrome/key", {
      method: "POST",
      body: JSON.stringify({ action }),
    });
    setPasteStatus(`✅ ${label} を送信しました`, "ok");
    showToast(`${label} を送信しました`);
  } catch (err) {
    const msg = `❌ キー送信エラー: ${err.message}`;
    setPasteStatus(msg, "err");
    showToast(msg);
  }
}

$("#btn-chrome-key-enter").addEventListener("click", () => sendRemoteChromeKey("enter", "Enter"));
$("#btn-chrome-key-clear").addEventListener("click", () => sendRemoteChromeKey("select_all_clear", "全選択削除"));

$("#btn-chrome-copy-out").addEventListener("click", async () => {
  setPasteStatus("⏳ リモートChromeからテキストを取得中…", "info");
  try {
    const res = await api("/api/chrome/clipboard");
    if (!res.text) {
      setPasteStatus("リモートChrome側でコピー済み/選択中のテキストが見つかりませんでした。", "info");
      return;
    }
    await copyText(res.text, "リモートChromeのテキストをコピーしました！");
    setPasteStatus(`✅ コピーしました (${res.text.length} 文字)`, "ok");
  } catch (err) {
    setPasteStatus(`❌ 取得エラー: ${err.message}`, "err");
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
