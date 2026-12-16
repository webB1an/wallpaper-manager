import { useState } from "react";
import { Alert, Button, Form, Image, Input, Modal, Select, Space, Tag, message } from "antd";
import { RefreshCw } from "lucide-react";
import { request } from "../api";
import { useAdminQuery } from "../useAdminQuery";
import { orientationText, requestStatusLabel, taskTime, typeText } from "../format";
import { RecordTable } from "../RecordTable";
import { Header } from "../ui";
import type { MemberWallpaperRequest } from "../types";

const statuses = ["pending", "searching", "fulfilled", "not_found", "closed"].map(value => ({ value, label: requestStatusLabel(value) }));

function ReferenceImages({ images, size }: { images?: string[]; size: number }) {
  return images?.length ? <div className="request-images">
    <Image.PreviewGroup>{images.map((url, index) => (
      <Image key={url} src={url} alt={`参考图 ${index + 1}`} width={size} height={size} style={{ objectFit: "cover", borderRadius: 5 }} />
    ))}</Image.PreviewGroup>
  </div> : "—";
}

export function MemberRequests() {
  const [status, setStatus] = useState("");
  const [editing, setEditing] = useState<MemberWallpaperRequest | null>(null);
  const [saving, setSaving] = useState(false);
  const [form] = Form.useForm();
  const { data, error, loading, refresh } = useAdminQuery<MemberWallpaperRequest[]>(`/api/admin/wallpaper-requests${status ? `?status=${status}` : ""}`);
  return (
    <section>
      <Header title="会员求图" subtitle="处理永久下载权益用户的免费求图需求，找到后关联已上架壁纸。" />
      <Space className="toolbar">
        <Select aria-label="求图状态" value={status} style={{ width: 150 }} onChange={setStatus} options={[{ value: "", label: "全部状态" }, ...statuses]} />
        <Button icon={<RefreshCw size={15} />} loading={loading} onClick={refresh}>刷新</Button>
      </Space>
      {error && <Alert type="error" showIcon className="page-alert" title={error} />}
      <RecordTable<MemberWallpaperRequest> key={status} rowKey="id" loading={loading} dataSource={data} pagination={{ pageSize: 20 }} columns={[
        { title: "主题 / 需求", render: (_, item) => <div>
          <strong>{item.subject}</strong>
          <div className="request-preview">{item.description || "（见参考图）"}</div>
          <small>{typeText(item.wallpaperType)} · {orientationText(item.orientation)}</small>
        </div> },
        { title: "参考图", width: "16%", render: (_, item) => <ReferenceImages images={item.referenceImages} size={42} /> },
        { title: "用户 / 提交", width: "24%", render: (_, item) => <div>{item.userId}<small>{taskTime(item.createdAt)}</small></div> },
        { title: "状态", width: 108, render: (_, item) => <Tag color={item.status === "pending" ? "gold" : item.status === "fulfilled" ? "green" : undefined}>{requestStatusLabel(item.status)}</Tag> },
        { title: "关联壁纸", width: "16%", render: (_, item) => item.wallpaper?.title || "—" },
        { title: "操作", width: 80, render: (_, item) => <div><Button size="small" onClick={() => setEditing(item)}>处理</Button></div> },
      ]} />
      <Modal title="处理求图需求" open={Boolean(editing)} onCancel={() => setEditing(null)} onOk={() => form.submit()}
        destroyOnHidden confirmLoading={saving} okText="保存" cancelText="取消">
        {editing && <>
          <div className="request-details">
            <strong>{editing.subject}</strong>
            <div>{editing.description || "（见参考图）"}</div>
            {editing.referenceImages?.length ? <ReferenceImages images={editing.referenceImages} size={88} /> : null}
          </div>
          <Form form={form} layout="vertical" clearOnDestroy initialValues={{ status: editing.status, adminNote: editing.adminNote || "", wallpaperId: editing.wallpaperId || "" }}
            onFinish={async values => {
              setSaving(true);
              try {
                await request(`/api/admin/wallpaper-requests/${editing.id}`, { method: "PATCH", body: JSON.stringify(values) });
                message.success("求图状态已更新");
                setEditing(null);
                refresh();
              } catch (error) {
                message.error(error instanceof Error ? error.message : "保存失败，请稍后重试");
              } finally { setSaving(false); }
            }}>
            <Form.Item label="处理状态" name="status" rules={[{ required: true }]}>
              <Select options={statuses} />
            </Form.Item>
            <Form.Item label="关联壁纸 ID" name="wallpaperId" dependencies={["status"]} tooltip="标记已收录时必填，且壁纸必须已经上架"
              rules={[({ getFieldValue }) => ({ required: getFieldValue("status") === "fulfilled", whitespace: true, message: "请关联已上架壁纸" })]}>
              <Input />
            </Form.Item>
            <Form.Item label="给用户的处理说明" name="adminNote"><Input.TextArea rows={4} maxLength={500} showCount /></Form.Item>
          </Form>
        </>}
      </Modal>
    </section>
  );
}
