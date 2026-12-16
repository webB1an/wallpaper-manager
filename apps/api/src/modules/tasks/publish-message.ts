import type { Task } from "@prisma/client";
import type { PrismaService } from "../prisma/prisma.service";

export type PostingAccount = { accountId: string; accountLabel: string };
type Receipt = { accountId: string; accountLabel?: string };

/** 消息只保存账号名称，不要把含凭据的频道账号对象放进任务。 */
export function postingAccount(account: { id: string; label: string } | null | undefined): PostingAccount | undefined {
  return account?.id && account.label?.trim() ? { accountId: account.id, accountLabel: account.label.trim() } : undefined;
}

function receipt(value: unknown): Receipt | undefined {
  if (!value || typeof value !== "object") return;
  const { accountId, accountLabel } = value as Partial<Receipt>;
  if (typeof accountId !== "string" || !accountId) return;
  return { accountId, accountLabel: typeof accountLabel === "string" ? accountLabel : undefined };
}

export async function lookupAccountLabels(prisma: PrismaService, receipts: (Receipt | undefined)[]) {
  const missing = new Set<string>();
  for (const item of receipts) if (item && !item.accountLabel) missing.add(item.accountId);
  const accounts = missing.size ? await prisma.channelAccount.findMany({
    where: { id: { in: [...missing] } }, select: { id: true, label: true },
  }) : [];
  return new Map(accounts.map(account => [account.id, account.label]));
}

function completedUploads(payload: Record<string, unknown>) {
  const uploads = payload.uploadCheckpoints as Record<string, { publication?: unknown }> | undefined;
  const groups = payload.uploadGroups as Record<string, { status?: string; result?: unknown }> | undefined;
  return [
    ...Object.values(uploads || {}).map(upload => upload?.publication),
    ...Object.values(groups || {}).filter(group => group?.status === "done").map(group => group.result),
  ];
}

function uploadPlan(payload: Record<string, unknown>) {
  if (payload.publish === false) return;
  return receipt(payload.plannedAccount)
    || (payload.publish === true ? receipt({ accountId: payload.channelAccountId }) : undefined);
}

function labelText(value: string) {
  return value.replace(/[\r\n\t]+/g, " ").trim();
}

/** 同一任务的不同组可能用到不同账号，首选账号和最后实际尝试的账号分开记录。 */
export class PostingTrace {
  private readonly sent = new Map<string, string>();
  attempt?: PostingAccount;

  constructor(public planned?: PostingAccount) {}

  async restoreBatch(prisma: PrismaService, payload: Record<string, unknown>) {
    const prior = completedUploads(payload).map(receipt);
    const plan = uploadPlan(payload);
    const names = await lookupAccountLabels(prisma, [...prior, plan]);
    if (plan) {
      const accountLabel = plan.accountLabel || names.get(plan.accountId);
      if (accountLabel) this.planned = { accountId: plan.accountId, accountLabel };
    }
    for (const result of prior) this.record(result, names);
  }

  record(value: unknown, names?: Map<string, string>) {
    const result = receipt(value);
    if (!result) return;
    const known = result.accountLabel || names?.get(result.accountId) || [this.attempt, this.planned].find(a => a?.accountId === result.accountId)?.accountLabel;
    if (known) this.sent.set(result.accountId, labelText(known));
    this.attempt = undefined;
  }

  message(message: string) {
    const parts: string[] = [];
    if (this.attempt) parts.push(`尝试发帖账号「${labelText(this.attempt.accountLabel)}」`);
    if (this.sent.size) parts.push(`发帖账号「${[...this.sent.values()].join("」、「")}」`);
    if (!parts.length && this.planned) parts.push(`预计发帖账号「${labelText(this.planned.accountLabel)}」`);
    return [...parts, message].join(" · ");
  }
}

// 旧任务只存了账号 ID。仅按有凭据的发布回执补全，不用当前默认账号猜测历史。
export function taskPostingInfo(task: Pick<Task, "type" | "payload" | "result" | "message" | "status">) {
  if (!["auto_publish", "channel_publish", "upload_asset"].includes(task.type)
    || /^(预计|尝试)?发帖账号「/.test(task.message || "")) return;
  const result = (task.result || {}) as Record<string, unknown>;
  const payload = (task.payload || {}) as Record<string, unknown>;
  const checkpoint = payload.checkpoint as { publication?: unknown } | undefined;
  const published = task.type === "upload_asset"
    ? [...(Array.isArray(result.channel) ? result.channel : [result.channel]), ...completedUploads(payload)]
    : [result, checkpoint?.publication];
  const receipts = published.map(receipt).filter((r): r is Receipt => !!r);
  const attempt = task.status === "success" ? undefined : receipt(result.lastPublishAttempt);
  const planned = receipts.length || attempt ? undefined
    : task.type === "upload_asset" ? uploadPlan(payload) : receipt(payload.plannedAccount);
  if (!receipts.length && !attempt && !planned) return;
  return { receipts, attempt, planned };
}

export function withPostingInfo(message: string, info: NonNullable<ReturnType<typeof taskPostingInfo>>, names: Map<string, string>) {
  const resolve = (item?: Receipt) => {
    const accountLabel = item?.accountLabel || (item && names.get(item.accountId));
    return item && accountLabel ? { accountId: item.accountId, accountLabel } : undefined;
  };
  const trace = new PostingTrace(info.receipts.length || info.attempt ? undefined : resolve(info.planned));
  for (const item of info.receipts) trace.record(resolve(item));
  trace.attempt = resolve(info.attempt);
  return trace.message(message);
}
