// ==========================================================================
// Centralized API Client (front/api.js)
// ==========================================================================

import { reactive } from "vue";

const TOKEN_STORAGE_KEY = "dashboard_admin_token";

/**
 * 全局管理员认证状态（单例，组件直接读取即可响应式更新）
 * - token 为空即视为未登录
 * - expiredReason 记录凭证被动失效（401）的原因，主动登录 / 锁定时清空
 */
export const auth = reactive({
  token: sessionStorage.getItem(TOKEN_STORAGE_KEY) || "",
  expiredReason: ""
});

export function login(token) {
  auth.token = token;
  auth.expiredReason = "";
  sessionStorage.setItem(TOKEN_STORAGE_KEY, token);
}

export function logout(expiredReason = "") {
  auth.token = "";
  auth.expiredReason = expiredReason;
  sessionStorage.removeItem(TOKEN_STORAGE_KEY);
}

async function checkResponse(response) {
  if (response.ok) return;
  const payload = await response.json().catch(() => null);
  const error = new Error(payload?.error || `请求失败（HTTP ${response.status}）`);
  error.code = payload?.code;
  error.status = response.status;
  throw error;
}

/**
 * 统一的 JSON API 请求封装：成功返回响应数据；失败抛出 Error，message 为可直接展示的中文提示
 * @param {string} path API 路由路径
 * @param {object} [options] fetch 配置，额外支持 token（Bearer Token）
 * @returns {Promise<any>}
 */
async function requestJson(path, { token, ...options } = {}) {
  const headers = { "Content-Type": "application/json" };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  let response;
  try {
    response = await fetch(path, { ...options, headers });
  } catch {
    throw new Error("网络连接失败，请检查网络后重试");
  }

  await checkResponse(response);
  return response.json().catch(() => null);
}

function extractOutputText(output) {
  if (!Array.isArray(output)) return "";
  const parts = [];
  for (const item of output) {
    if (item?.type !== "message" || !Array.isArray(item.content)) continue;
    for (const block of item.content) {
      if ((block?.type === "output_text" || typeof block?.text === "string") && block.text) {
        parts.push(block.text);
      }
    }
  }
  return parts.join("");
}

/**
 * 解析上游透传的标准 Responses SSE 流并返回完整回复文本
 */
async function requestSse(path, { method = "POST", body, onProgress, signal } = {}) {
  let response;
  try {
    response = await fetch(path, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
      signal
    });
  } catch (error) {
    if (error?.name === "AbortError") throw error;
    throw new Error("网络连接失败，请检查网络后重试");
  }

  await checkResponse(response);
  if (!response.body) {
    throw new Error("当前浏览器不支持流式响应读取");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let completedText = "";
  const doneTexts = [];
  let deltaText = "";

  const processLine = (rawLine) => {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) return;
    const payloadText = line.slice(5).trim();
    if (!payloadText || payloadText === "[DONE]") return;

    let evt;
    try {
      evt = JSON.parse(payloadText);
    } catch {
      return;
    }

    if (evt?.type === "error") {
      throw new Error(evt.error?.message || evt.message || "模型返回错误");
    }
    if (evt?.type === "response.failed") {
      throw new Error(evt.response?.error?.message || evt.message || "模型生成失败");
    }
    if (evt?.type === "response.output_text.delta" && typeof evt.delta === "string") {
      deltaText += evt.delta;
      onProgress?.(deltaText.length);
    } else if (evt?.type === "response.output_text.done" && typeof evt.text === "string") {
      doneTexts.push(evt.text);
    } else if (evt?.type === "response.completed" || evt?.type === "response.done") {
      const text = extractOutputText(evt.response?.output);
      if (text) completedText = text;
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) processLine(line);
  }

  buffer += decoder.decode();
  if (buffer.trim()) {
    for (const line of buffer.split(/\r?\n/)) processLine(line);
  }

  const finalText = (completedText || doneTexts.join("\n") || deltaText).trim();
  if (!finalText) {
    throw new Error("模型未返回有效回复内容");
  }
  return finalText;
}

/**
 * 受保护接口请求封装（自动附加 Bearer Token；401 时清除凭证并记录失效原因）
 */
async function authRequest(path, options = {}) {
  try {
    return await requestJson(path, { token: auth.token, ...options });
  } catch (error) {
    if (error.code === "TOKEN_EXPIRED" || error.status === 401) {
      logout(error.message);
    }
    throw error;
  }
}

/**
 * 统一后端 API 客户端：分组与后端服务一一对应（codex / admin / prompt / fail2ban / ipStats）
 */
export const api = {
  codex: {
    refreshQuotas() {
      return requestJson("/api/quotas/refresh", { method: "POST" });
    },

    getTest(accountId) {
      return requestJson(`/api/codex/test?accountId=${encodeURIComponent(accountId)}`);
    },

    test({ accountId, model, effort }, { onProgress, signal } = {}) {
      return requestSse("/api/codex/test", {
        body: { accountId, model, effort },
        onProgress,
        signal
      });
    }
  },

  admin: {
    verify(password) {
      return requestJson("/api/admin/verify", {
        method: "POST",
        body: JSON.stringify({ password })
      });
    }
  },

  prompt: {
    get() {
      return authRequest("/api/admin/prompt");
    },

    save(prompt) {
      return authRequest("/api/admin/prompt", {
        method: "POST",
        body: JSON.stringify({ prompt })
      });
    }
  },

  // 写操作返回最新状态，结构与 status() 一致
  fail2ban: {
    status() {
      return authRequest("/api/admin/fail2ban/status");
    },

    ban(ip) {
      return authRequest("/api/admin/fail2ban/ban", {
        method: "POST",
        body: JSON.stringify({ ip })
      });
    },

    unban(ip) {
      return authRequest("/api/admin/fail2ban/unban", {
        method: "POST",
        body: JSON.stringify({ ip })
      });
    },

    unbanAll() {
      return authRequest("/api/admin/fail2ban/unban-all", { method: "POST" });
    }
  },

  // 从未运行过统计时 latest() 返回 null
  ipStats: {
    latest() {
      return authRequest("/api/admin/ip-stats/latest");
    },

    run() {
      return authRequest("/api/admin/ip-stats/run", { method: "POST" });
    }
  }
};
