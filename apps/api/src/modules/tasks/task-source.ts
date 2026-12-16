import type { Task } from "@prisma/client";
import { autoSourceMeta } from "../admin/auto-publish-sources";
import type { PrismaService } from "../prisma/prisma.service";

export type UploadOrigin = "admin_upload" | "mini_upload";
const labels = new Map<string, string>(autoSourceMeta().map(({ id, label }) => [id, label]));
labels.set("wallhaven", "Wallhaven");
labels.set("admin_upload", "管理端上传");
labels.set("mini_upload", "小程序上传");
labels.set("legacy_cover", "旧封面导入");

type SourceTask = Pick<Task, "type" | "payload">;
type Lookup = { keys: string[]; ids: string[] };

function taskSourceLookup(task: SourceTask): Lookup {
  const data = (task.payload || {}) as Record<string, unknown>;
  const checkpoint = data.checkpoint as { source?: string } | undefined;
  // 自动任务必须使用本轮选中的来源。板块当前配置及匹配到的重复图片都不能代表这一轮。
  if (task.type === "auto_publish") return { keys: checkpoint?.source ? [checkpoint.source] : [], ids: [] };
  if (task.type === "old_cover_import") return { keys: ["legacy_cover"], ids: [] };
  if (typeof data.origin === "string" && labels.has(data.origin)) return { keys: [data.origin], ids: [] };
  const ids = Array.isArray(data.wallpaperIds) ? data.wallpaperIds : [data.wallpaperId];
  return { keys: [], ids: ids.filter((id): id is string => typeof id === "string" && !!id) };
}

/** 历史任务及资源库直发按页批量查源。只取第一条入库记录，不把后续去重命中当作原始来源。 */
export async function loadTaskSources(prisma: PrismaService, tasks: SourceTask[]) {
  const lookups = tasks.map(taskSourceLookup);
  const ids = [...new Set(lookups.flatMap(item => item.ids))];
  const rows = ids.length ? await prisma.wallpaper.findMany({
    where: { id: { in: ids } },
    select: {
      id: true, batchKey: true, coverPath: true,
      wallpaperSources: { select: { source: true }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], take: 1 },
    },
  }) : [];
  const byId = new Map(rows.map(row => [row.id, row.wallpaperSources[0]?.source ||
    (row.batchKey ? "mini_upload" : row.coverPath?.startsWith("legacy-covers/") ? "legacy_cover" : "")]));
  return lookups.map(({ keys, ids }) => {
    const sources = [...keys, ...ids.map(id => byId.get(id) || "")];
    return [...new Set(sources.map(key => labels.get(key) || "未记录"))];
  });
}
