import { BadRequestException } from "@nestjs/common";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { runCli } from "../../common/cli";
import type { ManagedStorageAccount } from "./storage-account.service";

// 对齐 baidu-netdisk/bdpan-storage 的 skills/baidu-drive/VERSION 和 scripts/login.sh。
// bdpan >= 3.9.0 统一管理待领取的授权、凭据和刷新，应用不读取这些文件。
const FLOW_ARGS = ["--auth-flow", "cli", "--skill-name", "baidu-drive", "--skill-version", "v1.7.8", "--no-check-update", "--json"];
const UPGRADE = "百度网盘授权协议需要更新，请检查服务器的 bdpan 和百度网盘 Skill 版本";
const UNAVAILABLE = "暂时无法检查百度网盘授权，请稍后重试本次请求。";
const NEED_LOGIN = "百度网盘未登录或授权已失效，请在网盘账号中重新授权";

type JsonObject = Record<string, unknown>;

function object(value: unknown): JsonObject | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : undefined;
}

function readReply(output: string) {
  try {
    return JSON.parse(output) as unknown;
  } catch {
    // 部分业务命令在最终 JSON 之前输出进度。
    const lastLine = output.trim().split(/\r?\n/).at(-1);
    if (lastLine) {
      try { return JSON.parse(lastLine) as unknown; } catch { return undefined; }
    }
    return undefined;
  }
}

async function invoke(bin: string, account: ManagedStorageAccount | undefined, args: string[], timeoutMs: number) {
  const config = account?.configPath;
  if (account && (!config || !isAbsolute(config) || !isAbsolute(account.profileDir) || dirname(resolve(config)) !== resolve(account.profileDir))) {
    throw new BadRequestException("百度网盘账号配置路径无效，请检查该账号的配置");
  }
  const result = await runCli(bin, [...(config ? ["--config-path", config] : []), ...FLOW_ARGS, ...args], {
    timeoutMs,
    env: account ? { HOME: account.profileDir, XDG_CONFIG_HOME: join(account.profileDir, ".config") } : undefined,
  });
  // CLI 需要授权时可能退出非零。错误只取结构化状态，不回显可能含授权链接的原文。
  const parsed = readReply(result.stdout || result.stderr);
  const body = object(parsed);
  const data = object(body?.data);
  const status = data?.status ?? body?.status;
  const ok = result.ok && !!result.stdout;
  return { ok, body, data, status, stdout: result.stdout, array: Array.isArray(parsed) };
}

export async function probeBaiduCli(bin: string, account?: ManagedStorageAccount) {
  const { ok, body, status } = await invoke(bin, account, ["whoami"], 15_000);
  const valid = ok && status !== "upgrade_required" && (body?.code === undefined || body.code === 0)
    && typeof body?.authenticated === "boolean" && typeof body.has_valid_token === "boolean";
  const loggedIn = valid && body?.authenticated === true && body.has_valid_token === true;
  const message = status === "upgrade_required" ? UPGRADE : !valid ? UNAVAILABLE : loggedIn ? "百度网盘已登录" : NEED_LOGIN;
  return { ok: valid ? loggedIn : null, message, accountName: loggedIn && typeof body?.nickname === "string" ? body.nickname : valid ? null : undefined };
}

export async function loginBaiduCli(bin: string, account: ManagedStorageAccount, phase: "start" | "finish") {
  const args = phase === "start" ? ["login", "--auth-confirmed"] : ["login"];
  const { ok, body, data, status } = await invoke(bin, account, args, 60_000);
  if (ok && body?.code === 0 && data?.status === "authenticated") return { authenticated: true } as const;
  if (status === "upgrade_required") throw new BadRequestException(UPGRADE);
  if (status === "confirmation_required") throw new BadRequestException("授权链接已失效或尚未申请，请重新阅读安全须知并获取链接");
  if (status === "authorization_required") {
    if (phase === "finish") throw new BadRequestException("尚未完成百度授权，请打开最新授权链接，网页显示授权成功后再检查登录");
    const authUrl = data?.auth_url;
    if (typeof authUrl === "string" && URL.canParse(authUrl)) {
      const url = new URL(authUrl);
      if (url.protocol === "https:" && !url.username && !url.password && !url.port
        && (url.hostname === "baidu.com" || url.hostname.endsWith(".baidu.com"))) {
        return { authenticated: false, flow: "baidu", authUrl } as const;
      }
    }
    throw new BadRequestException("百度返回的授权链接无效，请重新获取");
  }
  throw new BadRequestException(UNAVAILABLE);
}

export class BaiduAuthorizationError extends Error {}

export async function runBaiduCommand(bin: string, account: ManagedStorageAccount | undefined, args: string[], timeoutMs: number, failure: string) {
  if (!account) throw new BaiduAuthorizationError("未配置可用的百度网盘账号");
  const { ok, body, data, status, stdout, array } = await invoke(bin, account, args, timeoutMs);
  if (status === "upgrade_required") throw new BaiduAuthorizationError(UPGRADE);
  if (status === "authorization_required" || status === "confirmation_required") throw new BaiduAuthorizationError(NEED_LOGIN);
  const code = body?.code ?? data?.code;
  if (!ok || data?.auth_url || body?.auth_url || (!body && !array) || (code !== undefined && code !== 0) || status === "failed" || status === "error") {
    const errno = data?.errno ?? body?.errno ?? code;
    throw new Error(typeof errno === "number" && errno !== 0 ? `${failure}（错误码 ${errno}）` : failure);
  }
  return { body, data, status, stdout };
}
