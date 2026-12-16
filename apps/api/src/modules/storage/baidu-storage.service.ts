import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { BaiduAuthorizationError, probeBaiduCli, runBaiduCommand } from "./baidu-cli";
import type { ManagedStorageAccount } from "./storage-account.service";

export class BaiduUploadUnconfirmedError extends Error {}

export interface BaiduShareResult {
  remotePath: string;
  url: string;
  passcode?: string;
}

@Injectable()
export class BaiduStorageService {
  constructor(private readonly config: ConfigService) {}

  async uploadAndShare(filePath: string, account?: ManagedStorageAccount, remoteDir?: string): Promise<BaiduShareResult> {
    const remotePath = await this.upload(filePath, account, remoteDir);
    const share = await this.share(remotePath, account);
    return { remotePath, ...share };
  }

  async upload(filePath: string, account?: ManagedStorageAccount, remoteDir?: string): Promise<string> {
    const remotePath = this.uploadPath(filePath, remoteDir);
    const size = statSync(filePath).size;
    const timeoutMs = Math.max(3_600_000, Math.ceil(size / 40_000) * 1500);
    const parentRemote = remotePath.slice(0, Math.max(0, remotePath.lastIndexOf("/")));
    await this.ensureRemoteDir(account, parentRemote);
    const { body, data } = await runBaiduCommand(this.bdpan(), account, ["upload", "--", filePath, cliPath(remotePath)], timeoutMs, "百度网盘上传失败");
    const action = data?.action;
    const saved = data?.saved_path ?? body?.saved_path;
    const savedPath = typeof saved === "string" ? baiduApiPath(saved) : "";
    if (body?.code !== 0 || !["created", "renamed", "unchanged", "overwritten"].includes(String(action))
      || (action === "renamed" && (!savedPath || savedPath === remotePath))) {
      throw new BaiduUploadUnconfirmedError("百度网盘上传结果未确认，请在网盘核对文件");
    }
    return savedPath || remotePath;
  }

  uploadPath(filePath: string, remoteDir?: string) {
    const remoteBase = this.config.get<string>("BAIDU_REMOTE_BASE") || "/apps/bdpan/wallpapers";
    const base = remoteBase.replace(/\/$/, "");
    const remotePath = [base, remoteDir, sanitizeRemoteName(basename(filePath))]
      .filter(Boolean)
      .join("/");
    return remotePath;
  }

  async share(remotePath: string, account?: ManagedStorageAccount): Promise<{ url: string; passcode?: string }> {
    const period = String(this.config.get("BAIDU_SHARE_PERIOD_DAYS") || 0);
    const { body, data } = await runBaiduCommand(this.bdpan(), account, ["share", "--period", period, "--", cliPath(remotePath)], 120_000, "百度网盘分享失败");
    const link = data?.link ?? data?.short_url ?? body?.link ?? body?.short_url ?? data?.url ?? body?.url;
    if (typeof link !== "string" || !URL.canParse(link)) throw new Error("无法解析百度分享结果");
    const url = new URL(link);
    if (url.protocol !== "https:" || url.hostname !== "pan.baidu.com" || url.username || url.password || url.port
      || !/^\/(s\/[^/]+|share\/(init|link))\/?$/.test(url.pathname)) {
      throw new Error("百度网盘未返回有效的文件分享链接");
    }
    const passcode = data?.pwd ?? data?.password ?? body?.pwd ?? body?.password ?? url.searchParams.get("pwd");
    return { url: link, passcode: typeof passcode === "string" ? passcode : undefined };
  }

  /** 通过分享链接下载文件（或整个分享目录）到本地目录。transferDir 为网盘内转存目录（相对 /apps/bdpan）。 */
  async downloadShare(url: string, localDir: string, passcode?: string, account?: ManagedStorageAccount, transferDir?: string): Promise<{ localPath: string }> {
    await mkdir(localDir, { recursive: true });
    const args = ["download", ...(passcode ? ["-p", passcode] : []), ...(transferDir ? ["-t", transferDir] : []), "--", url, localDir];
    return this.download(args, account);
  }

  /** 直接按网盘路径下载（适用于本账号自己上传的文件）。绕开分享链接，避免“自己的分享链接” errno=13045 导致本地目录为空。 */
  async downloadByPath(remotePath: string, localDir: string, account?: ManagedStorageAccount): Promise<{ localPath: string }> {
    await mkdir(localDir, { recursive: true });
    // bdpan download 对单个文件，本地参数必须是完整文件路径（不能是目录），否则报 “is a directory”。
    const target = join(localDir, sanitizeRemoteName(basename(remotePath)) || "download");
    return this.download(["download", "--", cliPath(remotePath), target], account, target);
  }

  private async download(args: string[], account?: ManagedStorageAccount, target = "") {
    const { body, data, status } = await runBaiduCommand(this.bdpan(), account, args, 60 * 60_000, "百度网盘下载失败");
    if ((body?.code ?? data?.code) !== 0 && status !== "success") throw new Error("百度网盘下载未确认");
    const local = body?.local_path ?? body?.localPath ?? data?.local_path ?? data?.localPath ?? data?.filePath;
    return { localPath: typeof local === "string" && local ? normalizeLocalPath(local) : target };
  }

  async search(keyword: string, account?: ManagedStorageAccount) {
    if (!keyword) return { items: [] };
    const result = await runBaiduCommand(this.bdpan(), account, ["search", "--", keyword], 60_000, "百度网盘搜索失败");
    return { items: parseBaiduSearchItems(result.stdout) };
  }

  async list(remotePath: string, account?: ManagedStorageAccount) {
    const result = await runBaiduCommand(this.bdpan(), account, ["ls", "--", cliPath(remotePath)], 60_000, "百度网盘列出目录失败");
    return { items: parseBaiduSearchItems(result.stdout) };
  }

  probe(account?: ManagedStorageAccount) {
    return probeBaiduCli(this.bdpan(), account);
  }

  private bdpan(): string {
    return this.config.get<string>("BDPAN_PATH") || "bdpan";
  }

  private async ensureRemoteDir(account: ManagedStorageAccount | undefined, remoteDir?: string) {
    if (!remoteDir) return;
    try {
      await runBaiduCommand(this.bdpan(), account, ["mkdir", "--", cliPath(remoteDir)], 30_000, "百度网盘创建目录失败");
    } catch (error) {
      // 已存在的目录也可能报错，上传可自行补齐父目录。遇到授权问题立即停止。
      if (error instanceof BaiduAuthorizationError) throw error;
    }
  }
}

// 数据库存 API 绝对路径，bdpan 命令使用相对于应用目录的路径。
function cliPath(path: string) {
  return path === "/apps/bdpan" ? "/" : path.replace(/^\/apps\/bdpan\//, "");
}

function sanitizeRemoteName(name: string): string {
  return name.replace(/[<>:"/\\|?*]/g, "_").trim();
}

function parseBaiduSearchItems(stdout: string): Array<{ path: string; name: string; size: number; isDir: boolean }> {
  const items: Array<{ path: string; name: string; size: number; isDir: boolean }> = [];
  const seen = new Set<string>();
  const push = (raw: Record<string, unknown>) => {
    const path = String(raw.path || raw.remote_path || raw.dpath || "");
    const name = String(raw.server_filename || raw.name || (path ? path.split("/").pop() || "" : ""));
    if (!path && !name) return;
    const key = path || name;
    if (seen.has(key)) return;
    seen.add(key);
    items.push({ path, name, size: Number(raw.size ?? raw.fs_size ?? 0) || 0, isDir: Boolean(raw.isdir || raw.is_dir || raw.dir) });
  };
  const collect = (rows: unknown) => {
    if (Array.isArray(rows)) rows.forEach((row) => push((row as Record<string, unknown>) || {}));
    else if (rows && typeof rows === "object") {
      const obj = rows as Record<string, unknown>;
      if (Array.isArray(obj.results)) (obj.results as unknown[]).forEach((row) => push((row as Record<string, unknown>) || {}));
      else if (Array.isArray(obj.items)) (obj.items as unknown[]).forEach((row) => push((row as Record<string, unknown>) || {}));
      else if (Array.isArray(obj.data)) (obj.data as unknown[]).forEach((row) => push((row as Record<string, unknown>) || {}));
      else if (obj.data && typeof obj.data === "object") {
        const data = obj.data as Record<string, unknown>;
        if (Array.isArray(data.results)) (data.results as unknown[]).forEach((row) => push((row as Record<string, unknown>) || {}));
        else if (Array.isArray(data.items)) (data.items as unknown[]).forEach((row) => push((row as Record<string, unknown>) || {}));
        else if (Array.isArray(data.list)) (data.list as unknown[]).forEach((row) => push((row as Record<string, unknown>) || {}));
        else if (Array.isArray(data.files)) (data.files as unknown[]).forEach((row) => push((row as Record<string, unknown>) || {}));
        else push(data);
      }
      else push(obj);
    }
  };
  const trimmed = (stdout || "").trim();
  if (!trimmed) return items;
  for (const line of trimmed.split(/\r?\n/)) {
    const text = line.trim();
    if (!text) continue;
    try {
      collect(JSON.parse(text));
    } catch {
      // 个别非 JSON 行忽略。
    }
  }
  if (!items.length) {
    try {
      collect(JSON.parse(trimmed));
    } catch {
      // 无法解析时保持空数组。
    }
  }
  return items;
}

/** 把 bdpan 返回的（可能是显示路径或相对路径）转成可用于 download 的 /apps/bdpan/... 绝对路径。 */
export function baiduApiPath(value: string): string {
  const p = String(value || "").replace(/\\/g, "/").trim();
  if (!p) return "";
  if (p === "/apps/bdpan") return p;
  if (p.startsWith("/apps/bdpan/")) return p;
  if (/^\/?我的应用数据\/bdpan(?:\/|$)/.test(p)) return p.replace(/^\/?我的应用数据\/bdpan/, "/apps/bdpan");
  if (p.startsWith("我的应用数据")) return `/apps/bdpan/${p.replace("我的应用数据", "").replace(/^\//, "")}`;
  // 已经是绝对路径（如 /壁纸分享/...、/apps/...）直接使用，避免误加 /apps/bdpan 前缀。
  if (p.startsWith("/")) return p;
  return `/apps/bdpan/${p.replace(/^\//, "")}`;
}

function normalizeLocalPath(p: string): string {
  const value = p.replace(/\\/g, "/").trim();
  if (!value || value === ".") return "";
  if (value.startsWith("~")) return join(process.cwd(), value.slice(1).replace(/^\//, ""));
  if (value.startsWith(".")) return join(process.cwd(), value);
  return value;
}
