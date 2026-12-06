// ==========================================================================
// DashboardView Component (front/dashboard/dashboard.js)
// ==========================================================================

import { reactive, computed, watch, onMounted, onUnmounted } from "vue";
import { api } from "../api.js";
import { formatDateTime, loadHtmlText, showToast } from "../common/utils.js";

const template = await loadHtmlText(new URL("./dashboard.html", import.meta.url));

const EFFORT_LABELS = {
  none: "不思考",
  minimal: "极低",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "超高",
  max: "最高"
};

function toModelView(item) {
  const id = String(item?.id || "");
  const efforts = Array.isArray(item?.efforts) ? item.efforts : [];
  return {
    value: id,
    label: item?.displayName && item.displayName !== id ? `${item.displayName} (${id})` : id,
    efforts: efforts.map((value) => ({
      value,
      label: EFFORT_LABELS[value] || value
    }))
  };
}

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
  const html = String(rawHtml || "").trim();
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
        models: [],
        modelsLoading: false,
        modelsError: "",
        model: "",
        effort: "",
        testing: false,
        streamStatus: "",
        testError: "",
        replySrcdoc: "",
        lastResult: null
      }
    });

    let modalReqId = 0;
    let activeTestController = null;

    const formatLastRefresh = computed(() => {
      return state.refreshedAt ? `上次刷新 ${formatDateTime(state.refreshedAt)}` : "未刷新";
    });

    const formatTestTarget = computed(() => {
      const account = state.testModal.account;
      return account ? `账号 ${account.id} · 套餐 ${account.planText}` : "";
    });

    const currentEffortOptions = computed(() => {
      const selected = state.testModal.models.find((m) => m.value === state.testModal.model);
      return selected ? selected.efforts : [];
    });

    const canRunTest = computed(() => {
      return Boolean(
        state.testModal.account &&
        !state.testModal.modelsLoading &&
        !state.testModal.testing &&
        state.testModal.model
      );
    });

    const formatTestPlaceholder = computed(() => {
      if (state.testModal.modelsLoading) return "正在加载可用模型与思考等级...";
      if (state.testModal.modelsError) return `模型列表加载失败：${state.testModal.modelsError}`;
      if (!state.testModal.models.length) return "当前账号暂无可用于文本测试的模型";
      if (state.testModal.testing) return state.testModal.streamStatus || "正在调用模型生成回复...";
      return "选择模型与思考程度后，点击「开始测试」发起真实测试";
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

    function syncEffortForSelectedModel() {
      const options = currentEffortOptions.value;
      if (!options.length) {
        state.testModal.effort = "";
        return;
      }
      if (options.some((o) => o.value === state.testModal.effort)) return;
      const preferred = options.find((o) => o.value === "medium") || options[0];
      state.testModal.effort = preferred.value;
    }

    watch(() => state.testModal.model, syncEffortForSelectedModel);

    function abortActiveTest() {
      if (activeTestController) {
        activeTestController.abort();
        activeTestController = null;
      }
    }

    async function openTestModal(account) {
      abortActiveTest();
      const reqId = ++modalReqId;
      state.testModal.account = account;
      state.testModal.models = [];
      state.testModal.modelsLoading = true;
      state.testModal.modelsError = "";
      state.testModal.model = "";
      state.testModal.effort = "";
      state.testModal.testing = false;
      state.testModal.streamStatus = "";
      state.testModal.testError = "";
      state.testModal.replySrcdoc = "";
      state.testModal.lastResult = null;

      try {
        const payload = await api.modelTest.models(account.id);
        if (reqId !== modalReqId) return;
        const models = (payload?.models || []).map(toModelView);
        state.testModal.models = models;
        if (models.length) {
          state.testModal.model = models[0].value;
          syncEffortForSelectedModel();
        }
      } catch (error) {
        if (reqId !== modalReqId) return;
        state.testModal.modelsError = error.message;
        showToast(error.message, "error");
      } finally {
        if (reqId === modalReqId) {
          state.testModal.modelsLoading = false;
        }
      }
    }

    function closeTestModal() {
      abortActiveTest();
      modalReqId += 1;
      state.testModal.testing = false;
      state.testModal.modelsLoading = false;
      state.testModal.streamStatus = "";
      state.testModal.account = null;
    }

    async function runModelTest() {
      const account = state.testModal.account;
      if (!account || !canRunTest.value) return;

      abortActiveTest();
      const controller = new AbortController();
      activeTestController = controller;
      const reqId = modalReqId;
      const model = state.testModal.model;
      const effort = state.testModal.effort;

      state.testModal.testing = true;
      state.testModal.testError = "";
      state.testModal.streamStatus = "正在连接模型服务...";

      try {
        const payload = await api.modelTest.run(
          { accountId: account.id, model, effort },
          {
            signal: controller.signal,
            onStatus(status) {
              if (reqId !== modalReqId) return;
              if (status?.stage === "thinking") {
                state.testModal.streamStatus = "模型正在思考中，请稍候...";
              } else if (status?.stage === "generating") {
                const chars = Number(status.chars || 0);
                state.testModal.streamStatus = chars > 0
                  ? `正在接收模型回复（已生成 ${chars} 字符）...`
                  : "正在接收模型回复...";
              }
            }
          }
        );
        if (reqId !== modalReqId) return;
        state.testModal.replySrcdoc = buildIframeSrcdoc(payload?.html || "");
        state.testModal.lastResult = {
          model: payload?.model || model,
          effortLabel: payload?.effort ? (EFFORT_LABELS[payload.effort] || payload.effort) : "",
          testedAt: payload?.testedAt || new Date().toISOString()
        };
        showToast("测试完成", "success");
      } catch (error) {
        if (error?.name === "AbortError" || reqId !== modalReqId) return;
        state.testModal.testError = error.message;
        showToast(error.message, "error");
      } finally {
        if (activeTestController === controller) {
          activeTestController = null;
        }
        if (reqId === modalReqId) {
          state.testModal.testing = false;
          state.testModal.streamStatus = "";
        }
      }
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
      abortActiveTest();
      modalReqId += 1;
      window.removeEventListener("keydown", onKeyDown);
    });

    return {
      state,
      currentEffortOptions,
      canRunTest,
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
