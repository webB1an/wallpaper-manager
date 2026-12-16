import { BadRequestException, Injectable, Logger, OnModuleInit, UnauthorizedException } from "@nestjs/common";
import { InjectQueue } from "@nestjs/bullmq";
import { ConfigService } from "@nestjs/config";
import { JwtService } from "@nestjs/jwt";
import { Queue } from "bullmq";
import Redis from "ioredis";
import { existsSync, readFileSync } from "node:fs";
import { copyFile, mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import sharp from "sharp";
import { nanoid } from "nanoid";
import { Prisma, RewardDownloadType, StorageProvider, VirtualPaymentOrderStatus, WallpaperOrientation, WallpaperRequestStatus, WallpaperStatus, WallpaperType } from "@prisma/client";
import { runCli } from "../../common/cli";
import { publicAssetUrl, shortUrl } from "../../common/public-url";
import { positiveInt } from "../../common/query-values";
import { AiService } from "../ai/ai.service";
import type { WallpaperAnalysis } from "../ai/ai.service";
import { ChannelPublishRejectedError, ChannelService, describeChannelSwitches } from "../channel/channel.service";
import { PrismaService } from "../prisma/prisma.service";
import { BaiduStorageService } from "../storage/baidu-storage.service";
import { QuarkStorageService } from "../storage/quark-storage.service";
import { StorageAccountService } from "../storage/storage-account.service";
import { StorageCoordinatorService } from "../storage/storage-coordinator.service";
import { PostingTrace, postingAccount } from "../tasks/publish-message";
import type { UploadOrigin } from "../tasks/task-source";
import { TasksService } from "../tasks/tasks.service";
import { WdbzkService } from "../wdbzk/wdbzk.service";
import { autoSourceIds, autoSourceMeta, normalizeAutoSources, pickNextAutoSource } from "./auto-publish-sources";
import { SourceIntakeService } from "../sources/source-intake.service";
import { WALLPAPER_QUEUE } from "./admin.queue";
import { BridgeFileExpiredError, removeBridgeTransfer, transferTaskUpdate } from "./bridge-transfer";
import { AutoPublishCheckpoint, canResumeAutoPublish, isAutoPublishCheckpoint } from "./auto-publish-checkpoint";
import { canResumeUpload, UploadCheckpoint, uploadResumeState } from "./upload-checkpoint";
import { recoverUploadPayload } from "./queue-recovery";
import { deploymentDraining } from "../../common/deployment-drain";

type PostingTask = { id: string; trace: PostingTrace; progress: number; action: string };

type SystemSettings = {
  defaultAutoProcess: boolean;
  defaultAutoPublish: boolean;
  uploadMultiPostMode?: "merge" | "separate";
  separatePostGapMinSeconds: number;
  separatePostGapMaxSeconds: number;
  batchPostGapMinSeconds: number;
  batchPostGapMaxSeconds: number;
  rewardDownloadType: RewardDownloadType;
  autoSourceEnabled?: Record<string, boolean>;
  miniAdminOpenids?: string[];
  wallMuseEnabled?: boolean;
  processIdleEnabled?: boolean;
  processIdleWindows?: Array<{ start: string; end: string }>;
  permanentDeliveryResources?: Array<{ name: string; provider: "baidu" | "quark"; url: string; passcode?: string }>;
  virtualPaymentProducts?: Array<{
    key: string;
    productId: string;
    name: string;
    description: string;
    goodsPrice: number;
    buyQuantity: number;
    entitlementType: "single_download" | "unlimited_days" | "unlimited_permanent" | "remove_ads_days";
    entitlementValue: number;
    enabled: boolean;
  }>;
  memberRequestMonthlyLimit?: number;
};

type DiagnosticItem = {
  key: string;
  label: string;
  status: "ok" | "warn" | "fail";
  message: string;
  command?: string;
};

type ReadinessAction = DiagnosticItem & {
  nextStep: string;
};

type AiReviewFilter = "unreviewed" | "safe" | "blocked";
type StorageFilter = "has_quark" | "has_baidu" | "missing_quark" | "missing_baidu" | "missing_active" | "missing_short" | "unpublished_active_short";
type StorageSelection = { quarkAccountId?: string; baiduAccountId?: string };

const DEFAULT_SETTINGS: SystemSettings = {
  defaultAutoProcess: true,
  defaultAutoPublish: false,
  uploadMultiPostMode: "merge",
  separatePostGapMinSeconds: 3,
  separatePostGapMaxSeconds: 8,
  batchPostGapMinSeconds: 6,
  batchPostGapMaxSeconds: 15,
  rewardDownloadType: "daily10",
  wallMuseEnabled: false,
  processIdleEnabled: true,
  processIdleWindows: [
    { start: "00:00", end: "09:00" },
    { start: "12:00", end: "14:00" },
    { start: "18:00", end: "00:00" },
  ],
  permanentDeliveryResources: [
    { name: "百度网盘 1", provider: "baidu", url: "https://pan.baidu.com/s/1GXNyw2r1PdBxiELPFdw7GQ?pwd=8888", passcode: "8888" },
    { name: "百度网盘 2", provider: "baidu", url: "https://pan.baidu.com/s/1mrjt24X6mE6SGufD640k9w?pwd=8888", passcode: "8888" },
    { name: "夸克网盘 1", provider: "quark", url: "https://pan.quark.cn/s/a9f27f37d4bf" },
    { name: "夸克网盘 2", provider: "quark", url: "https://pan.quark.cn/s/69df606f9f99" },
  ],
  memberRequestMonthlyLimit: 3,
};
const ALLOWED_UPLOAD_MIME_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
  "image/avif",
  "video/mp4",
  "video/quicktime",
  "video/webm",
]);
const DEFAULT_UPLOAD_MAX_FILE_MB = 300;
// -threads 放在 -i 前限制解码，输出编码需在 -i 后另设。
const FFMPEG_INPUT_ARGS = [
  "-y", "-hide_banner", "-nostdin", "-nostats", "-loglevel", "error",
  "-filter_threads", "1", "-threads", "1",
];

const loginAttempts = new Map<string, { count: number; lockedUntil?: number; lastFailedAt: number }>();
const MAX_LOGIN_ATTEMPTS = 5;
const LOGIN_WINDOW_MS = 10 * 60_000;
const LOGIN_LOCK_MS = 10 * 60_000;

@Injectable()
export class AdminService implements OnModuleInit {
  private readonly logger = new Logger(AdminService.name);
  private static coverQueue: Promise<void> = Promise.resolve();
  private autoDownloadRunning = false;
  private autoResumePending = false;
  private autoDownloadStartedAt = 0;
  private autoDownloadBoardLabel = "";
  private autoScheduleTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly config: ConfigService,
    private readonly jwt: JwtService,
    private readonly prisma: PrismaService,
    private readonly ai: AiService,
    private readonly channel: ChannelService,
    private readonly quarkStorage: QuarkStorageService,
    private readonly baiduStorage: BaiduStorageService,
    private readonly storageAccounts: StorageAccountService,
    private readonly storage: StorageCoordinatorService,
    private readonly wdbzk: WdbzkService,
    private readonly tasks: TasksService,
    private readonly sourceIntake: SourceIntakeService,
    @InjectQueue(WALLPAPER_QUEUE) private readonly wallpaperQueue: Queue,
  ) {}

  onModuleInit() {
    void this.startAutoPublishLoop();
  }

  private startAutoPublishLoop() {
    const tick = () => {
      void this.runDueAutoPublishBoards().catch((error) => {
        this.logger.warn(`自动发帖调度出错：${(error as Error).message}`);
      });
    };
    setTimeout(tick, 60_000).unref?.();
    this.autoScheduleTimer = setInterval(tick, 5 * 60_000);
    this.autoScheduleTimer.unref?.();
  }

  /** 调度：每个启用板块按各自的周期运行，超期即触发一次。 */
  private async runDueAutoPublishBoards() {
    const boards = await this.prisma.autoPublishBoard.findMany({ where: { enabled: true } });
    const now = Date.now();
    for (const board of boards) {
      if (this.autoDownloadRunning) break;
      const due = !board.lastRunAt || now - board.lastRunAt.getTime() >= board.intervalHours * 60 * 60 * 1000;
      if (!due) continue;
      await this.runAutoPublishBoard(board).catch((error) => {
        this.logger.warn(`板块「${board.guildName || board.guildId}/${board.channelName || board.channelId}」自动发帖失败：${(error as Error).message}`);
      });
    }
  }

  /** 运行一个板块的自动发帖：按来源拉图 → 入库 → AI 分类 → 上传网盘 → 发到该板块账号 → 全局去重。 */
  async runAutoPublishBoard(board: { id: string; source: string; sourceConfig: unknown; guildId: string; guildName?: string | null; channelId: string; channelName?: string | null }, resume?: { id: string; checkpoint: AutoPublishCheckpoint }): Promise<{ ok: boolean; message: string }> {
    if (deploymentDraining()) return { ok: false, message: "部署维护中，新任务稍后执行" };
    if (this.autoDownloadRunning || (this.autoResumePending && !resume)) return { ok: false, message: "自动发帖任务正在运行" };
    this.autoDownloadRunning = true;
    this.autoDownloadStartedAt = Date.now();
    const boardLabel = `${board.guildName || board.guildId}/${board.channelName || board.channelId}`;
    this.autoDownloadBoardLabel = boardLabel;
    const boardConfig = board.sourceConfig && typeof board.sourceConfig === "object" && !Array.isArray(board.sourceConfig)
      ? board.sourceConfig as Record<string, unknown>
      : {};
    const configuredSources = normalizeAutoSources(board.source, boardConfig);
    // 预览账号不锁定路由，真正发帖时仍按当时的健康状态和轮换顺序选择。
    const plannedAccount = resume?.checkpoint.publication ? undefined : postingAccount(await this.pickAutoPublishAccount(board).catch(() => null));
    const trace = new PostingTrace(plannedAccount);
    trace.record(resume?.checkpoint.publication);
    const task = resume || await this.tasks.create("auto_publish", { boardId: board.id, plannedAccount }, trace.message(`正在选择数据源并发帖到 ${boardLabel}`)).catch((error) => {
      this.autoDownloadRunning = false;
      throw error;
    });
    const updateTask = this.taskReporter(task.id, trace);
    let persisted: { path: string; relativePath: string; mimeType: string; originalName: string } | undefined;
    let cover: { path: string; relativePath: string } | undefined;
    let record: { id: string; title: string; assetPath: string | null } | undefined;
    let analysis: { title?: string; safe: boolean; sensitiveFlags: string[]; tags: string[] } | undefined;
    let uploaded = false;
    let displayTitle = "";
    let checkpoint = resume?.checkpoint;
    const saveCheckpoint = async (next: AutoPublishCheckpoint) => {
      await this.prisma.task.update({ where: { id: task.id }, data: {
        payload: { boardId: board.id, plannedAccount, checkpoint: next } as unknown as Prisma.InputJsonValue,
        ...(next.stage === "published" ? { message: trace.message("腾讯频道已发布，正在更新资源状态"), result: {} } : {}),
      } });
      checkpoint = next;
    };
    try {
      const settings = await this.getSettings();
      const selectedSource = checkpoint?.source || pickNextAutoSource(configuredSources, boardConfig.lastSource, settings.autoSourceEnabled || {});
      if (!selectedSource) {
        const message = `所选数据源均已停用，跳过发帖`;
        await updateTask({ status: "skipped", progress: 100, message });
        await this.prisma.autoPublishBoard.update({ where: { id: board.id }, data: { lastMessage: message } }).catch(() => undefined);
        return { ok: true, message };
      }
      const nextConfig = { ...boardConfig, sources: configuredSources, lastSource: selectedSource };
      if (!checkpoint) await saveCheckpoint({ version: 1, stage: "download", source: selectedSource, target: { guildId: board.guildId, channelId: board.channelId } });
      await updateTask({ status: "running", message: `正在继续处理：${checkpoint!.stage}` });
      if (!checkpoint!.wallpaperId) {
        await this.prisma.autoPublishBoard.update({
          where: { id: board.id },
          data: { sourceConfig: nextConfig as Prisma.InputJsonValue },
        });
        await updateTask({ status: "running", progress: 8, message: `正在从 ${selectedSource} 拉取壁纸` });
        const intake = await this.sourceIntake.obtain(selectedSource, {
          config: nextConfig,
          configService: this.config,
          transferKey: task.id,
          resumeBridge: checkpoint?.bridge,
          onBridgeReady: async (bridge) => { await saveCheckpoint({ ...checkpoint!, bridge, stage: "download" }); },
          onTransferProgress: async (progress) => { await updateTask(transferTaskUpdate(progress)); },
        }, async (item) => {
          await updateTask({ progress: 30, message: "正在保存原图并生成封面" });
          await saveCheckpoint({ ...checkpoint!, stage: "asset" });
          persisted = await this.persistWallpaperDownload(item.filePath, item.fileName, item.fileType, task.id);
          cover = await this.createCover(persisted.path, persisted.mimeType, `auto-${task.id}`);
          displayTitle = (item.fileName || item.sourceId).replace(/\.[^.]+$/, "") || item.sourceId;
          return {
            data: {
              title: displayTitle,
              originalName: item.fileName,
              coverPath: cover!.relativePath,
              coverUrl: publicAssetUrl(this.config, cover!.relativePath),
              assetPath: persisted!.relativePath,
              mimeType: persisted!.mimeType,
              type: item.type === "live" ? WallpaperType.live : WallpaperType.static,
              orientation: orientationFromDimensions(item.width, item.height),
              status: WallpaperStatus.draft,
            },
            cleanup: async () => { if (persisted) await this.removeUploadedFile(persisted.path); if (cover) await this.removeUploadedFile(cover.path); },
          };
        }, async (tx, created) => {
          const next = { ...checkpoint!, stage: "analyze" as const, wallpaperId: created.id };
          await tx.task.update({ where: { id: task.id }, data: { payload: { boardId: board.id, plannedAccount, checkpoint: next } as unknown as Prisma.InputJsonValue } });
        });
        if (!intake.created) {
          const message = "来源素材已被其他任务入库，已跳过，未重复上传或发布";
          await updateTask({ status: "skipped", progress: 100, message });
          await this.prisma.autoPublishBoard.update({ where: { id: board.id }, data: { lastRunAt: new Date(), lastMessage: message } });
          await removeBridgeTransfer(task.id).catch(() => undefined);
          return { ok: true, message };
        }
        record = intake.wallpaper;
        checkpoint = { ...checkpoint!, stage: "analyze", wallpaperId: record.id };
      } else {
        const existing = await this.prisma.wallpaper.findUnique({ where: { id: checkpoint!.wallpaperId } });
        if (!existing) throw new Error("恢复失败：壁纸记录已不存在");
        if (checkpoint!.stage !== "published" && [WallpaperStatus.published, WallpaperStatus.archived].includes(existing.status as "published" | "archived")) throw new Error("壁纸已被发布或下架，请人工核对，未重复处理");
        record = existing;
        displayTitle = existing.title;
        if (existing.assetPath) persisted = { path: join(process.cwd(), "storage", "public", existing.assetPath), relativePath: existing.assetPath, mimeType: existing.mimeType || "", originalName: existing.originalName };
        if (existing.coverPath) cover = { path: join(process.cwd(), "storage", "public", existing.coverPath), relativePath: existing.coverPath };
        if (checkpoint!.stage !== "published" && (!persisted || !existsSync(persisted.path))) throw new Error("恢复所需的原文件已不存在，请重新处理");
        uploaded = ["publish", "published"].includes(checkpoint!.stage);
      }

      if (checkpoint!.stage === "analyze") {
        await updateTask({ progress: 45, message: "正在 AI 识别分类" });
        analysis = await this.analyzeNow(record.id);
      } else {
        analysis = checkpoint!.analysis;
      }
      if (!analysis) throw new Error("恢复阶段缺少审核结果，已停止");
      displayTitle = analysis.title || displayTitle;
      if (!analysis.safe) {
        // AI 未通过：删除本地原图与封面（不可用），保留库记录并清空路径以维持去重；标题用中文，不标 [已清理]。
        await Promise.all([
          persisted ? this.removeUploadedFile(persisted.path) : Promise.resolve(),
          cover ? this.removeUploadedFile(cover.path) : Promise.resolve(),
        ]);
        const message = `AI 审核未通过，已跳过（${analysis.sensitiveFlags.join("、") || "疑似违规"}）`;
        await this.prisma.wallpaper.update({
          where: { id: record.id },
          data: { assetPath: null, coverPath: null, coverUrl: null, title: displayTitle },
        }).catch(() => undefined);
        await updateTask({ status: "skipped", progress: 100, message, result: { ok: true, skipped: true, cleaned: true } });
        await this.prisma.autoPublishBoard.update({ where: { id: board.id }, data: { lastMessage: message } }).catch(() => undefined);
        await removeBridgeTransfer(task.id).catch((error) => this.logger.warn(`桥接缓存清理失败：${(error as Error).message}`));
        return { ok: true, message };
      }

      if (checkpoint!.stage === "analyze") await saveCheckpoint({ ...checkpoint!, stage: "storage", analysis });
      const localAsset = join(process.cwd(), "storage", "public", record.assetPath || "");
      const type = persisted?.mimeType.startsWith("video/") ? WallpaperType.live : WallpaperType.static;
      let storageWarnings = checkpoint!.storageWarnings || [];
      if (checkpoint!.stage === "storage") {
        await updateTask({ progress: 62, message: "正在上传网盘" });
        await saveCheckpoint({ ...checkpoint!, stage: "storage_inflight" });
        const storageResults = await this.storage.syncWallpaper(record.id, localAsset, analysis.title || record.title, type, analysis.tags);
        uploaded = storageResults.some((row) => row.ok);
        storageWarnings = storageResults.filter((row) => !row.ok).map((row) => `${row.provider} 同步失败：${row.error}`);
        if (!uploaded) throw new Error(`网盘均未上传成功，已停止发帖：${storageWarnings.join("；")}`);
        await saveCheckpoint({ ...checkpoint!, stage: "publish", storageWarnings });
      }

      let publication = checkpoint!.publication;
      if (checkpoint!.stage === "publish") {
        const account = await this.pickAutoPublishAccount(board);
        if (!account) throw new Error(`没有【${boardLabel}】开启自动发帖的频道账号`);
        const isVideo = type === WallpaperType.live;
        await this.prisma.wallpaper.update({ where: { id: record.id }, data: { title: displayTitle, type, status: WallpaperStatus.pending_review } });
        trace.planned = postingAccount(account);
        await updateTask({ progress: 82, message: "正在发布到腾讯频道" });
        await saveCheckpoint({ ...checkpoint!, stage: "publish_inflight" });
        publication = await this.channel.publish({
          accountId: account.id,
          content: displayTitle,
          imagePaths: !isVideo && existsSync(localAsset) ? [localAsset] : [],
          videoPaths: isVideo && existsSync(localAsset) ? [localAsset] : [],
          topicNames: analysis.tags.slice(0, 6),
          ...this.channelProgress({ id: task.id, trace, progress: 82, action: "正在发布到腾讯频道" }),
        });
        trace.record(publication);
        await saveCheckpoint({ ...checkpoint!, stage: "published", publication });
      }
      if (!publication) throw new Error("外部处理结果不明确，需要人工核对，禁止自动重发");
      await this.prisma.channelAccount.update({ where: { id: publication.accountId }, data: { lastAutoPublishAt: new Date() } });
      await this.prisma.wallpaper.update({ where: { id: record.id }, data: { status: WallpaperStatus.published } });
      // 成功后只保留缩略图：删除本地原图（网盘已有原件），后续下载走网盘回源。
      if (persisted) await this.removeUploadedFile(persisted.path);
      await this.prisma.wallpaper.update({ where: { id: record.id }, data: { assetPath: null } });
      const message = `已发布「${displayTitle}」到 ${boardLabel}${publication.switchReasons?.length ? `（${describeChannelSwitches(publication.switchReasons)}）` : ""}${storageWarnings.length ? `（${storageWarnings.join("；")}）` : ""}`;
      await updateTask({ status: "success", progress: 100, message, result: { ok: true, accountId: publication.accountId, accountLabel: publication.accountLabel, switchedAccounts: publication.switchedAccounts, switchReasons: publication.switchReasons } });
      await this.prisma.autoPublishBoard.update({ where: { id: board.id }, data: { lastRunAt: new Date(), lastMessage: message } });
      await removeBridgeTransfer(task.id).catch((error) => this.logger.warn(`桥接缓存清理失败：${(error as Error).message}`));
      return { ok: true, message };
    } catch (error) {
      const message = (error as Error).message || "自动发帖失败";
      const cleanTitle = displayTitle || "自动下载壁纸";
      let bridgeExpired = false;
      if (checkpoint) {
        const failure = { at: new Date().toISOString(), stage: checkpoint.stage, error: message.slice(0, 2000) };
        const history = checkpoint.failures || [];
        const next = { ...checkpoint, failures: history.length < 10 ? [...history, failure] : [history[0], ...history.slice(-8), failure] };
        if (error instanceof BridgeFileExpiredError && checkpoint.stage === "download" && !checkpoint.wallpaperId) {
          delete next.bridge;
          bridgeExpired = true;
        }
        await saveCheckpoint(next).catch((persistError) => {
          bridgeExpired = false;
          this.logger.error(`任务 ${task.id} 保存失败记录异常：${(persistError as Error).message}`);
        });
        this.logger.warn(`任务 ${task.id} 阶段 ${failure.stage} 失败：${failure.error}`);
      }
      // 明确拒绝（暂无权限 / Token 失效）时内容没发出去，退回 publish 阶段允许修复后继续；
      // 超时等不确定结果仍留在 publish_inflight，保持“禁止自动重发”的安全语义。
      if (error instanceof ChannelPublishRejectedError && checkpoint?.stage === "publish_inflight") {
        await saveCheckpoint({ ...checkpoint, stage: "publish" }).catch(() => undefined);
      }
      const resumable = canResumeAutoPublish(checkpoint);
      if (resumable) {
        // Keep the checkpoint's original for at most 24 hours; the recovery sweeper expires it.
      } else if (uploaded && cover && record) {
        // 已上传网盘但发帖失败：保留缩略图（壁纸可用/可下载），只删本地原图；标题用中文，不标 [已清理]。
        if (persisted) await this.removeUploadedFile(persisted.path);
        await this.prisma.wallpaper.update({ where: { id: record.id }, data: { assetPath: null, title: cleanTitle } }).catch(() => undefined);
      } else {
        // 未完成上传：缩略图与原图都删除，清空路径；保留库记录与去重（WallpaperSource）。
        if (persisted) await this.removeUploadedFile(persisted.path);
        if (cover) await this.removeUploadedFile(cover.path);
        if (record) {
          await this.prisma.wallpaper.update({
            where: { id: record.id },
            data: { assetPath: null, coverPath: null, coverUrl: null, title: cleanTitle },
          }).catch(() => undefined);
        }
      }
      if (!resumable) await removeBridgeTransfer(task.id).catch(() => undefined);
      await updateTask({ status: "failed", error: message, message: bridgeExpired ? "桥接临时文件已失效，继续时将重新获取壁纸（可能更换素材），不会续传旧地址" : resumable ? "处理失败，可在 24 小时内从失败阶段继续（桥接未传完文件受远端有效期限制）" : "处理失败，外部结果需人工核对，未自动重试", result: { resumable, lastPublishAttempt: trace.attempt, stage: checkpoint?.stage, bridgeExpired, failures: checkpoint?.failures || [] } }).catch(() => undefined);
      await this.prisma.autoPublishBoard.update({ where: { id: board.id }, data: { lastMessage: message } }).catch(() => undefined);
      return { ok: false, message };
    } finally {
      this.autoDownloadRunning = false;
    }
  }

  async resumeAutoPublishTask(id: string, interrupted = false) {
    if (this.autoDownloadRunning || this.autoResumePending) return { ok: false, message: "已有自动发帖任务正在运行，请稍后继续" };
    this.autoResumePending = true;
    try {
      const task = await this.prisma.task.findUnique({ where: { id } });
      const payload = task?.payload as { boardId?: string; checkpoint?: AutoPublishCheckpoint } | null;
      if (!task || task.type !== "auto_publish" || (!interrupted && task.status !== "failed") || !["failed", "running", "queued"].includes(task.status) || !payload?.boardId || !canResumeAutoPublish(payload.checkpoint)) {
        throw new BadRequestException("该任务没有可安全恢复的阶段，外部结果不明确时请先人工核对");
      }
      if (task.updatedAt.getTime() < Date.now() - 24 * 60 * 60_000) throw new BadRequestException("恢复窗口已过期，请重新处理");
      const board = await this.prisma.autoPublishBoard.findUnique({ where: { id: payload.boardId } });
      if (!board) throw new BadRequestException("原板块已删除，不能继续发帖");
      if (interrupted && !board.enabled) throw new BadRequestException("板块已停用，未自动恢复发帖");
      if (payload.checkpoint.target && (payload.checkpoint.target.guildId !== board.guildId || payload.checkpoint.target.channelId !== board.channelId)) throw new BadRequestException("板块发布目标已变更，请人工核对，未恢复到其他板块");
      const claimed = await this.prisma.task.updateMany({ where: { id, status: task.status, updatedAt: task.updatedAt }, data: { status: "running", error: null, message: "正在从已保存阶段继续", result: { resumable: false, stage: payload.checkpoint.stage } } });
      if (!claimed.count) return { ok: false, message: "任务状态已变化，请刷新后重试" };
      // runAutoPublishBoard takes the process lock synchronously, before its first await.
      void this.runAutoPublishBoard(board, { id, checkpoint: payload.checkpoint }).catch((error) => this.logger.warn(`恢复任务失败：${(error as Error).message}`));
      return { ok: true, message: "已从已保存阶段继续，不会重新下载已完成文件或重复发帖" };
    } finally { this.autoResumePending = false; }
  }

  async resumeTask(id: string, confirmMissingUploads = false) {
    if (deploymentDraining()) throw new BadRequestException("部署维护中，请稍后继续");
    const task = await this.prisma.task.findUnique({ where: { id }, select: { type: true } });
    return task?.type === "upload_asset" ? this.resumeUploadTask(id, false, confirmMissingUploads) : this.resumeAutoPublishTask(id);
  }

  async resumeUploadTask(id: string, interrupted = false, confirmMissingUploads = false) {
    const task = await this.prisma.task.findUnique({ where: { id } });
    if (!task || task.type !== "upload_asset" || !(interrupted ? ["failed", "running", "queued"] : ["failed"]).includes(task.status)) throw new BadRequestException("上传任务状态已变化，请刷新");
    const data = recoverUploadPayload(id, task.payload);
    if (!data) throw new BadRequestException("原任务缺少账号或批次参数，不能猜测恢复");
    const payload = (task.payload || {}) as Record<string, any>;
    if (!uploadResumeState(payload).resumable) {
      // Legacy single uploads stalled at storage can only be migrated after explicit operator verification.
      if (!confirmMissingUploads || interrupted || !data.wallpaperId || task.progress !== 38 || payload.uploadCheckpoints) throw new BadRequestException("没有安全检查点；请核对网盘和发布结果，不能自动重跑");
      const w = await this.prisma.wallpaper.findUnique({ where: { id: data.wallpaperId }, include: { aiAnalysis: true } });
      if (!w?.aiAnalysis?.safe || w.status === "published" || w.status === "archived" || w.status === "rejected") throw new BadRequestException("资源状态不允许恢复");
      if (await this.prisma.storageLink.count({ where: { wallpaperId: w.id } })) throw new BadRequestException("资源已存在网盘记录，不能按未上传重跑");
      const analysis = { title: w.title, type: w.type, tags: w.aiAnalysis.tags, sensitiveFlags: w.aiAnalysis.sensitiveFlags, safe: true, summary: w.aiAnalysis.summary || "" };
      payload.uploadCheckpoints = { [w.id]: { version: 1, stage: "storage", analysis, drives: {} } };
    }
    const allIds = data.wallpaperIds || [data.wallpaperId!];
    const ids: string[] = [];
    const removedIds: string[] = [];
    for (const wallpaperId of allIds) {
      const cp = payload.uploadCheckpoints?.[wallpaperId] as UploadCheckpoint | undefined;
      const w = await this.prisma.wallpaper.findUnique({ where: { id: wallpaperId } });
      // 已被人工删除或下架的资源跳过，不阻断其余资源的恢复。
      if (!w || w.status === "archived") {
        removedIds.push(wallpaperId);
        if (payload.uploadCheckpoints) delete payload.uploadCheckpoints[wallpaperId];
        continue;
      }
      if (w.status === "rejected" && cp?.stage !== "skipped") throw new BadRequestException("部分资源审核未通过，不能继续");
      // 网盘备份完成（resources 及之后阶段）后原图已被即时回收，这些阶段的恢复不再读本地文件。
      const fileIndependentStages = ["resources", "resource_inflight", "channel", "channel_inflight"];
      const fileIndependent = typeof cp?.stage === "string" && fileIndependentStages.includes(cp.stage);
      if (cp?.stage !== "done" && cp?.stage !== "skipped" && !fileIndependent && (!w.assetPath || !existsSync(join(process.cwd(), "storage", "public", w.assetPath)))) throw new BadRequestException("恢复所需的原文件不存在");
      if (confirmMissingUploads && cp) {
        for (const drive of Object.values(cp.drives)) if (drive?.phase === "uploading") drive.phase = "pending";
      }
      ids.push(wallpaperId);
    }
    if (!ids.length) throw new BadRequestException("批次内的资源已全部删除或下架，没有可恢复的内容");
    if (data.wallpaperIds) data.wallpaperIds = ids;
    else data.wallpaperId = ids[0];
    const claimed = await this.prisma.task.updateMany({ where: { id, status: task.status, updatedAt: task.updatedAt }, data: {
      status: "queued", progress: 0, error: null, message: removedIds.length ? `已排队继续处理；已跳过 ${removedIds.length} 张已删除或下架的资源` : "已排队，从上传检查点继续", payload: payload as Prisma.InputJsonValue, result: { resumable: false },
    } });
    if (!claimed.count) return { ok: false, message: "任务已由其他请求处理，请刷新" };
    // Use a new dispatch id, retaining the durable task id. Never delete an old active job.
    await this.wallpaperQueue.add(data.wallpaperIds ? "process-wallpaper-batch" : "process-wallpaper", data, { jobId: `${id}-resume-${nanoid(8)}`, attempts: 1, removeOnComplete: 200, removeOnFail: 500 });
    return { ok: true, message: "已排队继续处理，已完成的步骤不会重跑" };
  }

  async expireAutoPublishTask(id: string) {
    const task = await this.prisma.task.findUnique({ where: { id } });
    if (!task || task.status !== "failed") return;
    const cleanupPending = (task.result as { cleanupPending?: boolean } | null)?.cleanupPending;
    if (!cleanupPending && task.updatedAt.getTime() >= Date.now() - 24 * 60 * 60_000) return;
    const payload = task.payload as { checkpoint?: AutoPublishCheckpoint } | null;
    if (!isAutoPublishCheckpoint(payload?.checkpoint) || (payload.checkpoint.expired && !cleanupPending)) return;
    // Claim expiry first so an operator cannot start a retry while files are being removed.
    const claimed = await this.prisma.task.updateMany({ where: { id, status: "failed", updatedAt: task.updatedAt }, data: { result: { resumable: false, expired: true, cleanupPending: true }, payload: { ...(task.payload as object), checkpoint: { ...payload!.checkpoint, expired: true } } as unknown as Prisma.InputJsonValue } });
    if (!claimed.count) return;
    await removeBridgeTransfer(id);
    const cleanupOriginal = async (file: string) => {
      const root = resolve(process.cwd(), "storage", "public");
      const path = resolve(root, file);
      if (!path.startsWith(root + "/") && !path.startsWith(root + "\\")) throw new Error("拒绝清理资源目录之外的文件");
      await unlink(path).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
    };
    const wallpaperId = payload!.checkpoint!.wallpaperId;
    if (!wallpaperId) {
      const bridge = payload!.checkpoint!.bridge;
      if (bridge) await cleanupOriginal(join("originals", `auto-${id}${safeExtension(bridge.fileName)}`));
      await cleanupOriginal(join("covers", `auto-${id}.jpg`));
      await cleanupOriginal(join("covers", `auto-${id}.jpg.preview.mp4`));
    } else {
      const wallpaper = await this.prisma.wallpaper.findUnique({ where: { id: wallpaperId } });
      if (wallpaper && wallpaper.status !== WallpaperStatus.published) {
        if (wallpaper.assetPath) await cleanupOriginal(wallpaper.assetPath);
        await this.prisma.wallpaper.update({ where: { id: wallpaperId }, data: { assetPath: null } });
      }
    }
    await this.prisma.task.update({ where: { id }, data: { result: { resumable: false, expired: true } } });
  }

  async runAutoPublishBoardById(id: string) {
    const board = await this.prisma.autoPublishBoard.findUnique({ where: { id } });
    if (!board) throw new BadRequestException("自动发帖板块配置不存在");
    // Check after the database await: the scheduler may have acquired the lock meanwhile.
    if (this.autoDownloadRunning) {
      const minutes = Math.max(1, Math.ceil((Date.now() - this.autoDownloadStartedAt) / 60_000));
      return { ok: false, message: `未启动：${this.autoDownloadBoardLabel || "其他板块"}正在执行（已运行 ${minutes} 分钟），请到任务队列查看进度，完成后再试` };
    }
    void this.runAutoPublishBoard(board)
      .catch((error) => this.logger.warn(`手动触发板块失败：${(error as Error).message}`));
    return { ok: true, message: "已触发，正在后台运行（稍后刷新查看结果）" };
  }

  async listAutoPublishBoards() {
    const boards = await this.prisma.autoPublishBoard.findMany({ orderBy: { createdAt: "desc" } });
    return boards.map((board) => ({ ...board, sources: normalizeAutoSources(board.source, board.sourceConfig) }));
  }

  async listAutoPublishSources() {
    const settings = await this.getSettings();
    return autoSourceMeta(settings.autoSourceEnabled || {});
  }

  async setAutoPublishSourceEnabled(source: string, enabled: boolean) {
    if (!autoSourceIds().includes(source)) throw new BadRequestException(`未知数据来源：${source}`);
    const settings = await this.getSettings();
    const map = { ...(settings.autoSourceEnabled || {}) };
    map[source] = enabled;
    await this.updateSettings({ autoSourceEnabled: map });
    return { ok: true, enabled };
  }

  async saveAutoPublishBoard(input: {
    guildId: string;
    guildName?: string;
    channelId: string;
    channelName?: string;
    source?: string;
    sources?: string[];
    sourceConfig?: Record<string, unknown>;
    enabled?: boolean;
    intervalHours?: number;
  }) {
    const sources = normalizeRequestedAutoSources(input.sources, input.source);
    const source = sources[0];
    const sourceConfig = { ...(input.sourceConfig || {}), sources };
    return this.prisma.autoPublishBoard.create({
      data: {
        guildId: input.guildId,
        guildName: input.guildName,
        channelId: input.channelId,
        channelName: input.channelName,
        source,
        sourceConfig: sourceConfig as Prisma.InputJsonValue,
        enabled: Boolean(input.enabled),
        intervalHours: clampAutoInterval(input.intervalHours),
      },
    });
  }

  async updateAutoPublishBoard(id: string, data: { guildName?: string; channelName?: string; source?: string; sources?: string[]; sourceConfig?: Record<string, unknown>; enabled?: boolean; intervalHours?: number }) {
    const board = await this.prisma.autoPublishBoard.findUnique({ where: { id } });
    if (!board) throw new BadRequestException("自动发帖板块配置不存在");
    const existingConfig = board.sourceConfig && typeof board.sourceConfig === "object" && !Array.isArray(board.sourceConfig)
      ? board.sourceConfig as Record<string, unknown>
      : {};
    const sources = data.sources !== undefined || data.source !== undefined
      ? normalizeRequestedAutoSources(data.sources, data.source)
      : normalizeAutoSources(board.source, existingConfig);
    const sourceConfig = data.sourceConfig !== undefined
      ? {
          ...data.sourceConfig,
          sources,
          ...(typeof existingConfig.lastSource === "string" ? { lastSource: existingConfig.lastSource } : {}),
        }
      : { ...existingConfig, sources };
    return this.prisma.autoPublishBoard.update({
      where: { id },
      data: {
        ...(typeof data.guildName === "string" ? { guildName: data.guildName } : {}),
        ...(typeof data.channelName === "string" ? { channelName: data.channelName } : {}),
        source: sources[0],
        sourceConfig: sourceConfig as Prisma.InputJsonValue,
        ...(typeof data.enabled === "boolean" ? { enabled: data.enabled } : {}),
        ...(typeof data.intervalHours === "number" ? { intervalHours: clampAutoInterval(data.intervalHours) } : {}),
      },
    });
  }

  async deleteAutoPublishBoard(id: string) {
    const board = await this.prisma.autoPublishBoard.findUnique({ where: { id } });
    if (!board) throw new BadRequestException("自动发帖板块配置不存在");
    await this.prisma.autoPublishBoard.delete({ where: { id } });
    return { deleted: true };
  }

  private async persistWallpaperDownload(sourcePath: string, originalName: string, mimeType: string, taskId: string) {
    const dir = join(process.cwd(), "storage", "public", "originals");
    await mkdir(dir, { recursive: true });
    const extension = safeExtension(originalName);
    const fileName = `auto-${taskId}${extension}`;
    const path = join(dir, fileName);
    await copyFile(sourcePath, path);
    return { path, relativePath: `originals/${fileName}`, mimeType, originalName };
  }

  private async pickAutoPublishAccount(board: { guildId: string; channelId: string }) {
    const accounts = await this.prisma.channelAccount.findMany({
      where: { autoPublish: true, guildId: board.guildId, channelId: board.channelId },
      select: { id: true, label: true },
      // unavailableAt 为 null 的账号在 MySQL 升序里排最前：优先健康账号，其次最久未发帖的。
      orderBy: [{ unavailableAt: "asc" }, { lastAutoPublishAt: "asc" }, { createdAt: "asc" }],
      take: 1,
    });
    return accounts[0] || null;
  }

  async setChannelAccountAutoPublish(id: string, autoPublish: boolean) {
    const account = await this.prisma.channelAccount.findUnique({ where: { id } });
    if (!account) throw new BadRequestException("频道账号不存在");
    return this.prisma.channelAccount.update({ where: { id }, data: { autoPublish } });
  }

  /** 清理已上架且已在网盘有链接的本地原图（originals/），只保留缩略图。 */
  async cleanupOriginals(): Promise<{ checked: number; removed: number }> {
    const wallpapers = await this.prisma.wallpaper.findMany({
      where: { status: WallpaperStatus.published, assetPath: { startsWith: "originals/" }, articleAssets: { none: {} } },
      select: { id: true, assetPath: true, storageLinks: { where: { isActive: true }, select: { provider: true } } },
    });
    let removed = 0;
    for (const wallpaper of wallpapers) {
      if (!wallpaper.assetPath) continue;
      const hasNetdisk = wallpaper.storageLinks.some((link) => link.provider === StorageProvider.quark || link.provider === StorageProvider.baidu);
      if (!hasNetdisk) continue;
      const absolute = join(process.cwd(), "storage", "public", wallpaper.assetPath);
      if (existsSync(absolute)) await unlink(absolute).catch(() => undefined);
      await this.prisma.wallpaper.update({ where: { id: wallpaper.id }, data: { assetPath: null } });
      removed += 1;
    }
    return { checked: wallpapers.length, removed };
  }

  login(username: string, password: string, clientIp = "unknown") {
    const key = `${clientIp}:${username}`;
    this.assertLoginAllowed(key);
    const expectedUser = this.config.get<string>("ADMIN_USERNAME") || "admin";
    const expectedPassword = this.config.get<string>("ADMIN_PASSWORD") || "change-this-password";
    if (username !== expectedUser || password !== expectedPassword) {
      this.recordLoginFailure(key);
      throw new UnauthorizedException("账号或密码错误");
    }
    loginAttempts.delete(key);
    return { token: this.jwt.sign({ sub: username, role: "admin" }) };
  }

  async createUpload(files: Express.Multer.File[], options?: { origin?: UploadOrigin; autoProcess?: boolean; autoPublish?: boolean; storageSelection?: StorageSelection; channelAccountId?: string; tags?: string[]; batchPublish?: boolean; batchKey?: string; batchTotal?: number; title?: string }) {
    if (!files.length) throw new BadRequestException("请选择要上传的壁纸文件");
    const settings = await this.getSettings();
    const autoProcess = options?.autoProcess ?? settings.defaultAutoProcess;
    const autoPublish = options?.autoPublish ?? settings.defaultAutoPublish;
    const batchKey = options?.batchKey?.trim() || undefined;
    const origin = options?.origin || "admin_upload";
    const manualTitle = options?.title?.trim() || undefined;
    const manualTags = unique((options?.tags || []).map((name) => name.trim()).filter(Boolean));
    const manualTagModels = await Promise.all(manualTags.map((name) => this.prisma.tag.upsert({
      where: { name },
      update: {},
      create: { name },
    })));
    if (autoPublish) {
      await this.assertChannelReady("未配置可用腾讯频道账号，不能开启上传后自动发帖", options?.channelAccountId);
    }
    if (autoProcess) {
      await this.assertStorageReady(options?.storageSelection);
    }
    const created = [];
    for (const file of files) {
      this.assertUploadFile(file);
      const saved = await this.persistFile(file);
      let cover: { path: string; relativePath: string };
      try {
        cover = await this.createCover(saved.path, saved.mimeType);
      } catch {
        await this.removeUploadedFile(saved.path);
        throw new BadRequestException(`无法生成封面：${saved.originalName}，请检查文件是否损坏或格式是否受支持`);
      }
      let wallpaper;
      try {
        const orientation = await detectOrientation(cover.path).catch(() => "unknown" as WallpaperOrientation);
        const type = detectType(saved.mimeType, saved.originalName);
        wallpaper = await this.prisma.wallpaper.create({
          data: {
            title: manualTitle || saved.originalName.replace(/\.[^.]+$/, ""),
            originalName: saved.originalName,
            mimeType: saved.mimeType,
            fileSize: BigInt(file.size),
            assetPath: saved.relativePath,
            coverPath: cover.relativePath,
            coverUrl: publicAssetUrl(this.config, cover.relativePath),
            status: autoProcess ? (manualTitle ? WallpaperStatus.pending_review : WallpaperStatus.processing) : WallpaperStatus.draft,
            type,
            orientation,
            autoPublish,
            manualTitle,
            // 暂存草稿、稍后处理或单独从资源库发帖时，初次上传任务可能不存在或已过期。
            wallpaperSources: { create: { source: origin, sourceId: nanoid() } },
            ...(batchKey ? { batchKey } : {}),
            manualTags: manualTags.length ? manualTags : undefined,
            ...(manualTags.length ? {
              tags: {
                create: manualTagModels.map((tag, index) => ({ tagId: tag.id, sortOrder: index })),
              },
            } : {}),
          },
        });
        if (manualTitle) {
          // 手动标题：直接写入 AI 通过记录，跳过 DeepSeek 调用。
          await this.prisma.aiAnalysis.upsert({
            where: { wallpaperId: wallpaper.id },
            update: {
              title: manualTitle,
              type,
              tags: manualTags,
              sensitiveFlags: [],
              safe: true,
              summary: "用户手动填写，跳过 AI 识别",
            },
            create: {
              wallpaperId: wallpaper.id,
              title: manualTitle,
              type,
              tags: manualTags,
              sensitiveFlags: [],
              safe: true,
              summary: "用户手动填写，跳过 AI 识别",
            },
          });
        }
      } catch (error) {
        await Promise.all([
          this.removeUploadedFile(saved.path),
          this.removeUploadedFile(cover.path),
        ]);
        throw error;
      }
      created.push(wallpaper);
    }
    if (!autoProcess) return created;

    const ids = created.map((item) => item.id);
    if (batchKey) {
      // 小程序端一次上传：逐张请求，最后一张（或收尾接口）触发批次处理；是否发帖由批次自身配置决定。
      const total = Number(options?.batchTotal || 0);
      const count = await this.prisma.wallpaper.count({ where: { batchKey } });
      if (total > 0 && count >= total) {
        const batch = await this.enqueueMiniBatchPublish(batchKey);
        return created.map((item) => ({ ...item, queued: batch }));
      }
      return created;
    }
    if (options?.batchPublish === true) {
      const batch = await this.enqueueProcessWallpaperBatch(ids, options?.storageSelection, options?.channelAccountId, { publish: autoPublish === true, origin });
      return created.map((item) => ({ ...item, queued: batch }));
    }
    const allStatic = created.every((item) => item.type !== WallpaperType.live);
    if (shouldMergeUpload({ autoPublish, batchPublish: options?.batchPublish, postMode: settings.uploadMultiPostMode, count: ids.length, allStatic })) {
      const batch = await this.enqueueProcessWallpaperBatch(ids, options?.storageSelection, options?.channelAccountId, { origin });
      return created.map((item) => ({ ...item, queued: batch }));
    }
    const queued: Array<{ queued: boolean; taskId: string }> = [];
    for (const id of ids) {
      queued.push(await this.enqueueProcessWallpaper(id, options?.storageSelection, autoPublish ? options?.channelAccountId : undefined, origin));
    }
    return created.map((item, index) => ({ ...item, queued: queued[index] }));
  }

  async getSettings(): Promise<SystemSettings> {
    const row = await this.prisma.setting.findUnique({ where: { key: "system" } });
    const settings = { ...DEFAULT_SETTINGS, ...(row?.value as Partial<SystemSettings> | undefined) };
    if (!Array.isArray(settings.virtualPaymentProducts)) {
      settings.virtualPaymentProducts = [{
        key: "direct_download_lifetime",
        productId: "download_lifetime",
        name: "全部壁纸永久下载权益",
        description: "购买后获得全部壁纸资源，一次购买永久有效，并享会员免费求图权益。",
        goodsPrice: 100,
        buyQuantity: 1,
        entitlementType: "unlimited_permanent",
        entitlementValue: 0,
        enabled: true,
      }];
    }
    return settings;
  }

  async listPaymentOrders(query: { page?: number; keyword?: string; status?: string }) {
    const page = positiveInt(query.page, 1, "页码", 10000);
    const pageSize = 20;
    const paidStatuses: VirtualPaymentOrderStatus[] = ["paid", "delivered", "refunded"];
    if (query.status && !paidStatuses.includes(query.status as VirtualPaymentOrderStatus)) throw new BadRequestException("付费状态无效");
    if (query.keyword !== undefined && typeof query.keyword !== "string") throw new BadRequestException("搜索内容无效");
    const keyword = query.keyword?.trim();
    const where: Prisma.VirtualPaymentOrderWhereInput = {
      status: query.status ? query.status as VirtualPaymentOrderStatus : { in: paidStatuses },
      ...(keyword ? { OR: [{ outTradeNo: { contains: keyword } }, { openid: { contains: keyword } }] } : {}),
    };
    const [orders, total, settings] = await Promise.all([
      this.prisma.virtualPaymentOrder.findMany({
        where, orderBy: [{ createdAt: "desc" }, { id: "desc" }], skip: (page - 1) * pageSize, take: pageSize,
        select: { outTradeNo: true, openid: true, productKey: true, totalFee: true, buyQuantity: true, status: true, paidAt: true, deliveredAt: true, createdAt: true, attach: true },
      }),
      this.prisma.virtualPaymentOrder.count({ where }),
      this.getSettings(),
    ]);
    const list = orders.map(({ attach, ...order }) => {
      let productName = settings.virtualPaymentProducts?.find((item) => item.key === order.productKey)?.name || "历史购买商品";
      try {
        const snapshot = JSON.parse(attach);
        if (typeof snapshot?.productName === "string" && snapshot.productName.trim()) productName = snapshot.productName;
      } catch { /* 兼容没有商品名称快照的历史订单。 */ }
      return { ...order, productName };
    });
    return { list, total, page, pageSize };
  }

  async updateSettings(input: Partial<SystemSettings>) {
    const current = await this.getSettings();
    if (input.defaultAutoPublish === true) {
      await this.assertChannelReady("未配置默认腾讯频道账号，不能开启默认自动发帖");
    }
    const separatePostGap = normalizePostGapSeconds(input.separatePostGapMinSeconds, input.separatePostGapMaxSeconds);
    const batchPostGap = normalizePostGapSeconds(input.batchPostGapMinSeconds, input.batchPostGapMaxSeconds);
    const value: SystemSettings = {
      ...current,
      ...(typeof input.defaultAutoProcess === "boolean" ? { defaultAutoProcess: input.defaultAutoProcess } : {}),
      ...(typeof input.defaultAutoPublish === "boolean" ? { defaultAutoPublish: input.defaultAutoPublish } : {}),
      ...(input.uploadMultiPostMode === "merge" || input.uploadMultiPostMode === "separate"
        ? { uploadMultiPostMode: input.uploadMultiPostMode }
        : {}),
      ...(separatePostGap ? { separatePostGapMinSeconds: separatePostGap[0], separatePostGapMaxSeconds: separatePostGap[1] } : {}),
      ...(batchPostGap ? { batchPostGapMinSeconds: batchPostGap[0], batchPostGapMaxSeconds: batchPostGap[1] } : {}),
      ...(input.rewardDownloadType === "daily10" || input.rewardDownloadType === "unlimited"
        ? { rewardDownloadType: input.rewardDownloadType }
        : {}),
      ...(input.autoSourceEnabled ? { autoSourceEnabled: input.autoSourceEnabled } : {}),
      ...(typeof input.wallMuseEnabled === "boolean" ? { wallMuseEnabled: input.wallMuseEnabled } : {}),
      ...(typeof input.processIdleEnabled === "boolean" ? { processIdleEnabled: input.processIdleEnabled } : {}),
      ...(Array.isArray(input.processIdleWindows) ? { processIdleWindows: sanitizeIdleWindows(input.processIdleWindows) } : {}),
      ...(Array.isArray(input.miniAdminOpenids)
        ? { miniAdminOpenids: [...new Set(input.miniAdminOpenids.map((item) => String(item).trim()).filter(Boolean))] }
        : {}),
      ...(Array.isArray(input.permanentDeliveryResources)
        ? { permanentDeliveryResources: sanitizeDeliveryResources(input.permanentDeliveryResources) }
        : {}),
      ...(Array.isArray(input.virtualPaymentProducts)
        ? { virtualPaymentProducts: sanitizeVirtualPaymentProducts(input.virtualPaymentProducts) }
        : {}),
      ...(Number.isInteger(input.memberRequestMonthlyLimit) && Number(input.memberRequestMonthlyLimit) >= 0
        ? { memberRequestMonthlyLimit: Math.min(100, Number(input.memberRequestMonthlyLimit)) }
        : {}),
    };
    await this.prisma.setting.upsert({
      where: { key: "system" },
      update: { value },
      create: { key: "system", value },
    });
    return value;
  }

  async listWallpaperRequests(status?: string) {
    const normalized = Object.values(WallpaperRequestStatus).includes(status as WallpaperRequestStatus)
      ? status as WallpaperRequestStatus : undefined;
    return this.prisma.wallpaperRequest.findMany({
      where: normalized ? { status: normalized } : {},
      include: { wallpaper: { select: { id: true, title: true, coverUrl: true } } },
      orderBy: { createdAt: "desc" },
      take: 300,
    });
  }

  async updateWallpaperRequest(id: string, input: { status?: string; adminNote?: string; wallpaperId?: string | null }) {
    const current = await this.prisma.wallpaperRequest.findUnique({ where: { id } });
    if (!current) throw new BadRequestException("求图需求不存在");
    const status = Object.values(WallpaperRequestStatus).includes(input.status as WallpaperRequestStatus)
      ? input.status as WallpaperRequestStatus : current.status;
    const wallpaperId = input.wallpaperId === null ? null : String(input.wallpaperId || "").trim() || current.wallpaperId;
    if (status === WallpaperRequestStatus.fulfilled && !wallpaperId) throw new BadRequestException("标记已收录前请填写关联壁纸 ID");
    if (wallpaperId) {
      const wallpaper = await this.prisma.wallpaper.findUnique({ where: { id: wallpaperId }, select: { status: true } });
      if (!wallpaper || wallpaper.status !== WallpaperStatus.published) throw new BadRequestException("关联壁纸不存在或尚未上架");
    }
    return this.prisma.wallpaperRequest.update({
      where: { id },
      data: { status, adminNote: String(input.adminNote || "").trim() || null, wallpaperId },
      include: { wallpaper: { select: { id: true, title: true, coverUrl: true } } },
    });
  }

  async diagnostics(): Promise<DiagnosticItem[]> {
    const checks: DiagnosticItem[] = [];

    checks.push(await this.checkDatabase());
    checks.push(await this.checkRedis());
    checks.push(await this.checkWritableStorage());
    checks.push(this.checkPublicOrigins());
    checks.push(this.checkMiniprogramReleaseConfig());
    checks.push(await this.checkCommand("ffmpeg", "ffmpeg 视频封面", this.config.get<string>("FFMPEG_PATH")?.trim() || "ffmpeg", ["-version"]));
    checks.push(await this.checkBaiduStorage());
    checks.push(await this.checkQuarkStorage());
    checks.push(this.checkOldCoverSource());
    checks.push(await this.checkPanapi());
    checks.push(await this.checkWallhaven());
    checks.push(this.checkDeepSeekConfig());
    checks.push(await this.checkTencentCli());
    checks.push(await this.checkChannelAccounts());
    checks.push(await this.checkUnpublishedActiveShortLinks());

    return checks;
  }

  async readiness() {
    const [overview, diagnostics, settings] = await Promise.all([
      this.overview(),
      this.diagnostics(),
      this.getSettings(),
    ]);
    const counts = diagnostics.reduce((acc, item) => {
      acc[item.status] = (acc[item.status] || 0) + 1;
      return acc;
    }, { ok: 0, warn: 0, fail: 0 } as Record<DiagnosticItem["status"], number>);
    const actions = diagnostics
      .filter((item) => item.status === "fail" || item.status === "warn")
      .map(readinessAction);
    return {
      ok: counts.fail === 0,
      diagnostics: counts,
      wallpapers: {
        total: overview.wallpapers.total,
        published: overview.wallpapers.published,
        pendingReview: overview.wallpapers.pendingReview,
      },
      storage: {
        activeQuark: overview.storage.activeQuark,
        activeBaidu: overview.storage.activeBaidu,
        missingActiveLinks: overview.storage.missingActiveLinks,
        unpublishedActiveShortLinks: overview.storage.unpublishedActiveShortLinks,
      },
      settings,
      actions,
      report: formatReadinessReport({
        diagnostics: counts,
        wallpapers: overview.wallpapers,
        storage: overview.storage,
        settings,
        actions,
      }),
    };
  }

  async overview() {
    const [
      statusGroups,
      typeGroups,
      aiUnreviewed,
      aiSafe,
      aiBlocked,
      activeQuark,
      activeBaidu,
      missingQuark,
      missingBaidu,
      missingActiveLinks,
      missingShortLinks,
      unpublishedActiveShortLinks,
      channelAccounts,
      defaultChannelAccounts,
      storageAccounts,
      defaultBaiduStorageAccounts,
      defaultQuarkStorageAccounts,
      tagTotal,
      tasks,
    ] = await Promise.all([
      this.prisma.wallpaper.groupBy({ by: ["status"], _count: { _all: true } }),
      this.prisma.wallpaper.groupBy({
        by: ["type"],
        where: { status: WallpaperStatus.published },
        _count: { _all: true },
      }),
      this.prisma.wallpaper.count({ where: { aiAnalysis: null } }),
      this.prisma.aiAnalysis.count({ where: { safe: true } }),
      this.prisma.aiAnalysis.count({ where: { safe: false } }),
      this.prisma.storageLink.count({ where: { provider: StorageProvider.quark, isActive: true } }),
      this.prisma.storageLink.count({ where: { provider: StorageProvider.baidu, isActive: true } }),
      this.prisma.wallpaper.count({ where: { storageLinks: { none: { provider: StorageProvider.quark, isActive: true } } } }),
      this.prisma.wallpaper.count({ where: { storageLinks: { none: { provider: StorageProvider.baidu, isActive: true } } } }),
      this.prisma.wallpaper.count({
        where: {
          status: WallpaperStatus.published,
          storageLinks: { none: { isActive: true } },
        },
      }),
      this.prisma.wallpaper.count({
        where: {
          status: WallpaperStatus.published,
          shortLinks: { none: {} },
        },
      }),
      this.prisma.wallpaper.count({
        where: {
          status: { not: WallpaperStatus.published },
          shortLinks: { some: { storageLink: { isActive: true } } },
        },
      }),
      this.prisma.channelAccount.count(),
      this.prisma.channelAccount.count({ where: { isDefault: true } }),
      this.prisma.storageAccount.count({ where: { isActive: true } }),
      this.prisma.storageAccount.count({ where: { provider: StorageProvider.baidu, isActive: true, isDefault: true } }),
      this.prisma.storageAccount.count({ where: { provider: StorageProvider.quark, isActive: true, isDefault: true } }),
      this.prisma.tag.count(),
      this.tasks.summary(),
    ]);

    const byStatus = Object.fromEntries(
      Object.values(WallpaperStatus).map((status) => [status, 0]),
    ) as Record<WallpaperStatus, number>;
    for (const group of statusGroups) {
      byStatus[group.status] = group._count._all;
    }

    const total = Object.values(byStatus).reduce((sum, count) => sum + count, 0);

    return {
      wallpapers: {
        total,
        byStatus,
        draft: byStatus.draft,
        processing: byStatus.processing,
        pendingReview: byStatus.pending_review,
        published: byStatus.published,
        rejected: byStatus.rejected,
        archived: byStatus.archived,
        byType: typeGroups
          .map((group) => ({ type: group.type, count: group._count._all }))
          .sort((left, right) => right.count - left.count),
      },
      ai: {
        unreviewed: aiUnreviewed,
        safe: aiSafe,
        blocked: aiBlocked,
      },
      storage: {
        activeQuark,
        activeBaidu,
        missingQuark,
        missingBaidu,
        missingActiveLinks,
        missingShortLinks,
        unpublishedActiveShortLinks,
      },
      channelAccounts: {
        total: channelAccounts,
        defaultConfigured: defaultChannelAccounts > 0,
      },
      storageAccounts: {
        total: storageAccounts,
        defaultBaidu: defaultBaiduStorageAccounts > 0,
        defaultQuark: defaultQuarkStorageAccounts > 0,
      },
      tags: {
        total: tagTotal,
      },
      tasks,
    };
  }

  async analyzeNow(wallpaperId: string) {
    const wallpaper = await this.prisma.wallpaper.findUnique({ where: { id: wallpaperId } });
    if (!wallpaper?.coverPath) throw new Error("壁纸或封面不存在");
    const coverPath = join(process.cwd(), "storage", "public", wallpaper.coverPath);
    const analysis = await this.ai.analyzeImage(coverPath, wallpaper.originalName);
    const detectedType = detectType(wallpaper.mimeType || "", wallpaper.originalName);
    // 手动标签在前，AI 标签追加在后，去重并保持顺序。
    const manualTags = Array.isArray(wallpaper.manualTags) ? (wallpaper.manualTags as unknown as string[]) : [];
    const mergedTags = unique([...manualTags, ...analysis.tags]);
    const tags = await Promise.all(mergedTags.map((name) => this.prisma.tag.upsert({
      where: { name },
      update: {},
      create: { name },
    })));
    await this.prisma.aiAnalysis.upsert({
      where: { wallpaperId },
      update: {
        title: analysis.title,
        type: detectedType,
        tags: analysis.tags,
        sensitiveFlags: analysis.sensitiveFlags,
        safe: analysis.safe,
        summary: analysis.summary,
      },
      create: {
        wallpaperId,
        title: analysis.title,
        type: detectedType,
        tags: analysis.tags,
        sensitiveFlags: analysis.sensitiveFlags,
        safe: analysis.safe,
        summary: analysis.summary,
      },
    });
    await this.prisma.wallpaper.update({
      where: { id: wallpaperId },
      data: {
        title: analysis.title,
        type: detectedType,
        status: analysis.safe ? WallpaperStatus.pending_review : WallpaperStatus.rejected,
        tags: {
          deleteMany: {},
          create: tags.map((tag, index) => ({ tagId: tag.id, sortOrder: index })),
        },
      },
    });
    return analysis;
  }

  async listWallpapers(query: { page?: number; pageSize?: number; keyword?: string; status?: WallpaperStatus; type?: WallpaperType; orientation?: WallpaperOrientation; aiReview?: AiReviewFilter; storage?: StorageFilter }) {
    const page = positiveInt(query.page, 1, "页码");
    const pageSize = positiveInt(query.pageSize, 20, "每页数量", 100);
    const where: Prisma.WallpaperWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.type ? { type: query.type } : {}),
      ...(query.orientation ? { orientation: query.orientation } : {}),
      ...(query.keyword ? { title: { contains: query.keyword } } : {}),
      ...aiReviewWhere(query.aiReview),
      ...storageWhere(query.storage),
    };
    const [list, total] = await Promise.all([
      this.prisma.wallpaper.findMany({
        where,
        include: { tags: { include: { tag: true }, orderBy: [{ sortOrder: "asc" }, { tagId: "asc" }] }, storageLinks: true, shortLinks: true, aiAnalysis: true },
        orderBy: [{ sortOrder: "desc" }, { createdAt: "desc" }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.prisma.wallpaper.count({ where }),
    ]);
    return {
      list: list.map((item) => ({
        ...item,
        shortLinks: item.shortLinks.map((link) => ({
          ...link,
          url: shortUrl(this.config, link.code),
        })),
      })),
      total,
      page,
      pageSize,
    };
  }

  async listSearchLogs(query: { page?: number; pageSize?: number; keyword?: string }) {
    const page = positiveInt(query.page, 1, "页码");
    const pageSize = positiveInt(query.pageSize, 20, "每页数量", 100);
    const keyword = (query.keyword || "").trim();
    const where = keyword ? { keyword: { contains: keyword } } : {};
    const [list, total] = await Promise.all([
      this.prisma.searchLog.findMany({
        where,
        orderBy: { createdAt: "desc" },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.prisma.searchLog.count({ where }),
    ]);
    return { list, total, page, pageSize };
  }

  /** 运营分析：趋势、热门、搜索洞察、发布/审核健康度。 */
  async getAnalytics(query: { days?: number }) {
    const days = positiveInt(query.days, 30, "天数", 90);
    const dayMs = 24 * 60 * 60 * 1000;
    const since = new Date(Date.now() - days * dayMs);
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);

    // 趋势与搜索/任务统计全部下推数据库聚合，避免把全量记录拉进 Node 内存。
    const trendRows = await this.prisma.$queryRaw<Array<{ label: string; kind: string; total: bigint }>>(Prisma.sql`
      SELECT DATE_FORMAT(createdAt, '%m-%d') AS label, 'published' AS kind, COUNT(*) AS total FROM Wallpaper WHERE status = ${WallpaperStatus.published} AND createdAt >= ${since} GROUP BY label
      UNION ALL
      SELECT DATE_FORMAT(createdAt, '%m-%d') AS label, 'views' AS kind, COUNT(*) AS total FROM WallpaperClick WHERE createdAt >= ${since} GROUP BY label
      UNION ALL
      SELECT DATE_FORMAT(createdAt, '%m-%d') AS label, 'downloads' AS kind, COUNT(*) AS total FROM UserDownload WHERE createdAt >= ${since} GROUP BY label
      UNION ALL
      SELECT DATE_FORMAT(createdAt, '%m-%d') AS label, 'favorites' AS kind, COUNT(*) AS total FROM UserFavorite WHERE createdAt >= ${since} GROUP BY label
      UNION ALL
      SELECT DATE_FORMAT(createdAt, '%m-%d') AS label, 'searches' AS kind, COUNT(*) AS total FROM SearchLog WHERE createdAt >= ${since} GROUP BY label
    `);
    const [hotDaily, hotWeekly, hotMonthly, aiGroups, searchStatus, topTerms, gaps, failedGroups, publishGroups, boards, clickTagData] = await Promise.all([
      this.hotWallpapers(1),
      this.hotWallpapers(7),
      this.hotWallpapers(30),
      this.prisma.aiAnalysis.groupBy({ by: ["safe"], where: { createdAt: { gte: since } }, _count: { _all: true } }),
      this.prisma.searchLog.groupBy({ by: ["hasResult"], where: { createdAt: { gte: since } }, _count: { _all: true } }),
      this.prisma.searchLog.groupBy({ by: ["keyword"], where: { createdAt: { gte: since } }, _count: { _all: true }, orderBy: { _count: { keyword: "desc" } }, take: 15 }),
      this.prisma.searchLog.groupBy({ by: ["keyword"], where: { createdAt: { gte: since }, hasResult: false }, _count: { _all: true }, orderBy: { _count: { keyword: "desc" } }, take: 15 }),
      this.prisma.task.groupBy({ by: ["type"], where: { status: "failed", createdAt: { gte: since } }, _count: { _all: true }, orderBy: { _count: { type: "desc" } }, take: 10 }),
      this.prisma.task.groupBy({ by: ["status"], where: { type: { in: ["auto_publish", "channel_publish"] }, createdAt: { gte: since } }, _count: { _all: true } }),
      this.prisma.autoPublishBoard.findMany({ orderBy: { createdAt: "asc" }, select: { guildName: true, channelName: true, source: true, enabled: true, lastRunAt: true, lastMessage: true } }),
      this.clickTagHeat(since),
    ]);

    const labels: string[] = [];
    const labelIndex = new Map<string, number>();
    for (let i = days - 1; i >= 0; i--) {
      const date = new Date(todayStart.getTime() - i * dayMs);
      const label = `${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
      labelIndex.set(label, labels.length);
      labels.push(label);
    }
    const trendBuckets: Record<string, number[]> = { published: new Array(days).fill(0), views: new Array(days).fill(0), downloads: new Array(days).fill(0), favorites: new Array(days).fill(0), searches: new Array(days).fill(0) };
    for (const row of trendRows) {
      const index = labelIndex.get(String(row.label));
      const bucket = trendBuckets[String(row.kind)];
      if (index !== undefined && bucket) bucket[index] += Number(row.total);
    }

    const analyzed = (aiGroups as Array<{ safe: boolean; _count: { _all: number } }>).reduce((sum, item) => sum + item._count._all, 0);
    const blocked = (aiGroups as Array<{ safe: boolean; _count: { _all: number } }>).reduce((sum, item) => sum + (item.safe ? 0 : item._count._all), 0);
    const searchTotal = (searchStatus as Array<{ hasResult: boolean; _count: { _all: number } }>).reduce((sum, item) => sum + item._count._all, 0);
    const searchHits = (searchStatus as Array<{ hasResult: boolean; _count: { _all: number } }>).reduce((sum, item) => sum + (item.hasResult ? item._count._all : 0), 0);
    const publishTotal = (publishGroups as Array<{ status: string; _count: { _all: number } }>).reduce((sum, item) => sum + item._count._all, 0);
    const publishSuccess = (publishGroups as Array<{ status: string; _count: { _all: number } }>).reduce((sum, item) => sum + (item.status === "success" ? item._count._all : 0), 0);

    return {
      range: { days },
      trends: {
        labels,
        published: trendBuckets.published,
        views: trendBuckets.views,
        downloads: trendBuckets.downloads,
        favorites: trendBuckets.favorites,
        searches: trendBuckets.searches,
      },
      hotWallpapers: { daily: hotDaily, weekly: hotWeekly, monthly: hotMonthly },
      hotTags: clickTagData,
      search: {
        total: searchTotal,
        hitRate: searchTotal ? Number(((searchHits / searchTotal) * 100).toFixed(1)) : 0,
        topTerms: (topTerms as Array<{ keyword: string; _count: { _all: number } }>).map((item) => ({ keyword: item.keyword, count: item._count._all })),
        gaps: (gaps as Array<{ keyword: string; _count: { _all: number } }>).map((item) => ({ keyword: item.keyword, count: item._count._all })),
      },
      publish: {
        boards,
        ai: { analyzed, blocked, blockRate: analyzed ? Number(((blocked / analyzed) * 100).toFixed(1)) : 0 },
        taskFailures: (failedGroups as Array<{ type: string; _count: { _all: number } }>).map((item) => ({ type: item.type, count: item._count._all })),
        publishSuccessRate: publishTotal ? Number(((publishSuccess / publishTotal) * 100).toFixed(1)) : 0,
      },
    };
  }

  private async hotWallpapers(periodDays: number) {
    const since = new Date(Date.now() - periodDays * 24 * 60 * 60 * 1000);
    const groups = await this.prisma.wallpaperClick.groupBy({
      by: ["wallpaperId"],
      where: { createdAt: { gte: since } },
      _count: { _all: true },
      orderBy: { _count: { wallpaperId: "desc" } },
      take: 10,
    });
    if (!groups.length) return [];
    const wallpapers = await this.prisma.wallpaper.findMany({
      where: { id: { in: groups.map((group) => group.wallpaperId) } },
      select: { id: true, title: true, coverUrl: true },
    });
    const byId = new Map(wallpapers.map((item) => [item.id, item]));
    return groups.map((group) => ({
      id: group.wallpaperId,
      title: byId.get(group.wallpaperId)?.title || "",
      coverUrl: byId.get(group.wallpaperId)?.coverUrl || "",
      clicks: group._count._all,
    }));
  }

  private async clickTagHeat(since: Date) {
    const groups = await this.prisma.wallpaperClick.groupBy({
      by: ["wallpaperId"],
      where: { createdAt: { gte: since } },
      _count: { _all: true },
      orderBy: { _count: { wallpaperId: "desc" } },
      take: 100,
    });
    if (!groups.length) return [];
    const wallpapers = await this.prisma.wallpaper.findMany({
      where: { id: { in: groups.map((group) => group.wallpaperId) } },
      select: { id: true, tags: { select: { tag: { select: { name: true } } } } },
    });
    const clickById = new Map(groups.map((group) => [group.wallpaperId, group._count._all]));
    const heat = new Map<string, number>();
    for (const wallpaper of wallpapers) {
      const clicks = clickById.get(wallpaper.id) || 0;
      for (const entry of wallpaper.tags) {
        heat.set(entry.tag.name, (heat.get(entry.tag.name) || 0) + clicks);
      }
    }
    return [...heat.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([name, value]) => ({ name, heat: value }));
  }

  async updateWallpaper(id: string, data: {
    manualReviewConfirmed?: boolean;
    title?: string;
    type?: WallpaperType;
    status?: WallpaperStatus;
    sortOrder?: number;
    tags?: string[];
  }) {
    if (data.status === WallpaperStatus.published) {
      await this.assertWallpapersCanPublish([id], data.manualReviewConfirmed === true);
    }
    const tags = data.tags
      ? await Promise.all(data.tags.map((name) => this.prisma.tag.upsert({ where: { name }, update: {}, create: { name } })))
      : undefined;
    return this.prisma.wallpaper.update({
      where: { id },
      data: {
        title: data.title,
        type: data.type,
        status: data.status,
        sortOrder: data.sortOrder,
        ...(tags ? { tags: { deleteMany: {}, create: tags.map((tag, index) => ({ tagId: tag.id, sortOrder: index })) } } : {}),
      },
    });
  }

  async addStorageLink(id: string, data: { provider: StorageProvider; url: string; passcode?: string; isPrimary?: boolean }) {
    const wallpaper = await this.prisma.wallpaper.findUnique({ where: { id } });
    if (!wallpaper) throw new BadRequestException("壁纸不存在");
    const url = assertHttpUrl(data.url, "网盘链接");
    const passcode = data.passcode?.trim() || undefined;
    if (data.isPrimary) {
      await this.prisma.storageLink.updateMany({
        where: { wallpaperId: id },
        data: { isPrimary: false },
      });
    }
    const storageLink = await this.prisma.storageLink.create({
      data: {
        wallpaperId: id,
        provider: data.provider,
        url,
        passcode,
        isPrimary: Boolean(data.isPrimary),
      },
    });
    const shortLink = await this.prisma.shortLink.create({
      data: {
        code: nanoid(8),
        wallpaperId: id,
        storageLinkId: storageLink.id,
        provider: data.provider,
      },
    });
    return { storageLink, shortLink };
  }

  async bulkUpdateStorageLinks(ids: string[] | undefined, isActive: unknown) {
    const wallpaperIds = requiredWallpaperIds(ids);
    if (typeof isActive !== "boolean") throw new BadRequestException("请明确指定启用或停用");
    return this.prisma.storageLink.updateMany({
      where: { wallpaperId: { in: wallpaperIds }, isActive: !isActive },
      data: { isActive },
    });
  }

  async updateStorageLink(linkId: string, data: { isActive?: boolean; isPrimary?: boolean }) {
    const link = await this.prisma.storageLink.findUnique({ where: { id: linkId } });
    if (!link) throw new Error("网盘链接不存在");
    if (data.isPrimary) {
      await this.prisma.storageLink.updateMany({
        where: { wallpaperId: link.wallpaperId },
        data: { isPrimary: false },
      });
    }
    return this.prisma.storageLink.update({
      where: { id: linkId },
      data: {
        isActive: data.isActive,
        isPrimary: data.isPrimary,
      },
    });
  }

  async deactivateUnpublishedStorageLinks(ids: string[] | undefined) {
    const wallpaperIds = requiredWallpaperIds(ids);
    const links = await this.prisma.storageLink.findMany({
      where: {
        wallpaperId: { in: wallpaperIds },
        isActive: true,
        wallpaper: { status: { not: WallpaperStatus.published } },
      },
      select: { id: true, wallpaperId: true },
    });
    if (!links.length) {
      return { affectedLinks: 0, affectedWallpapers: 0 };
    }
    const result = await this.prisma.storageLink.updateMany({
      where: { id: { in: links.map((link) => link.id) } },
      data: { isActive: false, isPrimary: false },
    });
    return {
      affectedLinks: result.count,
      affectedWallpapers: new Set(links.map((link) => link.wallpaperId)).size,
    };
  }

  async bulkUpdate(ids: string[] | undefined, data: { status?: WallpaperStatus; tags?: string[]; manualReviewConfirmed?: boolean }) {
    const wallpaperIds = requiredWallpaperIds(ids);
    if (data.status === WallpaperStatus.published) {
      await this.assertWallpapersCanPublish(wallpaperIds, data.manualReviewConfirmed === true);
    }
    if (data.status) {
      await this.prisma.wallpaper.updateMany({ where: { id: { in: wallpaperIds } }, data: { status: data.status } });
    }
    if (data.tags) {
      const tags = await Promise.all(data.tags.map((name) => this.prisma.tag.upsert({ where: { name }, update: {}, create: { name } })));
      for (const id of wallpaperIds) {
        await this.prisma.wallpaper.update({
          where: { id },
          data: { tags: { deleteMany: {}, create: tags.map((tag, index) => ({ tagId: tag.id, sortOrder: index })) } },
        });
      }
    }
    return { updated: wallpaperIds.length };
  }

  async enqueueProcessWallpaper(id: string, storageSelection?: StorageSelection, channelAccountId?: string, origin?: UploadOrigin) {
    await this.assertStorageReady(storageSelection);
    const { delay, autoPublish } = await this.uploadSchedule([id]);
    const plannedAccount = autoPublish ? postingAccount(await this.getChannelAccountForPublish(channelAccountId).catch(() => null)) : undefined;
    const payload = { queuePayloadVersion: 1, wallpaperId: id, plannedAccount, origin, ...(storageSelection ? { storageSelection } : {}), ...(channelAccountId ? { channelAccountId } : {}) };
    const task = await this.tasks.create(
      "upload_asset",
      payload,
      new PostingTrace(plannedAccount).message(delay > 0 ? "已进入队列，等待空闲时段自动处理" : "开始处理壁纸"),
    );
    await this.wallpaperQueue.add(
      "process-wallpaper",
      { wallpaperId: id, taskId: task.id, storageSelection, channelAccountId },
      { jobId: task.id, attempts: 1, removeOnComplete: 200, removeOnFail: 500, ...(delay > 0 ? { delay } : {}) },
    );
    return { queued: true, taskId: task.id };
  }

  /** 手动标题无需 AI，直接进入正常队列；混合批次仍按 AI 时段处理。 */
  async uploadProcessingDelayMs(ids: string[]): Promise<number> {
    return (await this.uploadSchedule(ids)).delay;
  }

  private async uploadSchedule(ids: string[]) {
    const wallpapers = await this.prisma.wallpaper.findMany({
      where: { id: { in: ids } },
      select: { manualTitle: true, autoPublish: true },
    });
    const manual = wallpapers.length === new Set(ids).size && wallpapers.length > 0 && wallpapers.every((item) => item.manualTitle?.trim());
    return { delay: manual ? 0 : await this.idleWindowDelayMs(), autoPublish: wallpapers.some(item => item.autoPublish) };
  }

  /** 当前处于空闲窗口返回 0；否则返回距离下一个空闲窗口开始的毫秒数。 */
  async idleWindowDelayMs(): Promise<number> {
    const settings = await this.getSettings();
    if (!settings.processIdleEnabled) return 0;
    const windows = normalizeIdleWindows(settings.processIdleWindows || []);
    if (!windows.length) return 0;
    const now = new Date();
    const minuteOfDay = now.getHours() * 60 + now.getMinutes();
    if (windows.some((window) => isWithinWindow(window, minuteOfDay))) return 0;
    const starts = windows.map((window) => window.startMin);
    const todayCandidates = starts
      .filter((start) => start > minuteOfDay)
      .sort((a, b) => a - b);
    const nextStart = todayCandidates.length ? todayCandidates[0] : Math.min(...starts);
    const next = new Date(now);
    next.setHours(Math.floor(nextStart / 60), nextStart % 60, 0, 0);
    if (!todayCandidates.length) next.setDate(next.getDate() + 1);
    return Math.max(0, next.getTime() - now.getTime());
  }

  async enqueueProcessWallpapers(ids: string[] | undefined, storageSelection?: StorageSelection) {
    const wallpaperIds = requiredWallpaperIds(ids);
    const queued = [];
    for (const id of wallpaperIds) {
      queued.push(await this.enqueueProcessWallpaper(id, storageSelection));
    }
    return { queued: queued.length, tasks: queued };
  }

  async processWallpaper(id: string) {
    if (deploymentDraining()) throw new BadRequestException("部署维护中，请稍后处理");
    const task = await this.tasks.create("upload_asset", { wallpaperId: id }, "开始处理壁纸");
    return this.runProcessWallpaper(id, task.id);
  }

  async runProcessWallpaper(id: string, taskId: string, storageSelection?: StorageSelection, channelAccountId?: string, options?: { skipPublish?: boolean; finalizeTask?: boolean }) {
    const skipPublish = options?.skipPublish === true;
    const finalizeTask = options?.finalizeTask !== false;
    const warnings: string[] = [];
    const taskResult: Record<string, unknown> = {};
    const task = await this.prisma.task.findUnique({ where: { id: taskId } });
    const savedPayload = (task?.payload || {}) as Record<string, any>;
    const cp: UploadCheckpoint = savedPayload.uploadCheckpoints?.[id] || { version: 1, stage: "analysis", drives: {} };
    const trace = new PostingTrace(savedPayload.plannedAccount);
    trace.record(cp.publication);
    const updateTask = this.taskReporter(taskId, trace);
    const save = async () => {
      const current = await this.prisma.task.findUnique({ where: { id: taskId }, select: { payload: true } });
      const payload = (current?.payload || {}) as Record<string, any>;
      await this.prisma.task.update({ where: { id: taskId }, data: {
        payload: { ...payload, uploadCheckpoints: { ...payload.uploadCheckpoints, [id]: cp } } as unknown as Prisma.InputJsonValue,
        ...(cp.stage === "done" && cp.publication ? { message: trace.message("腾讯频道已发布，等待完成上架"), result: {} } : {}),
      } });
    };
    try {
      if (!canResumeUpload(cp)) throw new Error(`任务停在 ${cp.stage}，外部结果不明确，需人工核对`);
      if (cp.stage === "skipped") return { skipped: true, reason: "AI 审核未通过" };
      if (cp.stage === "done") {
        if (!skipPublish) await this.finalizeUploadedWallpaper(id);
        if (finalizeTask) await updateTask({ status: "success", progress: 100, message: "已补齐处理结果，未重复发布" });
        return { ok: true, warnings: [] };
      }
      await save();
      const wallpaper = await this.prisma.wallpaper.findUnique({
        where: { id },
        include: { storageLinks: true, tags: { include: { tag: true }, orderBy: [{ sortOrder: "asc" }, { tagId: "asc" }] } },
      });
      if (!wallpaper) throw new Error("壁纸不存在");
      if (wallpaper.status === WallpaperStatus.archived || wallpaper.status === WallpaperStatus.rejected) throw new Error("壁纸已下架或被拒绝，未继续处理");
      let analysis: WallpaperAnalysis;
      if (cp.analysis) {
        analysis = cp.analysis;
      } else if (wallpaper.manualTitle) {
        // 手动填写标题：跳过 AI 调用，直接使用手动标题与标签。
        await updateTask({ status: "running", progress: 10, message: "跳过 AI，使用手动标题与标签" });
        analysis = {
          title: wallpaper.title || wallpaper.manualTitle,
          type: detectType(wallpaper.mimeType || "", wallpaper.originalName) as WallpaperAnalysis["type"],
          tags: wallpaper.tags.map(({ tag }) => tag.name),
          sensitiveFlags: [],
          safe: true,
          summary: "用户手动填写，跳过 AI 识别",
        };
      } else {
        await updateTask({ status: "running", progress: 10, message: "正在 AI 识别" });
        analysis = await this.analyzeNow(id);
      }
      taskResult.ai = { safe: analysis.safe, sensitiveFlags: analysis.sensitiveFlags, tags: analysis.tags };
      if (!analysis.safe) {
        cp.analysis = analysis; cp.stage = "skipped"; await save();
        await updateTask({ status: "skipped", progress: 100, message: "AI 审核未通过，已禁止上架", result: taskResult });
        return { skipped: true, reason: "AI 审核未通过" };
      }

      if (cp.stage === "analysis") { cp.analysis = analysis; cp.stage = "storage"; await save(); }

      if (cp.stage === "storage") {
        if (!wallpaper.assetPath || !existsSync(join(process.cwd(), "storage", "public", wallpaper.assetPath))) throw new Error("原文件不存在，无法继续网盘同步");
        await updateTask({ progress: 38, message: "正在同步夸克/百度网盘" });
        const storageResults = await this.storage.syncWallpaperResumable(id, join(process.cwd(), "storage", "public", wallpaper.assetPath), wallpaper.title, wallpaper.type, analysis.tags, storageSelection, cp.drives, save);
        taskResult.storage = storageResults;
        warnings.push(...storageResults
          .filter((item) => !item.ok)
          .map((item) => `${item.provider} 同步失败：${item.error || "未知错误"}`));
        cp.stage = "resources"; await save();
      }

      if (cp.stage === "resources") {
      await updateTask({ progress: 68, message: "正在同步 wdbzk 资源库" });
      const links = await this.prisma.storageLink.findMany({ where: { wallpaperId: id, isActive: true } });
      for (const link of links.filter((item) => !item.wdbzkResourceId)) {
        const fullLink = link.passcode && link.provider === "baidu" && !link.url.includes("pwd=")
          ? `${link.url}${link.url.includes("?") ? "&" : "?"}pwd=${link.passcode}`
          : link.url;
        cp.stage = "resource_inflight"; await save();
        const result = await this.wdbzk.createResource(wallpaper.title, fullLink, analysis.summary || "");
        if (result.id) {
          await this.prisma.storageLink.update({ where: { id: link.id }, data: { wdbzkResourceId: result.id } });
        }
        cp.stage = "resources"; await save();
      }
      taskResult.wdbzk = { synced: links.filter((item) => !item.wdbzkResourceId).length };
      cp.stage = "channel"; await save();
      }

      await this.assertWallpapersCanPublish([id]);

      if (wallpaper.autoPublish && !skipPublish) {
        await updateTask({ progress: 84, message: "正在发布到腾讯频道" });
        try {
          cp.stage = "channel_inflight"; await save();
          const receipt = await this.publishWallpaperToChannel(id, channelAccountId, false, {
            id: taskId, trace, progress: 84, action: "正在发布到腾讯频道",
          });
          trace.record(receipt);
          cp.publication = { accountId: receipt.accountId, accountLabel: receipt.accountLabel };
          taskResult.channel = receipt;
        } catch (error) {
          if (error instanceof ChannelPublishRejectedError) { cp.stage = "channel"; await save(); }
          throw error;
        }
      }

      cp.stage = "done"; await save();
      if (wallpaper.autoPublish && !skipPublish) {
        const settings = await this.getSettings();
        await sleep(randomDelayMs([settings.separatePostGapMinSeconds * 1000, settings.separatePostGapMaxSeconds * 1000]));
      }
      if (!skipPublish) await this.finalizeUploadedWallpaper(id);
      taskResult.warnings = warnings;
      if (finalizeTask) {
        await updateTask({
          status: "success",
          progress: 100,
          message: warnings.length ? `处理完成并已上架，存在 ${warnings.length} 条提醒` : "处理完成并已上架",
          result: taskResult,
        });
      }
      return { ok: true, warnings };
    } catch (error) {
      await updateTask({ status: "failed", error: (error as Error).message, message: canResumeUpload(cp) ? "上传处理失败，可从已保存阶段继续" : "外部处理结果不明确，需人工核对", result: { lastPublishAttempt: trace.attempt, resumable: canResumeUpload(cp), stage: cp.stage, needsUploadConfirmation: Object.values(cp.drives).some((drive) => drive?.phase === "uploading") } });
      throw error;
    }
  }

  private async finalizeUploadedWallpaper(id: string) {
    const wallpaper = await this.prisma.wallpaper.findUnique({ where: { id } });
    if (!wallpaper || wallpaper.status === "archived" || wallpaper.status === "rejected") throw new Error("壁纸已删除或下架，未覆盖状态");
    await this.prisma.wallpaper.update({ where: { id }, data: { status: WallpaperStatus.published } });
    if (wallpaper.assetPath && !(await this.prisma.wallMuseAsset.count({ where: { wallpaperId: id } }))) {
      await this.removeUploadedFile(join(process.cwd(), "storage", "public", wallpaper.assetPath));
      await this.prisma.wallpaper.update({ where: { id }, data: { assetPath: null } });
    }
  }

  /** 网盘备份完成后的原图即时回收；封面与文章排版保留，文件缺失时只清指针。 */
  private async discardOriginalAfterBackup(id: string) {
    const wallpaper = await this.prisma.wallpaper.findUnique({ where: { id }, select: { assetPath: true, articleAssets: { select: { id: true } }, storageLinks: { select: { isActive: true, provider: true } } } });
    // 必须已有活跃百度/夸克备份：网盘同步失败不阻断发布，没有备份就删等于销毁唯一副本。
    if (!wallpaper?.assetPath || wallpaper.articleAssets.length) return;
    if (!wallpaper.storageLinks.some((link) => link.isActive && (link.provider === "baidu" || link.provider === "quark"))) return;
    await this.removeUploadedFile(join(process.cwd(), "storage", "public", wallpaper.assetPath)).catch(() => undefined);
    await this.prisma.wallpaper.update({ where: { id }, data: { assetPath: null } }).catch(() => undefined);
  }

  async enqueueProcessWallpaperBatch(ids: string[], storageSelection?: StorageSelection, channelAccountId?: string, options?: { publish?: boolean; origin?: UploadOrigin }) {
    if (!ids.length) throw new BadRequestException("请选择要处理的壁纸");
    await this.assertStorageReady(storageSelection);
    const delay = await this.uploadProcessingDelayMs(ids);
    const publish = options?.publish !== false;
    const plannedAccount = publish ? postingAccount(await this.getChannelAccountForPublish(channelAccountId).catch(() => null)) : undefined;
    const task = await this.tasks.create(
      "upload_asset",
      { wallpaperIds: ids, batch: true, queuePayloadVersion: 1, publish, plannedAccount, origin: options?.origin, ...(storageSelection ? { storageSelection } : {}), ...(channelAccountId ? { channelAccountId } : {}) },
      new PostingTrace(plannedAccount).message(delay > 0 ? "已进入队列，等待空闲时段批量处理" : `批量处理 ${ids.length} 张壁纸`),
    );
    await this.wallpaperQueue.add(
      "process-wallpaper-batch",
      { wallpaperIds: ids, taskId: task.id, storageSelection, channelAccountId, publish },
      { jobId: task.id, attempts: 1, removeOnComplete: 200, removeOnFail: 500, ...(delay > 0 ? { delay } : {}) },
    );
    return { queued: true, taskId: task.id, count: ids.length };
  }

  /** 小程序批次处理：同一 batchKey 且尚未入队的壁纸，一次性入队批量处理；是否发帖由该批次壁纸的 autoPublish 决定。幂等。 */
  async enqueueMiniBatchPublish(batchKey: string) {
    if (!batchKey) throw new BadRequestException("缺少批次标识");
    const first = await this.prisma.wallpaper.findFirst({ where: { batchKey }, select: { autoPublish: true } });
    if (!first) return { queued: false, count: 0 };
    const publish = first.autoPublish;
    const updated = await this.prisma.wallpaper.updateMany({
      where: { batchKey, autoPublish: publish, batchPublishQueued: false },
      data: { batchPublishQueued: true },
    });
    if (updated.count === 0) return { queued: false, count: 0 };
    const batch = await this.prisma.wallpaper.findMany({ where: { batchKey, autoPublish: publish }, select: { id: true } });
    const ids = batch.map((item) => item.id);
    const queued = await this.enqueueProcessWallpaperBatch(ids, undefined, undefined, { publish, origin: "mini_upload" });
    return { queued: true, count: ids.length, taskId: queued.taskId };
  }

  /** 批量处理（AI+网盘同步，顺序执行不并发），完成后按系统配置合并发帖或逐张发帖。 */
  async runProcessWallpaperBatch(ids: string[], taskId: string, storageSelection?: StorageSelection, channelAccountId?: string, options?: { publish?: boolean }) {
    const warnings: string[] = [];
    const taskResult: Record<string, unknown> = {};
    const publish = options?.publish !== false;
    const trace = new PostingTrace();
    const updateTask = this.taskReporter(taskId, trace);
    try {
      if (publish) {
        const saved = await this.prisma.task.findUnique({ where: { id: taskId }, select: { payload: true } });
        await trace.restoreBatch(this.prisma, (saved?.payload || {}) as Record<string, unknown>);
      }
      const processedIds: string[] = [];
      for (let i = 0; i < ids.length; i++) {
        await updateTask({ status: "running", progress: Math.round((i / ids.length) * 80), message: `正在处理第 ${i + 1}/${ids.length} 张` });
        try {
          const result = await this.runProcessWallpaper(ids[i], taskId, storageSelection, channelAccountId, { skipPublish: true, finalizeTask: false });
          if (result.ok && result.skipped !== true) processedIds.push(ids[i]);
          else warnings.push(`第 ${i + 1} 张：AI 审核未通过，已跳过`);
        } catch (error) {
          throw new Error(`第 ${i + 1} 张处理失败：${shortError(error)}`);
        }
      }

      const published: unknown[] = [];
      if (publish && processedIds.length) {
        const settings = await this.getSettings();
        const separatePosts = settings.uploadMultiPostMode === "separate";
        const separatePostGapMs: [number, number] = [settings.separatePostGapMinSeconds * 1000, settings.separatePostGapMaxSeconds * 1000];
        const batchPostGapMs: [number, number] = [settings.batchPostGapMinSeconds * 1000, settings.batchPostGapMaxSeconds * 1000];
        let groups: string[][] = [];
        if (separatePosts) {
          groups = processedIds.map((id) => [id]);
        } else {
          const wallpapers = await this.prisma.wallpaper.findMany({ where: { id: { in: processedIds } }, select: { id: true, type: true } });
          const statics = wallpapers.filter((item) => item.type !== WallpaperType.live).map((item) => item.id);
          const lives = wallpapers.filter((item) => item.type === WallpaperType.live).map((item) => item.id);
          for (let i = 0; i < statics.length; i += 18) groups.push(statics.slice(i, i + 18));
          for (const liveId of lives) groups.push([liveId]);
        }
        await updateTask({ progress: 88, message: "正在核对腾讯频道发帖进度" });
        for (let groupIndex = 0; groupIndex < groups.length; groupIndex++) {
          const group = groups[groupIndex];
          const current = await this.prisma.task.findUnique({ where: { id: taskId }, select: { payload: true } });
          const payload = (current?.payload || {}) as Record<string, any>;
          const key = group.join("|");
          const previous = payload.uploadGroups?.[key];
          if (previous?.status === "done") { trace.record(previous.result); published.push(previous.result); continue; }
          if (previous?.status === "inflight") throw new Error("批次发帖结果不明确，需人工核对，未自动重发");
          const saveGroup = async (status: string, result?: unknown) => {
            payload.uploadGroups = { ...payload.uploadGroups, [key]: { status, ...(result ? { result } : {}) } };
            await this.prisma.task.update({ where: { id: taskId }, data: {
              payload: payload as Prisma.InputJsonValue,
              ...(status === "done" ? { message: trace.message(`腾讯频道已发布第 ${groupIndex + 1}/${groups.length} 帖，等待后续处理`), result: {} } : {}),
            } });
          };
          await saveGroup("inflight");
          try {
            const result = await this.publishWallpapersToChannel(group, channelAccountId, false, {
              id: taskId, trace, progress: 88, action: `正在向腾讯频道发布第 ${groupIndex + 1}/${groups.length} 帖`,
            });
            trace.record(result);
            await saveGroup("done", result);
            published.push(result);
          } catch (error) {
            if (error instanceof ChannelPublishRejectedError) await saveGroup("pending");
            throw error;
          }
          if (separatePosts && groupIndex < groups.length - 1) {
            await sleep(randomDelayMs(separatePostGapMs));
          }
        }
        await updateTask({ progress: 96, message: "腾讯频道已发布，正在完成上架" });
        for (const id of processedIds) await this.finalizeUploadedWallpaper(id);
        await sleep(randomDelayMs(batchPostGapMs));
      } else if (publish) {
        warnings.push("没有可发布的壁纸");
      } else if (processedIds.length) {
        for (const id of processedIds) await this.finalizeUploadedWallpaper(id);
      }

      taskResult.channel = published;
      taskResult.processed = processedIds;
      taskResult.warnings = warnings;
      await updateTask({
        status: "success",
        progress: 100,
        message: warnings.length
          ? `批量处理完成：处理 ${processedIds.length} 张${publish ? `，发布 ${published.length} 帖` : ""}，存在 ${warnings.length} 条提醒`
          : publish
            ? `批量处理完成：${processedIds.length} 张已发布`
            : `批量处理完成：${processedIds.length} 张已处理，未发帖`,
        result: taskResult,
      });
      return { ok: true, count: processedIds.length, posts: published.length, warnings };
    } catch (error) {
      const task = await this.prisma.task.findUnique({ where: { id: taskId }, select: { payload: true } });
      await updateTask({ status: "failed", error: (error as Error).message, message: "批量处理暂停，已保留各项处理进度", result: { ...uploadResumeState(task?.payload), lastPublishAttempt: trace.attempt } });
      throw error;
    }
  }

  private taskReporter(taskId: string, trace: PostingTrace) {
    return (data: Parameters<TasksService["update"]>[1]) => this.tasks.update(taskId, {
      ...data, message: data.message && trace.message(data.message),
    });
  }

  private channelProgress(task: PostingTask): Pick<Parameters<ChannelService["publish"]>[0], "onAccountAttempt" | "onAccountSwitch"> {
    return {
      onAccountAttempt: async (account) => {
        task.trace.attempt = account;
        await this.tasks.update(task.id, {
          status: "running", progress: task.progress, message: task.trace.message(task.action),
          result: { lastPublishAttempt: account },
        });
      },
      onAccountSwitch: async (message) => {
        await this.tasks.update(task.id, { progress: task.progress, message });
      },
    };
  }

  /** 已有上传任务时复用同一行。手动直发只记操作结果，不入 Redis 队列或自动重试。 */
  private async publishWithTask(input: Parameters<ChannelService["publish"]>[0], account: { id: string; label: string },
    wallpaperIds: string[], parent?: PostingTask) {
    if (!parent && deploymentDraining()) throw new BadRequestException("部署维护中，请稍后发帖");
    const trace = parent?.trace || new PostingTrace();
    trace.planned = postingAccount(account);
    const action = `正在手动发布 ${wallpaperIds.length} 张壁纸到腾讯频道`;
    const task = parent || {
      id: (await this.tasks.create("channel_publish", { wallpaperIds, plannedAccount: trace.planned }, trace.message(action))).id,
      trace, progress: 50, action,
    };
    // 部署脚本有可能在任务行提交之前开始排空，此时它看不到这条记录。
    if (!parent && deploymentDraining()) {
      const message = "部署维护中，本次未发出，请稍后发帖";
      await this.tasks.update(task.id, { status: "skipped", progress: 100, message: trace.message(message) });
      throw new BadRequestException(message);
    }
    try {
      const result = await this.channel.publish({ ...input, ...this.channelProgress(task) });
      if (!parent) {
        trace.record(result);
        await this.tasks.update(task.id, {
          status: "success", progress: 100, message: trace.message(result.message || "腾讯频道发布成功"),
          result: { ok: true, accountId: result.accountId, accountLabel: result.accountLabel, switchReasons: result.switchReasons },
        }).catch(() => this.logger.warn(`手动发帖已完成，任务 ${task.id} 的回执写入失败，请勿重发`));
      }
      return result;
    } catch (error) {
      if (!parent) {
        const message = error instanceof ChannelPublishRejectedError ? "频道拒绝发帖" : "发帖结果未确认，请先在频道核对";
        await this.tasks.update(task.id, {
          status: "failed", message: trace.message(message), error: shortError(error), result: { lastPublishAttempt: trace.attempt },
        }).catch(() => this.logger.warn(`未能保存手动发帖任务 ${task.id} 的失败状态`));
      }
      throw error;
    }
  }

  async publishWallpaperToChannel(id: string, accountId?: string, manualReviewConfirmed = false, parent?: PostingTask) {
    const account = await this.getChannelAccountForPublish(accountId);
    if (!account) throw new BadRequestException("未配置腾讯频道账号");
    const wallpaper = await this.prisma.wallpaper.findUnique({
      where: { id },
      include: { tags: { include: { tag: true }, orderBy: [{ sortOrder: "asc" }, { tagId: "asc" }] } },
    });
    if (!wallpaper) throw new BadRequestException("壁纸不存在");
    await this.assertWallpapersCanPublish([id], manualReviewConfirmed === true);
    const content = buildChannelContent(wallpaper.title);
    const absoluteAsset = wallpaper.assetPath ? join(process.cwd(), "storage", "public", wallpaper.assetPath) : undefined;
    const absoluteCover = wallpaper.coverPath ? join(process.cwd(), "storage", "public", wallpaper.coverPath) : undefined;
    const isVideo = wallpaper.mimeType?.startsWith("video/") || wallpaper.type === WallpaperType.live;
    assertChannelMediaReady([{
      title: wallpaper.title,
      isVideo,
      coverPath: absoluteCover,
      assetPath: absoluteAsset,
    }]);
    const result = await this.publishWithTask({
      accountId: account.id,
      content,
      imagePaths: isVideo ? [] : absoluteAsset ? [absoluteAsset] : absoluteCover ? [absoluteCover] : [],
      videoPaths: isVideo && absoluteAsset ? [absoluteAsset] : [],
      topicNames: wallpaper.tags.map(({ tag }) => tag.name).slice(0, 6),
    }, account, [id], parent);
    await this.markAccountPublishUsed(result.accountId);
    // 发帖附件已用完，网盘也有备份：原图到此完成使命，立即回收（文件缺失时静默跳过）。
    await this.discardOriginalAfterBackup(id).catch(() => undefined);
    return result;
  }

  async publishWallpapersToChannel(ids: string[] | undefined, accountId?: string, manualReviewConfirmed = false, parent?: PostingTask) {
    const uniqueIds = requiredWallpaperIds(ids);
    const account = await this.getChannelAccountForPublish(accountId);
    if (!account) throw new BadRequestException("未配置腾讯频道账号");
    const wallpapers = await this.prisma.wallpaper.findMany({
      where: { id: { in: uniqueIds } },
      include: { tags: { include: { tag: true }, orderBy: [{ sortOrder: "asc" }, { tagId: "asc" }] } },
      orderBy: [{ sortOrder: "desc" }, { createdAt: "desc" }],
    });
    if (!wallpapers.length) throw new BadRequestException("没有可发布的壁纸");
    if (wallpapers.length !== uniqueIds.length) throw new BadRequestException("存在未找到的壁纸，无法发布到频道");
    await this.assertWallpapersCanPublish(wallpapers.map((item) => item.id), manualReviewConfirmed === true);
    const liveItems = wallpapers.filter((item) => item.mimeType?.startsWith("video/") || item.type === WallpaperType.live);
    if (liveItems.length > 1 || (liveItems.length === 1 && wallpapers.length > 1)) {
      throw new BadRequestException("动态壁纸一次只能发布 1 个，不能和静态图混发");
    }
    if (!liveItems.length && wallpapers.length > 18) {
      throw new BadRequestException("静态壁纸一次最多发布 18 张图");
    }
    assertChannelMediaReady(wallpapers.map((item) => ({
      title: item.title,
      isVideo: item.mimeType?.startsWith("video/") || item.type === WallpaperType.live,
      coverPath: item.coverPath ? join(process.cwd(), "storage", "public", item.coverPath) : undefined,
      assetPath: item.assetPath ? join(process.cwd(), "storage", "public", item.assetPath) : undefined,
    })));

    const tags = unique(wallpapers.flatMap((item) => item.tags.map(({ tag }) => tag.name))).slice(0, 8);
    const content = buildChannelContent(wallpapers[0].title);
    const imagePaths = liveItems.length
      ? []
      : wallpapers
        .map((item) => item.assetPath
          ? join(process.cwd(), "storage", "public", item.assetPath)
          : item.coverPath ? join(process.cwd(), "storage", "public", item.coverPath) : undefined)
        .filter((item): item is string => Boolean(item));
    const videoPaths = liveItems.length && liveItems[0].assetPath
      ? [join(process.cwd(), "storage", "public", liveItems[0].assetPath)]
      : [];
    const result = await this.publishWithTask({
      accountId: account.id,
      content,
      imagePaths,
      videoPaths,
      topicNames: tags,
    }, account, uniqueIds, parent);
    await this.markAccountPublishUsed(result.accountId);
    // 发帖附件已用完，网盘也有备份：发布涉及的原图立即回收（WallMuse 素材与缺失文件自动跳过）。
    for (const item of wallpapers) await this.discardOriginalAfterBackup(item.id).catch(() => undefined);
    return result;
  }

  listChannels() {
    return this.channel.listAccounts();
  }

  discoverChannelGuilds(token: string) {
    return this.channel.discoverGuilds(token);
  }

  discoverChannelChannels(token: string, guildId: string) {
    return this.channel.discoverChannels(token, guildId);
  }

  saveChannelAccount(input: Parameters<ChannelService["saveAccount"]>[0]) {
    return this.channel.saveAccount(input);
  }

  updateChannelLabel(id: string, label: string) {
    return this.channel.updateLabel(id, label);
  }

  /** 重新授权：更新 Token 并清除不可用标记。 */
  updateChannelToken(id: string, token: string) {
    return this.channel.updateToken(id, token);
  }

  /** 纯文字发帖测试：验证 Token 与版块权限，不消耗素材。失败原因要能直接回显给运维。 */
  async testChannelText(id: string, content?: string) {
    try {
      return await this.channel.testTextPublish(id, content);
    } catch (error) {
      throw new BadRequestException((error as Error).message || "测试发帖失败");
    }
  }

  setDefaultChannel(id: string) {
    return this.channel.setDefaultAccount(id);
  }

  async deleteChannel(id: string) {
    const result = await this.channel.deleteAccount(id);
    const defaultAccount = await this.channel.getDefaultAccount();
    if (!defaultAccount) {
      await this.updateSettings({ defaultAutoPublish: false });
    }
    return result;
  }

  listStorageAccounts() {
    return this.storageAccounts.listAccounts();
  }

  saveStorageAccount(input: Parameters<StorageAccountService["createAccount"]>[0]) {
    return this.storageAccounts.createAccount(input);
  }

  updateStorageAccountLabel(id: string, label: string) {
    return this.storageAccounts.updateLabel(id, label);
  }

  setDefaultStorageAccount(id: string) {
    return this.storageAccounts.setDefaultAccount(id);
  }

  deleteStorageAccount(id: string) {
    return this.storageAccounts.deleteAccount(id);
  }

  startStorageAuth(id: string, confirmed = false) {
    return this.storageAccountAction(id, { action: "start-auth", confirmed });
  }

  finishStorageAuth(id: string, code: string) {
    return this.storageAccountAction(id, { action: "finish-auth", code });
  }

  probeStorageAccount(id: string) {
    return this.storageAccounts.probeAccount(id);
  }

  async backfillOrientation() {
    const wallpapers = await this.prisma.wallpaper.findMany({
      where: { coverPath: { not: null } },
      select: { id: true, coverPath: true },
    });
    let updated = 0;
    let skipped = 0;
    for (const wallpaper of wallpapers) {
      if (!wallpaper.coverPath) {
        skipped += 1;
        continue;
      }
      const absolute = join(process.cwd(), "storage", "public", wallpaper.coverPath);
      if (!existsSync(absolute)) {
        skipped += 1;
        continue;
      }
      const orientation = await detectOrientation(absolute).catch(() => "unknown" as WallpaperOrientation);
      await this.prisma.wallpaper.update({ where: { id: wallpaper.id }, data: { orientation } });
      updated += 1;
    }
    return { total: wallpapers.length, updated, skipped };
  }

  private async persistFile(file: Express.Multer.File) {
    const dir = join(process.cwd(), "storage", "public", "originals");
    await mkdir(dir, { recursive: true });
    const extension = safeExtension(file.originalname);
    const fileName = `${Date.now()}-${nanoid(10)}${extension}`;
    const path = join(dir, fileName);
    if (file.path) {
      // 磁盘流式上传：把临时文件移入 originals（同盘 rename；跨盘回退复制后删除）。
      try {
        await rename(file.path, path);
      } catch {
        await copyFile(file.path, path);
        await unlink(file.path).catch(() => undefined);
      }
    } else {
      await writeFile(path, file.buffer);
    }
    return {
      path,
      relativePath: `originals/${fileName}`,
      originalName: file.originalname,
      mimeType: file.mimetype,
    };
  }

  private assertUploadFile(file: Express.Multer.File) {
    if (!ALLOWED_UPLOAD_MIME_TYPES.has(file.mimetype)) {
      throw new BadRequestException(`不支持的文件格式：${file.originalname}`);
    }
    const maxBytes = Math.max(1, Number(this.config.get("UPLOAD_MAX_FILE_MB") || DEFAULT_UPLOAD_MAX_FILE_MB)) * 1024 * 1024;
    if (file.size > maxBytes) {
      throw new BadRequestException(`文件超过大小限制：${file.originalname}，当前限制 ${Math.round(maxBytes / 1024 / 1024)} MB`);
    }
  }

  private createCover(filePath: string, mimeType: string, stableName?: string) {
    // 手动上传与自动发帖共用一个队列。错误返回给当前调用方，后续任务仍可继续。
    const result = AdminService.coverQueue.then(() => this.renderCover(filePath, mimeType, stableName));
    AdminService.coverQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  private async renderCover(filePath: string, mimeType: string, stableName?: string) {
    const dir = join(process.cwd(), "storage", "public", "covers");
    await mkdir(dir, { recursive: true });
    const fileName = `${stableName || `${Date.now()}-${nanoid(10)}`}.jpg`;
    const output = join(dir, fileName);
    if (mimeType.startsWith("image/") && existsSync(filePath)) {
      // 超高/超宽图按像素上限等比缩小，避免封面尺寸失控（如 900x9869）。
      const meta = await sharp(filePath).metadata();
      const sourceWidth = meta.width || 900;
      const sourceHeight = meta.height || 506;
      const MAX_COVER_PIXELS = 1_600_000;
      const pixels = sourceWidth * sourceHeight;
      const scale = pixels > MAX_COVER_PIXELS ? Math.sqrt(MAX_COVER_PIXELS / pixels) : 1;
      if (scale < 1) {
        await sharp(filePath)
          .resize({ width: Math.max(1, Math.round(sourceWidth * scale)), height: Math.max(1, Math.round(sourceHeight * scale)) })
          .jpeg({ quality: 82 })
          .toFile(output);
      } else {
        await sharp(filePath).resize({ width: 900, withoutEnlargement: true }).jpeg({ quality: 82 }).toFile(output);
      }
    } else if (mimeType.startsWith("video/") && existsSync(filePath) && await this.createVideoCover(filePath, output)) {
      // 预览独立保存；失败降级为封面，不阻断上传或重新回源。
      const preview = `${output}.preview.mp4`;
      const temporary = `${output}.preview.tmp.mp4`;
      try {
        const result = await runCli(this.config.get<string>("FFMPEG_PATH")?.trim() || "ffmpeg", [
          ...FFMPEG_INPUT_ARGS, "-i", filePath, "-map", "0:v:0", "-t", "8", "-an", "-vf", "scale=w='min(640,iw)':h='min(640,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2,fps=15",
          "-c:v", "libx264", "-threads", "1", "-preset", "veryfast", "-crf", "28", "-maxrate", "800k", "-bufsize", "1600k", "-pix_fmt", "yuv420p", "-movflags", "+faststart", temporary,
        ], { timeoutMs: 30_000 });
        if (result.ok && existsSync(temporary)) await rename(temporary, preview);
        else this.logger.warn("动态预览生成失败，已保留封面继续处理");
      } catch {
        this.logger.warn("动态预览生成失败，已保留封面继续处理");
      } finally {
        await unlink(temporary).catch(() => undefined);
      }
    } else {
      await sharp({
        create: {
          width: 900,
          height: 506,
          channels: 3,
          background: "#101827",
        },
      }).jpeg({ quality: 82 }).toFile(output);
    }
    return { path: output, relativePath: `covers/${fileName}` };
  }

  private async removeUploadedFile(filePath?: string) {
    if (!filePath) return;
    await unlink(filePath).catch(() => undefined);
    if (filePath.endsWith(".jpg")) await unlink(`${filePath}.preview.mp4`).catch(() => undefined);
  }

  private async createVideoCover(filePath: string, output: string): Promise<boolean> {
    const ffmpeg = this.config.get<string>("FFMPEG_PATH")?.trim() || "ffmpeg";
    const result = await runCli(ffmpeg, [
      ...FFMPEG_INPUT_ARGS,
      "-ss",
      "00:00:01",
      "-i",
      filePath,
      "-frames:v",
      "1",
      "-vf",
      "scale='min(900,iw)':-2",
      "-threads",
      "1",
      "-q:v",
      "3",
      output,
    ], { timeoutMs: 60_000 });
    return result.ok && existsSync(output);
  }

  private async assertWallpapersCanPublish(ids: string[], manualReviewConfirmed = false) {
    const uniqueIds = unique(ids);
    if (!uniqueIds.length) throw new BadRequestException("请选择壁纸");
    const blocked = await this.prisma.wallpaper.findMany({
      where: {
        id: { in: uniqueIds },
        OR: [
          { aiAnalysis: null },
          { aiAnalysis: { safe: false } },
          { status: WallpaperStatus.rejected },
        ],
      },
      select: {
        title: true,
        aiAnalysis: { select: { safe: true, sensitiveFlags: true } },
        status: true,
      },
      take: 5,
    });
    if (blocked.length && !manualReviewConfirmed) {
      const names = blocked.map((item) => item.title).join("、");
      throw new BadRequestException(`存在未通过 AI 审核的壁纸，禁止上架或发帖：${names}`);
    }
    if (blocked.length && manualReviewConfirmed) {
      this.logger.warn(`管理员人工确认，覆盖本次 AI 审核拦截：${uniqueIds.join(",")}`);
    }
    const missingDownloads = await this.prisma.wallpaper.findMany({
      where: {
        id: { in: uniqueIds },
        OR: [
          { storageLinks: { none: { isActive: true } } },
          { shortLinks: { none: { storageLink: { isActive: true } } } },
        ],
      },
      select: { title: true },
      take: 5,
    });
    if (missingDownloads.length) {
      const names = missingDownloads.map((item) => item.title).join("、");
      throw new BadRequestException(`存在没有可用网盘短链的壁纸，禁止上架或发帖：${names}`);
    }
  }

  private async assertChannelReady(message: string, accountId?: string) {
    const account = await this.getChannelAccountForPublish(accountId);
    if (!account) throw new BadRequestException(message);
  }

  private async assertStorageReady(storageSelection?: StorageSelection) {
    const [quark, baidu] = await Promise.allSettled([
      this.storageAccounts.getAccountForProvider(StorageProvider.quark, storageSelection?.quarkAccountId),
      this.storageAccounts.getAccountForProvider(StorageProvider.baidu, storageSelection?.baiduAccountId),
    ]);
    const selectedError = [quark, baidu].find((result) => result.status === "rejected" && storageSelection);
    if (selectedError?.status === "rejected") throw selectedError.reason;
    const hasAccount = (quark.status === "fulfilled" && quark.value) || (baidu.status === "fulfilled" && baidu.value);
    if (!hasAccount) {
      throw new BadRequestException("未配置可用网盘账号，不能开启自动处理。请先在管理端“网盘账号”新增、授权并至少设置一个默认账号");
    }
  }

  private async getChannelAccountForPublish(accountId?: string) {
    const id = accountId?.trim();
    if (id) return this.prisma.channelAccount.findUnique({ where: { id }, select: { id: true, label: true } });
    const fallback = await this.channel.getDefaultAccount();
    if (!fallback) return null;
    // 未显式指定账号时（如小程序上传自动发帖），在默认频道所属板块内，于开启自动发帖的账号里轮换最近未使用者。
    const rotating = await this.prisma.channelAccount.findMany({
      where: { autoPublish: true, guildId: fallback.guildId, channelId: fallback.channelId },
      select: { id: true, label: true },
      // 与自动发帖一致：健康账号优先（unavailableAt 为 NULL 在 MySQL 升序里排最前），再轮换最久未发帖的。
      orderBy: [{ unavailableAt: "asc" }, { lastAutoPublishAt: "asc" }, { createdAt: "asc" }],
      take: 1,
    });
    return rotating[0] || fallback;
  }

  private async markAccountPublishUsed(accountId: string) {
    await this.prisma.channelAccount
      .update({ where: { id: accountId }, data: { lastAutoPublishAt: new Date() } })
      .catch(() => undefined);
  }

  private async checkDatabase(): Promise<DiagnosticItem> {
    try {
      await this.prisma.$queryRaw`SELECT 1`;
      return ok("database", "数据库", "MySQL 连接正常");
    } catch (error) {
      return fail("database", "数据库", `MySQL 连接失败：${shortError(error)}`);
    }
  }

  private async checkRedis(): Promise<DiagnosticItem> {
    const redis = new Redis({
      host: this.config.get<string>("REDIS_HOST") || "127.0.0.1",
      port: Number(this.config.get("REDIS_PORT") || 6379),
      lazyConnect: true,
      maxRetriesPerRequest: 1,
    });
    try {
      await redis.connect();
      const pong = await redis.ping();
      if (pong !== "PONG") return warn("redis", "Redis 队列", `Redis 返回异常：${pong}`);
      const queued = await this.prisma.task.count({ where: { type: "upload_asset", status: "queued" } });
      const counts = await this.wallpaperQueue.getJobCounts("waiting", "active", "delayed", "paused", "prioritized", "waiting-children");
      if (queued > 0 && Object.values(counts).every((count) => count === 0)) {
        return warn("redis", "Redis 队列", `有 ${queued} 条上传任务记录，但执行队列为空；系统每分钟检查恢复，无法安全恢复的任务会标记失败并说明原因`);
      }
      // Restricted Redis users may forbid CONFIG; lack of permission is not a connectivity failure.
      const binding = await redis.config("GET", "bind").catch(() => null) as string[] | null;
      const protection = await redis.config("GET", "protected-mode").catch(() => null) as string[] | null;
      if (binding && protection?.[1] === "no" && (!binding[1] || /(^|\s)(0\.0\.0\.0|\*|::)(\s|$)/.test(binding[1]))) {
        return warn("redis", "Redis 队列", "Redis 监听所有网卡且保护模式关闭，请限制网络访问与清库权限，避免队列被清空");
      }
      return ok("redis", "Redis 队列", "Redis 连接正常");
    } catch (error) {
      return fail("redis", "Redis 队列", `Redis 连接失败：${shortError(error)}`);
    } finally {
      redis.disconnect();
    }
  }

  private async checkWritableStorage(): Promise<DiagnosticItem> {
    try {
      const dir = resolve(process.cwd(), "storage", "public", "diagnostics");
      await mkdir(dir, { recursive: true });
      const filePath = join(dir, `.write-${Date.now()}.txt`);
      await writeFile(filePath, "ok");
      await unlink(filePath).catch(() => undefined);
      return ok("storage", "本地缩略图存储", "storage/public 可写");
    } catch (error) {
      return fail("storage", "本地缩略图存储", `storage/public 不可写：${shortError(error)}`);
    }
  }

  private checkPublicOrigins(): DiagnosticItem {
    const expected = {
      PUBLIC_API_ORIGIN: "https://wall-api.wdbzk.com",
      ADMIN_ORIGIN: "https://wall-admin.wdbzk.com",
      SHORT_LINK_ORIGIN: "https://r.wdbzk.com",
    };
    const mismatches = Object.entries(expected).flatMap(([key, expectedValue]) => {
      const value = (this.config.get<string>(key) || "").replace(/\/$/, "");
      if (!value) return [`${key} 未配置`];
      try {
        const parsed = new URL(value);
        if (parsed.protocol !== "https:") return [`${key} 必须使用 HTTPS`];
      } catch {
        return [`${key} 不是合法 URL`];
      }
      return value === expectedValue ? [] : [`${key} 当前为 ${value}`];
    });
    if (mismatches.length) {
      return fail("public_origins", "公开域名配置", mismatches.join("；"));
    }
    return ok("public_origins", "公开域名配置", "API、后台和短链域名配置正确");
  }

  private checkMiniprogramReleaseConfig(): DiagnosticItem {
    try {
      const project = readJsonFile<{ appid?: string; setting?: { urlCheck?: boolean } }>("apps/miniprogram/project.config.json");
      const domains = readJsonFile<{ request?: string[]; downloadFile?: string[]; businessDomain?: string[] }>("deploy/wechat-miniprogram-domains.json");
      const apiText = readFileSync(resolve(process.cwd(), "apps/miniprogram/utils/api.ts"), "utf8");
      const issues: string[] = [];
      const warnings: string[] = [];
      const appid = project.appid?.trim() || this.config.get<string>("MINIPROGRAM_APPID")?.trim() || this.config.get<string>("WECHAT_MINIPROGRAM_APPID")?.trim();
      if (!appid) warnings.push("AppID 未填写");
      else if (!/^wx[a-zA-Z0-9]{16,24}$/.test(appid)) issues.push("AppID 格式不正确");
      if (project.setting?.urlCheck !== true) issues.push("urlCheck 未开启");
      if (!apiText.includes('const API_BASE = "https://wall-api.wdbzk.com/api"')) issues.push("API 地址不是 https://wall-api.wdbzk.com/api");
      if (!domains.request?.includes("https://wall-api.wdbzk.com")) issues.push("request 合法域名缺少 wall-api.wdbzk.com");
      if (!domains.downloadFile?.includes("https://wall-api.wdbzk.com")) issues.push("downloadFile 合法域名缺少 wall-api.wdbzk.com");
      const shortDomainConfigured = [...(domains.request || []), ...(domains.downloadFile || []), ...(domains.businessDomain || [])].includes("https://r.wdbzk.com");
      if (shortDomainConfigured) issues.push("r.wdbzk.com 应只作为复制文本，不应配置为小程序请求域名");
      if (issues.length) return fail("miniprogram_release", "微信小程序发布", issues.join("；"));
      if (warnings.length) return warn("miniprogram_release", "微信小程序发布", `${warnings.join("；")}。其余页面、API 和合法域名策略已通过静态检查`);
      return ok("miniprogram_release", "微信小程序发布", "AppID、API 地址和合法域名策略已就绪");
    } catch (error) {
      return warn("miniprogram_release", "微信小程序发布", `小程序发布配置检查失败：${shortError(error)}`);
    }
  }

  private async checkCommand(key: string, label: string, command: string, args: string[]): Promise<DiagnosticItem> {
    const result = await runCli(command, args, { timeoutMs: 15_000 });
    if (result.ok) return ok(key, label, "命令可执行");
    return fail(key, label, `命令不可用：${shortError(result.stderr || result.stdout || `exit ${result.code}`)}`);
  }

  private async checkBaiduStorage(): Promise<DiagnosticItem> {
    try {
      const result = await this.storageAccounts.probeDefault(StorageProvider.baidu);
      const label = "account" in result ? result.account?.label || "" : "";
      return result.ok
        ? ok("bdpan", "百度网盘账号", `默认账号 ${label} 已登录且可用`)
        : fail("bdpan", "百度网盘账号", shortError(result.message));
    } catch (error) {
      const result = await this.baiduStorage.probe().catch((legacyError) => ({ ok: false, message: (legacyError as Error).message }));
      return result.ok
        ? warn("bdpan", "百度网盘账号", "服务器级 bdpan 已登录，但尚未迁移到管理端多账号配置")
        : fail("bdpan", "百度网盘账号", `百度网盘探测失败：${shortError(error)}。请在管理端“网盘账号”中配置默认百度账号`);
    }
  }

  private async checkQuarkStorage(): Promise<DiagnosticItem> {
    try {
      const result = await this.storageAccounts.probeDefault(StorageProvider.quark);
      const label = "account" in result ? result.account?.label || "" : "";
      return result.ok
        ? ok("quark_skill", "夸克网盘账号", `默认账号 ${label} 已登录且可用`)
        : fail("quark_skill", "夸克网盘账号", `夸克网盘不可用：${shortError(result.message)}。请在管理端“网盘账号”中新增或重新授权夸克账号`);
    } catch (error) {
      const result = await this.quarkStorage.probe().catch((legacyError) => ({ ok: false, message: (legacyError as Error).message }));
      return result.ok
        ? warn("quark_skill", "夸克网盘账号", "服务器级夸克 skill 已登录，但尚未迁移到管理端多账号配置")
        : fail("quark_skill", "夸克网盘账号", `夸克网盘探测失败：${shortError(error)}。请在管理端“网盘账号”中配置默认夸克账号`);
    }
  }

  private checkOldCoverSource(): DiagnosticItem {
    const explicitDir = this.config.get<string>("OLD_COVER_SOURCE_DIR")?.trim();
    const root = this.config.get<string>("OLD_WALLPAPER_ROOT")?.trim();
    const dir = explicitDir || (root ? join(root, "covers") : "");
    if (!dir) return warn("old_covers", "旧站封面目录", "未配置 OLD_WALLPAPER_ROOT/OLD_COVER_SOURCE_DIR，将从旧站公网下载封面");
    if (!existsSync(dir)) return warn("old_covers", "旧站封面目录", `未找到 ${dir}，迁移时会回退公网下载`);
    return ok("old_covers", "旧站封面目录", `本地旧封面目录可用：${dir}`);
  }

  private async checkPanapi(): Promise<DiagnosticItem> {
    if (!this.config.get<string>("PANAPI_TOKEN")?.trim()) {
      return fail("panapi", "wdbzk 资源库", "未配置 PANAPI_TOKEN");
    }
    try {
      await this.wdbzk.listResources(1, 1);
      return ok("panapi", "wdbzk 资源库", "panapi 可访问");
    } catch (error) {
      return fail("panapi", "wdbzk 资源库", `panapi 调用失败：${shortError(error)}`);
    }
  }

  private async checkWallhaven(): Promise<DiagnosticItem> {
    const base = this.config.get<string>("WALLHAVEN_API_BASE")?.trim() || "https://wallhaven.cc/api/v1";
    try {
      const response = await fetch(`${base}/search?q=cat&atleast=1920x1080&sorting=random&page=1`, {
        signal: AbortSignal.timeout(12_000),
        headers: { "User-Agent": "wallpaper-manager/1.0" },
      });
      if (!response.ok) return fail("wallhaven", "Wallhaven API", `HTTP ${response.status}，无法访问`);
      const body = (await response.json()) as { meta?: { total?: number } };
      const total = body.meta?.total ?? 0;
      return ok("wallhaven", "Wallhaven API", `可访问，检索返回 ${total} 张`);
    } catch (error) {
      return fail("wallhaven", "Wallhaven API", `连通失败：${shortError(error)}`);
    }
  }

  private checkDeepSeekConfig(): DiagnosticItem {
    if (!this.config.get<string>("DEEPSEEK_API_KEY")?.trim()) {
      return fail("deepseek", "DeepSeek 识图", "未配置 DEEPSEEK_API_KEY");
    }
    return ok("deepseek", "DeepSeek 识图", `已配置模型 ${this.config.get<string>("DEEPSEEK_MODEL") || "deepseek-v4-flash-vision-exp"}`);
  }

  private async checkTencentCli(): Promise<DiagnosticItem> {
    const configured = this.config.get<string>("TENCENT_CHANNEL_CLI")?.trim();
    if (configured) return this.checkCommand("tencent_cli", "腾讯频道 CLI", configured, ["--help"]);
    const wrapper = resolve(process.cwd(), "node_modules", "tencent-channel-cli", "bin", "tencent-channel-cli");
    if (existsSync(wrapper)) {
      return this.checkCommand("tencent_cli", "腾讯频道 CLI", process.execPath, [wrapper, "--help"]);
    }
    const runner = process.platform === "win32" ? process.env.ComSpec || "cmd.exe" : "npx";
    const args = process.platform === "win32" ? ["/d", "/s", "/c", "npx -y tencent-channel-cli --help"] : ["-y", "tencent-channel-cli", "--help"];
    const result = await runCli(runner, args, { timeoutMs: 30_000 });
    if (result.ok) return ok("tencent_cli", "腾讯频道 CLI", "tencent-channel-cli 可通过 npx 调用");
    return warn("tencent_cli", "腾讯频道 CLI", `tencent-channel-cli 不可用：${shortError(result.stderr || result.stdout)}`);
  }

  private async checkChannelAccounts(): Promise<DiagnosticItem> {
    const [count, defaultCount] = await Promise.all([
      this.prisma.channelAccount.count(),
      this.prisma.channelAccount.count({ where: { isDefault: true } }),
    ]);
    if (count > 0 && defaultCount > 0) return ok("channel_accounts", "腾讯频道账号", `已配置 ${count} 个频道账号，默认账号已设置`);
    if (count > 0) return warn("channel_accounts", "腾讯频道账号", `已配置 ${count} 个频道账号，但未设置默认账号`);
    return warn("channel_accounts", "腾讯频道账号", "尚未在后台配置频道账号");
  }

  private async checkUnpublishedActiveShortLinks(): Promise<DiagnosticItem> {
    const count = await this.prisma.wallpaper.count({
      where: {
        status: { not: WallpaperStatus.published },
        shortLinks: { some: { storageLink: { isActive: true } } },
      },
    });
    if (!count) {
      return ok("unpublished_active_short_links", "下架短链", "非上架资源没有活跃短链遗留");
    }
    return warn("unpublished_active_short_links", "下架短链", `存在 ${count} 个非上架资源仍有关联活跃短链，公开跳转已拦截，可在资源库筛选后清理链接状态`);
  }

  private async storageAccountAction(id: string, request: { action: "start-auth"; confirmed: boolean } | { action: "finish-auth"; code: string }) {
    const account = await this.prisma.storageAccount.findUnique({ where: { id } });
    if (!account) throw new BadRequestException("网盘账号不存在");
    if (account.provider === StorageProvider.baidu) {
      return request.action === "start-auth"
        ? this.storageAccounts.startBaiduAuth(id, request.confirmed)
        : this.storageAccounts.finishBaiduAuth(id);
    }
    return request.action === "start-auth"
      ? this.storageAccounts.startQuarkAuth(id)
      : this.storageAccounts.finishQuarkAuth(id, request.code);
  }

  private assertLoginAllowed(key: string) {
    const attempt = loginAttempts.get(key);
    if (!attempt) return;
    const now = Date.now();
    if (attempt.lockedUntil && attempt.lockedUntil > now) {
      const minutes = Math.ceil((attempt.lockedUntil - now) / 60_000);
      throw new UnauthorizedException(`登录失败次数过多，请 ${minutes} 分钟后再试`);
    }
    if (now - attempt.lastFailedAt > LOGIN_WINDOW_MS) {
      loginAttempts.delete(key);
    }
  }

  private recordLoginFailure(key: string) {
    const now = Date.now();
    const previous = loginAttempts.get(key);
    const count = previous && now - previous.lastFailedAt <= LOGIN_WINDOW_MS ? previous.count + 1 : 1;
    loginAttempts.set(key, {
      count,
      lastFailedAt: now,
      lockedUntil: count >= MAX_LOGIN_ATTEMPTS ? now + LOGIN_LOCK_MS : undefined,
    });
  }
}

function sanitizeDeliveryResources(resources: NonNullable<SystemSettings["permanentDeliveryResources"]>) {
  return resources.map((item, index) => {
    const name = String(item?.name || "").trim();
    const url = String(item?.url || "").trim();
    const provider: "baidu" | "quark" = item?.provider === "quark" ? "quark" : "baidu";
    const passcode = String(item?.passcode || "").trim();
    if (!name || !url) throw new BadRequestException(`第 ${index + 1} 个永久权益资源缺少名称或链接`);
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "https:") throw new Error("invalid protocol");
    } catch {
      throw new BadRequestException(`第 ${index + 1} 个永久权益资源链接必须是有效的 HTTPS 地址`);
    }
    return { name, provider, url, ...(passcode ? { passcode } : {}) };
  });
}

function sanitizeVirtualPaymentProducts(products: NonNullable<SystemSettings["virtualPaymentProducts"]>) {
  const keys = new Set<string>();
  const productIds = new Set<string>();
  return products.map((item, index) => {
    const position = index + 1;
    const key = String(item?.key || "").trim();
    const productId = String(item?.productId || "").trim();
    const name = String(item?.name || "").trim();
    const description = String(item?.description || "").trim();
    const goodsPrice = Number(item?.goodsPrice);
    const buyQuantity = Number(item?.buyQuantity || 1);
    const entitlementValue = Number(item?.entitlementValue || 0);
    const entitlementType = item?.entitlementType;
    if (!/^[a-z][a-z0-9_-]{2,63}$/.test(key)) throw new BadRequestException(`第 ${position} 个商品业务标识格式不正确`);
    if (!productId || !name || !description) throw new BadRequestException(`第 ${position} 个商品缺少道具 ID、名称或说明`);
    if (keys.has(key)) throw new BadRequestException(`商品业务标识重复：${key}`);
    if (productIds.has(productId)) throw new BadRequestException(`微信道具 ID 重复：${productId}`);
    if (!Number.isInteger(goodsPrice) || goodsPrice <= 0) throw new BadRequestException(`第 ${position} 个商品价格必须是正整数（单位：分）`);
    if (!Number.isInteger(buyQuantity) || buyQuantity <= 0) throw new BadRequestException(`第 ${position} 个商品购买数量必须是正整数`);
    if (!["single_download", "unlimited_days", "unlimited_permanent", "remove_ads_days"].includes(entitlementType)) {
      throw new BadRequestException(`第 ${position} 个商品权益类型不正确`);
    }
    if (!Number.isInteger(entitlementValue) || entitlementValue < 0) throw new BadRequestException(`第 ${position} 个商品权益数值不正确`);
    keys.add(key);
    productIds.add(productId);
    return { key, productId, name, description, goodsPrice, buyQuantity, entitlementType, entitlementValue, enabled: item.enabled !== false };
  });
}

async function detectOrientation(path: string): Promise<WallpaperOrientation> {
  const meta = await sharp(path).metadata();
  const width = meta.width || 0;
  const height = meta.height || 0;
  if (!width || !height) return "unknown";
  const ratio = width / height;
  if (ratio > 1.2) return "landscape";
  if (ratio < 0.833) return "portrait";
  return "square";
}

function safeExtension(name: string): string {
  const extension = extname(name).toLowerCase();
  return extension && extension.length <= 8 ? extension : ".bin";
}

function detectType(mimeType: string, name: string): WallpaperType {
  if (mimeType.startsWith("video/")) return WallpaperType.live;
  if (mimeType.startsWith("image/")) return WallpaperType.static;
  return /\b(mp4|mov|webm|live|动态)\b/i.test(name) ? WallpaperType.live : WallpaperType.static;
}

function orientationFromDimensions(width: number, height: number): WallpaperOrientation {
  if (!width || !height) return WallpaperOrientation.unknown;
  if (height > width) return WallpaperOrientation.portrait;
  if (width > height) return WallpaperOrientation.landscape;
  return WallpaperOrientation.square;
}

function clampAutoInterval(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 4;
  return Math.min(72, Math.max(1, Math.round(value)));
}

function normalizeRequestedAutoSources(sources: string[] | undefined, legacySource?: string): string[] {
  const requested = sources !== undefined ? sources : [legacySource || "wallpost"];
  const normalized = Array.from(new Set(requested.filter((source): source is string => typeof source === "string").map((source) => source.trim()).filter(Boolean)));
  if (!normalized.length) throw new BadRequestException("请至少选择一个数据来源");
  const unknown = normalized.filter((source) => !autoSourceIds().includes(source));
  if (unknown.length) throw new BadRequestException(`未知数据来源：${unknown.join("、")}`);
  return normalized;
}


function buildChannelContent(title: string): string {
  return title.trim().slice(0, 1000);
}

export function shouldMergeUpload(input: { autoPublish: boolean; batchPublish?: boolean; postMode?: "merge" | "separate"; count: number; allStatic: boolean }): boolean {
  return input.autoPublish && input.batchPublish === true && input.postMode !== "separate" && input.count > 1 && input.allStatic;
}

function assertChannelMediaReady(items: Array<{ title: string; isVideo: boolean; coverPath?: string; assetPath?: string }>) {
  const missing = items.flatMap((item) => {
    if (item.isVideo) {
      return item.assetPath && existsSync(item.assetPath) ? [] : [`${item.title} 缺少动态原文件`];
    }
    if (item.assetPath && existsSync(item.assetPath)) return [];
    return item.coverPath && existsSync(item.coverPath) ? [] : [`${item.title} 缺少源文件或封面图`];
  });
  if (missing.length) {
    throw new BadRequestException(`频道发帖素材不完整：${missing.slice(0, 5).join("、")}`);
  }
}

function assertHttpUrl(value: string | undefined, label: string) {
  const url = String(value || "").trim();
  if (!url) throw new BadRequestException(`${label}不能为空`);
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed.toString();
  } catch {
    // Fall through to a consistent business error.
  }
  throw new BadRequestException(`${label}必须是 http 或 https 地址`);
}

function unique(values: string[]): string[] {
  return Array.from(new Set(values.filter(Boolean)));
}

type IdleWindow = { startMin: number; endMin: number };

function toMinutes(value: string): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec((value || "").trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return hour * 60 + minute;
}

/** 校验并保留合法的 "HH:mm" 字符串窗口（存进设置里的是原始字符串）。 */
function sanitizeIdleWindows(values: Array<{ start: string; end: string }>): Array<{ start: string; end: string }> {
  const result: Array<{ start: string; end: string }> = [];
  for (const item of values || []) {
    const start = (item?.start || "").trim();
    const end = (item?.end || "").trim();
    if (toMinutes(start) === null || toMinutes(end) === null) continue;
    result.push({ start, end });
  }
  return result;
}

/** 把 "HH:mm" 的窗口归一化为分钟；结束时间 "00:00" 视为次日零点（1440）。 */
function normalizeIdleWindows(values: Array<{ start: string; end: string }>): IdleWindow[] {
  const result: IdleWindow[] = [];
  for (const item of values || []) {
    const startMin = toMinutes(item.start);
    let endMin = toMinutes(item.end);
    if (startMin === null || endMin === null) continue;
    if (endMin === 0 && startMin > 0) endMin = 1440;
    if (startMin === endMin) continue;
    result.push({ startMin, endMin });
  }
  return result;
}

function isWithinWindow(window: IdleWindow, minuteOfDay: number): boolean {
  if (window.startMin <= window.endMin) return minuteOfDay >= window.startMin && minuteOfDay < window.endMin;
  return minuteOfDay >= window.startMin || minuteOfDay < window.endMin;
}

function requiredWallpaperIds(ids: string[] | undefined): string[] {
  if (!Array.isArray(ids)) throw new BadRequestException("请先选择资源");
  const wallpaperIds = unique(ids.map((id) => String(id).trim()));
  if (!wallpaperIds.length) throw new BadRequestException("请先选择资源");
  return wallpaperIds;
}

function aiReviewWhere(value?: AiReviewFilter): Prisma.WallpaperWhereInput {
  if (value === "unreviewed") return { aiAnalysis: null };
  if (value === "safe") return { aiAnalysis: { safe: true } };
  if (value === "blocked") return { aiAnalysis: { safe: false } };
  return {};
}

function storageWhere(value?: StorageFilter): Prisma.WallpaperWhereInput {
  if (value === "has_quark") return { storageLinks: { some: { provider: StorageProvider.quark, isActive: true } } };
  if (value === "has_baidu") return { storageLinks: { some: { provider: StorageProvider.baidu, isActive: true } } };
  if (value === "missing_quark") return { storageLinks: { none: { provider: StorageProvider.quark, isActive: true } } };
  if (value === "missing_baidu") return { storageLinks: { none: { provider: StorageProvider.baidu, isActive: true } } };
  if (value === "missing_active") return { storageLinks: { none: { isActive: true } } };
  if (value === "missing_short") return { shortLinks: { none: {} } };
  if (value === "unpublished_active_short") {
    return {
      status: { not: WallpaperStatus.published },
      shortLinks: { some: { storageLink: { isActive: true } } },
    };
  }
  return {};
}

function readJsonFile<T>(path: string): T {
  return JSON.parse(readFileSync(resolve(process.cwd(), path), "utf8")) as T;
}

function ok(key: string, label: string, message: string): DiagnosticItem {
  return { key, label, status: "ok", message };
}

function warn(key: string, label: string, message: string): DiagnosticItem {
  return { key, label, status: "warn", message };
}

function fail(key: string, label: string, message: string, command?: string): DiagnosticItem {
  return { key, label, status: "fail", message, command };
}

function readinessAction(item: DiagnosticItem): ReadinessAction {
  const base: ReadinessAction = {
    ...item,
    nextStep: item.command ? "复制命令到宝塔终端执行，完成后重新运行本检查。" : "按诊断信息处理后重新运行本检查。",
  };
  if (item.key === "bdpan") {
    return {
      ...base,
      nextStep: item.message.includes("暂时无法检查") ? "请稍后重新探活百度网盘账号。" : "打开管理端“网盘账号”，选择百度账号并点击“授权”。确认安全须知，在网页完成授权，回到后台点击“我已授权，检查登录”，再检查默认账号。",
    };
  }
  if (item.key === "quark_skill") {
    return {
      ...base,
      nextStep: "打开管理端“网盘账号”，新增或选择夸克账号，点击授权，打开链接后把 code 授权码粘贴回后台并设为默认账号。",
    };
  }
  if (item.key === "channel_accounts") {
    return {
      ...base,
      nextStep: "打开管理端的腾讯频道账号配置，新增账号 token，选择频道/版块，并设置一个默认账号。",
    };
  }
  if (item.key === "miniprogram_release") {
    return {
      ...base,
      nextStep: "按 docs/deployment.md 的“微信小程序发布”章节处理：填写 AppID，确认 wall-api.wdbzk.com 合法域名，保持 r.wdbzk.com 只作为复制短链文本。",
    };
  }
  if (item.key === "unpublished_active_short_links") {
    return {
      ...base,
      nextStep: "在管理端资源库筛选“下架活跃短链”，确认后点击批量清理。公开跳转当前已经被后端拦截。",
    };
  }
  return base;
}

function formatReadinessReport(data: {
  diagnostics: Record<DiagnosticItem["status"], number>;
  wallpapers: { total: number; published: number; pendingReview: number };
  storage: { activeQuark: number; activeBaidu: number; missingActiveLinks: number; unpublishedActiveShortLinks: number };
  settings: SystemSettings;
  actions: ReadinessAction[];
}): string {
  const lines = [
    "Wallpaper Manager readiness",
    `Diagnostics: ok ${data.diagnostics.ok}, warn ${data.diagnostics.warn}, fail ${data.diagnostics.fail}`,
    `Wallpapers: total ${data.wallpapers.total}, published ${data.wallpapers.published}, pendingReview ${data.wallpapers.pendingReview}`,
    `Storage: quark ${data.storage.activeQuark}, baidu ${data.storage.activeBaidu}, missingActive ${data.storage.missingActiveLinks}, unpublishedActiveShort ${data.storage.unpublishedActiveShortLinks}`,
    `Defaults: autoProcess ${data.settings.defaultAutoProcess}, autoPublish ${data.settings.defaultAutoPublish}`,
    "",
  ];
  if (!data.actions.length) {
    lines.push("Ready: no failed or warning diagnostics.");
    return lines.join("\n");
  }
  lines.push("Action required:");
  for (const action of data.actions) {
    lines.push(`- [${action.status}] ${action.label} (${action.key})`);
    lines.push(`  ${action.message}`);
    if (action.command) lines.push(`  Command: ${action.command}`);
    lines.push(`  Next: ${action.nextStep}`);
  }
  return lines.join("\n");
}

function shortError(error: unknown): string {
  return String(error instanceof Error ? error.message : error).replace(/\s+/g, " ").slice(0, 240);
}

function randomDelayMs([min, max]: [number, number]): number {
  return min + Math.floor(Math.random() * (max - min + 1));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizePostGapSeconds(min: unknown, max: unknown): [number, number] | null {
  if (!Number.isInteger(min) || !Number.isInteger(max)) return null;
  const lo = Math.max(0, Number(min));
  const hi = Math.max(0, Number(max));
  if (lo > hi) return null;
  return [Math.min(300, lo), Math.min(300, hi)];
}
