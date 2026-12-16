import "reflect-metadata";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { tmpdir } from "node:os";
import type { ChannelService } from "../channel/channel.service";
import { AdminService } from "./admin.service";
import { QueueRecoveryService } from "./queue-recovery.service";

const primary = { id: "first", label: "首选", tokenCipher: "PRIVATE" };
const used = { accountId: "second", accountLabel: "实际" };
type PublishInput = Parameters<ChannelService["publish"]>[0];

test("trigger immediately records a prediction, then records the source actually chosen even if download fails", async () => {
  const task: any = { id: "fixture" };
  let initial = "";
  const service: AdminService = Object.assign(Object.create(AdminService.prototype), {
    getSettings: async () => ({}),
    logger: { warn: () => undefined }, pickAutoPublishAccount: async () => primary,
    tasks: {
      create: async (type: string, payload: any, message: string) => {
        initial = message;
        return Object.assign(task, { type, payload, message });
      },
      update: async (_: string, data: object) => Object.assign(task, data),
    },
    prisma: {
      task: { update: async ({ data }: any) => Object.assign(task, data) },
      autoPublishBoard: { update: async () => ({}) },
    },
    sourceIntake: { obtain: async () => { throw new Error("fixture download failed"); } },
  });
  const result = await service.runAutoPublishBoard({
    id: "board", source: "wallpost", sourceConfig: { sources: ["wallpost", "wallpost_live"], lastSource: "wallpost" },
    guildId: "guild", channelId: "channel",
  });
  assert.equal(result.ok, false);
  assert.equal(task.status, "failed");
  assert.match(initial, /^预计发帖账号「首选」/);
  assert.match(task.message, /^预计发帖账号「首选」/);
  assert.equal(task.payload.checkpoint.source, "wallpost_live");
  assert.doesNotMatch(JSON.stringify(task), /PRIVATE/);
});

test("unprocessed drafts keep their trusted origin for a later library post", async () => {
  const sources: { source: string; sourceId: string }[] = [];
  const service: AdminService = Object.assign(Object.create(AdminService.prototype), {
    config: { get: () => undefined }, getSettings: async () => ({}),
    persistFile: async () => ({ originalName: "draft.jpg", mimeType: "image/jpeg", relativePath: "originals/draft.jpg" }),
    createCover: async () => ({ path: "unused-fixture", relativePath: "covers/draft.webp" }),
    prisma: { wallpaper: { create: async ({ data }: any) => { sources.push(data.wallpaperSources.create); return { id: "draft" }; } } },
  });
  const file = { mimetype: "image/jpeg", size: 11 } as Express.Multer.File;
  await service.createUpload([file], { autoProcess: false });
  await service.createUpload([file], { autoProcess: false, origin: "mini_upload" });
  assert.deepEqual(sources.map(s => s.source), ["admin_upload", "mini_upload"]);
  assert.ok(sources[0].sourceId && sources[0].sourceId !== sources[1].sourceId);
});

test("manual single and multi posts each create one audit row, record the real account and never enqueue a retry", async () => {
  const root = resolve(process.cwd(), "storage", "public");
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, ".manual-post-fixture-"));
  try {
    const path = join(dir, "fixture.jpg");
    await writeFile(path, "fixture only");
    let calls = 0;
    const rows: any[] = [];
    const item = { id: "image", title: "fixture", type: "static", tags: [], assetPath: relative(root, path) };
    const service: AdminService = Object.assign(Object.create(AdminService.prototype), {
      getChannelAccountForPublish: async () => primary,
      assertWallpapersCanPublish: async () => undefined, discardOriginalAfterBackup: async () => undefined,
      markAccountPublishUsed: async () => undefined,
      prisma: { wallpaper: { findUnique: async () => item, findMany: async () => [item, { ...item, id: "other" }] } },
      tasks: {
        create: async (type: string, payload: unknown, message: string) => {
          const row = { id: String(rows.length), type, payload, message, initial: message };
          rows.push(row);
          return row;
        },
        update: async (id: string, data: object) => Object.assign(rows[Number(id)], data),
      },
      channel: { publish: async (input: PublishInput) => {
        calls++;
        await input.onAccountAttempt?.(used);
        if (calls === 2) throw new Error("timeout");
        return { ...used, message: "成功", raw: { opaque: "PRIVATE" } };
      } },
    });
    await service.publishWallpaperToChannel("image");
    await assert.rejects(service.publishWallpapersToChannel(["image", "other"]), /timeout/);
    assert.equal(calls, 2);
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map(r => r.type), ["channel_publish", "channel_publish"]);
    assert.deepEqual(rows.map(r => r.status), ["success", "failed"]);
    assert.deepEqual(rows[1].payload.wallpaperIds, ["image", "other"]);
    assert.match(rows[0].initial, /^预计发帖账号「首选」/);
    assert.match(rows[0].message, /^发帖账号「实际」/);
    assert.match(rows[1].message, /^尝试发帖账号「实际」.*未确认/);
    assert.doesNotMatch(JSON.stringify(rows), /PRIVATE/);
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("resumed batch preserves a legacy account and clears in-flight status before waiting between posts", async () => {
  const row: any = { id: "task", payload: { publish: true, batch: true, wallpaperIds: ["a", "b"], uploadGroups: {
    a: { status: "done", result: { accountId: "old" } },
  } } };
  const sent: string[][] = [];
  const confirmations: string[] = [];
  const finalizing: string[] = [];
  const service: AdminService = Object.assign(Object.create(AdminService.prototype), {
    prisma: {
      task: {
        findUnique: async () => row,
        update: async ({ data }: any) => {
          Object.assign(row, data);
          if (data.payload.uploadGroups.b.status === "done") {
            confirmations.push(row.message);
            assert.equal(row.result.lastPublishAttempt, undefined);
          }
        },
      },
      channelAccount: { findMany: async () => [{ id: "old", label: "先前" }] },
    },
    tasks: { update: async (_: string, data: object) => Object.assign(row, data) },
    getSettings: async () => ({ uploadMultiPostMode: "separate", separatePostGapMinSeconds: 0, separatePostGapMaxSeconds: 0, batchPostGapMinSeconds: 0, batchPostGapMaxSeconds: 0 }),
    runProcessWallpaper: async () => ({ ok: true }), finalizeUploadedWallpaper: async () => { finalizing.push(row.message); },
    publishWallpapersToChannel: async (ids: string[], _a: unknown, _b: unknown, parent: any) => {
      assert.equal(parent.id, "task");
      sent.push(ids);
      row.result = { lastPublishAttempt: used };
      parent.trace.attempt = used;
      return used;
    },
  });
  await service.runProcessWallpaperBatch(["a", "b"], "task");
  assert.deepEqual(sent, [["b"]]);
  assert.match(row.message, /^发帖账号「先前」、「实际」/);
  assert.match(confirmations[0], /^发帖账号「先前」、「实际」.*已发布第 2\/2 帖/);
  assert.equal(row.status, "success");
  await service.runProcessWallpaperBatch(["a", "b"], "task");
  assert.deepEqual(sent, [["b"]]);
  assert.equal(finalizing.length, 4);
  for (const message of finalizing) assert.match(message, /^发帖账号「先前」、「实际」.*已发布，正在完成上架/);
});

test("on restart interrupted manual actions are marked uncertain without any channel calls", () => {
  let query: any;
  const recovery = new QueueRecoveryService({
    task: { updateMany: async (arg: unknown) => { query = arg; } },
  } as any, {} as AdminService, {} as any);
  recovery.onModuleInit();
  recovery.onModuleDestroy();
  assert.equal(query.where.type, "channel_publish");
  assert.deepEqual(query.where.status.in, ["queued", "running"]);
  assert.ok(query.where.createdAt.lt instanceof Date);
  assert.equal(query.data.status, "failed");
  assert.match(query.data.error, /未自动重发/);
});

test("deployment starting while the manual task is being created prevents an external call", async t => {
  const root = await mkdtemp(join(tmpdir(), "wm-drain-"));
  const mock = t.mock.method(process, "cwd", () => root);
  const row: any = { id: "task" };
  let attempts = 0;
  try {
    await mkdir(join(root, "storage", "private"), { recursive: true });
    const service = Object.assign(Object.create(AdminService.prototype), {
      tasks: {
        create: async () => {
          await writeFile(join(root, "storage", "private", "deploy-drain.json"), JSON.stringify({ until: Date.now() + 60000 }));
          return row;
        },
        update: async (_id: string, data: object) => Object.assign(row, data),
      },
      channel: { publish: async () => { attempts++; return used; } },
    });
    await assert.rejects(service.publishWithTask({ accountId: "first", content: "fixture" }, primary, ["w"]), /本次未发出/);
    assert.equal(attempts, 0);
    assert.equal(row.status, "skipped");
    assert.match(row.message, /预计发帖账号「首选」/);
  } finally {
    mock.mock.restore();
    await rm(root, { recursive: true });
  }
});
