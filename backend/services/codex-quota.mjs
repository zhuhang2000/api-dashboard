import { cpaRequest, listCodexAccounts } from "./cpa.mjs";

const WHAM_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const WINDOW_5H = 5 * 3600;
const WINDOW_7D = 7 * 24 * 3600;

// 1. 解析配额窗口数据（5小时与周限额）
function parseQuota(payload) {
  const rateLimit = payload?.rate_limit || payload?.rateLimit || {};
  const windows = [];

  const list = [
    rateLimit.primary_window || rateLimit.primaryWindow,
    rateLimit.secondary_window || rateLimit.secondaryWindow
  ].filter(Boolean);

  const fiveHour = list.find((w) => (w.limit_window_seconds || w.limitWindowSeconds) === WINDOW_5H) || list[0];
  const weekly = list.find((w) => (w.limit_window_seconds || w.limitWindowSeconds) === WINDOW_7D) || list[1];

  const buildWindow = (id, w) => {
    const rawUsed = w.used_percent ?? w.usedPercent;
    const hasUsed = rawUsed !== undefined && rawUsed !== null && rawUsed !== "";
    const used = Math.max(0, Math.min(100, Number(hasUsed ? rawUsed : (rateLimit.limit_reached ? 100 : 0)) || 0));
    const remaining = Math.max(0, Math.min(100, 100 - used));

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

// 2. 请求 Wham 额度接口
async function callWhamUsage(account) {
  if (!account.authIndex) throw new Error("missing auth_index");
  if (!account.accountId) throw new Error("missing chatgpt_account_id");

  const res = await cpaRequest("/v0/management/api-call", {
    method: "POST",
    timeoutMs: 60000,
    timeoutMessage: "额度服务请求超时",
    unavailableMessage: "额度服务不可用",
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
  const bodyText = typeof res.body === "string" ? res.body : JSON.stringify(res.body || {});
  if (statusCode < 200 || statusCode >= 300) {
    throw new Error(bodyText || `upstream HTTP ${statusCode}`);
  }

  return parseQuota(JSON.parse(bodyText));
}

// 3. 状态推导辅助
// 剩余额度分级阈值：窗口 level 与账户 dashboardStatus 共用，前端直接使用 level，不另行判断
const DANGER_BELOW = 15;
const LOW_BELOW = 35;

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

// 7. 导出接口：刷新并聚合汇总所有额度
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
        // 单个账号查询失败不影响其他账号，该账号标记为 error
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
