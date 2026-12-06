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
  MODEL_PROMPT_FILE: process.env.MODEL_PROMPT_FILE || path.join(os.tmpdir(), `cpa-preview-prompt-${port}.txt`)
});
const { handleApi } = await import("../backend/routes/api.mjs");
const { requireAdmin } = await import("../backend/services/admin-auth.mjs");

http.createServer(async (req, res) => {
  try {
    const { pathname } = new URL(req.url, origin);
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
    if (req.method === "POST" && pathname === "/v0/management/api-call") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const { auth_index, url, data } = JSON.parse(body);
      const account = accounts.find(({ id }) => id === auth_index);
      if (!account) return jsonResponse(res, 404, { error: "模拟账户不存在" });

      if (String(url || "").includes("/backend-api/codex/responses")) {
        const upstream = JSON.parse(data || "{}");
        const model = upstream.model || "unknown";
        const effort = upstream.reasoning?.effort || "default";
        const userPrompt = upstream.input?.[0]?.content?.[0]?.text || "";
        const replyHtml = [
          "<h4>真实链路预览响应</h4>",
          `<p>已向账号 <code>${escapeHtml(account.id)}</code>（套餐 <strong>${escapeHtml(account.plan)}</strong>）转发 Codex Responses 测试请求。</p>`,
          "<table>",
          "<thead><tr><th>字段</th><th>值</th></tr></thead>",
          "<tbody>",
          `<tr><td>模型</td><td><code>${escapeHtml(model)}</code></td></tr>`,
          `<tr><td>思考等级</td><td><strong>${escapeHtml(effort)}</strong></td></tr>`,
          "</tbody>",
          "</table>",
          `<pre><code>${escapeHtml(userPrompt)}</code></pre>`,
          "<blockquote>说明：本地预览服务以标准 Responses SSE 格式返回此 HTML 片段。</blockquote>"
        ].join("");
        const sseBody = [
          "event: response.completed",
          `data: ${JSON.stringify({
            type: "response.completed",
            response: {
              status: "completed",
              output: [
                {
                  type: "message",
                  role: "assistant",
                  content: [{ type: "output_text", text: replyHtml }]
                }
              ]
            }
          })}`,
          ""
        ].join("\n");
        return jsonResponse(res, 200, { status_code: 200, body: sseBody });
      }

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
    jsonResponse(res, error.statusCode || 500, {
      error: error.statusCode ? error.message : "本地预览请求失败", code: error.code
    });
  }
}).listen(port, host, () => console.log(`CPA 模拟账户看板 ${origin}`));
