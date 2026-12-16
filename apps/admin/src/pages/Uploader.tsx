import { useEffect, useState } from "react";
import { Alert, Button, Form, Input, Select, Space, Switch, Tag, Upload, message } from "antd";
import type { UploadFile, UploadProps } from "antd";
import { UploadCloud } from "lucide-react";
import { API, request } from "../api";
import { copyText, providerText, sensitiveFlagText, uploadErrorMessage } from "../format";
import { Header } from "../ui";
import type { ChannelAccount, StorageAccount, SystemSettings, Wallpaper } from "../types";
import "./Uploader.css";

export function Uploader() {
  const [autoProcess, setAutoProcess] = useState(true);
  const [autoPublish, setAutoPublish] = useState(false);
  const [defaultChannelReady, setDefaultChannelReady] = useState(false);
  const [channelAccounts, setChannelAccounts] = useState<ChannelAccount[]>([]);
  const [channelAccountId, setChannelAccountId] = useState<string>();
  const [storageAccounts, setStorageAccounts] = useState<StorageAccount[]>([]);
  const [quarkAccountId, setQuarkAccountId] = useState<string>();
  const [baiduAccountId, setBaiduAccountId] = useState<string>();
  const [fileList, setFileList] = useState<UploadFile[]>([]);
  const [batchUploading, setBatchUploading] = useState(false);
  const [manualTags, setManualTags] = useState<string[]>([]);
  const [manualTitle, setManualTitle] = useState("");
  const [loadError, setLoadError] = useState(false);
  const [ready, setReady] = useState(false);
  const [reload, setReload] = useState(0);
  const [uploadError, setUploadError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setLoadError(false);
    Promise.all([
      request<SystemSettings>("/api/admin/settings", { signal }),
      request<ChannelAccount[]>("/api/admin/channels", { signal }),
      request<StorageAccount[]>("/api/admin/storage-accounts", { signal }),
    ])
      .then(([settings, accounts, storage]) => {
        if (signal.aborted) return;
        const hasDefaultChannel = accounts.some((account) => account.isDefault);
        const preferredChannel = accounts.find((account) => account.isDefault) || accounts[0];
        setDefaultChannelReady(hasDefaultChannel);
        setAutoProcess(settings.defaultAutoProcess);
        setAutoPublish(settings.defaultAutoPublish && Boolean(preferredChannel));
        setChannelAccounts(accounts);
        setChannelAccountId(preferredChannel?.id);
        setStorageAccounts(storage);
        setReady(true);
      })
      .catch(() => { if (!signal.aborted) setLoadError(true); });
    return () => controller.abort();
  }, [reload]);
  const autoPublishDisabled = !autoProcess || !channelAccounts.length;
  const willPublish = !autoPublishDisabled && autoPublish;
  const selectedChannel = channelAccounts.find(account => account.id === channelAccountId);
  const quarkAccounts = storageAccounts.filter((account) => account.provider === "quark");
  const baiduAccounts = storageAccounts.filter((account) => account.provider === "baidu");
  const hasAnyStorageAccount = Boolean(quarkAccounts.length || baiduAccounts.length);
  const uploadDisabled = !ready || batchUploading || (autoProcess && !hasAnyStorageAccount);
  const selectedStorageData = {
    autoProcess: String(autoProcess),
    autoPublish: String(willPublish),
    tags: manualTags.join(","),
    title: manualTitle.trim(),
    ...(willPublish && channelAccountId ? { channelAccountId } : {}),
    ...(quarkAccountId ? { quarkAccountId } : {}),
    ...(baiduAccountId ? { baiduAccountId } : {}),
  };
  const props: UploadProps = {
    name: "files",
    multiple: true,
    accept: "image/jpeg,image/png,image/webp,image/gif,image/avif,video/mp4,video/quicktime,video/webm",
    action: `${API}/api/admin/uploads`,
    headers: { Authorization: `Bearer ${localStorage.getItem("wm_token") || ""}` },
    data: selectedStorageData,
    disabled: uploadDisabled,
    fileList,
    listType: "picture",
    beforeUpload: () => false,
    onChange({ fileList: next }) {
      setFileList(next);
      if (!next.some(file => file.status === "error")) setUploadError("");
    },
  };
  const sendOneRequest = async (sendFiles: UploadFile[], token: string) => {
    const form = new FormData();
    for (const file of sendFiles) {
      if (file.originFileObj) form.append("files", file.originFileObj);
    }
    for (const [key, value] of Object.entries(selectedStorageData)) {
      form.append(key, value);
    }
    const response = await fetch(`${API}/api/admin/uploads`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || body.code !== 200) {
      throw new Error(uploadErrorMessage(body));
    }
    return body;
  };
  const pending = fileList.filter(file => file.originFileObj && !file.status);
  const done = fileList.filter(file => file.status === "done").length;
  const failed = fileList.filter(file => file.status === "error").length;
  const startUpload = async () => {
    if (uploadDisabled || !pending.length) return;
    const token = localStorage.getItem("wm_token");
    // 每个请求分别显示结果。前一组成功后，即使后续视频失败也不能提示重传整批。
    const images = pending.filter(file => file.originFileObj?.type.startsWith("image/"));
    const videos = pending.filter(file => !file.originFileObj?.type.startsWith("image/"));
    const groups = [...(images.length ? [images] : []), ...videos.map(video => [video])];
    setBatchUploading(true);
    try {
      for (const group of groups) {
        if (!token || localStorage.getItem("wm_token") !== token) {
          message.warning("登录状态已变化，已停止提交后续文件");
          return;
        }
        const ids = new Set(group.map(file => file.uid));
        const mark = (status: UploadFile["status"], error?: unknown) =>
          setFileList(prev => prev.map(item => ids.has(item.uid) ? { ...item, status, error } : item));
        mark("uploading");
        try {
          await sendOneRequest(group, token);
          mark("done");
        } catch (error) {
          mark("error", error);
          setUploadError(error instanceof Error ? error.message : "上传请求失败");
          return;
        }
      }
      message.success(autoProcess ? `已上传 ${pending.length} 张并加入处理队列` : `已上传 ${pending.length} 张为草稿`);
    } finally {
      setBatchUploading(false);
    }
  };
  return (
    <section className="upload-page">
      <Header title="批量上传" subtitle="本次设置仅用于这批壁纸。静态图合并上传，动态壁纸逐个上传。" />
      {loadError && <Alert type="error" title="上传配置加载失败，请重新加载后再选择文件" showIcon action={<Button onClick={() => setReload(value => value + 1)}>重新加载</Button>} />}
      {!ready && !loadError && <div role="status">正在读取上传配置…</div>}
      {ready && <div className="upload-workspace">
        <fieldset className="upload-settings" disabled={batchUploading}>
          <h2>处理与发布</h2>
          <div className="upload-options">
            <span>上传后自动处理</span>
            <Switch
              aria-label="上传后自动处理" disabled={batchUploading}
              checked={autoProcess}
              onChange={(checked) => {
                setAutoProcess(checked);
                if (!checked) setAutoPublish(false);
              }}
            />
          </div>
          <div className="upload-options upload-tags-options">
            <span>手动标签（可选，AI 标签将追加在其后）</span>
            <Select
              disabled={batchUploading}
              mode="tags"
              placeholder="输入标签后回车，多个以逗号分隔"
              value={manualTags}
              onChange={setManualTags}
              tokenSeparators={[",", "，"]}
              maxTagCount={8}
              style={{ width: 320 }}
              allowClear
            />
          </div>
          <div className="upload-options upload-tags-options">
            <span>手动标题（可选，填写后跳过 AI 识别）</span>
            <Input
              placeholder="例如：春日樱花少女"
              disabled={batchUploading}
              value={manualTitle}
              onChange={(event) => setManualTitle(event.target.value)}
              allowClear
              maxLength={40}
              style={{ width: 320 }}
            />
          </div>
          <div className="upload-options">
            <span>处理成功后自动发腾讯频道</span>
            <Switch
              aria-label="处理成功后自动发腾讯频道"
              checked={willPublish}
              onChange={setAutoPublish}
              disabled={batchUploading || autoPublishDisabled}
            />
            {!channelAccounts.length ? <Tag color="gold">未配置频道账号</Tag> : !defaultChannelReady ? <Tag color="gold">未设置默认频道账号</Tag> : null}
          </div>
          <div className="upload-options">
            <span>本次发帖频道账号</span>
            <Select
              allowClear
              placeholder={channelAccounts.length ? "使用默认频道账号" : "未配置频道账号"}
              value={channelAccountId}
              onChange={setChannelAccountId}
              disabled={batchUploading || !willPublish}
              options={channelAccounts.map((account) => ({
                value: account.id,
                label: `${account.label}${account.isDefault ? " · 默认" : ""}${account.channelName ? ` · ${account.channelName}` : ""}`,
              }))}
            />
          </div>
          <div className="upload-storage-options">
            <div>
              <span>本次夸克同步账号</span>
              <Select
                allowClear
                placeholder={quarkAccounts.length ? "使用默认夸克账号" : "未配置夸克账号"}
                value={quarkAccountId}
                onChange={setQuarkAccountId}
                disabled={batchUploading || !autoProcess || !quarkAccounts.length}
                options={quarkAccounts.map((account) => ({
                  value: account.id,
                  label: `${account.label}${account.isDefault ? " · 默认" : ""}${account.accountName ? ` · ${account.accountName}` : ""}`,
                }))}
              />
            </div>
            <div>
              <span>本次百度同步账号</span>
              <Select
                allowClear
                placeholder={baiduAccounts.length ? "使用默认百度账号" : "未配置百度账号"}
                value={baiduAccountId}
                onChange={setBaiduAccountId}
                disabled={batchUploading || !autoProcess || !baiduAccounts.length}
                options={baiduAccounts.map((account) => ({
                  value: account.id,
                  label: `${account.label}${account.isDefault ? " · 默认" : ""}${account.accountName ? ` · ${account.accountName}` : ""}`,
                }))}
              />
            </div>
          </div>
          {autoProcess && (!quarkAccounts.length || !baiduAccounts.length) ? (
            <Alert
              className="page-alert"
              type={hasAnyStorageAccount ? "warning" : "error"}
              showIcon
              title={hasAnyStorageAccount ? "网盘默认账号未配置完整" : "未配置网盘账号"}
              description={hasAnyStorageAccount
                ? "上传处理会继续执行；缺少对应网盘账号时会在任务提醒里记录同步失败。请到“网盘账号”补齐授权和默认账号配置。"
                : "自动处理至少需要一个百度或夸克账号。请先到“网盘账号”新增并授权，或关闭自动处理后先上传为草稿。"}
            />
          ) : null}
        </fieldset>
        <div className="upload-files">
          <Upload.Dragger {...props} className="upload-dragger">
            <UploadCloud size={42} />
            <h2>拖拽壁纸文件到这里</h2>
            <p>支持 JPG、PNG、WebP、GIF、AVIF、MP4、MOV、WebM。单文件默认上限 300 MB。</p>
          </Upload.Dragger>
          <div className="upload-plan" aria-live="polite">
            {!autoProcess ? "本次仅保存草稿" : !hasAnyStorageAccount ? "请先配置网盘账号，或关闭自动处理后保存草稿"
              : willPublish ? `处理成功后自动发帖 · ${selectedChannel?.label || "默认板块轮换"}`
                : "本次自动处理并上架，不发到腾讯频道"}
          </div>
          {failed > 0 && <Alert className="page-alert" type="error" showIcon title={`${failed} 个文件上传失败或结果未确认`}
            description={`${uploadError}。请先在资源库核对。继续上传只会提交尚未尝试的文件。`} />}
          <div className="upload-actions">
            {!!fileList.length && <span>已上传 {done} · 待上传 {pending.length}{failed ? ` · 需核对 ${failed}` : ""}</span>}
            {!!done && <Button disabled={batchUploading} onClick={() => setFileList(files => files.filter(file => file.status !== "done"))}>移除已完成项</Button>}
            <Button
              type="primary"
              icon={<UploadCloud size={16} />}
              disabled={uploadDisabled || !pending.length}
              loading={batchUploading}
              onClick={startUpload}
            >
              {failed && pending.length ? "继续上传" : "开始上传"}{pending.length ? `（${pending.length}）` : ""}
            </Button>
          </div>
        </div>
      </div>}
    </section>
  );
}

export function AiReviewCell({ wallpaper }: { wallpaper: Wallpaper }) {
  const analysis = wallpaper.aiAnalysis;
  if (!analysis) {
    return (
      <Space direction="vertical" size={2}>
        <Tag>未识别</Tag>
        <small>需要 AI 审核后上架</small>
      </Space>
    );
  }
  const flags = Array.isArray(analysis.sensitiveFlags) ? analysis.sensitiveFlags : [];
  return (
    <Space direction="vertical" size={2}>
      <Space wrap size={2}>
        <Tag color={analysis.safe ? "green" : "red"}>{analysis.safe ? "通过" : "已拦截"}</Tag>
        {flags.map((flag) => <Tag key={flag} color="red">{sensitiveFlagText(flag)}</Tag>)}
      </Space>
      {analysis.summary ? <small className="ai-summary">{analysis.summary}</small> : null}
    </Space>
  );
}

export function StorageLinkEditor({ wallpaper, reload }: { wallpaper: Wallpaper; reload: () => void }) {
  const [form] = Form.useForm();
  return (
    <div className="sub-panel">
      <strong>网盘链接</strong>
      <Space wrap className="link-actions">
        {wallpaper.storageLinks?.map((link) => (
          <Space key={link.id} className="link-chip" wrap>
            <Tag color={!link.isActive ? "default" : link.provider === "quark" ? "green" : "blue"}>
              {providerText(link.provider)}{link.isPrimary ? " 主链接" : ""}
            </Tag>
            <Button
              size="small"
              onClick={async () => {
                await request(`/api/admin/storage-links/${link.id}`, {
                  method: "PATCH",
                  body: JSON.stringify({ isActive: !link.isActive }),
                });
                message.success(link.isActive ? "链接已停用" : "链接已启用");
                reload();
              }}
            >
              {link.isActive ? "停用" : "启用"}
            </Button>
            {wallpaper.shortLinks
              ?.filter((shortLink) => shortLink.storageLinkId === link.id)
              .map((shortLink) => (
                <Button key={shortLink.id} size="small" type="link" onClick={() => copyText(shortLink.url)}>
                  复制短链
                </Button>
              ))}
          </Space>
        ))}
      </Space>
      <Form form={form} layout="vertical" className="storage-form" onFinish={async (values) => {
        await request(`/api/admin/wallpapers/${wallpaper.id}/storage-links`, {
          method: "POST",
          body: JSON.stringify(values),
        });
        form.resetFields();
        await reload();
        message.success("网盘链接已添加");
      }}>
        <Form.Item label="网盘" name="provider" rules={[{ required: true }]}><Select options={[
          { value: "quark", label: "夸克" },
          { value: "baidu", label: "百度" },
        ]} /></Form.Item>
        <Form.Item label="链接" name="url" rules={[{ required: true }]}><Input /></Form.Item>
        <Form.Item label="提取码" name="passcode"><Input /></Form.Item>
        <Form.Item label="设为主链接" name="isPrimary" valuePropName="checked"><Switch /></Form.Item>
        <Button htmlType="submit">添加链接</Button>
      </Form>
    </div>
  );
}
