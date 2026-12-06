// ==========================================================================
// DashboardView Component (front/dashboard/dashboard.js)
// ==========================================================================

import { reactive, computed, onMounted, onUnmounted } from "vue";
import { api } from "../api.js";
import { formatDateTime, loadHtmlText, showToast } from "../common/utils.js";

const template = await loadHtmlText(new URL("./dashboard.html", import.meta.url));

const MODEL_OPTIONS = [
  { value: "gpt-6.2-astra", label: "GPT 6.2 Astra" },
  { value: "gpt-6.2-sol", label: "GPT 6.2 Sol" },
  { value: "gpt-6.1-sol", label: "GPT 6.1 Sol" },
  { value: "gpt-6.1-terra", label: "GPT 6.1 Terra" },
  { value: "gpt-6-astra", label: "GPT 6.0 Astra" },
  { value: "gpt-5.6-sol", label: "GPT 5.6 Sol" }
];

const EFFORT_OPTIONS = [
  { value: "low", label: "低" },
  { value: "medium", label: "中" },
  { value: "high", label: "高" },
  { value: "xhigh", label: "超高" },
  { value: "max", label: "最高" }
];

const EFFORT_LABELS = Object.fromEntries(EFFORT_OPTIONS.map((o) => [o.value, o.label]));

const FRAGMENT_BASE_CSS = `
  * { box-sizing: border-box; }
  body { margin: 0; padding: 16px; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; font-size: 13px; line-height: 1.65; color: #1f2937; background: #ffffff; word-break: break-word; }
  body > :first-child { margin-top: 0; }
  body > :last-child { margin-bottom: 0; }
  h1, h2, h3, h4 { margin: 14px 0 8px; font-weight: 600; color: #111827; line-height: 1.35; }
  p { margin: 8px 0; }
  ul, ol { margin: 8px 0; padding-left: 20px; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-size: 12px; padding: 2px 6px; border-radius: 4px; background: #f3f4f6; color: #111827; }
  pre { margin: 10px 0; padding: 12px 14px; border-radius: 8px; background: #f9fafb; border: 1px solid #e5e7eb; overflow-x: auto; }
  pre code { padding: 0; background: transparent; }
  blockquote { margin: 10px 0; padding: 8px 12px; border-left: 3px solid #4f46e5; background: #eef2ff; color: #374151; border-radius: 0 6px 6px 0; }
  table { width: 100%; margin: 10px 0; border-collapse: collapse; font-size: 12px; }
  th, td { text-align: left; padding: 8px 10px; border: 1px solid #e5e7eb; }
  th { background: #f9fafb; font-weight: 600; color: #374151; }
  a { color: #4f46e5; }
`;

/**
 * 构建沙箱 iframe srcdoc：完整 HTML 文档直接渲染以保留样式与动画，片段补充基础排版样式
 */
function buildIframeSrcdoc(rawHtml) {
  let html = String(rawHtml || "").trim();
  const fenced = html.match(/^```(?:html|xml|svg)?\s*\r?\n?([\s\S]*?)\r?\n?```$/i);
  if (fenced) {
    html = fenced[1].trim();
  }
  if (/<!doctype|<html\b/i.test(html)) {
    return html;
  }
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>${FRAGMENT_BASE_CSS}</style></head><body>${html}</body></html>`;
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

function createTestModal(account = null) {
  return {
    account,
    model: MODEL_OPTIONS[0].value,
    effort: "medium",
    testing: false,
    streamChars: 0,
    testError: "",
    replySrcdoc: "",
    lastResult: null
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
      testModal: createTestModal()
    });

    let activeTestController = null;

    const formatLastRefresh = computed(() => {
      return state.refreshedAt ? `上次刷新 ${formatDateTime(state.refreshedAt)}` : "未刷新";
    });

    const formatTestTarget = computed(() => {
      const account = state.testModal.account;
      return account ? `账号 ${account.id} · 套餐 ${account.planText}` : "";
    });

    const formatTestPlaceholder = computed(() => {
      if (!state.testModal.testing) {
        return "选择模型与思考程度后，点击「开始测试」发起真实测试";
      }
      return state.testModal.streamChars > 0
        ? `正在接收模型回复（已生成 ${state.testModal.streamChars} 字符）...`
        : "正在等待模型响应（思考阶段可能需要数十秒）...";
    });

    const formatReplyMeta = computed(() => {
      const result = state.testModal.lastResult;
      if (!result) return "";
      const effortPart = result.effortLabel ? ` · 思考程度：${result.effortLabel}` : "";
      return `${result.model}${effortPart} · ${formatDateTime(result.testedAt, { includeSeconds: true })}`;
    });

    function openSecurity() {
      emit("open-security");
    }

    function abortActiveTest() {
      if (activeTestController) {
        activeTestController.abort();
        activeTestController = null;
      }
    }

    function openTestModal(account) {
      abortActiveTest();
      state.testModal = createTestModal(account);
    }

    function closeTestModal() {
      abortActiveTest();
      state.testModal = createTestModal();
    }

    async function runModelTest() {
      const account = state.testModal.account;
      if (!account || state.testModal.testing) return;

      abortActiveTest();
      const controller = new AbortController();
      activeTestController = controller;
      const model = state.testModal.model;
      const effort = state.testModal.effort;

      state.testModal.testing = true;
      state.testModal.streamChars = 0;
      state.testModal.testError = "";

      try {
        const replyText = await api.codex.test(
          { accountId: account.id, model, effort },
          {
            signal: controller.signal,
            onProgress(chars) {
              if (activeTestController === controller) {
                state.testModal.streamChars = chars;
              }
            }
          }
        );
        if (activeTestController !== controller) return;
        state.testModal.replySrcdoc = buildIframeSrcdoc(replyText);
        state.testModal.lastResult = {
          model,
          effortLabel: EFFORT_LABELS[effort] || effort,
          testedAt: new Date().toISOString()
        };
        showToast("测试完成", "success");
      } catch (error) {
        if (error?.name === "AbortError" || activeTestController !== controller) return;
        state.testModal.testError = error.message;
        showToast(error.message, "error");
      } finally {
        if (activeTestController === controller) {
          activeTestController = null;
          state.testModal.testing = false;
          state.testModal.streamChars = 0;
        }
      }
    }

    // 拉取额度数据；失败时抛出，由调用方提示
    async function loadQuotas() {
      state.refreshing = true;
      try {
        const payload = await api.codex.refreshQuotas();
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
      abortActiveTest();
      window.removeEventListener("keydown", onKeyDown);
    });

    return {
      state,
      modelOptions: MODEL_OPTIONS,
      effortOptions: EFFORT_OPTIONS,
      formatLastRefresh,
      formatTestTarget,
      formatTestPlaceholder,
      formatReplyMeta,
      openSecurity,
      refreshQuotas,
      openTestModal,
      closeTestModal,
      runModelTest
    };
  }
};
