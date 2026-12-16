import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();
const failures = [];

function fail(message) {
  failures.push(message);
}

function readText(path) {
  return readFileSync(join(root, path), "utf8");
}

function readJson(path) {
  try {
    return JSON.parse(readText(path));
  } catch (error) {
    fail(`${path} is not valid JSON: ${error.message}`);
    return {};
  }
}

function requireFile(path) {
  if (!existsSync(join(root, path))) fail(`${path} is missing`);
}

function requireContains(path, expected) {
  if (!existsSync(join(root, path))) {
    fail(`${path} is missing`);
    return;
  }
  const text = readText(path);
  if (!text.includes(expected)) fail(`${path} must contain ${expected}`);
}

// 管理端已从单文件 main.tsx 拆分为 src/ 下的多个模块；
// 针对页面能力的断言改为在整个 admin 源码范围内检查，避免随文件结构调整失效。
let adminSourceCache = null;
function adminSourceText() {
  if (adminSourceCache === null) {
    const dir = join(root, "apps/admin/src");
    const files = readdirSync(dir, { recursive: true })
      .filter((file) => /\.tsx?$/.test(String(file)))
      .map((file) => join(dir, String(file)));
    adminSourceCache = files.map((file) => readFileSync(file, "utf8")).join("\n");
  }
  return adminSourceCache;
}

function requireSrcContains(expected) {
  if (!adminSourceText().includes(expected)) fail(`apps/admin/src must contain ${expected}`);
}

function requireSrcNotContains(forbidden) {
  if (adminSourceText().includes(forbidden)) fail(`apps/admin/src must not contain ${forbidden}`);
}

function requireNotContains(path, forbidden) {
  if (!existsSync(join(root, path))) {
    fail(`${path} is missing`);
    return;
  }
  const text = readText(path);
  if (text.includes(forbidden)) fail(`${path} must not contain ${forbidden}`);
}

function requireNoBluePurplePalette(paths) {
  const hits = [];
  for (const path of paths) {
    const text = readText(path);
    for (const match of text.matchAll(/#([0-9a-fA-F]{6})\b/g)) {
      const value = Number.parseInt(match[1], 16);
      collectBluePurpleHit(hits, path, match[0], (value >> 16) & 255, (value >> 8) & 255, value & 255);
    }
    for (const match of text.matchAll(/rgba?\((\d+)\s*,\s*(\d+)\s*,\s*(\d+)/g)) {
      collectBluePurpleHit(hits, path, match[0], Number(match[1]), Number(match[2]), Number(match[3]));
    }
  }
  if (hits.length) fail(`miniprogram palette must not use blue/purple colors: ${hits.join(", ")}`);
}

function collectBluePurpleHit(hits, path, raw, r, g, b) {
  const { hue, saturation } = rgbToHsl(r, g, b);
  if (saturation >= 0.06 && hue >= 190 && hue <= 290) hits.push(`${path}:${raw}`);
}

function rgbToHsl(r, g, b) {
  r /= 255;
  g /= 255;
  b /= 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  let hue = 0;
  let saturation = 0;
  const lightness = (max + min) / 2;
  if (max !== min) {
    const delta = max - min;
    saturation = lightness > 0.5 ? delta / (2 - max - min) : delta / (max + min);
    if (max === r) hue = (g - b) / delta + (g < b ? 6 : 0);
    if (max === g) hue = (b - r) / delta + 2;
    if (max === b) hue = (r - g) / delta + 4;
    hue *= 60;
  }
  return { hue, saturation };
}

function requireBefore(path, earlier, later) {
  if (!existsSync(join(root, path))) {
    fail(`${path} is missing`);
    return;
  }
  const text = readText(path);
  const earlierIndex = text.indexOf(earlier);
  const laterIndex = text.indexOf(later);
  if (earlierIndex === -1 || laterIndex === -1 || earlierIndex > laterIndex) {
    fail(`${path} must place ${earlier} before ${later}`);
  }
}

function requireContainsIfPresent(path, expected) {
  if (!existsSync(join(root, path))) return;
  requireContains(path, expected);
}

function parseEnvExample(path) {
  return Object.fromEntries(
    readText(path)
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#"))
      .map((line) => {
        const index = line.indexOf("=");
        return index === -1 ? [line, ""] : [line.slice(0, index), line.slice(index + 1)];
      }),
  );
}

const app = readJson("apps/miniprogram/app.json");
const project = readJson("apps/miniprogram/project.config.json");
const wechatDomains = readJson("deploy/wechat-miniprogram-domains.json");
const rootPackage = readJson("package.json");
const env = parseEnvExample("deploy/production.env.example");

for (const page of app.pages || []) {
  for (const extension of ["json", "ts", "js", "wxml", "wxss"]) {
    requireFile(`apps/miniprogram/${page}.${extension}`);
  }
}

const tabPages = new Set((app.tabBar?.list || []).map((item) => item.pagePath));
for (const page of ["pages/index/index", "pages/category/category", "pages/mine/mine"]) {
  if (!tabPages.has(page)) fail(`app.json tabBar must include ${page}`);
}

if (project.appid && !/^wx[a-zA-Z0-9]{16,24}$/.test(project.appid)) {
  fail("project.config.json appid must be blank or a valid WeChat Mini Program AppID");
}
if (project.setting?.urlCheck !== true) fail("project.config.json setting.urlCheck must stay true for production parity");
if (!wechatDomains.request?.includes("https://wall-api.wdbzk.com")) fail("wechat request domain must include wall-api.wdbzk.com");
if (!wechatDomains.downloadFile?.includes("https://wall-api.wdbzk.com")) fail("wechat downloadFile domain must include wall-api.wdbzk.com");
if (wechatDomains.request?.includes("https://r.wdbzk.com")) fail("r.wdbzk.com should not be configured as a mini program request domain while it is copied as text only");
if (!rootPackage.workspaces?.includes("apps/miniprogram")) fail("root package workspaces must include apps/miniprogram");
if (rootPackage.scripts?.["smoke:admin"] !== "node scripts/smoke-admin.mjs") fail("root package must expose smoke:admin");
if (rootPackage.scripts?.["smoke:public"] !== "node scripts/smoke-public.mjs") fail("root package must expose smoke:public");
if (rootPackage.scripts?.["smoke:production"] !== "npm run smoke:public && npm run smoke:admin") fail("root package must expose smoke:production");
if (rootPackage.scripts?.["smoke:production:strict"] !== "node scripts/smoke-public.mjs && node scripts/smoke-admin.mjs --strict") fail("root package must expose smoke:production:strict");
if (rootPackage.scripts?.["smoke:channel-accounts"] !== "node scripts/smoke-channel-accounts.mjs") fail("root package must expose smoke:channel-accounts");
if (rootPackage.scripts?.["smoke:storage-accounts"] !== "node scripts/smoke-storage-accounts.mjs") fail("root package must expose smoke:storage-accounts");
if (rootPackage.scripts?.["smoke:upload-routing"] !== "node scripts/smoke-upload-routing.mjs") fail("root package must expose smoke:upload-routing");
if (rootPackage.scripts?.["smoke:auth-code"] !== "npm run smoke:auth-code -w apps/api") fail("root package must expose smoke:auth-code");
if (rootPackage.scripts?.["smoke:short-code"] !== "npm run smoke:short-code -w apps/api") fail("root package must expose smoke:short-code");
if (rootPackage.scripts?.["smoke:query-values"] !== "npm run smoke:query-values -w apps/api") fail("root package must expose smoke:query-values");
if (rootPackage.scripts?.["readiness:production"] !== "node scripts/production-readiness.mjs") fail("root package must expose readiness:production");
if (rootPackage.scripts?.["readiness:production:strict"] !== "node scripts/production-readiness.mjs --strict") fail("root package must expose readiness:production:strict");
if (rootPackage.scripts?.["readiness:miniprogram"] !== "node scripts/miniprogram-readiness.mjs") fail("root package must expose readiness:miniprogram");
if (rootPackage.scripts?.["preflight:env"] !== "node scripts/preflight-env.mjs") fail("root package must expose preflight:env");
if (rootPackage.scripts?.["miniprogram:appid"] !== "node scripts/set-miniprogram-appid.mjs") fail("root package must expose miniprogram:appid");
if (rootPackage.scripts?.["readiness:launch"] !== "node scripts/launch-readiness.mjs") fail("root package must expose readiness:launch");
if (rootPackage.scripts?.["auth:storage"] !== "node scripts/storage-auth.mjs") fail("root package must expose auth:storage diagnostic helper");
if (rootPackage.scripts?.["cleanup:unpublished-links"] !== "node scripts/cleanup-unpublished-links.mjs") fail("root package must expose cleanup:unpublished-links");

requireFile("apps/miniprogram/package.json");
requireFile("apps/miniprogram/tsconfig.json");
requireFile("scripts/smoke-admin.mjs");
requireFile("scripts/smoke-public.mjs");
requireFile("scripts/smoke-channel-accounts.mjs");
requireFile("scripts/smoke-storage-accounts.mjs");
requireFile("scripts/smoke-upload-routing.mjs");
requireFile("apps/api/src/scripts/smoke-auth-code.ts");
requireFile("apps/api/src/scripts/smoke-short-code.ts");
requireFile("apps/api/src/common/short-code.ts");
requireFile("apps/api/src/scripts/smoke-query-values.ts");
requireFile("apps/api/src/common/query-values.ts");
requireFile("scripts/miniprogram-readiness.mjs");
requireFile("scripts/set-miniprogram-appid.mjs");
requireFile("scripts/launch-readiness.mjs");
requireFile("scripts/production-readiness.mjs");
requireFile("scripts/storage-auth.mjs");
requireFile("scripts/cleanup-unpublished-links.mjs");
requireContains("apps/miniprogram/package.json", "typecheck");
requireContains("apps/miniprogram/package.json", "tsc -p tsconfig.build.json");
requireFile("apps/miniprogram/tsconfig.build.json");
requireContains("apps/miniprogram/tsconfig.json", "miniprogram-api-typings");
requireContains("apps/miniprogram/app.ts", "showShareMenu");
requireContains("apps/miniprogram/app.ts", "shareTimeline");
requireContains("apps/miniprogram/app.js", "showShareMenu");
requireContains("apps/miniprogram/utils/api.js", "wall-api.wdbzk.com/api");
requireContains("apps/miniprogram/pages/index/index.js", "/wallpapers");
requireContains("apps/miniprogram/pages/index/index.js", "this.load");
requireContains("apps/miniprogram/sitemap.json", "pages/detail/detail");
requireContains("apps/miniprogram/sitemap.json", "disallow");
requireContains("apps/miniprogram/pages/category/category.json", "enablePullDownRefresh");
requireContains("apps/miniprogram/pages/category/category.ts", "onPullDownRefresh");
requireContains("apps/miniprogram/app.wxss", "state-card");
requireContains("apps/miniprogram/pages/index/index.wxml", "skeleton-grid");
requireContains("apps/miniprogram/pages/index/index.wxss", "skeletonSweep");
requireContains("apps/miniprogram/pages/category/category.wxml", "category-skeleton-grid");
requireContains("apps/miniprogram/pages/category/category.wxss", "tagSkeletonSweep");
requireContains("apps/miniprogram/pages/detail/detail.wxml", "detail-panel-skeleton");
requireContains("apps/miniprogram/pages/detail/detail.wxss", "detailSkeletonSweep");
requireContains("apps/miniprogram/utils/api.ts", 'const API_BASE = "https://wall-api.wdbzk.com/api"');
requireContains("apps/miniprogram/utils/api.ts", "export function post");
requireContains("apps/miniprogram/pages/detail/detail.wxml", "primary-download");
requireContains("apps/miniprogram/pages/detail/detail.wxml", "primaryPasscode");
requireNotContains("apps/miniprogram/pages/detail/detail.wxml", "download-list");
requireNotContains("apps/miniprogram/pages/detail/detail.wxml", "短链清单");
// 详情短链和购买资源均只复制完整 URL，不再拼接提取码文案。
requireContains("apps/miniprogram/pages/detail/detail.ts", "data: url,");
requireContains("apps/miniprogram/pages/buy/buy.ts", "data: resource.url,");
requireContains("apps/miniprogram/pages/detail/detail.ts", "recordDownloadClick");
requireContains("apps/miniprogram/pages/detail/detail.ts", "/click");
requireContains("apps/miniprogram/pages/detail/detail.wxss", "primary-passcode");
requireContains("apps/miniprogram/pages/mine/mine.ts", "openDetail");
requireContains("apps/miniprogram/pages/mine/mine.ts", "showModal");
requireContains("apps/miniprogram/pages/mine/mine.ts", "goExplore");
requireContains("apps/miniprogram/pages/mine/mine.ts", "formatClipboardText");
requireContains("apps/miniprogram/pages/mine/mine.wxml", "mine-meter");
requireContains("apps/miniprogram/pages/mine/mine.wxml", "history-passcode");
requireContains("apps/miniprogram/pages/index/index.wxml", "hero-swiper");
requireContains("apps/miniprogram/pages/index/index.wxml", "<swiper");
requireContains("apps/miniprogram/pages/index/index.ts", "loadHero");
requireContains("apps/miniprogram/pages/index/index.ts", "/wallpapers/hero");
requireContains("apps/miniprogram/app.wxss", "box-sizing: border-box");
requireContains("apps/miniprogram/app.wxss", "overflow-x: hidden");
requireContains("apps/miniprogram/app.wxss", "button");
requireContains("apps/miniprogram/app.wxss", "min-width: 0");
requireContains("apps/miniprogram/pages/index/index.wxml", '<view class="search-button" bindtap="reload">');
requireNotContains("apps/miniprogram/pages/index/index.wxml", '<button class="search-button"');
requireContains("apps/miniprogram/pages/index/index.wxss", ".search-row");
requireContains("apps/miniprogram/pages/index/index.wxss", "display: flex");
requireContains("apps/miniprogram/pages/index/index.wxss", "overflow: hidden");
requireContains("apps/miniprogram/pages/index/index.wxss", "flex: 0 0 76rpx");
requireContains("apps/miniprogram/pages/index/index.wxss", "max-width: 76rpx");
requireContains("apps/miniprogram/app.json", "pages/list/list");
requireContains("apps/miniprogram/pages/list/list.ts", "/wallpapers");
requireContains("apps/miniprogram/pages/list/list.ts", "openDetail");
requireContains("apps/miniprogram/pages/list/list.wxml", "poster-grid");
requireContains("apps/miniprogram/pages/category/category.wxml", "标签");
requireNotContains("apps/miniprogram/pages/category/category.wxml", "AI 标签");
requireContains("apps/miniprogram/pages/category/category.wxml", "coverUrl");
requireContains("apps/miniprogram/pages/category/category.ts", "openList");
requireContains("apps/miniprogram/pages/category/category.ts", "wx.navigateTo");
requireContains("apps/miniprogram/pages/category/category.ts", "/pages/list/list");
requireNotContains("apps/miniprogram/pages/category/category.ts", "wx.reLaunch");
requireContains("deploy/package-release.ps1", "npm run build");
requireContains("deploy/package-release.ps1", "--exclude='./.git'");
requireContains("deploy/package-release.ps1", "--exclude='./.github'");
requireNotContains("deploy/package-release.ps1", "--exclude='./apps/*/dist'");
requireNotContains("deploy/package-release.ps1", "--exclude='./packages/*/dist'");
requireContains("deploy/package-release.ps1", "--exclude='./packages/*/node_modules'");
requireContains("deploy/bootstrap-server.sh", "npm run preflight:env");
for (const path of [
  "apps/miniprogram/app.json",
  "apps/miniprogram/app.wxss",
  "apps/miniprogram/pages/index/index.wxss",
  "apps/miniprogram/pages/category/category.wxss",
  "apps/miniprogram/pages/list/list.wxss",
  "apps/miniprogram/pages/detail/detail.wxss",
  "apps/miniprogram/pages/mine/mine.wxss",
]) {
  for (const color of ["#25465a", "#245167", "#176b5d", "#111820", "#d85a3a", "#dd6b45", "#ffd166", "#ffd679", "#f7f4ec", "#dce4e8", "#263840", "#17201e", "#d66d4b"]) {
    requireNotContains(path, color);
  }
}
requireNoBluePurplePalette([
  "apps/miniprogram/app.json",
  "apps/miniprogram/app.wxss",
  "apps/miniprogram/pages/index/index.wxss",
  "apps/miniprogram/pages/category/category.wxss",
  "apps/miniprogram/pages/list/list.wxss",
  "apps/miniprogram/pages/detail/detail.wxss",
  "apps/miniprogram/pages/mine/mine.wxss",
]);
requireContains("apps/api/src/modules/admin/admin.service.ts", "checkPublicOrigins");
requireContains("apps/api/src/main.ts", "assertProductionConfig");
requireContains("apps/api/src/main.ts", 'process.env.NODE_ENV === "production"');
requireContains("apps/api/src/main.ts", "JWT_SECRET 必须配置为至少 32 位的非默认随机字符串");
requireContains("apps/api/src/main.ts", "DATABASE_URL 必须使用真实数据库地址和非默认密码");
requireContains("apps/api/src/main.ts", "PUBLIC_API_ORIGIN");
requireContains("apps/api/src/main.ts", "ADMIN_ORIGIN");
requireContains("apps/api/src/main.ts", "SHORT_LINK_ORIGIN");
requireContains("apps/api/src/main.ts", '"trust proxy", 1');
requireContains("apps/api/src/modules/admin/admin.service.ts", "公开域名配置");
requireContains("apps/api/src/modules/admin/admin.service.ts", "checkMiniprogramReleaseConfig");
requireContains("apps/api/src/modules/admin/admin.service.ts", "微信小程序发布");
requireContains("apps/api/src/modules/admin/admin.service.ts", "formatReadinessReport");
requireContains("apps/api/src/modules/admin/admin.service.ts", "readinessAction");
requireContains("apps/api/src/modules/admin/admin.controller.ts", "readiness");
requireContains("apps/api/src/modules/admin/admin.service.ts", "checkQuarkStorage");
requireContains("apps/api/src/modules/admin/admin.service.ts", "checkBaiduStorage");
requireContains("apps/api/src/modules/admin/admin.controller.ts", "storage-accounts");
requireContains("apps/api/src/modules/storage/storage-account.service.ts", "startBaiduAuth");
requireContains("apps/api/src/modules/storage/storage-account.service.ts", "finishQuarkAuth");
requireContains("apps/api/src/modules/storage/storage-account.service.ts", "normalizeAuthCode");
requireContains("apps/api/src/modules/storage/storage-account.service.ts", "完整回调 URL");
requireContains("apps/api/src/scripts/smoke-auth-code.ts", "hash-query-code");
requireContains("apps/api/package.json", "smoke:auth-code");
requireContains("apps/api/package.json", "smoke:short-code");
requireContains("apps/api/src/scripts/smoke-short-code.ts", "Short code smoke passed");
requireContains("apps/api/package.json", "smoke:query-values");
requireContains("apps/api/src/scripts/smoke-query-values.ts", "Query value smoke passed");
requireContains("apps/api/src/modules/storage/storage-account.service.ts", "const defaultAccount = await");
requireContains("apps/api/src/modules/storage/storage-account.service.ts", "if (defaultAccount) return defaultAccount");
requireContains("apps/api/src/modules/storage/storage-account.service.ts", "storageLink.count");
requireContains("apps/api/src/modules/storage/storage-account.service.ts", "storageAccount.delete");
requireContains("apps/api/src/modules/storage/storage-account.service.ts", "removeProfile");
requireContains("apps/api/src/modules/admin/admin.service.ts", "positiveInt(query.page");
requireContains("apps/api/src/modules/tasks/tasks.service.ts", "positiveInt(page");
requireContains("apps/api/src/modules/import/old-cover-import.service.ts", "positiveInt(query.page");
requireContains("apps/api/src/modules/import/import.controller.ts", "nonNegativeInt(query.limit");
requireContains("apps/api/src/modules/admin/admin.service.ts", "requiredWallpaperIds");
requireContains("apps/api/src/modules/admin/admin.service.ts", "请先选择资源");
requireContains("apps/api/src/modules/storage/storage-account.service.ts", "isActive: false, isDefault: false");
requireContains("apps/api/src/modules/storage/storage-account.service.ts", "where: { isActive: true }");
requireContains("apps/api/src/modules/storage/baidu-cli.ts", "--config-path");
requireContains("apps/api/src/modules/storage/baidu-cli.ts", "--auth-flow");
requireContains("apps/api/src/modules/storage/baidu-cli.ts", "--auth-confirmed");
requireContains("apps/api/src/modules/storage/baidu-cli.ts", "has_valid_token");
requireContains("apps/api/src/modules/storage/baidu-cli.ts", "authorization_required");
requireContains("apps/api/src/modules/storage/storage-account.service.ts", "confirmed !== true");
requireSrcContains("我已授权，检查登录");
requireContains("apps/api/src/modules/storage/storage-account.service.ts", "XDG_CONFIG_HOME");
requireContains("apps/api/prisma/schema.prisma", "model StorageAccount");
requireContains("apps/api/prisma/schema.prisma", "storageAccountId");
requireSrcContains("function StorageAccounts");
requireSrcContains("网盘账号");
requireSrcContains("/api/admin/readiness");
requireSrcContains("微信小程序 AppID 与域名");
requireSrcContains("复制报告");
requireSrcContains("夸克主源");
requireSrcContains("百度备用源");
requireSrcContains("第一个账号会自动设为默认");
requireSrcContains("管理端页面完成授权");
requireSrcContains("每个账号使用独立授权态");
requireSrcContains("本次夸克同步账号");
requireSrcContains("本次百度同步账号");
requireSrcContains("title=\"批量处理\"");
requireSrcContains("processTargetIds");
requireSrcContains("openProcess([row.id])");
requireSrcContains("processBatch(processTargetIds, values, load)");
requireContains("apps/api/src/modules/admin/admin.controller.ts", "bulkProcess(@Body() body?: { ids?: string[]; quarkAccountId?: string; baiduAccountId?: string })");
requireBefore("apps/api/src/modules/admin/admin.controller.ts", '@Post("wallpapers/bulk/process")', '@Post("wallpapers/:id/process")');
requireContains("apps/api/src/modules/admin/admin.service.ts", "async enqueueProcessWallpapers(ids: string[] | undefined, storageSelection?: StorageSelection)");
requireSrcContains("auth/start");
requireSrcContains("auth/finish");
requireSrcContains("授权码 / 回调 URL");
requireSrcContains("未使用账号会直接移除");
requireSrcContains("清理授权文件");
requireContains("apps/api/src/modules/admin/admin.service.ts", "storageSelection");
requireContains("apps/api/src/modules/storage/storage-coordinator.service.ts", "getAccountForProvider");
requireContains("apps/api/src/modules/storage/storage-coordinator.service.ts", "missingManagedAccountError");
requireContains("apps/api/src/modules/storage/storage-coordinator.service.ts", "请先在管理端“网盘账号”新增、授权并设为默认账号");
requireContains("apps/api/src/modules/admin/admin.service.ts", "command?: string");
requireContains("apps/api/src/modules/storage/storage-account.service.ts", 'CODEX_ENV: "1"');
requireContains("apps/api/src/modules/storage/storage-account.service.ts", 'AI_AGENT: "codex"');
requireContains("apps/api/src/modules/storage/storage-account.service.ts", "QUARK_AUTH_START_TIMEOUT_MS");
requireContains("deploy/production.env.example", "QUARK_AUTH_START_TIMEOUT_MS=12000");
requireContains("apps/api/src/modules/storage/storage-coordinator.service.ts", "primaryProvider");
requireContains("apps/api/src/modules/storage/quark-storage.service.ts", "quarkAccountEnv");
requireContains("apps/api/src/modules/storage/storage-account.service.ts", 'CODEX_ENV: "1"');
requireContains("apps/api/src/modules/channel/channel.service.ts", "PUBLIC_CHANNEL_ACCOUNT_SELECT");
requireContains("apps/api/src/modules/channel/channel.service.ts", "select: PUBLIC_CHANNEL_ACCOUNT_SELECT");
requireContains("apps/api/src/modules/channel/channel.service.ts", "accountCount === 0");
requireContains("apps/api/src/modules/admin/admin.service.ts", "默认账号已设置");
requireContains("apps/api/src/modules/admin/admin.service.ts", "assertChannelMediaReady");
requireContains("apps/api/src/modules/admin/admin.service.ts", "频道发帖素材不完整");
requireContains("apps/api/src/modules/admin/admin.service.ts", 'BadRequestException("未配置腾讯频道账号")');
requireSrcContains("uploadErrorMessage");
requireContains("apps/api/src/modules/admin/admin.service.ts", "无法生成封面");
requireContains("apps/api/src/modules/admin/admin.service.ts", "removeUploadedFile");
requireContains("apps/api/src/modules/import/old-cover-import.service.ts", "nextLegacyShortCode");
requireContains("apps/api/src/modules/import/old-cover-import.service.ts", "legacyShortCodeCandidates");
requireContains("apps/api/src/modules/import/old-cover-import.service.ts", "nanoid(6)");
requireContains("apps/api/src/modules/admin/admin.service.ts", "存在没有可用网盘短链");
requireContains("apps/api/src/modules/admin/admin.service.ts", "storageLink: { isActive: true }");
requireContains("apps/api/src/modules/admin/admin.service.ts", "assertHttpUrl");
requireSrcContains("defaultChannelReady");
requireSrcContains("本次发帖频道账号");
requireSrcContains("未设置默认频道账号");
requireSrcContains("上传批次和资源库手动发帖都可以选择频道账号");
requireSrcContains("默认频道账号");
requireSrcContains("静态最多 18 张 · 动态 1 个");
requireSrcContains("发帖内容不带网盘链接");
requireContains("apps/api/src/modules/admin/admin.service.ts", "未配置默认腾讯频道账号，不能开启默认自动发帖");
requireContains("apps/api/src/modules/admin/admin.service.ts", "未配置可用腾讯频道账号，不能开启上传后自动发帖");
requireContains("apps/api/src/modules/admin/admin.service.ts", "assertChannelReady");
requireContains("apps/api/src/modules/admin/admin.service.ts", "getChannelAccountForPublish");
requireContains("apps/api/src/modules/admin/wallpaper.processor.ts", "channelAccountId");
requireContains("apps/admin/src/styles.css", ".upload-options .ant-select");
requireContains("apps/api/src/modules/admin/admin.service.ts", "updateSettings({ defaultAutoPublish: false })");
requireContains("apps/api/src/modules/admin/admin.service.ts", 'uploadMultiPostMode: "merge"');
requireContains("apps/api/src/modules/admin/admin.service.ts", 'input.postMode !== "separate"');
requireSrcContains('name="uploadMultiPostMode"');
requireContains("apps/api/src/modules/admin/admin.service.ts", "where: { wallpaperId: link.wallpaperId }");
requireSrcContains("先配置默认腾讯频道账号，再开启默认自动发帖");
requireSrcContains("row.command");
requireSrcContains("命令已复制");
requireSrcContains("复制上线报告");
requireSrcContains("微信小程序发布参数");
requireSrcContains("request 合法域名");
requireSrcContains("r.wdbzk.com 只复制文本");
requireSrcContains("function LaunchFinalSteps");
requireSrcContains("上线收尾");
requireSrcContains("function DiagnosticActions");
requireSrcContains("去网盘账号");
requireSrcContains("去腾讯频道");
requireSrcContains("处理短链");
requireSrcContains("miniprogram_release");
requireSrcContains("warnCount");
requireSrcContains("提醒 {warnCount}");
requireContains("apps/admin/src/styles.css", "diagnostic-message");
requireContains("apps/admin/src/styles.css", "storage-readiness");
requireContains("apps/admin/src/styles.css", "channel-readiness");
requireContains("apps/admin/src/styles.css", "final-steps");
requireContains("apps/admin/src/styles.css", "release-guide");
requireContains("apps/admin/vite.config.ts", "chunkSizeWarningLimit");
requireContains("apps/api/src/modules/public/public.service.ts", "optionalWallpaperType");
requireContains("apps/api/src/modules/public/public.service.ts", "positiveInt");
requireContains("apps/api/src/modules/public/public.service.ts", "publicCoverUrl");
requireContains("apps/api/src/modules/public/public.service.ts", "FALLBACK_COVER_URL");
requireContains("apps/api/src/modules/public/public.service.ts", "compareShortLinks");
requireContains("apps/api/src/modules/public/public.service.ts", "storageLink.isPrimary");
requireContains("apps/api/src/modules/public/public.service.ts", "assertRedirectUrl");
requireContains("apps/api/src/modules/public/public.service.ts", "link.wallpaper.status !== WallpaperStatus.published");
requireContains("apps/api/src/modules/public/public.service.ts", "async click(id: string)");
requireContains("apps/api/src/modules/public/public.service.ts", "downloadCount: { increment: 1 }");
requireContains("apps/api/src/modules/public/public.controller.ts", "this.service.click(id)");
requireContains("apps/api/src/common/wallpaper-path.ts", "buildWallpaperRemoteDir");
requireContains("apps/api/src/modules/storage/quark-storage.service.ts", "create-folder");
requireContains("apps/api/src/modules/storage/quark-storage.service.ts", "remoteDirSegments");
requireContains("apps/api/src/modules/storage/baidu-storage.service.ts", "ensureRemoteDir");
requireContains("scripts/smoke-admin.mjs", "STRICT_ADMIN_SMOKE");
requireContains("scripts/smoke-admin.mjs", "--strict");
requireContains("scripts/smoke-admin.mjs", "blockingDiagnostics");
requireContains("scripts/smoke-admin.mjs", "item.command");
requireContains("scripts/smoke-admin.mjs", "assertInvalidQueryGuards");
requireContains("scripts/smoke-admin.mjs", "invalidQueryGuards");
requireContains("scripts/smoke-admin.mjs", "assertInvalidBulkGuards");
requireContains("scripts/smoke-admin.mjs", "invalidBulkGuards");
requireContains("scripts/smoke-admin.mjs", "/api/admin/overview");
requireContains("scripts/smoke-admin.mjs", "/api/admin/storage-accounts");
requireContains("scripts/smoke-admin.mjs", "/api/admin/readiness");
requireContains("scripts/smoke-admin.mjs", "Wallpaper Manager readiness");
requireContains("scripts/smoke-admin.mjs", "overview.storageAccounts.defaultBaidu");
requireContains("scripts/smoke-admin.mjs", "overview.storageAccounts.defaultQuark");
requireContains("scripts/smoke-admin.mjs", "diagnostics");
requireContains("scripts/smoke-channel-accounts.mjs", "codex-smoke-channel-");
requireContains("scripts/smoke-channel-accounts.mjs", "/api/admin/channels");
requireContains("scripts/smoke-channel-accounts.mjs", "tokenTail");
requireContains("scripts/smoke-channel-accounts.mjs", "automatically become default");
requireContains("scripts/smoke-channel-accounts.mjs", "promote another account");
requireContains("scripts/smoke-channel-accounts.mjs", "finally");
requireContains("scripts/smoke-storage-accounts.mjs", "--auth-start");
requireContains("scripts/smoke-storage-accounts.mjs", "codex-smoke-");
requireContains("scripts/smoke-storage-accounts.mjs", "/api/admin/storage-accounts");
requireContains("scripts/smoke-storage-accounts.mjs", "automatically become default");
requireContains("scripts/smoke-storage-accounts.mjs", "promote another account");
requireContains("scripts/smoke-storage-accounts.mjs", "finally");
requireContains("scripts/smoke-storage-accounts.mjs", "countHiddenSmokeStorageAccounts");
requireContains("scripts/smoke-storage-accounts.mjs", "hard deleted after smoke");
requireContains("scripts/smoke-upload-routing.mjs", "codex-smoke-upload-routing-");
requireContains("scripts/smoke-upload-routing.mjs", "channelAccountId");
requireContains("scripts/smoke-upload-routing.mjs", "autoProcess\", \"false");
requireContains("scripts/smoke-upload-routing.mjs", "autoPublish\", \"true");
requireContains("scripts/smoke-upload-routing.mjs", "autoProcess=false upload must not enqueue processing tasks");
requireContains("scripts/smoke-upload-routing.mjs", "assertCorruptUploadIsClean");
requireContains("scripts/smoke-upload-routing.mjs", "corrupt upload must not leave original or cover files");
requireContains("scripts/smoke-upload-routing.mjs", "无法生成封面");
requireContains("scripts/smoke-upload-routing.mjs", "assertInvalidChannelAccountIsClean");
requireContains("scripts/smoke-upload-routing.mjs", "invalid channel upload must reject before writing original or cover files");
requireContains("scripts/smoke-upload-routing.mjs", "未配置可用腾讯频道账号");
requireContains("scripts/smoke-upload-routing.mjs", "assertInvalidStorageAccountIsClean");
requireContains("scripts/smoke-upload-routing.mjs", "invalid storage upload must reject before writing original or cover files");
requireContains("apps/api/src/modules/admin/admin.service.ts", "assertStorageReady");
requireContains("apps/api/src/modules/admin/admin.service.ts", "未配置可用网盘账号，不能开启自动处理");
requireContains("scripts/smoke-public.mjs", "checkedListItems");
requireContains("scripts/smoke-public.mjs", "passcodedShortLinks");
requireContains("scripts/smoke-public.mjs", "baidu short link must expose passcode");
requireContains("scripts/smoke-public.mjs", "health endpoint must return ok");
requireContains("scripts/smoke-public.mjs", "short link must be served from");
requireContains("scripts/smoke-public.mjs", "SMOKE_REQUEST_RETRIES");
requireContains("scripts/smoke-public.mjs", "SMOKE_RETRY_DELAY_MS");
requireContains("scripts/production-readiness.mjs", "Action required");
requireContains("scripts/production-readiness.mjs", "bdpan");
requireContains("scripts/production-readiness.mjs", "quark_skill");
requireContains("scripts/production-readiness.mjs", "channel_accounts");
requireContains("scripts/production-readiness.mjs", "unpublished_active_short_links");
requireContains("scripts/production-readiness.mjs", "miniprogram_release");
requireContains("scripts/production-readiness.mjs", "微信小程序发布");
requireContains("scripts/production-readiness.mjs", "网盘账号");
requireContains("scripts/production-readiness.mjs", "--json");
requireContains("scripts/production-readiness.mjs", "--strict");
requireContains("scripts/production-readiness.mjs", "production_readiness");
requireContains("scripts/production-readiness.mjs", "ADMIN_PASSWORD");
requireContains("scripts/miniprogram-readiness.mjs", "--allow-empty-appid");
requireContains("scripts/preflight-env.mjs", "apps/api/.env");
requireContains("scripts/preflight-env.mjs", "Hard failures");
requireContains("scripts/preflight-env.mjs", "MINIPROGRAM_APPID");
requireContains("scripts/miniprogram-readiness.mjs", "MINIPROGRAM_APPID");
requireContains("scripts/miniprogram-readiness.mjs", "category_tab_jump");
requireContains("scripts/miniprogram-readiness.mjs", "wx.navigateTo");
requireContains("scripts/miniprogram-readiness.mjs", "/pages/list/list");
requireContains("scripts/set-miniprogram-appid.mjs", "--clear");
requireContains("scripts/set-miniprogram-appid.mjs", "Invalid WeChat Mini Program AppID");
requireContains("scripts/miniprogram-readiness.mjs", "https://wall-api.wdbzk.com");
requireContains("scripts/miniprogram-readiness.mjs", "https://r.wdbzk.com");
requireContains("scripts/launch-readiness.mjs", "scripts/production-readiness.mjs");
requireContains("scripts/launch-readiness.mjs", "scripts/miniprogram-readiness.mjs");
requireContains("scripts/launch-readiness.mjs", "--skip-production");
requireContains("scripts/launch-readiness.mjs", "normalizeActions");
requireContains("scripts/launch-readiness.mjs", "ADMIN_PASSWORD");
requireContains("apps/miniprogram/pages/category/category.ts", "openList");
requireContains("apps/miniprogram/pages/category/category.ts", "wx.navigateTo");
requireContains("scripts/storage-auth.mjs", "baidu-whoami");
for (const path of ["scripts/storage-auth.mjs", "apps/api/src/modules/storage/baidu-cli.ts", "apps/api/src/modules/storage/storage-account.service.ts"]) {
  if (/--(?:get-auth-url|set-code|accept-disclaimer)/.test(readText(path))) fail(`${path} still uses retired Baidu authorization flags`);
}
requireContains("scripts/storage-auth.mjs", "quark-login");
requireContains("scripts/storage-auth.mjs", "CLI diagnostic helper");
requireContains("scripts/storage-auth.mjs", "do not create managed storage accounts");
requireContains("scripts/storage-auth.mjs", "CODEX_ENV");
requireContains("scripts/storage-auth.mjs", "AI_AGENT");
requireContains("scripts/cleanup-unpublished-links.mjs", "unpublished_active_short");
requireContains("scripts/cleanup-unpublished-links.mjs", "deactivate-unpublished-links");
requireContains("scripts/cleanup-unpublished-links.mjs", "--apply");
requireContains("scripts/cleanup-unpublished-links.mjs", "dry-run");
requireContains("apps/api/src/modules/admin/admin.service.ts", "checkUnpublishedActiveShortLinks");
requireContains("apps/api/src/modules/admin/admin.service.ts", "unpublished_active_short");
requireContains("apps/api/src/modules/admin/admin.service.ts", "MINIPROGRAM_APPID");
requireContains("apps/api/src/modules/admin/admin.controller.ts", "unpublished_active_short");
requireContains("apps/api/src/modules/admin/admin.controller.ts", "deactivate-unpublished-links");
requireContains("apps/api/src/modules/admin/admin.service.ts", "deactivateUnpublishedStorageLinks");
requireSrcContains("deactivateUnpublishedLinks");
requireSrcContains("unpublishedActiveShortLinks");
requireSrcContains("下架活跃短链");
requireContains("apps/api/src/modules/public/public.service.ts", "resolvePasscode");
requireContains("apps/api/src/modules/public/public.service.ts", 'searchParams.get("pwd")');
requireContainsIfPresent(".github/workflows/deploy.yml", "Smoke production");
requireContainsIfPresent(".github/workflows/deploy.yml", "npm run lint");
requireContainsIfPresent(".github/workflows/deploy.yml", "npm run smoke:production");
requireContainsIfPresent(".github/workflows/deploy.yml", "npm run smoke:storage-accounts");
requireContainsIfPresent(".github/workflows/deploy.yml", "npm run smoke:channel-accounts");
requireContainsIfPresent(".github/workflows/deploy.yml", "npm run smoke:upload-routing");
requireContainsIfPresent(".github/workflows/deploy.yml", "npm run smoke:auth-code");
requireContainsIfPresent(".github/workflows/deploy.yml", "Launch readiness report");
requireContainsIfPresent(".github/workflows/deploy.yml", "npm run readiness:launch -- --allow-empty-appid || true");
requireContainsIfPresent(".github/workflows/deploy.yml", "npm run preflight:env || true");

const requiredEnv = [
  "PUBLIC_API_ORIGIN",
  "ADMIN_ORIGIN",
  "SHORT_LINK_ORIGIN",
  "DATABASE_URL",
  "DEEPSEEK_API_KEY",
  "PANAPI_BASE_URL",
  "PANAPI_TOKEN",
  "OLD_WALLPAPER_ROOT",
  "QUARK_SKILL_DIR",
  "BDPAN_PATH",
  "STORAGE_ACCOUNT_ROOT",
  "TENCENT_CHANNEL_RUN_ROOT",
];
for (const key of requiredEnv) {
  if (!(key in env)) fail(`deploy/production.env.example must define ${key}`);
}

if (env.PUBLIC_API_ORIGIN !== "https://wall-api.wdbzk.com") fail("PUBLIC_API_ORIGIN must point to wall-api.wdbzk.com");
if (env.ADMIN_ORIGIN !== "https://wall-admin.wdbzk.com") fail("ADMIN_ORIGIN must point to wall-admin.wdbzk.com");
if (env.SHORT_LINK_ORIGIN !== "https://r.wdbzk.com") fail("SHORT_LINK_ORIGIN must point to r.wdbzk.com");
if (env.PANAPI_BASE_URL !== "https://panapi.wdbzk.com") fail("PANAPI_BASE_URL must point to panapi.wdbzk.com");
if (env.DEEPSEEK_MODEL !== "deepseek-v4-flash-vision-exp") fail("DEEPSEEK_MODEL must default to deepseek-v4-flash-vision-exp");

requireContains("deploy/nginx/wall-api.wdbzk.com.conf", "server_name wall-api.wdbzk.com r.wdbzk.com");
requireContains("deploy/nginx/wall-api.wdbzk.com.conf", "server_name r.wdbzk.com");
requireContains("docs/deployment.md", "微信小程序发布");
requireContains("docs/deployment.md", "deploy/wechat-miniprogram-domains.json");
requireContains("docs/deployment.md", "https://wall-api.wdbzk.com");
requireContains("docs/deployment.md", "r.wdbzk.com");
requireContains("docs/deployment.md", "不要勾选“不校验合法域名”");
requireContains("docs/deployment.md", "网盘授权");
requireContains("docs/deployment.md", "网盘账号");
requireContains("docs/deployment.md", "支持多账号");
requireContains("docs/deployment.md", "管理端页面完成业务账号授权");
requireContains("docs/deployment.md", "本次发帖频道账号");
requireContains("README.md", "Upload batches can choose a channel account");
requireContains("docs/deployment.md", "未同步过资源的账号会直接移除");
requireContains("docs/deployment.md", "清理授权文件");
requireContains("docs/deployment.md", "腾讯频道配置");
requireContains("docs/deployment.md", "发布前验收清单");
requireContains("docs/deployment.md", "npm run smoke:production");
requireContains("docs/deployment.md", "npm run smoke:production:strict");
requireContains("docs/deployment.md", "npm run readiness:production");
requireContains("docs/deployment.md", "npm run readiness:miniprogram");
requireContains("docs/deployment.md", "npm run miniprogram:appid -- wx你的AppID");
requireContains("docs/deployment.md", "npm run readiness:launch");
requireContains("docs/deployment.md", "npm run preflight:env");
requireContains("docs/deployment.md", "正式业务同步只读取管理端创建的多账号授权态");
requireContains("docs/deployment.md", "npm run cleanup:unpublished-links");
requireContains("README.md", "npm run readiness:production");
requireContains("README.md", "npm run miniprogram:appid -- wx你的AppID");
requireContains("README.md", "npm run preflight:env");
requireContains("README.md", "Storage authorization is completed in the admin web console");
requireContains("README.md", "not as a shared server login");
requireContains("README.md", "npm run cleanup:unpublished-links");
requireContains("README.md", "managed storage-account authorization");

if (failures.length) {
  console.error("Release verification failed:");
  for (const failure of failures) console.error(`- ${failure}`);
  process.exit(1);
}

console.log("Release verification passed");
