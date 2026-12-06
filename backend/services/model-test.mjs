import { CODEX_RESPONSES_URL } from "../config.mjs";
import { cpaRequest, getCodexCredential, listCodexAccounts, refreshCodexCredential } from "./cpa.mjs";
import * as promptStore from "./prompt.mjs";
import { httpError } from "../http.mjs";

const DEFAULT_EFFORTS = ["low", "medium", "high"];
const UPSTREAM_TIMEOUT_MS = 300000;
const HEARTBEAT_INTERVAL_MS = 10000;
const STATUS_THROTTLE_MS = 250;

const HTML_INSTRUCTIONS = [
  "请直接以 HTML 格式输出回复内容（可输出完整 HTML 文档或语义化 HTML 片段，支持使用 <style>、<svg>、<canvas> 或内联 <script> 实现排版与交互动画）。",
  "不要在 HTML 外包裹 ```html 等 Markdown 代码块，也不要在 HTML 前后附加额外解释文字。"
].join("\n");

class StreamUpstreamError extends Error {}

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
  const wholeFenced = text.match(/^```(?:html|xml|svg)?\s*\r?\n?([\s\S]*?)\r?\n?```$/i);
  if (wholeFenced) {
    text = wholeFenced[1].trim();
  } else {
    const embeddedFenced = text.match(/```(?:html|xml|svg)\s*\r?\n([\s\S]*?)\r?\n?```/i);
    if (embeddedFenced && /<[a-zA-Z][^>]*>/.test(embeddedFenced[1])) {
      text = embeddedFenced[1].trim();
    }
  }
  if (!/<[a-zA-Z][^>]*>/.test(text)) {
    return text
      .split(/\r?\n\s*\r?\n/)
      .map((para) => `<p>${escapeHtml(para.trim()).replace(/\r?\n/g, "<br>")}</p>`)
      .join("");
  }
  return text;
}

async function fetchCodexStream(credential, upstreamBody, signal) {
  const headers = {
    Authorization: `Bearer ${credential.accessToken}`,
    "Content-Type": "application/json",
    Accept: "text/event-stream",
    Originator: "codex_cli_rs",
    "User-Agent": "codex_cli_rs/0.76.0 (Debian 13.0.0; x86_64) WindowsTerminal"
  };
  if (credential.accountId) {
    headers["Chatgpt-Account-Id"] = credential.accountId;
  }
  return fetch(CODEX_RESPONSES_URL, {
    method: "POST",
    headers,
    body: JSON.stringify(upstreamBody),
    signal
  });
}

/**
 * 使用管理员保存的提示词，直连 Codex Responses 流式接口并向前端透传 SSE 进度与最终 HTML
 */
export async function run({ accountId, model, effort } = {}, req, res) {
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

  let credential = await getCodexCredential(account);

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

  const controller = new AbortController();
  let timedOut = false;
  let clientClosed = false;
  let streamDone = false;

  const timeoutId = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, UPSTREAM_TIMEOUT_MS);

  const onResClose = () => {
    if (!streamDone && !res.writableFinished) {
      clientClosed = true;
      controller.abort();
    }
  };
  res.on("close", onResClose);

  let upstreamRes;
  try {
    try {
      upstreamRes = await fetchCodexStream(credential, upstreamBody, controller.signal);
      if (upstreamRes.status === 401) {
        await upstreamRes.body?.cancel().catch(() => {});
        await refreshCodexCredential(account);
        credential = await getCodexCredential(account);
        upstreamRes = await fetchCodexStream(credential, upstreamBody, controller.signal);
      }
    } catch (err) {
      if (clientClosed) return;
      if (timedOut || err.name === "AbortError") {
        throw httpError(504, "模型测试请求超时");
      }
      if (err instanceof TypeError) {
        throw httpError(502, "无法连接模型上游服务");
      }
      throw err;
    }

    if (!upstreamRes.ok) {
      const errBody = await upstreamRes.text().catch(() => "");
      const errMsg = extractUpstreamError(null, errBody, upstreamRes.status);
      const outStatus = upstreamRes.status >= 400 && upstreamRes.status < 600 ? upstreamRes.status : 502;
      throw httpError(outStatus, `模型调用失败：${errMsg}`);
    }

    if (!upstreamRes.body) {
      throw httpError(502, "模型上游未返回流式数据");
    }
  } catch (err) {
    streamDone = true;
    clearTimeout(timeoutId);
    res.off("close", onResClose);
    throw err;
  }

  // 上游已建立 200 流，切入 SSE 透传模式（禁用 Nginx 缓冲并定时保活）
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-store",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no"
  });

  const writeSse = (event, payload) => {
    if (clientClosed || res.writableEnded) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
  };

  writeSse("status", { stage: "thinking" });

  const heartbeatId = setInterval(() => {
    if (!clientClosed && !res.writableEnded) {
      res.write(": keep-alive\n\n");
    }
  }, HEARTBEAT_INTERVAL_MS);

  let completedText = "";
  const doneTexts = [];
  let deltaText = "";
  let parsedEvents = 0;
  let nonSseBuffer = "";
  let lastStatusAt = 0;

  const processLine = (rawLine) => {
    const line = rawLine.trim();
    if (!line) return;
    if (!line.startsWith("data:")) {
      if (parsedEvents === 0 && nonSseBuffer.length < 524288) {
        nonSseBuffer += `${line}\n`;
      }
      return;
    }
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") return;

    let evt;
    try {
      evt = JSON.parse(data);
    } catch {
      return;
    }
    parsedEvents += 1;

    if (evt?.type === "error") {
      const errMsg = evt.error?.message || evt.message || "未知错误";
      throw new StreamUpstreamError(`模型返回错误：${errMsg}`);
    }
    if (evt?.type === "response.failed") {
      const errMsg = evt.response?.error?.message || evt.message || "未知错误";
      throw new StreamUpstreamError(`模型生成失败：${errMsg}`);
    }

    if (evt?.type === "response.completed" || evt?.type === "response.done") {
      const text = extractMessageTextFromOutput(evt.response?.output);
      if (text) completedText = text;
    } else if (evt?.type === "response.output_text.done" && typeof evt.text === "string") {
      doneTexts.push(evt.text);
    } else if (evt?.type === "response.output_text.delta" && typeof evt.delta === "string") {
      deltaText += evt.delta;
      const now = Date.now();
      if (now - lastStatusAt >= STATUS_THROTTLE_MS) {
        lastStatusAt = now;
        writeSse("status", { stage: "generating", chars: deltaText.length });
      }
    }
  };

  try {
    const reader = upstreamRes.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        processLine(line);
      }
    }

    buffer += decoder.decode();
    if (buffer.trim()) {
      for (const line of buffer.split(/\r?\n/)) {
        processLine(line);
      }
    }

    let fallbackText = "";
    if (parsedEvents === 0 && nonSseBuffer.trim()) {
      try {
        const json = JSON.parse(nonSseBuffer);
        fallbackText =
          extractMessageTextFromOutput(json?.output) ||
          (typeof json?.output_text === "string" ? json.output_text : "");
      } catch {
        // 忽略非 JSON 文本
      }
    }

    const rawText = completedText || doneTexts.join("\n") || deltaText || fallbackText;
    if (!rawText.trim()) {
      writeSse("error", { error: "模型未返回有效回复内容" });
    } else {
      writeSse("result", {
        accountId: account.authIndex,
        model: modelId,
        effort: reasoningEffort,
        html: normalizeReplyHtml(rawText),
        testedAt: new Date().toISOString()
      });
    }
  } catch (err) {
    if (clientClosed) return;
    if (timedOut) {
      writeSse("error", { error: "模型测试请求超时" });
    } else if (err instanceof StreamUpstreamError) {
      writeSse("error", { error: err.message });
    } else {
      writeSse("error", { error: `模型流式读取失败：${err.message || "未知错误"}` });
    }
  } finally {
    streamDone = true;
    clearInterval(heartbeatId);
    clearTimeout(timeoutId);
    res.off("close", onResClose);
    if (!res.writableEnded) {
      res.end();
    }
  }
}
