import { useState } from "react";
import { Alert, Button, Input, Select, Space, Tag } from "antd";
import { useAdminQuery } from "../useAdminQuery";
import { taskTime } from "../format";
import { RecordTable } from "../RecordTable";
import { Header } from "../ui";
import type { PaymentOrderRow } from "../types";

export function PaymentOrders() {
  const [keyword, setKeyword] = useState("");
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState("");
  const [page, setPage] = useState(1);
  const query = new URLSearchParams({ page: String(page), keyword: search, status });
  const { data, loading, error, refresh } = useAdminQuery<{ list: PaymentOrderRow[]; total: number }>(`/api/admin/payment-orders?${query}`);
  const statuses: Record<string, { label: string; color: string }> = {
    paid: { label: "已支付 · 待发放", color: "gold" },
    delivered: { label: "已支付 · 已发放", color: "green" },
    refunded: { label: "已退款", color: "default" },
  };
  const submitSearch = () => { setSearch(keyword.trim()); setPage(1); refresh(); };
  return <section>
    <Header title="付费记录" subtitle="仅显示已支付和已退款订单。金额按原订单计，时间为北京时间。" />
    <Space className="toolbar" wrap>
      <Input placeholder="搜索订单号 / 用户 OpenID" value={keyword} onChange={(event) => setKeyword(event.target.value)} onPressEnter={submitSearch} allowClear style={{ width: 320 }} />
      <Select placeholder="全部付费状态" value={status || undefined} allowClear style={{ width: 200 }} options={Object.entries(statuses).map(([value, item]) => ({ value, label: item.label }))} onChange={(value) => { setStatus(value || ""); setPage(1); }} />
      <Button type="primary" onClick={submitSearch}>搜索</Button>
      <Button loading={loading} onClick={refresh}>刷新</Button>
      <Tag>共 {data?.total ?? "—"} 条</Tag>
    </Space>
    {error && <Alert type="error" showIcon className="page-alert" title={error} />}
    <RecordTable<PaymentOrderRow> rowKey="outTradeNo" loading={loading} dataSource={data?.list}
      locale={{ emptyText: error ? "加载失败" : "暂无符合条件的付费记录" }}
      pagination={{ current: page, pageSize: 20, total: data?.total, showSizeChanger: false, onChange: setPage }}
      columns={[
        { title: "订单号 / 用户", render: (_, row) => <div>
          <strong>{row.outTradeNo}</strong>
          <small>OpenID · {row.openid}</small>
        </div> },
        { title: "商品 / 数量", width: "18%", render: (_, row) => <div>{row.productName}<small>数量 {row.buyQuantity}</small></div> },
        { title: "订单金额", dataIndex: "totalFee", width: 102, render: (value: number) => `¥${(value / 100).toFixed(2)}` },
        { title: "状态", dataIndex: "status", width: 146, render: (value: string) => <Tag color={statuses[value]?.color}>{statuses[value]?.label || value}</Tag> },
        { title: "订单时间", width: 225, render: (_, row) => <div>
          <div>支付 {taskTime(row.paidAt || undefined)}</div>
          <small>发放 {taskTime(row.deliveredAt || undefined)}</small>
          <small>下单 {taskTime(row.createdAt)}</small>
        </div> },
      ]} />
  </section>;
}
