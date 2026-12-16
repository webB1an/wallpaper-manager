import "reflect-metadata";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigService } from "@nestjs/config";
import { StorageProvider } from "@prisma/client";
import { AdminController } from "../admin/admin.controller";
import { AdminService } from "../admin/admin.service";
import { AssetFetchService } from "./asset-fetch.service";
import { BaiduStorageService, baiduApiPath } from "./baidu-storage.service";
import { StorageAccountService } from "./storage-account.service";

interface Reply { value: unknown; exit?: number; stderr?: boolean }

async function harness(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "bdpan-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const account = {
    id: "test-account", label: "百度", isActive: true, provider: StorageProvider.baidu,
    profileDir: dir, configPath: join(dir, "bdpan.json"),
  };
  const calls: string[][] = [];
  const saved: object[] = [];
  const replies: Reply[] = [];
  t.mock.method(childProcess, "spawn", (bin: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
    assert.equal(bin, "fixture-bdpan");
    assert.equal(options.env.HOME, dir);
    assert.equal(options.env.XDG_CONFIG_HOME, join(dir, ".config"));
    for (const [name, value] of [["--auth-flow", "cli"], ["--skill-name", "baidu-drive"], ["--skill-version", "v1.7.8"], ["--config-path", account.configPath]]) {
      assert.ok(args.includes(name));
      assert.equal(args[args.indexOf(name) + 1], value);
    }
    assert.ok(args.includes("--json") && args.includes("--no-check-update"));
    calls.push(args);
    const reply = replies.shift();
    assert.ok(reply, "unexpected CLI invocation");
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
    setImmediate(() => {
      const payload = typeof reply.value === "string" ? reply.value : JSON.stringify(reply.value);
      (reply.stderr ? child.stderr : child.stdout).emit("data", Buffer.from(payload));
      child.emit("close", reply.exit ?? 0);
    });
    return child;
  });
  const prisma = {
    storageAccount: {
      findUnique: async () => account,
      update: async ({ data }: { data: object }) => {
        saved.push(data);
        return { id: account.id, provider: account.provider, ...data };
      },
    },
  };
  const config = new ConfigService({ BDPAN_PATH: "fixture-bdpan" });
  const accounts = new StorageAccountService(prisma as never, config);
  const storage = new BaiduStorageService(config);
  const admin = Object.assign(Object.create(AdminService.prototype), { prisma, storageAccounts: accounts });
  const api = new AdminController(admin, {} as never);
  return { account, accounts, api, storage, calls, saved, replies, dir };
}

const authUrl = "https://pan.baidu.com/authorization?key=PRIVATE";
const pending = { code: 2, data: { status: "authorization_required", auth_url: authUrl } };
const login = { code: 0, data: { status: "authenticated", message: "PRIVATE" } };
const valid = { authenticated: true, has_valid_token: true, secret: "PRIVATE" };

test("百度须明确确认，单次领取后探活，不使用回调码或将链接写入数据库", async (t) => {
  const { api, calls, replies, saved, account } = await harness(t);
  for (const body of [undefined, {}, { confirmed: false }, { confirmed: "true" as never }]) {
    await assert.rejects(api.startStorageAuth(account.id, body), /安全须知/);
  }
  assert.equal(calls.length, 0);
  replies.push({ value: pending, exit: 1 }, { value: pending, exit: 1 }, { value: login }, { value: valid });
  const link = await api.startStorageAuth(account.id, { confirmed: true });
  assert.deepEqual(link.data, { authUrl, flow: "baidu" });
  await assert.rejects(api.finishStorageAuth(account.id, {}), /尚未完成/);
  assert.equal(saved.length, 0);
  const result = await api.finishStorageAuth(account.id, { code: "PRIVATE" });
  assert.equal("lastProbeOk" in result.data && result.data.lastProbeOk, true);
  assert.deepEqual(calls.map(args => args.includes("--auth-confirmed")), [true, false, false, false]);
  assert.deepEqual(calls.map(args => args.includes("login")), [true, true, true, false]);
  assert.ok(calls.at(-1)?.includes("whoami"));
  assert.equal(saved.length, 1);
  assert.doesNotMatch(JSON.stringify([saved, calls, result]), /PRIVATE/);
});

test("百度重入和失效时停止，只在确认且已登录时复用原账号", async (t) => {
  const { accounts, calls, replies, account } = await harness(t);
  replies.push({ value: { code: 2, data: { status: "confirmation_required" } }, stderr: true, exit: 1 },
    { value: login }, { value: valid });
  const finish = accounts.finishBaiduAuth(account.id);
  await assert.rejects(accounts.finishBaiduAuth(account.id), /正在检查/);
  await assert.rejects(finish, /重新阅读/);
  const checked = await accounts.startBaiduAuth(account.id, true);
  assert.ok("lastProbeOk" in checked && checked.lastProbeOk);
  assert.equal(calls.length, 3);
});

test("拒绝不可信授权地址、非零退出及格式异常，不暴露原始响应", async (t) => {
  const { accounts, replies, account, saved } = await harness(t);
  for (const url of ["http://pan.baidu.com/login", "https://baidu.com.invalid/login", "https://x@pan.baidu.com/?key=PRIVATE", "https://pan.baidu.com:8888/", "PRIVATE"]) {
    replies.push({ value: { ...pending, data: { ...pending.data, auth_url: url } }, exit: 1 });
    await assert.rejects(accounts.startBaiduAuth(account.id, true), /链接无效/);
  }
  for (const reply of [
    { value: login, exit: 1 }, { value: { ...login, code: "0" } }, { value: { code: 0, status: "authenticated" } },
    { value: "PRIVATE 已登录" }, { value: "PRIVATE", exit: 1, stderr: true },
  ]) {
    replies.push(reply);
    await assert.rejects(accounts.finishBaiduAuth(account.id), /暂时无法检查/);
  }
  replies.push({ value: { code: 2, data: { status: "upgrade_required" } }, exit: 1 });
  await assert.rejects(accounts.finishBaiduAuth(account.id), /需要更新/);
  assert.equal(saved.length, 0);
});

test("whoami 须两个布尔字段均为真，命令失败和异常响应不能被判为已登录", async (t) => {
  const { accounts, replies, account, storage, calls } = await harness(t);
  for (const value of [{ ...valid, authenticated: false }, { ...valid, has_valid_token: false }]) {
    replies.push({ value: login }, { value });
    await assert.rejects(accounts.finishBaiduAuth(account.id), /未登录/);
  }
  for (const reply of [{ value: "已登录" }, { value: { authenticated: true } }, { value: valid, exit: 1 }]) {
    replies.push(reply);
    const result = await storage.probe(account);
    assert.equal(result.ok, null);
    assert.match(result.message, /暂时无法检查/);
  }
  const before = calls.length;
  await assert.rejects(storage.probe({ ...account, configPath: null }), /配置路径/);
  assert.equal(calls.length, before);
});

test("上传、分享、搜索、列目录与下载都使用同一账号，保留服务器另存路径和提取码", async (t) => {
  const { account, dir, storage, replies, calls } = await harness(t);
  const file = join(dir, "cover.jpg");
  await writeFile(file, "fixture");
  const path = "/apps/bdpan/wallpapers/cover(1).jpg";
  const link = "https://pan.baidu.com/s/example";
  replies.push({ value: { code: 0 } }, { value: { code: 0, data: { saved_path: "我的应用数据/bdpan/wallpapers/cover(1).jpg", action: "renamed" } } },
    { value: { code: 0, data: { short_url: link, pwd: "1234" } } }, { value: [{ path, size: 7 }] },
    { value: { code: 0, data: { list: [{ path, size: 7 }] } } }, { value: { code: 0, data: { local_path: file } } },
    { value: { code: 0, local_path: file } });
  assert.deepEqual(await storage.uploadAndShare(file, account), { remotePath: path, url: link, passcode: "1234" });
  assert.equal(calls[2].at(-1), "wallpapers/cover(1).jpg");
  assert.equal((await storage.search("cover", account)).items[0].path, path);
  assert.equal((await storage.list("/apps/bdpan/wallpapers", account)).items[0].size, 7);
  assert.equal((await storage.downloadByPath(path, dir, account)).localPath, file);
  assert.equal((await storage.downloadShare(link, dir, "1234", account)).localPath, file);
  assert.equal(baiduApiPath("/我的应用数据/bdpan/f.jpg"), "/apps/bdpan/f.jpg");
  assert.ok(calls.every(args => !args.includes("--auth-confirmed")));
});

test("业务命令拒绝授权链接、非零业务码，不会把登录页误发为壁纸链接", async (t) => {
  const { account, dir, storage, replies, calls } = await harness(t);
  const file = join(dir, "cover.jpg");
  await writeFile(file, "fixture");
  replies.push({ value: pending }, { value: pending }, { value: { link: authUrl } },
    { value: { code: 105, link: "https://pan.baidu.com/s/PRIVATE" } });
  await assert.rejects(storage.upload(file, account), /未登录/);
  assert.equal(calls.length, 1);
  await assert.rejects(storage.share("cover.jpg", account), /未登录/);
  await assert.rejects(storage.share("cover.jpg", account), /有效的文件分享链接/);
  await assert.rejects(storage.share("cover.jpg", account), /错误码 105/);
  assert.ok(calls.every(args => !args.includes("--auth-confirmed")));
});

test("同名文件另存但缺少实际路径时禁止分享旧文件", async (t) => {
  const { account, dir, storage, replies, calls } = await harness(t);
  const file = join(dir, "cover.jpg");
  await writeFile(file, "fixture");
  for (const action of ["renamed", "unknown"]) {
    replies.push({ value: { code: 0 } }, { value: { code: 0, data: { action } } });
    await assert.rejects(storage.uploadAndShare(file, account), /上传结果未确认/);
  }
  assert.ok(calls.every(args => !args.includes("share")));
});

test("授权失效时停止同一账号的回源尝试，无托管账号时禁止回落到系统账号", async (t) => {
  const { storage, account, replies, calls, dir } = await harness(t);
  const assets = Object.assign(Object.create(AssetFetchService.prototype), {
    baidu: storage,
    accounts: { getAccountForProvider: async () => null },
  });
  const link = { provider: "baidu", remotePath: "/apps/bdpan/f.jpg", url: "https://pan.baidu.com/s/example" };
  await assert.rejects(assets.resolveAccount(link), /未配置/);
  await assert.rejects(storage.list("/"), /未配置/);
  assert.equal(calls.length, 0);
  replies.push({ value: pending, exit: 1 });
  await assert.rejects(assets.fetchFromBaidu(link, dir, account, { originalName: "f.jpg" }), /未登录/);
  assert.equal(calls.length, 1);
  replies.push({ value: { authenticated: true, has_valid_token: true } }, { value: "bad data" });
  assert.equal((await storage.probe(account)).ok, true);
  const checked = await storage.probe(account);
  assert.equal(checked.ok, null);
});
