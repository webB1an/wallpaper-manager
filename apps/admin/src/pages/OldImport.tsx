import { useState } from "react";
import { Alert, Button, Input, Modal, Select, Space, Statistic, Tabs, message } from "antd";
import { Search } from "lucide-react";
import { request } from "../api";
import { useAdminQuery } from "../useAdminQuery";
import { RecordTable } from "../RecordTable";
import { Header, StatusTag } from "../ui";
import type { ImportPreview, ImportRecord, ImportStats } from "../types";

export function OldImport() {
  const [preview, setPreview] = useState<ImportPreview[]>([]);
  const [status, setStatus] = useState("needs_review");
  const [keyword, setKeyword] = useState("");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [tab, setTab] = useState("records");
  const [busy, setBusy] = useState("");
  const { data: stats, error: statsError, refresh: refreshStats } = useAdminQuery<ImportStats>("/api/admin/imports/old-covers/stats");
  const params = new URLSearchParams({ page: String(page), pageSize: "50", status, keyword: search });
  const { data: records, error, loading, refresh } = useAdminQuery<{ list: ImportRecord[]; total: number }>(`/api/admin/imports/old-covers/records?${params}`);
  const filter = () => { setPage(1); setSearch(keyword.trim()); refresh(); };
  const reload = () => { refreshStats(); refresh(); };
  const run = async (action: "preview" | "import" | "classify") => {
    if (busy) return;
    setBusy(action);
    try {
      if (action === "preview") {
        setPreview(await request<ImportPreview[]>("/api/admin/imports/old-covers/preview?limit=30"));
        setTab("preview");
        return;
      }
      if (action === "import") {
        const result = await request<{ imported: number; pending: number }>("/api/admin/imports/old-covers/run?limit=100", { method: "POST" });
        Modal.success({ title: "迁移任务完成", content: `已导入 ${result.imported} 条，待确认 ${result.pending} 条。` });
      } else {
        const result = await request<{ classified: number; rejected: number; failed: number }>("/api/admin/imports/old-covers/classify?limit=50", { method: "POST" });
        Modal.success({ title: "AI 重识别完成", content: `已分类 ${result.classified} 条，拦截 ${result.rejected} 条，失败 ${result.failed} 条。` });
      }
      setTab("records");
      reload();
    } catch (error) {
      message.error(error instanceof Error ? error.message : "操作失败，请稍后重试");
    } finally { setBusy(""); }
  };
  return (
    <section>
      <Header title="老封面迁移" subtitle="复制老站封面，用旧资源名匹配规则关联网盘链接，分类和标签重新 AI 识别。" />
      {stats && (
        <div className="stat-grid">
          <Statistic title="已匹配封面" value={stats.imports.matched || 0} />
          <Statistic title="待复核封面" value={stats.imports.needs_review || 0} />
          <Statistic title="已上架旧资源" value={stats.wallpapers.published} />
          <Statistic title="AI 拦截旧资源" value={stats.wallpapers.rejected} />
        </div>
      )}
      {statsError && <Alert className="page-alert" type="error" showIcon title={statsError} />}
      <Space className="toolbar">
        <Button disabled={!!busy} loading={busy === "preview"} onClick={() => run("preview")}>预览前 30 条</Button>
        <Button type="primary" disabled={!!busy} loading={busy === "import"} onClick={() => run("import")}>导入前 100 条</Button>
        <Button disabled={!!busy} loading={busy === "classify"} onClick={() => run("classify")}>AI 重识别 50 条</Button>
        <Button disabled={!!busy} loading={loading} onClick={reload}>刷新</Button>
      </Space>
      <Tabs activeKey={tab} onChange={setTab} items={[
        {
          key: "records",
          label: "迁移记录",
          children: <>
            <Space className="toolbar">
              <Select style={{ width: 138 }} aria-label="迁移状态" value={status} onChange={(value) => { setStatus(value); setPage(1); }} options={[
                { value: "", label: "全部状态" },
                { value: "needs_review", label: "待复核" },
                { value: "matched", label: "已匹配" },
                { value: "classify_failed", label: "识别失败" },
              ]} />
              <Input prefix={<Search size={16} />} placeholder="搜索封面或资源名" value={keyword} onChange={(event) => setKeyword(event.target.value)} onPressEnter={filter} />
              <Button onClick={filter}>筛选</Button>
            </Space>
            {error && <Alert className="page-alert" type="error" showIcon title={error} />}
            <RecordTable<ImportRecord>
              rowKey="id"
              loading={loading}
              dataSource={records?.list}
              pagination={{ total: records?.total, pageSize: 50, current: page, onChange: setPage }}
              columns={[
              { title: "状态", dataIndex: "status", width: 120, render: (value) => <StatusTag status={value} /> },
              { title: "封面文件", dataIndex: "coverFileName" },
              { title: "候选标题", dataIndex: "candidateTitle" },
              { title: "匹配资源", render: (_, row) => row.oldResourceName || "-" },
              { title: "置信度", dataIndex: "confidence", width: 100, render: (value) => Number(value).toFixed(2) },
              { title: "说明", dataIndex: "message" },
            ]} />
          </>,
        },
        {
          key: "preview",
          label: "规则预览",
          children: <RecordTable rowKey="coverFileName" dataSource={preview} columns={[
            { title: "封面文件", dataIndex: "coverFileName" },
            { title: "候选标题", dataIndex: "candidateTitle" },
            { title: "匹配置信度", dataIndex: "confidence", render: (value) => Number(value).toFixed(2) },
            { title: "匹配资源", render: (_, row) => row.matched?.name || "-" },
          ]} />,
        },
      ]} />
    </section>
  );
}
