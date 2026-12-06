import http from "node:http";
import { jsonResponse } from "../backend/http.mjs";
import { serveStatic } from "../backend/routes/static.mjs";

const accounts = [
  { id: "demo-01", plan: "plus", used5h: 12, usedWeek: 27 },
  { id: "demo-02", plan: "pro", used5h: 74, usedWeek: 40 },
  { id: "demo-03", plan: "free", used5h: 100, usedWeek: 100 }
];

const host = "127.0.0.1";
const port = Number(process.env.PREVIEW_PORT || 4174);
const origin = `http://${host}:${port}`;
Object.assign(process.env, {
  CPA_BASE_URL: origin, MANAGEMENT_KEY: "admin123", HOST: host, PORT: String(port)
});
const { handleApi } = await import("../backend/routes/api.mjs");
const { requireAdmin } = await import("../backend/services/admin-auth.mjs");

http.createServer(async (req, res) => {
  try {
    const { pathname } = new URL(req.url, origin);
    if (req.method === "GET" && pathname === "/v0/management/auth-files") {
      const files = accounts.map(({ id, plan }) => ({
        provider: "codex", auth_index: id, account_id: id, plan_type: plan
      }));
      return jsonResponse(res, 200, { files });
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
    if (pathname === "/api/quotas/refresh" || pathname === "/api/admin/verify") {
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
