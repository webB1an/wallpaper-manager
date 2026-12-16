import { useState } from "react";
import { Alert, Button, Input, Space, Tag } from "antd";
import { useAdminQuery } from "../useAdminQuery";
import { taskTime } from "../format";
import { RecordTable } from "../RecordTable";
import { Header } from "../ui";
import type { SearchLogItem } from "../types";

export function SearchLogs() {
  const [page, setPage] = useState(1);
  const [keyword, setKeyword] = useState("");
  const [search, setSearch] = useState("");
  const pageSize = 20;
  const params = new URLSearchParams({ page: String(page), pageSize: String(pageSize) });
  if (search) params.set("keyword", search);
  const { data, loading, error, refresh } = useAdminQuery<{ list: SearchLogItem[]; total: number }>(`/api/admin/search-logs?${params}`);
  return (
    <section>
      <Header title="搜索日志" subtitle="查看小程序用户搜索内容与是否有匹配结果。" />
      <Space className="toolbar">
        <Input.Search
          allowClear
          placeholder="按搜索词筛选"
          value={keyword}
          onChange={(event) => setKeyword(event.target.value)}
          onSearch={value => { setSearch(value.trim()); setPage(1); refresh(); }}
          style={{ width: 260 }}
        />
        <Button loading={loading} onClick={refresh}>刷新</Button>
        <Tag color="gold">共 {data?.total ?? "—"} 条</Tag>
      </Space>
      {error && <Alert className="page-alert" type="error" showIcon title={error} />}
      <RecordTable<SearchLogItem>
        rowKey="id"
        loading={loading}
        dataSource={data?.list}
        pagination={{ total: data?.total, pageSize, current: page, showSizeChanger: false }}
        onChange={(pagination) => {
          const nextPage = Number(pagination.current || 1);
          setPage(nextPage);
        }}
        columns={[
          { title: "搜索内容", dataIndex: "keyword", render: (value: string) => <strong>{value}</strong> },
          { title: "匹配结果", width: 116, dataIndex: "hasResult", render: (value: boolean) => (value ? <Tag color="success">有数据</Tag> : <Tag color="red">无数据</Tag>) },
          { title: "结果数", width: 88, dataIndex: "resultCount" },
          { title: "用户", dataIndex: "openid", render: (value: string | null | undefined) => (value ? <span>{value}</span> : "-") },
          { title: "时间", dataIndex: "createdAt", width: 194, render: taskTime },
        ]}
      />
    </section>
  );
}
