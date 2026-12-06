import { cpaRequest, listCodexAccounts } from "./cpa.mjs";
import * as promptStore from "./prompt.mjs";
import { httpError } from "../http.mjs";

const CODEX_RESPONSES_URL = "https://chatgpt.com/backend-api/codex/responses";
const DEFAULT_EFFORTS = ["low", "medium", "high"];

const HTML_INSTRUCTIONS = [
  "请直接输出可用于网页容器内嵌渲染的语义化 HTML 片段（例如 <h4>、<p>、<ul>、<ol>、<table>、<pre><code>、<blockquote>）。",
  "不要输出 <!DOCTYPE>、<html>、<head>、<body>、<script> 或 <style> 标签，也不要使用 ```html 等 Markdown 代码块包裹输出。"
].join("\n");

async function findCodexAccount(accountId) {
  const id = String(accountId || "").trim();
  if (!id) {
    throw httpError(400, "缺少账号标识 accountId");
  }
  const accounts = await listCodexAccounts();
  const account = accounts.find((item) => item.authIndex === id);
  if (!account) {
    throw httpError(404, "未找到对应的 Codex 账号");
  }
  return account;
}

function isTextOutputModel(item, def) {
  const id = String(item?.id || def?.id || "").toLowerCase();
  if (!id || id.startsWith("gpt-image-")) return false;
  const modalities = def?.supportedOutputModalities || item?.supportedOutputModalities;
  if (Array.isArray(modalities) && !modalities.includes("text")) {
    return false;
  }
  return true;
}

function resolveEfforts(def) {
  if (!def) return [...DEFAULT_EFFORTS];
  if (!def.thinking) return [];
  const levels = def.thinking.levels;
  return Array.isArray(levels) ? levels.map((v) => String(v || "").trim()).filter(Boolean) : [];
}

/**
 * 获取指定 Codex 账号的真实可用模型及思考等级列表
 */
export async function models(accountId) {
  const account = await findCodexAccount(accountId);
  if (!account.name) {
    throw httpError(400, "账号缺少凭据文件名，无法获取模型列表");
  }

  const [credentialRes, definitionsRes] = await Promise.all([
    cpaRequest(`/v0/management/auth-files/models?name=${encodeURIComponent(account.name)}`),
    cpaRequest("/v0/management/model-definitions/codex").catch(() => ({ models: [] }))
  ]);

  const rawModels = Array.isArray(credentialRes?.models) ? credentialRes.models : [];
  const defList = Array.isArray(definitionsRes?.models) ? definitionsRes.models : [];
  const defMap = new Map(defList.filter((d) => d?.id).map((d) => [d.id, d]));

  const list = rawModels
    .filter((item) => isTextOutputModel(item, defMap.get(item?.id)))
    .map((item) => {
      const def = defMap.get(item.id);
      return {
        id: String(item.id),
        displayName: String(item.display_name || def?.display_name || item.id),
        efforts: resolveEfforts(def)
      };
    });

  return {
    accountId: account.authIndex,
    models: list
  };
}

function extractUpstreamError(rawBody, bodyText, statusCode) {
  let parsed = rawBody && typeof rawBody === "object" ? rawBody : null;
  if (!parsed && bodyText) {
    try {
      parsed = JSON.parse(bodyText);
    } catch {
      parsed = null;
    }
  }
  const msg = parsed?.error?.message || parsed?.error || parsed?.detail || parsed?.message;
  if (typeof msg === "string" && msg.trim()) return msg.trim();
  const trimmed = String(bodyText || "").trim();
  return trimmed ? trimmed.slice(0, 300) : `HTTP ${statusCode}`;
}

function extractMessageTextFromOutput(output) {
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

function extractResponsesText(bodyText) {
  let completedText = "";
  const doneTexts = [];
  let deltaText = "";
  let parsedEvents = 0;

  for (const rawLine of String(bodyText || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") continue;

    let evt;
    try {
      evt = JSON.parse(data);
    } catch {
      continue;
    }
    parsedEvents += 1;

    if (evt?.type === "error") {
      const errMsg = evt.error?.message || evt.message || "未知错误";
      throw httpError(502, `模型返回错误：${errMsg}`);
    }
    if (evt?.type === "response.failed") {
      const errMsg = evt.response?.error?.message || evt.message || "未知错误";
      throw httpError(502, `模型生成失败：${errMsg}`);
    }

    if (evt?.type === "response.completed" || evt?.type === "response.done") {
      const text = extractMessageTextFromOutput(evt.response?.output);
      if (text) completedText = text;
    } else if (evt?.type === "response.output_text.done" && typeof evt.text === "string") {
      doneTexts.push(evt.text);
    } else if (evt?.type === "response.output_text.delta" && typeof evt.delta === "string") {
      deltaText += evt.delta;
    }
  }

  // 非 SSE 单体 JSON 响应兜底
  if (parsedEvents === 0) {
    try {
      const json = JSON.parse(bodyText);
      const direct = extractMessageTextFromOutput(json?.output) || (typeof json?.output_text === "string" ? json.output_text : "");
      if (direct) return direct;
    } catch {
      // 忽略非 JSON
    }
  }

  return completedText || doneTexts.join("\n") || deltaText;
}

function escapeHtml(text) {
  return String(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function normalizeReplyHtml(rawText) {
  let text = String(rawText || "").trim();
  const fenced = text.match(/^```(?:html)?\s*\r?\n?([\s\S]*?)\r?\n?```$/i);
  if (fenced) {
    text = fenced[1].trim();
  }
  if (!/<[a-zA-Z][^>]*>/.test(text)) {
    return text
      .split(/\r?\n\s*\r?\n/)
      .map((para) => `<p>${escapeHtml(para.trim()).replace(/\r?\n/g, "<br>")}</p>`)
      .join("");
  }
  return text;
}

/**
 * 使用管理员保存的提示词，通过真实 Codex 上游接口执行一次模型测试
 */
export async function run({ accountId, model, effort } = {}) {
  const modelId = String(model || "").trim();
  if (!modelId) {
    throw httpError(400, "请选择测试模型");
  }
  const reasoningEffort = String(effort || "").trim();

  const account = await findCodexAccount(accountId);
  if (!account.authIndex || !account.accountId) {
    throw httpError(400, "账号缺少鉴权信息，无法发起模型测试");
  }

  const { prompt } = await promptStore.get();
  const promptText = String(prompt || "").trim();
  if (!promptText) {
    throw httpError(400, "尚未配置模型提示词，请先在安全控制台保存提示词");
  }

  const upstreamBody = {
    model: modelId,
    instructions: HTML_INSTRUCTIONS,
    input: [
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: promptText }]
      }
    ],
    store: false,
    stream: true
  };
  if (reasoningEffort) {
    upstreamBody.reasoning = { effort: reasoningEffort };
  }

  const res = await cpaRequest("/v0/management/api-call", {
    method: "POST",
    timeoutMs: 180000,
    timeoutMessage: "模型测试请求超时",
    body: {
      auth_index: account.authIndex,
      method: "POST",
      url: CODEX_RESPONSES_URL,
      header: {
        Authorization: "Bearer $TOKEN$",
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        Originator: "codex_cli_rs",
        "User-Agent": "codex_cli_rs/0.76.0 (Debian 13.0.0; x86_64) WindowsTerminal",
        "Chatgpt-Account-Id": account.accountId
      },
      data: JSON.stringify(upstreamBody)
    }
  });

  const statusCode = Number(res.status_code || res.statusCode || 0);
  const bodyText = typeof res.body === "string" ? res.body : JSON.stringify(res.body || {});
  if (statusCode < 200 || statusCode >= 300) {
    const errMsg = extractUpstreamError(res.body, bodyText, statusCode);
    const outStatus = statusCode >= 400 && statusCode < 600 ? statusCode : 502;
    throw httpError(outStatus, `模型调用失败：${errMsg}`);
  }

  const rawText = extractResponsesText(bodyText);
  if (!rawText.trim()) {
    throw httpError(502, "模型未返回有效回复内容");
  }

  return {
    accountId: account.authIndex,
    model: modelId,
    effort: reasoningEffort,
    html: normalizeReplyHtml(rawText),
    testedAt: new Date().toISOString()
  };
}
