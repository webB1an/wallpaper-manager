import "reflect-metadata";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { PrismaService } from "../prisma/prisma.service";
import { postingAccount, PostingTrace } from "./publish-message";
import { TasksService } from "./tasks.service";

const account = { id: "a", label: " 主账号 ", tokenCipher: "SECRET" };
const fallback = { accountId: "b", accountLabel: "备用" };

test("planned, attempted and confirmed accounts are distinct and batch labels are deduplicated", () => {
  const plan = postingAccount(account);
  assert.deepEqual(plan, { accountId: "a", accountLabel: "主账号" });
  const trace = new PostingTrace(plan);
  assert.equal(trace.message("排队"), "预计发帖账号「主账号」 · 排队");
  trace.attempt = fallback;
  assert.equal(trace.message("超时"), "尝试发帖账号「备用」 · 超时");
  trace.record(fallback);
  trace.record(fallback);
  assert.equal(trace.message("完成"), "发帖账号「备用」 · 完成");
  trace.attempt = plan;
  assert.equal(trace.message("暂停"), "尝试发帖账号「主账号」 · 发帖账号「备用」 · 暂停");
  trace.record({ accountId: "a" });
  assert.equal(trace.message("完成"), "发帖账号「备用」、「主账号」 · 完成");
});

function fixture(tasks: object[]) {
  const reads: string[][] = [];
  const queries: object[] = [];
  const prisma = {
    task: {
      findMany: async (query: object) => { queries.push(query); return tasks; },
      count: async () => tasks.length,
    },
    channelAccount: {
      findMany: async (query: { where: { id: { in: string[] } }; select: object }) => {
        assert.deepEqual(query.select, { id: true, label: true });
        reads.push(query.where.id.in);
        return [{ id: "a", label: "当前账号名" }];
      },
    },
    wallpaper: {
      findMany: async (query: { where: { id: { in: string[] } } }) => {
        reads.push(query.where.id.in);
        return [
          { id: "w1", wallpaperSources: [{ source: "wallpost" }, { source: "openverse" }] },
          { id: "w2", wallpaperSources: [], batchKey: "mini-batch" },
          { id: "w3", wallpaperSources: [], coverPath: "legacy-covers/a.webp" },
          { id: "w4", wallpaperSources: [{ source: "unrecognized" }] },
        ];
      },
    },
  };
  return { service: new TasksService(prisma as unknown as PrismaService), reads, queries };
}

test("automatic tasks use the source of this run, never a board default or an unrelated storage account", async () => {
  const payload = { boardId: "old", checkpoint: { source: "wallpost_live", bridge: { token: "SECRET" } } };
  const { service, reads } = fixture([
    { type: "auto_publish", payload, status: "success", message: "完成", result: { accountId: "a" } },
    { type: "auto_publish", payload, status: "failed", message: "中断", result: { resumable: true, stage: "storage" } },
    { type: "auto_publish", payload: { boardId: "other" }, message: "已跳过", result: { accountId: "deleted" } },
    { type: "auto_publish", payload, message: "已发布", result: { accountId: "a", accountLabel: "原账号名" } },
    { type: "baidu_sync", message: "同步", result: { accountId: "drive" } },
  ]);
  const { list } = await service.list(1, 50, { queueView: true });
  assert.deepEqual(reads, [["a", "deleted"]]);
  assert.deepEqual(list.map(item => item.message), ["发帖账号「当前账号名」 · 完成", "中断", "已跳过", "发帖账号「原账号名」 · 已发布", "同步"]);
  assert.deepEqual(list.map(item => item.sourceLabels), [["WallPost（动态壁纸）"], ["WallPost（动态壁纸）"], [], ["WallPost（动态壁纸）"], []]);
  assert.equal((list[1].result as { resumable: boolean }).resumable, true);
  assert.doesNotMatch(JSON.stringify(list), /payload|SECRET|accountId|boardId/);
});

test("manual library and uploaded tasks resolve sources in one batch and expose only queue fields", async () => {
  const { service, reads } = fixture([
    { type: "channel_publish", status: "failed", message: "中断", payload: { wallpaperIds: ["w1", "w2", "w1", "w3", "w4"] },
      result: { lastPublishAttempt: fallback, warnings: ["提醒", { private: "SECRET" }] } },
    { type: "upload_asset", status: "success", message: "发帖账号「原名」 · 完成", payload: { wallpaperId: "w1", origin: "admin_upload" }, result: { channel: { accountId: "a" } } },
    { type: "upload_asset", status: "success", message: "已同步", payload: { origin: "mini_upload", uploadCheckpoints: { w: { drives: { baidu: { accountId: "drive" } } } } } },
    { type: "upload_asset", status: "success", message: "收尾", payload: { wallpaperId: "w2", uploadCheckpoints: { w2: { publication: fallback } } } },
    { type: "old_cover_import", message: "导入" },
  ]);
  const { list } = await service.list(1, 50, { queueView: true });
  assert.deepEqual(reads, [["w1", "w2", "w3", "w4"]]);
  assert.deepEqual(list.map(item => item.sourceLabels), [
    ["WallPost（Wallhaven）", "小程序上传", "旧封面导入", "未记录"], ["管理端上传"], ["小程序上传"], ["小程序上传"], ["旧封面导入"],
  ]);
  assert.deepEqual(list.map(item => item.message), ["尝试发帖账号「备用」 · 中断", "发帖账号「原名」 · 完成", "已同步", "发帖账号「备用」 · 收尾", "导入"]);
  assert.deepEqual((list[0].result as { warnings: string[] }).warnings, ["提醒"]);
  assert.doesNotMatch(JSON.stringify(list), /payload|SECRET|accountId|uploadCheckpoints/);
});

test("queue filtering keeps resume actions and the default API still returns the original payload", async () => {
  const payload = { wallpaperId: "w1", origin: "admin_upload", plannedAccount: fallback };
  const row = { type: "upload_asset", status: "failed", message: "暂停", progress: 38, payload };
  const { service, queries } = fixture([row, { ...row, payload: { ...payload, uploadCheckpoints: {
    w1: { version: 1, stage: "storage", analysis: { safe: true }, drives: { quark: { phase: "uploading" } } },
  } } }]);
  const result = await service.list(2, 20, { status: "failed", type: "upload_asset", queueView: true });
  assert.deepEqual(queries[0], { where: { type: "upload_asset", status: "failed" }, orderBy: { createdAt: "desc" }, take: 20, skip: 20 });
  assert.equal(result.list[0].message, "预计发帖账号「备用」 · 暂停");
  assert.equal((result.list[0].result as { legacyConfirmation: boolean }).legacyConfirmation, true);
  assert.equal((result.list[1].result as { needsUploadConfirmation: boolean }).needsUploadConfirmation, true);
  assert.equal((result.list[1].result as { resumable: boolean }).resumable, true);
  assert.equal("payload" in result.list[0], false);
  assert.deepEqual((await service.list()).list[0], { ...row, message: "预计发帖账号「备用」 · 暂停", sourceLabels: ["管理端上传"],
    result: { legacyConfirmation: true, needsUploadConfirmation: false, resumable: false } });
});

test("only planned publishing jobs may use the selected account as a legacy estimate", async () => {
  const row = { type: "upload_asset", status: "queued", message: "排队", payload: { channelAccountId: "a", publish: true } };
  const { service } = fixture([row, { ...row, payload: { ...row.payload, publish: false } }]);
  assert.deepEqual((await service.list()).list.map(item => item.message), ["预计发帖账号「当前账号名」 · 排队", "排队"]);
});
