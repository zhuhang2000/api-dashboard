// ==========================================================================
// DashboardView Component (front/dashboard/dashboard.js)
// ==========================================================================

import { reactive, computed, onMounted, onUnmounted } from "vue";
import { api } from "../api.js";
import { formatDateTime, loadHtmlText, showToast } from "../common/utils.js";

const template = await loadHtmlText(new URL("./dashboard.html", import.meta.url));

const MODEL_OPTIONS = [
  { value: "gpt-5.4", label: "gpt-5.4" },
  { value: "gpt-5.3-codex", label: "gpt-5.3-codex" },
  { value: "gpt-5.2", label: "gpt-5.2" }
];

const EFFORT_OPTIONS = [
  { value: "low", label: "低" },
  { value: "medium", label: "中" },
  { value: "high", label: "高" }
];

const EFFORT_LABELS = Object.fromEntries(EFFORT_OPTIONS.map((o) => [o.value, o.label]));
const BLOCKED_HTML_TAGS = "script, style, iframe, object, embed, form, meta, base, link";
const URL_ATTRS = new Set(["href", "src", "xlink:href", "action", "formaction"]);

function isUnsafeUrl(value) {
  const normalized = value.replace(/[\u0000-\u0020]+/g, "").toLowerCase();
  return (
    normalized.startsWith("javascript:") ||
    normalized.startsWith("vbscript:") ||
    normalized.startsWith("data:text/html")
  );
}

/**
 * 过滤潜在危险标签与属性，确保模型返回的 HTML 片段可安全渲染
 */
function sanitizeHtml(rawHtml) {
  const doc = new DOMParser().parseFromString(String(rawHtml || ""), "text/html");
  for (const node of doc.body.querySelectorAll(BLOCKED_HTML_TAGS)) {
    node.remove();
  }
  for (const el of doc.body.querySelectorAll("*")) {
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      const value = attr.value;
      if (name.startsWith("on") || name === "srcdoc") {
        el.removeAttribute(attr.name);
      } else if (URL_ATTRS.has(name) && isUnsafeUrl(value)) {
        el.removeAttribute(attr.name);
      } else if (name === "style" && /expression\s*\(|javascript:/i.test(value)) {
        el.removeAttribute(attr.name);
      }
    }
    if (el.tagName === "A" && el.hasAttribute("href")) {
      el.setAttribute("target", "_blank");
      el.setAttribute("rel", "noopener noreferrer");
    }
  }
  return doc.body.innerHTML;
}

function escapeHtml(text) {
  return String(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function buildMockReplyHtml({ account, model, effort, effortLabel }) {
  const safeId = escapeHtml(account.id);
  const safePlan = escapeHtml(account.planText);
  const safeModel = escapeHtml(model);
  const safeEffort = escapeHtml(effortLabel);
  const quotaText = account.windows.length
    ? account.windows.map((w) => `${escapeHtml(w.label)} ${escapeHtml(w.percent)}%`).join(" / ")
    : "暂无窗口数据";
  const payloadJson = escapeHtml(
    JSON.stringify({ accountId: account.id, model, reasoningEffort: effort, status: "ok" }, null, 2)
  );

  return [
    "<h4>模型连通性测试响应</h4>",
    `<p>已基于账号 <code>${safeId}</code>（套餐 <strong>${safePlan}</strong>）生成前端模拟 HTML 回复，请求配置如下：</p>`,
    "<table>",
    "<thead><tr><th>测试项</th><th>当前配置</th><th>说明</th></tr></thead>",
    "<tbody>",
    `<tr><td>模型</td><td><code>${safeModel}</code></td><td>已匹配所选模型规格</td></tr>`,
    `<tr><td>思考程度</td><td><strong>${safeEffort}</strong></td><td>推理深度参数已应用</td></tr>`,
    `<tr><td>当前剩余额度</td><td>${quotaText}</td><td>来自当前卡片快照</td></tr>`,
    "</tbody>",
    "</table>",
    "<ul>",
    "<li>渲染方式：HTML 片段经过安全过滤后在弹窗容器内直接排版渲染</li>",
    "<li>安全策略：已自动剔除脚本标签、内联事件与危险协议链接</li>",
    "</ul>",
    `<pre><code>${payloadJson}</code></pre>`,
    "<blockquote>提示：当前仅实现前端交互与 HTML 渲染逻辑，尚未接入真实后端推理接口。</blockquote>"
  ].join("");
}

// --------------------------------------------------------------------------
// 数据转换：接口账户数据 → 模板直接可用的展示数据
// （额度分级 level 由后端统一判定，这里只做展示文本转换）
// --------------------------------------------------------------------------
const QUOTA_LABELS = { "5h": "5 小时限额", weekly: "周限额" };

function toAccountView(account) {
  const plan = account.planType || "codex";
  return {
    ...account,
    planText: plan.charAt(0).toUpperCase() + plan.slice(1),
    isFree: plan === "free",
    windows: account.windows.map((w) => ({
      id: w.id,
      label: QUOTA_LABELS[w.id],
      percent: Math.round(w.remainingPercent),
      level: w.level,
      resetText: formatDateTime(w.resetAt)
    }))
  };
}

export const DashboardView = {
  name: "DashboardView",
  template,
  emits: ["open-security"],
  setup(props, { emit }) {
    const state = reactive({
      accounts: [],
      summary: { total: 0, ready: 0, low: 0, danger: 0, exhausted: 0, error: 0 },
      refreshedAt: null,
      refreshing: false,
      testModal: {
        account: null,
        model: MODEL_OPTIONS[0].value,
        effort: "medium",
        testing: false,
        replyHtml: "",
        lastResult: null
      }
    });

    let testTimerId = null;

    const formatLastRefresh = computed(() => {
      return state.refreshedAt ? `上次刷新 ${formatDateTime(state.refreshedAt)}` : "未刷新";
    });

    const formatTestTarget = computed(() => {
      const account = state.testModal.account;
      return account ? `账号 ${account.id} · 套餐 ${account.planText}` : "";
    });

    const formatReplyMeta = computed(() => {
      const result = state.testModal.lastResult;
      if (!result) return "";
      return `${result.model} · 思考程度：${result.effortLabel} · ${formatDateTime(result.testedAt, { includeSeconds: true })}`;
    });

    function openSecurity() {
      emit("open-security");
    }

    function clearTestTimer() {
      if (testTimerId !== null) {
        clearTimeout(testTimerId);
        testTimerId = null;
      }
    }

    function openTestModal(account) {
      clearTestTimer();
      state.testModal.account = account;
      state.testModal.testing = false;
      state.testModal.replyHtml = "";
      state.testModal.lastResult = null;
    }

    function closeTestModal() {
      clearTestTimer();
      state.testModal.testing = false;
      state.testModal.account = null;
    }

    function runModelTest() {
      const account = state.testModal.account;
      if (!account || state.testModal.testing) return;

      const model = state.testModal.model;
      const effort = state.testModal.effort;
      const effortLabel = EFFORT_LABELS[effort] || effort;

      clearTestTimer();
      state.testModal.testing = true;
      testTimerId = setTimeout(() => {
        testTimerId = null;
        if (state.testModal.account?.id !== account.id) return;
        const rawHtml = buildMockReplyHtml({ account, model, effort, effortLabel });
        state.testModal.replyHtml = sanitizeHtml(rawHtml);
        state.testModal.lastResult = {
          model,
          effortLabel,
          testedAt: new Date().toISOString()
        };
        state.testModal.testing = false;
        showToast("测试完成", "success");
      }, 500);
    }

    // 拉取额度数据；失败时抛出，由调用方提示
    async function loadQuotas() {
      state.refreshing = true;
      try {
        const payload = await api.quotas.refresh();
        state.accounts = payload.accounts.map(toAccountView);
        state.summary = payload.summary;
        state.refreshedAt = payload.refreshedAt;
      } finally {
        state.refreshing = false;
      }
    }

    async function refreshQuotas() {
      try {
        await loadQuotas();
        showToast("刷新完成", "success");
      } catch (error) {
        showToast(error.message, "error");
      }
    }

    function onKeyDown(event) {
      if (event.key === "Escape" && state.testModal.account) {
        closeTestModal();
      }
    }

    onMounted(() => {
      window.addEventListener("keydown", onKeyDown);
      loadQuotas().catch((error) => showToast(error.message, "error"));
    });

    onUnmounted(() => {
      clearTestTimer();
      window.removeEventListener("keydown", onKeyDown);
    });

    return {
      state,
      modelOptions: MODEL_OPTIONS,
      effortOptions: EFFORT_OPTIONS,
      formatLastRefresh,
      formatTestTarget,
      formatReplyMeta,
      openSecurity,
      refreshQuotas,
      openTestModal,
      closeTestModal,
      runModelTest
    };
  }
};
