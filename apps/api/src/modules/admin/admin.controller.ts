import { WallpaperDeleteService } from "./wallpaper-delete.service";
import { BadRequestException, Body, Controller, Delete, Get, Header, Ip, Param, Patch, Post, Query, UploadedFiles, UseGuards, UseInterceptors } from "@nestjs/common";
import { FilesInterceptor } from "@nestjs/platform-express";
import { RewardDownloadType, StorageProvider, WallpaperOrientation, WallpaperStatus, WallpaperType } from "@prisma/client";
import { removeUploadedTempFiles, uploadDiskStorage, uploadFileFilter, uploadMaxBytes } from "../../common/upload";
import { AdminService } from "./admin.service";
import { ChannelPublishRejectedError } from "../channel/channel.service";
import { AdminAuthGuard } from "./auth.guard";
const STORAGE_FILTERS = new Set(["has_quark", "has_baidu", "missing_quark", "missing_baidu", "missing_active", "missing_short", "unpublished_active_short"]);
const AI_REVIEW_FILTERS = new Set(["unreviewed", "safe", "blocked"]);
type StorageFilterQuery = "has_quark" | "has_baidu" | "missing_quark" | "missing_baidu" | "missing_active" | "missing_short" | "unpublished_active_short";
type AiReviewQuery = "unreviewed" | "safe" | "blocked";

@Controller("admin")
export class AdminController {
  constructor(private readonly admin: AdminService, private readonly deletion: WallpaperDeleteService) {}

  @UseGuards(AdminAuthGuard)
  @Post("tasks/:id/resume")
  async resumeTask(@Param("id") id: string, @Body() body: { confirmMissingUploads?: boolean }) {
    return { code: 200, data: await this.admin.resumeTask(id, body?.confirmMissingUploads === true) };
  }

  @Post("auth/login")
  login(@Body() body: { username: string; password: string }, @Ip() ip: string) {
    return { code: 200, data: this.admin.login(body.username, body.password, ip) };
  }

  @UseGuards(AdminAuthGuard)
  @Get("me")
  me() {
    return { code: 200, data: { ok: true } };
  }

  @UseGuards(AdminAuthGuard)
  @Get("payment-orders")
  async paymentOrders(@Query() query: { page?: number; keyword?: string; status?: string }) {
    return { code: 200, data: await this.admin.listPaymentOrders(query) };
  }

  @UseGuards(AdminAuthGuard)
  @Post("uploads")
  @UseInterceptors(FilesInterceptor("files", 50, {
    storage: uploadDiskStorage(),
    limits: { fileSize: uploadMaxBytes() },
    fileFilter: uploadFileFilter(),
  }))
  async upload(@UploadedFiles() files: Express.Multer.File[], @Body() body: { autoProcess?: string; autoPublish?: string; quarkAccountId?: string; baiduAccountId?: string; channelAccountId?: string; tags?: string; title?: string }) {
    const autoProcess = body.autoProcess === undefined ? undefined : body.autoProcess === "true";
    const autoPublish = body.autoPublish === undefined ? undefined : body.autoPublish === "true";
    try {
      const data = await this.admin.createUpload(files || [], {
        autoProcess,
        autoPublish,
        storageSelection: cleanStorageSelection(body),
        channelAccountId: body.channelAccountId?.trim() || undefined,
        tags: parseManualTags(body.tags),
        title: body.title?.trim() || undefined,
        batchPublish: true,
      });
      return { code: 200, data };
    } catch (error) {
      removeUploadedTempFiles(files);
      throw error;
    }
  }

  @UseGuards(AdminAuthGuard)
  @Get("settings")
  async settings() {
    return { code: 200, data: await this.admin.getSettings() };
  }

  @UseGuards(AdminAuthGuard)
  @Get("wallpaper-requests")
  async wallpaperRequests(@Query("status") status?: string) {
    return { code: 200, data: await this.admin.listWallpaperRequests(status) };
  }

  @UseGuards(AdminAuthGuard)
  @Patch("wallpaper-requests/:id")
  async updateWallpaperRequest(@Param("id") id: string, @Body() body: { status?: string; adminNote?: string; wallpaperId?: string | null }) {
    return { code: 200, data: await this.admin.updateWallpaperRequest(id, body) };
  }

  @UseGuards(AdminAuthGuard)
  @Get("diagnostics")
  async diagnostics() {
    return { code: 200, data: await this.admin.diagnostics() };
  }

  @UseGuards(AdminAuthGuard)
  @Get("readiness")
  async readiness() {
    return { code: 200, data: await this.admin.readiness() };
  }

  @UseGuards(AdminAuthGuard)
  @Get("overview")
  async overview() {
    return { code: 200, data: await this.admin.overview() };
  }

  @UseGuards(AdminAuthGuard)
  @Patch("settings")
  async updateSettings(@Body() body: {
    defaultAutoProcess?: boolean;
    defaultAutoPublish?: boolean;
    uploadMultiPostMode?: "merge" | "separate";
    separatePostGapMinSeconds?: number;
    separatePostGapMaxSeconds?: number;
    batchPostGapMinSeconds?: number;
    batchPostGapMaxSeconds?: number;
    rewardDownloadType?: RewardDownloadType;
    permanentDeliveryResources?: Array<{ name: string; provider: "baidu" | "quark"; url: string; passcode?: string }>;
    virtualPaymentProducts?: Array<{
      key: string; productId: string; name: string; description: string; goodsPrice: number; buyQuantity: number;
      entitlementType: "single_download" | "unlimited_days" | "unlimited_permanent" | "remove_ads_days";
      entitlementValue: number; enabled: boolean;
    }>;
    memberRequestMonthlyLimit?: number;
  }) {
    return { code: 200, data: await this.admin.updateSettings(body) };
  }

  @UseGuards(AdminAuthGuard)
  @Get("auto-publish-boards")
  async autoPublishBoards() {
    return { code: 200, data: await this.admin.listAutoPublishBoards() };
  }

  @UseGuards(AdminAuthGuard)
  @Get("auto-publish-sources")
  async autoPublishSources() {
    return { code: 200, data: await this.admin.listAutoPublishSources() };
  }

  @UseGuards(AdminAuthGuard)
  @Patch("auto-publish-sources/:source")
  async setAutoPublishSourceEnabled(@Param("source") source: string, @Body() body: { enabled: boolean }) {
    return { code: 200, data: await this.admin.setAutoPublishSourceEnabled(source, Boolean(body.enabled)) };
  }

  @UseGuards(AdminAuthGuard)
  @Post("auto-publish-boards")
  async createAutoPublishBoard(@Body() body: {
    guildId: string; guildName?: string; channelId: string; channelName?: string;
    source?: string; sources?: string[]; sourceConfig?: Record<string, unknown>; enabled?: boolean; intervalHours?: number;
  }) {
    return { code: 200, data: await this.admin.saveAutoPublishBoard(body) };
  }

  @UseGuards(AdminAuthGuard)
  @Patch("auto-publish-boards/:id")
  async updateAutoPublishBoard(@Param("id") id: string, @Body() body: {
    guildName?: string; channelName?: string; source?: string; sources?: string[]; sourceConfig?: Record<string, unknown>; enabled?: boolean; intervalHours?: number;
  }) {
    return { code: 200, data: await this.admin.updateAutoPublishBoard(id, body) };
  }

  @UseGuards(AdminAuthGuard)
  @Delete("auto-publish-boards/:id")
  async deleteAutoPublishBoard(@Param("id") id: string) {
    return { code: 200, data: await this.admin.deleteAutoPublishBoard(id) };
  }

  @UseGuards(AdminAuthGuard)
  @Post("auto-publish-boards/:id/run")
  async runAutoPublishBoard(@Param("id") id: string) {
    return { code: 200, data: await this.admin.runAutoPublishBoardById(id) };
  }

  @UseGuards(AdminAuthGuard)
  @Post("wallpapers/:id/analyze")
  async analyze(@Param("id") id: string) {
    return { code: 200, data: await this.admin.analyzeNow(id) };
  }

  @UseGuards(AdminAuthGuard)
  @Post("wallpapers/bulk/process")
  async bulkProcess(@Body() body?: { ids?: string[]; quarkAccountId?: string; baiduAccountId?: string }) {
    return { code: 200, data: await this.admin.enqueueProcessWallpapers(body?.ids, cleanStorageSelection(body || {})) };
  }

  @UseGuards(AdminAuthGuard)
  @Post("wallpapers/:id/publish-channel")
  async publishChannel(@Param("id") id: string, @Body() body?: { manualReviewConfirmed?: boolean }) {
    return { code: 200, data: await this.withChannelRejection(() => this.admin.publishWallpaperToChannel(id, undefined, body?.manualReviewConfirmed === true)) };
  }

  @UseGuards(AdminAuthGuard)
  @Post("wallpapers/:id/process")
  async process(@Param("id") id: string, @Body() body?: { quarkAccountId?: string; baiduAccountId?: string }) {
    return { code: 200, data: await this.admin.enqueueProcessWallpaper(id, cleanStorageSelection(body || {})) };
  }

  @UseGuards(AdminAuthGuard)
  @Post("channels/publish")
  async publishChannelBatch(@Body() body: { ids: string[]; accountId?: string; manualReviewConfirmed?: boolean }) {
    return { code: 200, data: await this.withChannelRejection(() => this.admin.publishWallpapersToChannel(body.ids || [], body.accountId, body.manualReviewConfirmed === true)) };
  }

  /** 平台明确拒绝（无权限 / Token 失效 / 全账号不可用）需要原样回显，否则前端只能看到 500 的 Internal server error。 */
  private async withChannelRejection<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (error instanceof ChannelPublishRejectedError) throw new BadRequestException(error.message);
      throw error;
    }
  }

  @UseGuards(AdminAuthGuard)
  @Get("wallpapers")
  async list(@Query() query: { page?: number; pageSize?: number; keyword?: string; status?: WallpaperStatus; type?: WallpaperType; orientation?: WallpaperOrientation; aiReview?: "unreviewed" | "safe" | "blocked"; storage?: string }) {
    const status = optionalEnum(query.status, WallpaperStatus, "壁纸状态");
    const type = optionalEnum(query.type, WallpaperType, "壁纸类型");
    const orientation = optionalEnum(query.orientation, WallpaperOrientation, "壁纸方向");
    const aiReview = optionalSet(query.aiReview, AI_REVIEW_FILTERS, "AI 审核筛选") as AiReviewQuery | undefined;
    const storage = optionalSet(query.storage, STORAGE_FILTERS, "网盘筛选") as StorageFilterQuery | undefined;
    return { code: 200, data: await this.admin.listWallpapers({ ...query, status, type, orientation, aiReview, storage }) };
  }

  @UseGuards(AdminAuthGuard)
  @Get("search-logs")
  async searchLogs(@Query() query: { page?: number; pageSize?: number; keyword?: string }) {
    return { code: 200, data: await this.admin.listSearchLogs(query) };
  }

  @UseGuards(AdminAuthGuard)
  @Get("analytics")
  async analytics(@Query() query: { days?: number }) {
    return { code: 200, data: await this.admin.getAnalytics(query) };
  }

  @UseGuards(AdminAuthGuard)
  @Post("wallpapers/bulk/delete")
  async deleteWallpapers(@Body() body: { ids?: unknown }) {
    return { code: 200, data: await this.deletion.removeMany(body?.ids) };
  }

  @UseGuards(AdminAuthGuard)
  @Delete("wallpapers/:id")
  async deleteWallpaper(@Param("id") id: string) {
    return { code: 200, data: await this.deletion.remove(id) };
  }

  @UseGuards(AdminAuthGuard)
  @Patch("wallpapers/:id")
  async update(@Param("id") id: string, @Body() body: {
    manualReviewConfirmed?: boolean;
    title?: string;
    type?: WallpaperType;
    status?: WallpaperStatus;
    sortOrder?: number;
    tags?: string[];
  }) {
    const type = optionalEnum(body.type, WallpaperType, "壁纸类型");
    const status = optionalEnum(body.status, WallpaperStatus, "壁纸状态");
    const sortOrder = body.sortOrder === undefined ? undefined : Number(body.sortOrder);
    if (sortOrder !== undefined && !Number.isFinite(sortOrder)) {
      throw new BadRequestException("排序值不正确");
    }
    return { code: 200, data: await this.admin.updateWallpaper(id, { ...body, type, status, sortOrder }) };
  }

  // Register the literal bulk path before :id so "bulk" is never a wallpaper ID.
  @UseGuards(AdminAuthGuard)
  @Post("wallpapers/bulk/storage-links")
  async bulkStorageLinks(@Body() body?: { ids?: string[]; isActive?: boolean }) {
    return { code: 200, data: await this.admin.bulkUpdateStorageLinks(body?.ids, body?.isActive) };
  }

  @UseGuards(AdminAuthGuard)
  @Post("wallpapers/:id/storage-links")
  async addStorageLink(@Param("id") id: string, @Body() body: {
    provider: StorageProvider;
    url: string;
    passcode?: string;
    isPrimary?: boolean;
  }) {
    const provider = requiredEnum(body.provider, StorageProvider, "网盘类型");
    return { code: 200, data: await this.admin.addStorageLink(id, { ...body, provider }) };
  }

  @UseGuards(AdminAuthGuard)
  @Patch("storage-links/:id")
  async updateStorageLink(@Param("id") id: string, @Body() body: { isActive?: boolean; isPrimary?: boolean }) {
    return { code: 200, data: await this.admin.updateStorageLink(id, body) };
  }

  @UseGuards(AdminAuthGuard)
  @Post("wallpapers/bulk/deactivate-unpublished-links")
  async deactivateUnpublishedLinks(@Body() body: { ids: string[] }) {
    return { code: 200, data: await this.admin.deactivateUnpublishedStorageLinks(body.ids || []) };
  }

  @UseGuards(AdminAuthGuard)
  @Post("wallpapers/bulk")
  async bulk(@Body() body?: { ids?: string[]; status?: WallpaperStatus; tags?: string[]; manualReviewConfirmed?: boolean }) {
    const status = optionalEnum(body?.status, WallpaperStatus, "壁纸状态");
    return { code: 200, data: await this.admin.bulkUpdate(body?.ids, { ...(body || {}), status }) };
  }

  @UseGuards(AdminAuthGuard)
  @Post("wallpapers/backfill-orientation")
  async backfillOrientation() {
    return { code: 200, data: await this.admin.backfillOrientation() };
  }

  @UseGuards(AdminAuthGuard)
  @Post("wallpapers/cleanup-originals")
  async cleanupOriginals() {
    return { code: 200, data: await this.admin.cleanupOriginals() };
  }

  @UseGuards(AdminAuthGuard)
  @Get("channels")
  async channels() {
    return { code: 200, data: await this.admin.listChannels() };
  }

  @UseGuards(AdminAuthGuard)
  @Post("channels/discover-guilds")
  async discoverGuilds(@Body() body: { token: string }) {
    return { code: 200, data: await this.admin.discoverChannelGuilds(body.token) };
  }

  @UseGuards(AdminAuthGuard)
  @Post("channels/discover-channels")
  async discoverChannels(@Body() body: { token: string; guildId: string }) {
    return { code: 200, data: await this.admin.discoverChannelChannels(body.token, body.guildId) };
  }

  @UseGuards(AdminAuthGuard)
  @Post("channels")
  async saveChannel(@Body() body: {
    label: string;
    token: string;
    guildId: string;
    guildName?: string;
    channelId: string;
    channelName?: string;
    isDefault?: boolean;
    autoPublish?: boolean;
  }) {
    return { code: 200, data: await this.admin.saveChannelAccount(body) };
  }

  @UseGuards(AdminAuthGuard)
  @Post("channels/:id/default")
  async defaultChannel(@Param("id") id: string) {
    return { code: 200, data: await this.admin.setDefaultChannel(id) };
  }

  @UseGuards(AdminAuthGuard)
  @Patch("channels/:id/auto-publish")
  async autoPublishChannel(@Param("id") id: string, @Body() body: { autoPublish: boolean }) {
    return { code: 200, data: await this.admin.setChannelAccountAutoPublish(id, Boolean(body.autoPublish)) };
  }

  @UseGuards(AdminAuthGuard)
  @Patch("channels/:id/token")
  async updateChannelToken(@Param("id") id: string, @Body() body: { token: string }) {
    return { code: 200, data: await this.admin.updateChannelToken(id, body?.token || "") };
  }

  @UseGuards(AdminAuthGuard)
  @Post("channels/:id/test-text")
  async testChannelText(@Param("id") id: string, @Body() body?: { content?: string }) {
    return { code: 200, data: await this.admin.testChannelText(id, body?.content) };
  }

  @UseGuards(AdminAuthGuard)
  @Patch("channels/:id")
  async updateChannel(@Param("id") id: string, @Body() body: { label: string }) {
    return { code: 200, data: await this.admin.updateChannelLabel(id, body.label || "") };
  }

  @UseGuards(AdminAuthGuard)
  @Delete("channels/:id")
  async deleteChannel(@Param("id") id: string) {
    return { code: 200, data: await this.admin.deleteChannel(id) };
  }

  @UseGuards(AdminAuthGuard)
  @Get("storage-accounts")
  async storageAccounts() {
    return { code: 200, data: await this.admin.listStorageAccounts() };
  }

  @UseGuards(AdminAuthGuard)
  @Post("storage-accounts")
  async saveStorageAccount(@Body() body: { provider: StorageProvider; label: string; isDefault?: boolean }) {
    const provider = requiredEnum(body.provider, StorageProvider, "网盘类型");
    return { code: 200, data: await this.admin.saveStorageAccount({ ...body, provider }) };
  }

  @UseGuards(AdminAuthGuard)
  @Post("storage-accounts/:id/default")
  async defaultStorageAccount(@Param("id") id: string) {
    return { code: 200, data: await this.admin.setDefaultStorageAccount(id) };
  }

  @UseGuards(AdminAuthGuard)
  @Patch("storage-accounts/:id")
  async updateStorageAccount(@Param("id") id: string, @Body() body: { label: string }) {
    return { code: 200, data: await this.admin.updateStorageAccountLabel(id, body.label || "") };
  }

  @UseGuards(AdminAuthGuard)
  @Post("storage-accounts/:id/auth/start")
  @Header("Cache-Control", "no-store")
  async startStorageAuth(@Param("id") id: string, @Body() body?: { confirmed?: boolean }) {
    return { code: 200, data: await this.admin.startStorageAuth(id, body?.confirmed === true) };
  }

  @UseGuards(AdminAuthGuard)
  @Post("storage-accounts/:id/auth/finish")
  @Header("Cache-Control", "no-store")
  async finishStorageAuth(@Param("id") id: string, @Body() body?: { code?: string }) {
    return { code: 200, data: await this.admin.finishStorageAuth(id, typeof body?.code === "string" ? body.code : "") };
  }

  @UseGuards(AdminAuthGuard)
  @Post("storage-accounts/:id/probe")
  async probeStorageAccount(@Param("id") id: string) {
    return { code: 200, data: await this.admin.probeStorageAccount(id) };
  }

  @UseGuards(AdminAuthGuard)
  @Delete("storage-accounts/:id")
  async deleteStorageAccount(@Param("id") id: string) {
    return { code: 200, data: await this.admin.deleteStorageAccount(id) };
  }
}

function optionalEnum<T extends Record<string, string>>(value: string | undefined, values: T, label: string): T[keyof T] | undefined {
  if (!value) return undefined;
  if (Object.values(values).includes(value)) return value as T[keyof T];
  throw new BadRequestException(`${label}不正确`);
}

function requiredEnum<T extends Record<string, string>>(value: string | undefined, values: T, label: string): T[keyof T] {
  const result = optionalEnum(value, values, label);
  if (result) return result;
  throw new BadRequestException(`${label}不能为空`);
}

function optionalSet(value: string | undefined, values: Set<string>, label: string) {
  if (!value) return undefined;
  if (values.has(value)) return value;
  throw new BadRequestException(`${label}不正确`);
}

function cleanStorageSelection(body: { quarkAccountId?: string; baiduAccountId?: string }) {
  const quarkAccountId = body.quarkAccountId?.trim() || undefined;
  const baiduAccountId = body.baiduAccountId?.trim() || undefined;
  return quarkAccountId || baiduAccountId ? { quarkAccountId, baiduAccountId } : undefined;
}

/** 手动标签支持逗号分隔字符串（"二次元,动漫"）或 JSON 数组字符串（["二次元","动漫"]）。 */
function parseManualTags(value?: string): string[] {
  if (!value) return [];
  let names: string[] = [];
  const trimmed = value.trim();
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) names = parsed.map((item) => String(item));
  } catch {
    names = trimmed.split(",");
  }
  return names.map((name) => name.trim()).filter(Boolean);
}
