import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { CPA_BASE_URL, MANAGEMENT_KEY, CODEX_RESPONSES_URL, TEST_RESULTS_DIR } from "../config.mjs";
import { httpError } from "../http.mjs";
import * as promptStore from "./prompt.mjs";

const WHAM_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const WINDOW_5H = 5 * 3600;
const WINDOW_7D = 7 * 24 * 3600;
const DANGER_BELOW = 15;
const LOW_BELOW = 35;
const TEST_TIMEOUT_MS = 300000;
const HEARTBEAT_INTERVAL_MS = 15000;
const TEST_COOLDOWN_MS = 2 * 60 * 60 * 1000;
const inFlightTests = new Set();

async function cpaRequest(apiPath, { method = "GET", body, timeoutMs = 45000 } = {}) {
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
    if (err.name === "AbortError") throw httpError(504, "CPA 服务请求超时");
    if (err instanceof TypeError) throw httpError(502, "CPA 服务不可用");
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

async function listCodexAccounts() {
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

      return {
        name: String(f?.name || ""),
        authIndex: String(f?.auth_index || f?.authIndex || ""),
        accountId: String(accountId),
        planType: rawPlan ? String(rawPlan).toLowerCase() : null,
        disabled: Boolean(f?.disabled),
        unavailable: Boolean(f?.unavailable)
      };
    });
}

// --------------------------------------------------------------------------
// 额度查询
// --------------------------------------------------------------------------

function quotaLevel(remainingPercent) {
  if (remainingPercent < DANGER_BELOW) return "danger";
  if (remainingPercent < LOW_BELOW) return "low";
  return "ready";
}

function deriveStatus(account, windows) {
  if (account.disabled || account.unavailable) return "disabled";
  if (!windows.length) return "unknown";
  const lowest = Math.min(...windows.map((w) => w.remainingPercent));
  if (lowest <= 0) return "exhausted";
  return quotaLevel(lowest);
}

function parseQuota(payload) {
  const rateLimit = payload?.rate_limit || payload?.rateLimit || {};
  const list = [
    rateLimit.primary_window || rateLimit.primaryWindow,
    rateLimit.secondary_window || rateLimit.secondaryWindow
  ].filter(Boolean);

  const fiveHour = list.find((w) => (w.limit_window_seconds || w.limitWindowSeconds) === WINDOW_5H) || list[0];
  const weekly = list.find((w) => (w.limit_window_seconds || w.limitWindowSeconds) === WINDOW_7D) || list[1];
  const windows = [];

  const buildWindow = (id, w) => {
    const rawUsed = w.used_percent ?? w.usedPercent;
    const hasUsed = rawUsed !== undefined && rawUsed !== null && rawUsed !== "";
    const used = Math.max(0, Math.min(100, Number(hasUsed ? rawUsed : (rateLimit.limit_reached ? 100 : 0)) || 0));
    const remaining = 100 - used;

    const resetSec = w.reset_at ?? w.resetAt;
    const resetAfter = w.reset_after_seconds ?? w.resetAfterSeconds;
    const resetAt = resetSec ? Number(resetSec) * 1000 : (resetAfter ? Date.now() + Number(resetAfter) * 1000 : null);

    return { id, remainingPercent: remaining, level: quotaLevel(remaining), resetAt };
  };

  if (fiveHour) windows.push(buildWindow("5h", fiveHour));
  if (weekly) windows.push(buildWindow("weekly", weekly));

  const plan = payload?.plan_type || payload?.planType;
  return {
    planType: plan ? String(plan).toLowerCase() : null,
    windows
  };
}

async function callWhamUsage(account) {
  if (!account.authIndex) throw new Error("missing auth_index");
  if (!account.accountId) throw new Error("missing chatgpt_account_id");

  const res = await cpaRequest("/v0/management/api-call", {
    method: "POST",
    timeoutMs: 60000,
    body: {
      auth_index: account.authIndex,
      method: "GET",
      url: WHAM_USAGE_URL,
      header: {
        Authorization: "Bearer $TOKEN$",
        "Content-Type": "application/json",
        "User-Agent": "codex_cli_rs/0.76.0 (Debian 13.0.0; x86_64) WindowsTerminal",
        "Chatgpt-Account-Id": account.accountId
      }
    }
  });

  const statusCode = Number(res.status_code || res.statusCode || 0);
  if (statusCode < 200 || statusCode >= 300) {
    const bodyText = typeof res.body === "string" ? res.body : JSON.stringify(res.body || {});
    throw new Error(bodyText || `upstream HTTP ${statusCode}`);
  }

  return parseQuota(typeof res.body === "string" ? JSON.parse(res.body) : res.body);
}

/**
 * 刷新并汇总所有 Codex 账号额度
 */
export async function refreshQuotas() {
  const accounts = await listCodexAccounts();

  const reports = await Promise.all(
    accounts.map(async (account) => {
      try {
        const quota = await callWhamUsage(account);
        return {
          id: account.authIndex,
          planType: quota.planType || account.planType,
          dashboardStatus: deriveStatus(account, quota.windows),
          windows: quota.windows
        };
      } catch {
        return { id: account.authIndex, planType: account.planType, dashboardStatus: "error", windows: [] };
      }
    })
  );

  const summary = { total: reports.length, ready: 0, low: 0, danger: 0, exhausted: 0, error: 0 };
  for (const r of reports) {
    if (summary[r.dashboardStatus] !== undefined) {
      summary[r.dashboardStatus]++;
    }
  }

  return {
    refreshedAt: new Date().toISOString(),
    accounts: reports,
    summary
  };
}

// --------------------------------------------------------------------------
// 模型测试：读取管理员保存的提示词并直连 Responses SSE 流透传
// --------------------------------------------------------------------------

function extractErrorText(bodyText, statusCode) {
  const text = bodyText.trim();
  if (!text) return `HTTP ${statusCode}`;
  try {
    const parsed = JSON.parse(text);
    const msg = parsed?.error?.message || parsed?.error || parsed?.detail || parsed?.message;
    if (typeof msg === "string" && msg.trim()) return msg.trim();
  } catch {
    // 上游返回纯文本错误时直接截取
  }
  return text.slice(0, 200);
}

function resultFilePath(accountId) {
  const safe = String(accountId || "").trim().replace(/[^a-zA-Z0-9_-]/g, "_");
  if (!safe) throw httpError(400, "缺少账号标识");
  return path.join(TEST_RESULTS_DIR, `${safe}.json`);
}

async function readSavedResult(accountId) {
  try {
    const raw = await readFile(resultFilePath(accountId), "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function saveTestResult(accountId, record) {
  await mkdir(TEST_RESULTS_DIR, { recursive: true });
  await writeFile(resultFilePath(accountId), JSON.stringify(record, null, 2), "utf8");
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

function calcNextAllowedAt(result) {
  const ts = result?.testedAt ? Date.parse(result.testedAt) : NaN;
  if (!Number.isFinite(ts)) return null;
  const nextAt = ts + TEST_COOLDOWN_MS;
  return nextAt > Date.now() ? new Date(nextAt).toISOString() : null;
}

function formatRemainingTime(ms) {
  const totalMinutes = Math.ceil(ms / 60000);
  if (totalMinutes <= 1) return "不到 1 分钟";
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours > 0 && minutes > 0) return `${hours} 小时 ${minutes} 分钟`;
  if (hours > 0) return `${hours} 小时`;
  return `${minutes} 分钟`;
}

/**
 * 读取当前管理员提示词与指定账号上次保存的测试结果
 */
export async function getTestState(accountId) {
  const id = String(accountId || "").trim();
  if (!id) throw httpError(400, "缺少账号标识");
  const [{ prompt }, result] = await Promise.all([
    promptStore.get(),
    readSavedResult(id)
  ]);
  return { prompt, result, nextAllowedAt: calcNextAllowedAt(result) };
}

/**
 * 读取管理员提示词，按指定账号、模型与思考等级流式透传上游 SSE 响应
 */
export async function test({ accountId, model, effort } = {}, res) {
  const targetId = String(accountId || "").trim();
  const modelId = String(model || "").trim();
  if (!targetId || !modelId) {
    throw httpError(400, "缺少账号或模型参数");
  }

  if (inFlightTests.has(targetId)) {
    throw httpError(429, "该账号正在执行模型测试，请稍候再试");
  }
  inFlightTests.add(targetId);

  let promptText;
  let account;
  let accessToken;
  let chatgptAccountId;
  try {
    const saved = await readSavedResult(targetId);
    const nextAllowedAt = calcNextAllowedAt(saved);
    if (nextAllowedAt) {
      const remainingMs = Date.parse(nextAllowedAt) - Date.now();
      throw httpError(429, `每 2 小时仅允许测试一次，请在 ${formatRemainingTime(remainingMs)} 后重试`);
    }

    const { prompt } = await promptStore.get();
    promptText = String(prompt || "").trim();
    if (!promptText) {
      throw httpError(400, "尚未配置模型提示词，请先在安全控制台保存提示词");
    }

    const accounts = await listCodexAccounts();
    account = accounts.find((item) => item.authIndex === targetId);
    if (!account) throw httpError(404, "未找到对应的 Codex 账号");
    if (!account.name) throw httpError(400, "账号缺少凭据文件名，无法获取访问凭证");

    const cred = await cpaRequest(`/v0/management/auth-files/download?name=${encodeURIComponent(account.name)}`);
    accessToken = String(cred?.access_token || cred?.accessToken || "").trim();
    chatgptAccountId = String(cred?.account_id || cred?.accountId || account.accountId || "").trim();
    if (!accessToken || !chatgptAccountId) {
      throw httpError(502, "无法从 CPA 获取该账号的访问凭证");
    }
  } catch (err) {
    inFlightTests.delete(targetId);
    throw err;
  }

  const reasoningEffort = String(effort || "").trim();
  const upstreamBody = {
    model: modelId,
    instructions: "",
    input: [{ type: "message", role: "user", content: [{ type: "input_text", text: promptText }] }],
    ...(reasoningEffort ? { reasoning: { effort: reasoningEffort } } : {}),
    store: false,
    stream: true
  };

  const controller = new AbortController();
  let timedOut = false;
  let clientClosed = false;
  let streamDone = false;

  const timeoutId = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, TEST_TIMEOUT_MS);

  const onClose = () => {
    if (!streamDone && !res.writableFinished) {
      clientClosed = true;
      controller.abort();
    }
  };
  res.on("close", onClose);

  let upstream;
  try {
    upstream = await fetch(CODEX_RESPONSES_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        Originator: "codex_cli_rs",
        "User-Agent": "codex_cli_rs/0.76.0 (Debian 13.0.0; x86_64) WindowsTerminal",
        "Chatgpt-Account-Id": chatgptAccountId
      },
      body: JSON.stringify(upstreamBody),
      signal: controller.signal
    });
  } catch (err) {
    inFlightTests.delete(targetId);
    streamDone = true;
    clearTimeout(timeoutId);
    res.off("close", onClose);
    if (clientClosed) return;
    if (timedOut || err.name === "AbortError") throw httpError(504, "模型测试请求超时");
    throw httpError(502, "无法连接模型上游服务");
  }

  if (!upstream.ok || !upstream.body) {
    inFlightTests.delete(targetId);
    const errText = upstream.ok ? "" : await upstream.text().catch(() => "");
    streamDone = true;
    clearTimeout(timeoutId);
    res.off("close", onClose);
    const status = upstream.status >= 400 && upstream.status < 600 ? upstream.status : 502;
    throw httpError(status, `模型调用失败：${extractErrorText(errText, upstream.status)}`);
  }

  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-store",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no"
  });

  let atLineBoundary = true;
  const heartbeatId = setInterval(() => {
    if (atLineBoundary && !clientClosed && !res.writableEnded) {
      res.write(": keep-alive\n\n");
    }
  }, HEARTBEAT_INTERVAL_MS);

  const decoder = new TextDecoder();
  let sseBuffer = "";
  let completedText = "";
  const doneTexts = [];
  let deltaText = "";
  let hasStreamError = false;

  const processSseLine = (rawLine) => {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") return;
    let evt;
    try {
      evt = JSON.parse(data);
    } catch {
      return;
    }
    if (evt?.type === "error" || evt?.type === "response.failed") {
      hasStreamError = true;
    } else if (evt?.type === "response.output_text.delta" && typeof evt.delta === "string") {
      deltaText += evt.delta;
    } else if (evt?.type === "response.output_text.done" && typeof evt.text === "string") {
      doneTexts.push(evt.text);
    } else if (evt?.type === "response.completed" || evt?.type === "response.done") {
      const text = extractOutputText(evt.response?.output);
      if (text) completedText = text;
    }
  };

  try {
    for await (const chunk of upstream.body) {
      if (clientClosed || res.writableEnded) break;
      res.write(chunk);
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (buf.length > 0) {
        atLineBoundary = buf[buf.length - 1] === 0x0a;
      }
      sseBuffer += decoder.decode(buf, { stream: true });
      const lines = sseBuffer.split(/\r?\n/);
      sseBuffer = lines.pop() ?? "";
      for (const line of lines) processSseLine(line);
    }

    sseBuffer += decoder.decode();
    if (sseBuffer.trim()) {
      for (const line of sseBuffer.split(/\r?\n/)) processSseLine(line);
    }

    if (!clientClosed && !timedOut && !hasStreamError) {
      const finalHtml = (completedText || doneTexts.join("\n") || deltaText).trim();
      if (finalHtml) {
        try {
          await saveTestResult(targetId, {
            accountId: targetId,
            model: modelId,
            effort: reasoningEffort,
            prompt: promptText,
            html: finalHtml,
            testedAt: new Date().toISOString()
          });
        } catch (saveErr) {
          console.error("[Codex Test Save Error]", saveErr);
        }
      }
    }
  } catch (err) {
    if (!clientClosed && !res.writableEnded) {
      const msg = timedOut ? "模型测试请求超时" : `模型流式读取失败：${err.message || "未知错误"}`;
      const prefix = atLineBoundary ? "" : "\n";
      res.write(`${prefix}event: error\ndata: ${JSON.stringify({ type: "error", error: { message: msg } })}\n\n`);
    }
  } finally {
    inFlightTests.delete(targetId);
    streamDone = true;
    clearInterval(heartbeatId);
    clearTimeout(timeoutId);
    res.off("close", onClose);
    if (!res.writableEnded) {
      res.end();
    }
  }
}
