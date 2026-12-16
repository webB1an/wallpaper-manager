import test from "node:test";
import assert from "node:assert/strict";
import { BadRequestException, NotFoundException } from "@nestjs/common";
import { PublicService } from "./public.service";

type PrismaStub = Record<string, any>;

function makeService(prisma: PrismaStub, extra: Record<string, any> = {}) {
  return Object.assign(new PublicService(prisma as any, { get: () => undefined } as any, {} as any, {} as any), extra);
}

test("favoriteIds：空 openid 直接返回空数组，正常时返回壁纸 ID 列表", async () => {
  let queried = false;
  const svc = makeService({ userFavorite: { findMany: async () => { queried = true; return [{ wallpaperId: "w1" }, { wallpaperId: "w2" }]; } } });
  assert.deepEqual(await svc.favoriteIds(""), []);
  assert.equal(queried, false, "空 openid 不应触发数据库查询");
  assert.deepEqual(await svc.favoriteIds("openid-a"), ["w1", "w2"]);
});

test("setFavorite：未登录拒绝，壁纸不存在报 404，收藏与取消走正确写入", async () => {
  const calls: string[] = [];
  const prisma: PrismaStub = {
    wallpaper: { findUnique: async ({ where }: any) => (where.id === "w1" ? { id: "w1" } : null) },
    userFavorite: {
      upsert: async (args: any) => { calls.push(`upsert:${args.where.userId_wallpaperId.wallpaperId}`); },
      deleteMany: async (args: any) => { calls.push(`delete:${args.where.wallpaperId}`); },
    },
  };
  const svc = makeService(prisma);
  await assert.rejects(svc.setFavorite("", "w1", "add"), (error: any) => {
    assert.ok(error instanceof BadRequestException);
    return true;
  });
  await assert.rejects(svc.setFavorite("openid-a", "missing", "add"), (error: any) => {
    assert.ok(error instanceof NotFoundException);
    return true;
  });
  await svc.setFavorite("openid-a", "w1", "add");
  await svc.setFavorite("openid-a", "w1", "remove");
  assert.deepEqual(calls, ["upsert:w1", "delete:w1"]);
});

test("rewardStatus：未解锁为 0 次，无限类型返回 -1，daily10 按已用次数递减", async () => {
  let reward: any = null;
  const svc = makeService({
    wallpaperReward: { findUnique: async () => reward },
    setting: { findUnique: async () => null },
  });
  assert.deepEqual(await svc.rewardStatus("openid-a"), { rewarded: false, remaining: 0, type: "none", rewardType: "daily10" });
  reward = { type: "unlimited", usedCount: 4 };
  assert.deepEqual(await svc.rewardStatus("openid-a"), { rewarded: true, remaining: -1, type: "unlimited", rewardType: "daily10" });
  reward = { type: "daily10", usedCount: 3 };
  const daily = await svc.rewardStatus("openid-a");
  assert.equal(daily.remaining, 7);
});

test("recordDownload：空 openid 或壁纸缺失时静默跳过，正常时 upsert 下载记录", async () => {
  const upserts: any[] = [];
  const prisma: PrismaStub = {
    wallpaper: { findUnique: async ({ where }: any) => (where.id === "w1" ? { id: "w1" } : null) },
    userDownload: { upsert: async (args: any) => { upserts.push(args.where.userId_wallpaperId); } },
  };
  const svc = makeService(prisma);
  assert.deepEqual(await svc.recordDownload("", "w1"), { ok: true });
  assert.deepEqual(await svc.recordDownload("openid-a", "missing"), { ok: true });
  assert.equal(upserts.length, 0);
  await svc.recordDownload("openid-a", "w1");
  assert.deepEqual(upserts, [{ userId: "openid-a", wallpaperId: "w1" }]);
});

test("resolveDownloadToken：令牌缺失或过期都报 404，不泄漏文件路径", async () => {
  const svc = makeService({ downloadToken: { findUnique: async () => null } });
  await assert.rejects(svc.resolveDownloadToken("nope"), (error: any) => {
    assert.ok(error instanceof NotFoundException);
    return true;
  });
  const expired = Object.assign(makeService({
    downloadToken: { findUnique: async () => ({ token: "t", expiresAt: new Date(Date.now() - 1000), filePath: "x", wallpaperId: "w" }) },
    wallpaper: { findUnique: async () => assert.fail("过期令牌不应继续查壁纸") },
  }));
  await assert.rejects(expired.resolveDownloadToken("t"), /已失效/);
});

test("memberRequestStatus：月度上限取配置（0-100 封顶），默认 3 次，剩余次数正确", async () => {
  const svcFor = (limit: unknown, used: number) => makeService({
    setting: { findUnique: async () => ({ value: limit === undefined ? {} : { memberRequestMonthlyLimit: limit } }) },
    wallpaperRequest: {
      count: async () => used,
      findFirst: async () => null,
    },
  }, { payment: { entitlementStatus: async () => ({ permanent: false }) } });
  assert.equal((await (svcFor(undefined, 1) as any).memberRequestStatus("openid-a")).monthlyLimit, 3);
  assert.equal((await (svcFor(0, 0) as any).memberRequestStatus("openid-a")).monthlyLimit, 0);
  assert.equal((await (svcFor(500, 4) as any).memberRequestStatus("openid-a")).monthlyLimit, 100);
  const status = await (svcFor(5, 4) as any).memberRequestStatus("openid-a") as { monthlyLimit: number; remaining: number; hasActive: boolean };
  assert.equal(status.monthlyLimit, 5);
  assert.equal(status.remaining, 1);
  assert.equal(status.hasActive, false);
});

test("randomCard：只读随机抽取，透传 exclude 且不增加浏览量", async () => {
  const captured: { count?: any; findFirst?: any } = {};
  const svc = makeService({
    wallpaper: {
      count: async (args: any) => {
        captured.count = args;
        return 3;
      },
      findFirst: async (args: any) => {
        captured.findFirst = args;
        return {
          id: "w1",
          title: "猫耳少女",
          type: "static",
          orientation: "portrait",
          coverUrl: "https://wall-api.wdbzk.com/assets/covers/a.jpg",
          viewCount: 5,
          downloadCount: 1,
          createdAt: new Date("2026-01-01T00:00:00.000Z"),
          tags: [{ tag: { name: "动漫" } }],
          shortLinks: [{
            code: "abc",
            provider: "quark",
            storageLink: { isPrimary: true, isActive: true, provider: "quark", url: "https://pan.quark.cn/s/x", passcode: null },
          }],
        };
      },
      update: async () => assert.fail("随机推送不应更新壁纸（浏览量不能被污染）"),
    },
  });

  const card = await svc.randomCard({ tag: "动漫", exclude: "w2, w3" });
  assert.deepEqual(card.tags, ["动漫"]);
  assert.equal(card.shortLinks[0].url, "https://r.wdbzk.com/abc");
  assert.equal(card.shortLinks[0].label, "夸克下载");
  assert.deepEqual(captured.count.where.id.notIn, ["w2", "w3"], "exclude 应转成 notIn 去重条件");
  assert.equal(captured.count.where.status, "published");
  assert.equal(captured.count.where.collectionOnly, false);
  assert.equal(typeof captured.findFirst.skip, "number", "随机偏移应落在 [0, total)");
});

test("randomCard：没有可推送壁纸时报 404，不返回空卡片", async () => {
  const svc = makeService({
    wallpaper: {
      count: async () => 0,
      findFirst: async () => assert.fail("没有候选时不应继续查询"),
    },
  });
  await assert.rejects(svc.randomCard({}), (error: any) => {
    assert.ok(error instanceof NotFoundException);
    return true;
  });
});

for (const [sort, days] of [["week", 7], ["month", 30]] as const) {
  test(`list：${sort} 按周期点击、总下载排名，只为当页加载卡片，保留零点击和搜索筛选`, async () => {
    const candidates = [
      { id: "a", downloadCount: 10, _count: { clicks: 0 } },
      { id: "b", downloadCount: 1, _count: { clicks: 3 } },
      { id: "c", downloadCount: 8, _count: { clicks: 2 } },
      { id: "d", downloadCount: 6, _count: { clicks: 2 } },
      { id: "e", downloadCount: 2, _count: { clicks: 0 } },
    ];
    const queries: any[] = [];
    const searches: any[] = [];
    const svc = makeService({
      wallpaper: { findMany: async (args: any) => {
        queries.push(args);
        if (!args.where.id) return candidates.slice();
        // 模拟 IN 查询返回顺序与排名不同。
        return candidates.filter(({ id }) => args.where.id.in.includes(id))
          .map((item) => ({ ...item, tags: [{ tag: { name: "动漫" } }] }));
      } },
      searchLog: { create: async ({ data }: any) => searches.push(data) },
    });
    const query = { sort, page: 2, pageSize: 2, type: "static", orientation: "portrait", keyword: " 猫 ", tag: "动漫" };
    const before = Date.now();
    const result = await svc.list(query, "openid-a");
    const since = queries[0].select._count.select.clicks.where.createdAt.gte;
    const windowMs = days * 86400000;
    assert.ok(since.getTime() >= before - windowMs && since.getTime() <= Date.now() - windowMs);
    assert.deepEqual(queries[0].orderBy, { id: "asc" }, "点击和下载均相同的候选保持稳定顺序");
    assert.deepEqual(Object.keys(queries[0].select).sort(), ["_count", "downloadCount", "id"]);
    assert.deepEqual(queries[0].where, {
      status: "published", collectionOnly: false, type: "static", orientation: "portrait",
      OR: [{ title: { contains: "猫" } }, { tags: { some: { tag: { name: { contains: "猫" } } } } }],
      tags: { some: { tag: { name: "动漫" } } },
    });
    assert.deepEqual(queries[1].where, { ...queries[0].where, id: { in: ["d", "a"] } });
    assert.deepEqual(queries[1].select.tags.orderBy, [{ sortOrder: "asc" }, { tagId: "asc" }]);
    assert.deepEqual(result.list.map(({ id }) => id), ["d", "a"]);
    assert.deepEqual(result.list[0].tags, ["动漫"]);
    assert.deepEqual([result.total, result.page, result.pageSize], [5, 2, 2]);
    assert.deepEqual(searches, [{ keyword: "猫", hasResult: true, resultCount: 5, openid: "openid-a" }]);
    const empty = await svc.list({ ...query, page: 4 });
    assert.deepEqual(empty, { list: [], total: 5, page: 4, pageSize: 2 });
    assert.equal(queries.length, 3, "超出末页时不查询卡片");
  });
}

test("list：最新和热门仍在数据库分页，卡片只读取展示字段", async () => {
  const queries: any[] = [];
  const card = {
    id: "a", title: "猫", type: "static", orientation: "portrait", coverUrl: "https://example.com/a.jpg",
    viewCount: 5, downloadCount: 3, createdAt: new Date(),
  };
  const svc = makeService({
    wallpaper: {
      count: async () => 51,
      findMany: async (args: any) => {
        queries.push(args);
        return [{ ...card, tags: [{ tag: { name: "动漫" } }] }];
      },
    },
  });
  for (const sort of ["latest", "hot"]) {
    const result = await svc.list({ sort, page: 2, pageSize: 80 });
    assert.deepEqual(result, { list: [{ ...card, tags: ["动漫"] }], total: 51, page: 2, pageSize: 50 });
    const query = queries.at(-1);
    assert.deepEqual([query.skip, query.take], [50, 50]);
    assert.deepEqual(Object.keys(query.select).sort(), [...Object.keys(card), "tags"].sort());
    assert.deepEqual(query.select.tags.select, { tag: { select: { name: true } } });
  }
  assert.deepEqual(queries[0].orderBy, [{ sortOrder: "desc" }, { createdAt: "desc" }]);
  assert.deepEqual(queries[1].orderBy, [{ downloadCount: "desc" }, { viewCount: "desc" }]);
});

test("facets：数据库按热度取前 16，复用聚合数量选封面，命中缓存时不再查询封面", async () => {
  const coverQueries: any[] = [];
  const svc = makeService({
    wallpaper: { groupBy: async () => [] },
    $queryRaw: async ({ sql, values }: any) => {
      assert.deepEqual(values, ["published"]);
      assert.match(sql, /w\.status = \? AND w\.collectionOnly = FALSE/);
      assert.match(sql, /GROUP BY wt\.tagId/);
      assert.match(sql, /ORDER BY SUM\(w\.downloadCount \* 5 \+ w\.viewCount\) DESC, total DESC/);
      assert.match(sql, /LIMIT 16/);
      return [{ tagId: "t1", total: 7n }];
    },
    tag: { findMany: async () => [{ id: "t1", name: "动漫" }] },
    wallpaperTag: { findFirst: async (args: any) => {
      coverQueries.push(args);
      return { wallpaper: { coverUrl: "https://example.com/a.jpg" } };
    } },
  });
  const cache = (svc as any).tagCoverCache;
  cache.set("old", { coverUrl: "expired", expiresAt: 0 });
  const result = await svc.facets();
  assert.equal(cache.has("old"), false, "不再上榜的过期封面也应清理");
  assert.deepEqual(result.tags, [{ name: "动漫", count: 7, coverUrl: "https://example.com/a.jpg" }]);
  assert.deepEqual((await svc.facets()).tags, result.tags);
  assert.equal(coverQueries.length, 1);
  assert.deepEqual(coverQueries[0].where, { tagId: "t1", wallpaper: { status: "published", collectionOnly: false } });
  assert.ok(coverQueries[0].skip >= 0 && coverQueries[0].skip < 7);
});
