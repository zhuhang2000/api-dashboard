import http from "node:http";
import os from "node:os";
import path from "node:path";
import { jsonResponse } from "../backend/http.mjs";
import { serveStatic } from "../backend/routes/static.mjs";

const accounts = [
  { id: "demo-01", plan: "plus", used5h: 12, usedWeek: 27 },
  { id: "demo-02", plan: "pro", used5h: 74, usedWeek: 40 },
  { id: "demo-03", plan: "free", used5h: 100, usedWeek: 100 }
];

const previewModels = [
  {
    id: "gpt-6.2-astra",
    display_name: "GPT 6.2 Astra",
    supportedOutputModalities: ["text"],
    thinking: { levels: ["low", "medium", "high", "xhigh", "max"] }
  },
  {
    id: "gpt-6.1-sol",
    display_name: "GPT 6.1 Sol",
    supportedOutputModalities: ["text"],
    thinking: { levels: ["low", "medium", "high", "xhigh", "max"] }
  },
  {
    id: "codex-auto-review",
    display_name: "Codex Auto Review",
    supportedOutputModalities: ["text"],
    thinking: { levels: ["low", "medium", "high", "xhigh"] }
  },
  {
    id: "gpt-image-2.6",
    display_name: "GPT Image 2.6",
    supportedOutputModalities: null,
    thinking: null
  }
];

function escapeHtml(text) {
  return String(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const host = "127.0.0.1";
const port = Number(process.env.PREVIEW_PORT || 4174);
const origin = `http://${host}:${port}`;
Object.assign(process.env, {
  CPA_BASE_URL: origin,
  MANAGEMENT_KEY: "admin123",
  HOST: host,
  PORT: String(port),
  MODEL_PROMPT_FILE: process.env.MODEL_PROMPT_FILE || path.join(os.tmpdir(), `cpa-preview-prompt-${port}.txt`),
  CODEX_RESPONSES_URL: `${origin}/mock/codex/responses`
});
const { handleApi } = await import("../backend/routes/api.mjs");
const { requireAdmin } = await import("../backend/services/admin-auth.mjs");

http.createServer(async (req, res) => {
  try {
    const reqUrl = new URL(req.url, origin);
    const { pathname } = reqUrl;
    if (req.method === "GET" && pathname === "/v0/management/auth-files") {
      const files = accounts.map(({ id, plan }) => ({
        name: `codex-${id}-${plan}.json`,
        provider: "codex",
        auth_index: id,
        account_id: id,
        plan_type: plan
      }));
      return jsonResponse(res, 200, { files });
    }
    if (req.method === "GET" && pathname === "/v0/management/auth-files/models") {
      const models = previewModels.map(({ id, display_name }) => ({
        id,
        display_name,
        owned_by: "openai",
        type: "openai"
      }));
      return jsonResponse(res, 200, { models });
    }
    if (req.method === "GET" && pathname === "/v0/management/model-definitions/codex") {
      return jsonResponse(res, 200, { channel: "codex", models: previewModels });
    }
    if (req.method === "GET" && pathname === "/v0/management/auth-files/download") {
      const name = reqUrl.searchParams.get("name") || "";
      const account = accounts.find(({ id, plan }) => `codex-${id}-${plan}.json` === name);
      if (!account) return jsonResponse(res, 404, { error: "模拟凭据不存在" });
      return jsonResponse(res, 200, { access_token: `preview-token-${account.id}`, account_id: account.id });
    }
    if (req.method === "POST" && pathname === "/mock/codex/responses") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const upstream = JSON.parse(body || "{}");
      const model = upstream.model || "unknown";
      const effort = upstream.reasoning?.effort || "default";
      const userPrompt = upstream.input?.[0]?.content?.[0]?.text || "";
      const acctId = req.headers["chatgpt-account-id"] || "unknown";
      const replyHtml = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<style>
  body { margin: 0; padding: 18px; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color: #1f2937; background: #ffffff; }
  .card { border: 1px solid #e5e7eb; border-radius: 12px; padding: 16px; background: #f9fafb; }
  h4 { margin: 0 0 8px; font-size: 15px; color: #111827; }
  p { margin: 6px 0 12px; font-size: 13px; color: #4b5563; }
  .stage { display: flex; align-items: center; gap: 16px; padding: 12px; border-radius: 10px; background: #eef2ff; margin-bottom: 12px; }
  .wheel { transform-origin: center; animation: spin 2s linear infinite; }
  @keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
  pre { margin: 0; padding: 10px 12px; border-radius: 8px; background: #ffffff; border: 1px solid #e5e7eb; font-size: 12px; overflow-x: auto; }
</style>
</head>
<body>
  <div class="card">
    <h4>流式 SSE + 沙箱动画预览</h4>
    <p>账号 <code>${escapeHtml(acctId)}</code> · 模型 <code>${escapeHtml(model)}</code> · 思考等级 <strong>${escapeHtml(effort)}</strong></p>
    <div class="stage">
      <svg width="56" height="56" viewBox="0 0 64 64" aria-hidden="true">
        <g class="wheel">
          <circle cx="32" cy="32" r="22" fill="none" stroke="#4f46e5" stroke-width="4" />
          <line x1="32" y1="10" x2="32" y2="54" stroke="#4f46e5" stroke-width="3" />
          <line x1="10" y1="32" x2="54" y2="32" stroke="#4f46e5" stroke-width="3" />
        </g>
      </svg>
      <span>CSS @keyframes 与独立 SVG 动画正在 sandbox iframe 内运行</span>
    </div>
    <pre><code>${escapeHtml(userPrompt)}</code></pre>
  </div>
</body>
</html>`;

      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache"
      });
      res.write(`event: response.created\ndata: ${JSON.stringify({ type: "response.created" })}\n\n`);
      const mid = Math.floor(replyHtml.length / 2);
      await new Promise((r) => setTimeout(r, 120));
      res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: replyHtml.slice(0, mid) })}\n\n`);
      await new Promise((r) => setTimeout(r, 120));
      res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: replyHtml.slice(mid) })}\n\n`);
      res.write(`event: response.completed\ndata: ${JSON.stringify({
        type: "response.completed",
        response: {
          status: "completed",
          output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: replyHtml }] }]
        }
      })}\n\n`);
      res.end();
      return;
    }
    if (req.method === "POST" && pathname === "/v0/management/api-call") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const { auth_index } = JSON.parse(body);
      const account = accounts.find(({ id }) => id === auth_index);
      if (!account) return jsonResponse(res, 404, { error: "模拟账户不存在" });

      return jsonResponse(res, 200, {
        status_code: 200,
        body: {
          rate_limit: {
            primary_window: { limit_window_seconds: 18000, used_percent: account.used5h, reset_after_seconds: 7200 },
            secondary_window: { limit_window_seconds: 604800, used_percent: account.usedWeek, reset_after_seconds: 259200 }
          }
        }
      });
    }
    if (
      pathname === "/api/quotas/refresh" ||
      pathname === "/api/model-test/models" ||
      pathname === "/api/model-test/run" ||
      pathname === "/api/admin/verify" ||
      pathname === "/api/admin/prompt"
    ) {
      return await handleApi(req, res, pathname);
    }
    if (pathname.startsWith("/api/admin/")) {
      requireAdmin(req);
      if (req.method === "GET" && pathname === "/api/admin/fail2ban/status") {
        return jsonResponse(res, 200, {
          jail: "local-preview", currentlyBanned: 0, totalBanned: 0,
          totalFailed: 0, bannedIps: [], updatedAt: new Date().toISOString()
        });
      }
      if (req.method === "GET" && pathname === "/api/admin/ip-stats/latest") {
        return jsonResponse(res, 200, null);
      }
      return jsonResponse(res, 501, { error: "本地预览仅支持查看控制台" });
    }
    await serveStatic(req, res, pathname);
  } catch (error) {
    if (!error.statusCode) console.error(error);
    if (!res.headersSent) {
      jsonResponse(res, error.statusCode || 500, {
        error: error.statusCode ? error.message : "本地预览请求失败", code: error.code
      });
    } else if (!res.writableEnded) {
      res.end();
    }
  }
}).listen(port, host, () => console.log(`CPA 模拟账户看板 ${origin}`));
