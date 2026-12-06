import { CPA_BASE_URL, MANAGEMENT_KEY } from "../config.mjs";
import { httpError } from "../http.mjs";

// 底层 CPA 代理请求（带超时控制与错误规范化）
export async function cpaRequest(
  apiPath,
  { method = "GET", body, timeoutMs = 45000, timeoutMessage = "CPA 服务请求超时", unavailableMessage = "CPA 服务不可用" } = {}
) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(`${CPA_BASE_URL}${apiPath}`, {
      method,
      headers: {
        Authorization: `Bearer ${MANAGEMENT_KEY}`,
        "Content-Type": "application/json"
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal
    });

    // CPA 响应是外部数据：在这里统一规范为对象，后续代码直接使用
    const text = await res.text();
    let payload;
    try {
      payload = JSON.parse(text || "{}") || {};
    } catch {
      payload = { raw: text };
    }

    if (!res.ok) {
      throw httpError(res.status, `CPA 请求失败：${payload.error || payload.raw || `HTTP ${res.status}`}`);
    }
    return payload;
  } catch (err) {
    if (err.name === "AbortError") throw httpError(504, timeoutMessage);
    if (err instanceof TypeError) throw httpError(502, unavailableMessage);
    throw err;
  } finally {
    clearTimeout(timeout);
  }
}

function parseJwt(token) {
  if (typeof token !== "string" || !token.includes(".")) return null;
  try {
    const b64 = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(Buffer.from(b64, "base64").toString("utf8"));
  } catch {
    return null;
  }
}

// 获取并筛选 Codex 账号列表
export async function listCodexAccounts() {
  const payload = await cpaRequest("/v0/management/auth-files");
  const files = Array.isArray(payload.files) ? payload.files : [];

  return files
    .filter((f) => String(f?.provider || f?.type || "").toLowerCase() === "codex")
    .map((f) => {
      const token = f?.id_token || f?.metadata?.id_token || f?.attributes?.id_token;
      const claims = typeof token === "object" ? token : (parseJwt(token) || {});
      const auth = claims["https://api.openai.com/auth"] || {};

      const accountId = claims.chatgpt_account_id || auth.chatgpt_account_id || f?.account_id || f?.account || f?.project_id || "";
      const rawPlan = claims.plan_type || auth.plan_type || f?.plan_type || f?.planType || "";
      const planType = rawPlan ? String(rawPlan).toLowerCase() : null;

      return {
        name: String(f?.name || ""),
        authIndex: String(f?.auth_index || f?.authIndex || ""),
        accountId: String(accountId),
        planType,
        disabled: Boolean(f?.disabled),
        unavailable: Boolean(f?.unavailable)
      };
    });
}

// 从 CPA 下载指定 Codex 账号的最新访问凭证（供上游直连流式请求使用）
export async function getCodexCredential(account) {
  if (!account?.name) {
    throw httpError(400, "账号缺少凭据文件名，无法获取访问凭证");
  }
  const payload = await cpaRequest(`/v0/management/auth-files/download?name=${encodeURIComponent(account.name)}`);
  const accessToken = String(payload?.access_token || payload?.accessToken || "").trim();
  const accountId = String(payload?.account_id || payload?.accountId || account.accountId || "").trim();
  if (!accessToken) {
    throw httpError(502, "无法从 CPA 获取该账号的访问凭证");
  }
  return { accessToken, accountId };
}

// 请求 CPA 刷新指定账号凭据
export async function refreshCodexCredential(account) {
  if (!account?.name) return;
  await cpaRequest("/v0/management/auth-files/refresh", {
    method: "POST",
    body: { name: account.name, auth_index: account.authIndex }
  });
}
