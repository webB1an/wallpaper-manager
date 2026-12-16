import { useEffect, useEffectEvent, useState } from "react";
import { Alert, Button, Modal, Popconfirm, Progress, Select, Switch, Table, message } from "antd";
import { RefreshCw } from "lucide-react";
import { request } from "../api";
import { statusText, taskTime, taskTypeText } from "../format";
import { Header, StatusTag } from "../ui";
import type { TaskItem } from "../types";
import "../stack-table.css";
import "./Tasks.css";

const pageSize = 50;
const statusOptions = ["queued", "running", "success", "failed", "skipped"].map(value => ({ value, label: statusText(value) }));
const typeOptions = ["upload_asset", "ai_classify", "quark_sync", "baidu_sync", "wdbzk_sync", "channel_publish", "old_cover_import", "asset_fetch", "auto_publish"]
  .map(value => ({ value, label: taskTypeText(value) }));
type QueueData = { list: TaskItem[]; total: number };

function TaskMessage({ task }: { task: TaskItem }) {
  const { sourceLabels, message, error, result } = task;
  // 仅强调服务端写入的账号，保留原消息和同一批次的多个账号。
  const parts = message?.split(/((?:预计|尝试)?发帖账号「.*?」(?= · |$))/g);
  return (
    <div className="task-message">
      {message && <div className="task-text">{parts?.map((part, index) => index % 2 ? <strong key={index}>{part}</strong> : part)}</div>}
      {!!sourceLabels?.length && <div className="task-source">壁纸来源 <span>{sourceLabels.join("、")}</span></div>}
      {!!result?.warnings?.length && <div className="task-warning">提醒 · {result.warnings.join("；")}</div>}
      {error && <div className="task-error">错误 · {error}</div>}
      {!message && !sourceLabels?.length && !result?.warnings?.length && !error && "—"}
    </div>
  );
}

function TaskTimes({ task }: { task: TaskItem }) {
  return (
    <div className="task-times">
      <span>创建 {taskTime(task.createdAt)}</span>
      <span>更新 {taskTime(task.updatedAt)}</span>
    </div>
  );
}

export function Tasks() {
  const [data, setData] = useState<QueueData>({ list: [], total: 0 });
  const [query, setQuery] = useState({ page: 1, status: "", type: "" });
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [details, setDetails] = useState<TaskItem>();
  const [confirming, setConfirming] = useState(false);
  const [resuming, setResuming] = useState<string>();
  const [pruning, setPruning] = useState(false);

  // 弹窗或操作期间不替换当前行，也不接收之前已发出的轮询结果。
  const canPoll = useEffectEvent(() => autoRefresh && !document.hidden && !details && !confirming && !resuming && !pruning);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const params = new URLSearchParams({ ...query, page: String(query.page), pageSize: String(pageSize), view: "queue" });
    let pending = false;
    const load = async (silent = false) => {
      if (pending || (silent && !canPoll())) return;
      pending = true;
      if (!silent) setLoading(true);
      try {
        const next = await request<QueueData>(`/api/admin/tasks?${params}`, { signal });
        if (signal.aborted || (silent && !canPoll())) return;
        const lastPage = Math.max(1, Math.ceil(next.total / pageSize));
        if (query.page > lastPage) {
          setQuery({ ...query, page: lastPage });
          return;
        }
        setData(next);
        setLoadError("");
      } catch (error) {
        if (signal.aborted || (silent && !canPoll())) return;
        if (!silent) setData({ list: [], total: 0 });
        setLoadError(error instanceof Error ? error.message : "任务加载失败");
      } finally {
        pending = false;
        if (!signal.aborted && !silent) setLoading(false);
      }
    };
    void load();
    const timer = window.setInterval(() => void load(true), 5000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [query]);

  const pruneTasks = async () => {
    setPruning(true);
    try {
      const result = await request<{ days: number; removed: number; released: number; cutoff: string }>("/api/admin/tasks/prune", { method: "POST" });
      const parts = [`已清理 ${result.removed} 条超过 ${result.days} 天的任务记录`];
      if (result.released) parts.push(`${result.released} 条超过 24 小时无进展的任务已标记为失败（可重试）`);
      parts.push(`早于 ${taskTime(result.cutoff)} 的记录才会被删除`);
      message.success(parts.join("；"));
      setQuery(current => ({ ...current, page: 1 }));
    } catch (error) {
      message.error(error instanceof Error ? error.message : "清理失败");
    } finally {
      setPruning(false);
    }
  };
  const resumeTask = async (id: string, confirmMissingUploads = false) => {
    setResuming(id);
    try {
      const result = await request<{ ok: boolean; message: string }>(`/api/admin/tasks/${id}/resume`, { method: "POST", body: JSON.stringify({ confirmMissingUploads }) });
      if (result.ok) message.success(result.message); else message.warning(result.message);
      setQuery(current => ({ ...current }));
    } catch (error) { message.error(error instanceof Error ? error.message : "恢复失败"); }
    finally { setResuming(undefined); }
  };

  const confirmation = { onOpenChange: setConfirming, styles: { root: { maxWidth: "min(360px, calc(100vw - 24px))" } } };
  const renderActions = (row: TaskItem) => (
    <div className="task-actions">
      <Button type="link" size="small" onClick={() => setDetails(row)}>查看详情</Button>
      {row.status === "failed" && (row.result?.resumable || row.result?.legacyConfirmation) ? (
        <>
          {row.result.resumable && <Popconfirm {...confirmation} title={row.result.bridgeExpired ? "重新获取壁纸？" : "从已保存阶段继续？"} description={row.result.bridgeExpired ? "原桥接文件已失效，将从同一数据源重新选择并下载素材，可能更换壁纸，随后按原任务配置继续处理。" : "已完成阶段不会重跑。外部结果不明确的任务不支持此操作。"} onConfirm={() => resumeTask(row.id)}>
            <Button size="small" loading={resuming === row.id} disabled={Boolean(resuming)}>{row.result.bridgeExpired ? "重新获取壁纸" : "从失败阶段继续"}</Button>
          </Popconfirm>}
          {(row.result.legacyConfirmation || row.result.needsUploadConfirmation) && <Popconfirm {...confirmation} title="确认失败的网盘中没有上传成功的文件？" description="使用服务器原文件重新上传，跳过已完成的步骤，随后按原任务配置处理和发帖。若文件已上传，请使用继续处理或先人工核对。" onConfirm={() => resumeTask(row.id, true)}>
            <Button size="small" loading={resuming === row.id} disabled={Boolean(resuming)}>确认未上传，重新上传</Button>
          </Popconfirm>}
        </>
      ) : row.result?.expired && <span>恢复文件已过期</span>}
    </div>
  );

  return (
    <section className="task-queue">
      <Header title="任务队列" subtitle="时间均为北京时间，最后更新不代表首次失败时间。任务记录默认按创建时间保留 7 天。" />
      <div className="task-toolbar">
        <Select aria-label="任务状态" allowClear placeholder="全部状态" options={statusOptions} value={query.status || undefined}
          onChange={value => setQuery(current => ({ ...current, status: value || "", page: 1 }))} />
        <Select aria-label="任务类型" allowClear placeholder="全部类型" options={typeOptions} value={query.type || undefined}
          onChange={value => setQuery(current => ({ ...current, type: value || "", page: 1 }))} />
        <span className="task-count">共 {data.total} 条</span>
        <label className="task-auto"><Switch aria-label="自动刷新" size="small" checked={autoRefresh} onChange={setAutoRefresh} /><span>自动刷新<span className="task-auto-interval">（5 秒）</span></span></label>
        <Button icon={<RefreshCw size={15} />} loading={loading} onClick={() => setQuery({ ...query })}>刷新</Button>
        <Popconfirm
          {...confirmation}
          title="立即清理过期任务记录？"
          description="只删除已结束且早于保留期起点的任务。排队中或执行中的任务不会直接删除，超过 24 小时无进展的会先标记为失败，以便重试和后续清理。"
          okText="清理"
          cancelText="取消"
          onConfirm={pruneTasks}
        >
          <Button loading={pruning}>清理过期任务</Button>
        </Popconfirm>
      </div>
      {loadError && <Alert className="page-alert" type="error" showIcon title={`任务更新失败，请刷新重试。 ${loadError}`} />}
      <Table<TaskItem>
        className="stack-table"
        rowKey="id"
        tableLayout="fixed"
        size="middle"
        loading={loading}
        dataSource={data.list}
        pagination={{
          total: data.total, pageSize, current: query.page, showSizeChanger: false, showLessItems: true,
          onChange: page => {
            setQuery(current => ({ ...current, page }));
            window.scrollTo(0, 0);
          },
        }}
        columns={[
          { title: "任务 / 进度", width: 178, render: (_, row) => (
            <div className="task-status">
              <strong>{taskTypeText(row.type)}</strong><StatusTag status={row.status} />
              <Progress percent={row.progress} size="small" format={percent => `${percent}%`}
                status={row.status === "failed" ? "exception" : row.status === "success" ? "success" : row.status === "running" ? "active" : "normal"} />
            </div>
          ) },
          { title: "消息 / 壁纸来源", render: (_, row) => <TaskMessage task={row} /> },
          { title: "任务时间", width: 200, render: (_, row) => <TaskTimes task={row} /> },
          { title: "操作", width: 186, render: (_, row) => renderActions(row) },
        ]}
      />
      <Modal title="任务详情" open={!!details} onCancel={() => setDetails(undefined)} footer={null} width={640} centered>
        {details && <div className="task-detail">
          <div><strong>{taskTypeText(details.type)}</strong> <StatusTag status={details.status} /> {details.progress}%</div>
          <div>任务 ID · {details.id}</div>
          <TaskTimes task={details} />
          <TaskMessage task={details} />
        </div>}
      </Modal>
    </section>
  );
}
