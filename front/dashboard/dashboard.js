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
        replyHtml: "",
        lastResult: null
      }
    });

    let modalReqId = 0;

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
      if (state.testModal.testing) return "正在调用模型生成回复...";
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

    async function openTestModal(account) {
      const reqId = ++modalReqId;
      state.testModal.account = account;
      state.testModal.models = [];
      state.testModal.modelsLoading = true;
      state.testModal.modelsError = "";
      state.testModal.model = "";
      state.testModal.effort = "";
      state.testModal.testing = false;
      state.testModal.replyHtml = "";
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
      modalReqId += 1;
      state.testModal.testing = false;
      state.testModal.modelsLoading = false;
      state.testModal.account = null;
    }

    async function runModelTest() {
      const account = state.testModal.account;
      if (!account || !canRunTest.value) return;

      const reqId = modalReqId;
      const model = state.testModal.model;
      const effort = state.testModal.effort;
      state.testModal.testing = true;

      try {
        const payload = await api.modelTest.run({ accountId: account.id, model, effort });
        if (reqId !== modalReqId) return;
        state.testModal.replyHtml = sanitizeHtml(payload?.html || "");
        state.testModal.lastResult = {
          model: payload?.model || model,
          effortLabel: payload?.effort ? (EFFORT_LABELS[payload.effort] || payload.effort) : "",
          testedAt: payload?.testedAt || new Date().toISOString()
        };
        showToast("测试完成", "success");
      } catch (error) {
        if (reqId !== modalReqId) return;
        showToast(error.message, "error");
      } finally {
        if (reqId === modalReqId) {
          state.testModal.testing = false;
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
