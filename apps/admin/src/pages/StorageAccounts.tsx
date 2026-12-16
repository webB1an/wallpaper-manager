import { useEffect, useRef, useState } from "react";
import { Alert, Button, Form, Input, Modal, Popconfirm, Select, Space, Switch, Tabs, Tag, message } from "antd";
import { Copy } from "lucide-react";
import { request } from "../api";
import { RecordTable } from "../RecordTable";
import { copyText, providerText, taskTime } from "../format";
import { Header } from "../ui";
import type { StorageAccount } from "../types";

type AuthLink = { authUrl: string; message?: string; flow?: "baidu" };

function isBaiduAuthLink(link: AuthLink) {
  if (link.flow !== "baidu" || typeof link.authUrl !== "string") return false;
  try {
    const url = new URL(link.authUrl);
    return url.protocol === "https:" && !url.username && !url.password && !url.port
      && (url.hostname === "baidu.com" || url.hostname.endsWith(".baidu.com"));
  } catch {
    return false;
  }
}

function authErrorText(error: unknown, fallback: string) {
  const text = error instanceof Error ? error.message.trim() : "";
  // 授权链接和凭证不能随 CLI 或网络错误回显。
  if (!text || text.length > 160 || !/[\u4e00-\u9fff]/.test(text) || /https?:|[=?&]|token|cookie|secret|bearer/i.test(text)) return fallback;
  return text;
}

export function StorageAccounts() {
  const [items, setItems] = useState<StorageAccount[]>([]);
  const [activeTab, setActiveTab] = useState("accounts");
  const [form] = Form.useForm();
  const [authTarget, setAuthTarget] = useState<StorageAccount | null>(null);
  const [authUrl, setAuthUrl] = useState("");
  const [authError, setAuthError] = useState("");
  const [loadingAuth, setLoadingAuth] = useState<"start" | "finish" | null>(null);
  const authRequest = useRef<AbortController | null>(null);
  const isBaidu = authTarget?.provider === "baidu";
  const [renameTarget, setRenameTarget] = useState<{ id: string; label: string } | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [busy, setBusy] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState("");
  const load = () => request<StorageAccount[]>("/api/admin/storage-accounts")
    .then(accounts => { setItems(accounts); setLoaded(true); setLoadError(""); })
    .catch(() => setLoadError("网盘账号加载失败，请刷新重试"));
  const update = async (key: string, action: () => Promise<void>) => {
    if (busy || authTarget) return;
    setBusy(key);
    try { await action(); } catch (error) {
      message.error(authErrorText(error, "网盘账号操作失败，请检查后重试"));
    } finally { setBusy(""); }
  };
  useEffect(() => { void load(); }, []);

  useEffect(() => () => authRequest.current?.abort(), []);

  const closeAuth = () => {
    authRequest.current?.abort();
    authRequest.current = null;
    setLoadingAuth(null);
    setAuthTarget(null);
    setAuthUrl("");
    setAuthError("");
  };

  const requestAuth = async (account: StorageAccount, phase: "start" | "finish", code?: string) => {
    if (authRequest.current) return;
    const controller = new AbortController();
    authRequest.current = controller;
    setLoadingAuth(phase);
    setAuthError("");
    const baidu = account.provider === "baidu";
    const init = { method: "POST", signal: controller.signal };
    try {
      const result = phase === "start"
        ? await request<AuthLink | StorageAccount>(`/api/admin/storage-accounts/${account.id}/auth/start`, {
          ...init, body: baidu ? JSON.stringify({ confirmed: true }) : undefined,
        })
        : await request<StorageAccount>(`/api/admin/storage-accounts/${account.id}/auth/finish`, {
          ...init, body: JSON.stringify(baidu ? {} : { code }),
        });
      if (controller.signal.aborted) return;
      if ("authUrl" in result) {
        if (phase !== "start" || !result.authUrl || (baidu && !isBaiduAuthLink(result))) {
          throw new Error("授权链接无效，请重新获取。");
        }
        setAuthUrl(result.authUrl);
        return;
      }
      if (result.id !== account.id || result.provider !== account.provider) throw new Error("账号信息不匹配，请刷新后重试。");
      setItems((current) => current.map((item) => item.id === account.id ? result : item));
      if (result.lastProbeOk !== true) {
        throw new Error("账号探活未通过，请确认登录后重试。");
      }
      message.success(phase === "start" ? "账号已授权" : "网盘账号授权完成");
      closeAuth();
    } catch (error) {
      if (controller.signal.aborted) return;
      const detail = authErrorText(error, phase === "start" ? "获取授权链接失败，请重试。" : "检查登录失败，请确认已完成授权后重试。");
      if (!baidu && phase === "start") {
        message.error(detail);
        closeAuth();
      } else {
        setAuthError(detail);
      }
    } finally {
      if (authRequest.current === controller) {
        authRequest.current = null;
        setLoadingAuth(null);
      }
    }
  };

  const openAuth = (account: StorageAccount) => {
    if (busy || authTarget || authRequest.current) return;
    setAuthTarget(account);
    if (account.provider === "quark") void requestAuth(account, "start");
  };

  const probe = (account: StorageAccount) => update(account.id, async () => {
    const result = await request<StorageAccount>(`/api/admin/storage-accounts/${account.id}/probe`, { method: "POST" });
    setItems(rows => rows.map(row => row.id === result.id ? result : row));
    if (result.lastProbeOk === true) message.success("探活通过，账号可用");
    else message.warning("探活未通过，请查看最近探活结果");
  });
  const openRename = (account: StorageAccount) => {
    setRenameTarget({ id: account.id, label: account.label });
    setRenameValue(account.label);
  };
  const submitRename = async () => {
    if (!renameTarget) return;
    const label = renameValue.trim();
    if (!label) {
      message.warning("账号名称不能为空");
      return;
    }
    await update("rename", async () => {
      await request(`/api/admin/storage-accounts/${renameTarget.id}`, { method: "PATCH", body: JSON.stringify({ label }) });
      message.success("账号名称已更新");
      setRenameTarget(null);
      await load();
    });
  };
  const openCreateAccount = (provider: StorageAccount["provider"]) => {
    form.setFieldsValue({ provider, isDefault: false });
    setActiveTab("new");
  };
  const storageReadiness = ([
    { provider: "quark" as const, title: "夸克主源", description: "默认上传与分享源" },
    { provider: "baidu" as const, title: "百度备用源", description: "备用同步与短链入库" },
  ]).map((item) => {
    const accounts = items.filter((account) => account.provider === item.provider);
    const defaultAccount = accounts.find((account) => account.isDefault);
    const usable = defaultAccount?.lastProbeOk === true;
    return { ...item, accounts, defaultAccount, usable };
  });

  return (
    <section>
      <Header title="网盘账号" subtitle="百度和夸克都在管理端页面完成授权，支持多账号并按网盘类型设置默认同步账号。" />
      {loadError && <Alert type="error" className="page-alert" title={loadError} action={<Button onClick={load}>刷新</Button>} />}
      <div className="storage-readiness">
        {storageReadiness.map((item) => (
          <div key={item.provider} className={`storage-readiness-card${item.defaultAccount && item.usable ? " is-ready" : ""}`}>
            <div>
              <strong>{item.title}</strong>
              <span>{item.description}</span>
            </div>
            {loaded && <div className="storage-readiness-meta">
              <Tag color={item.usable ? "green" : "gold"}>{item.defaultAccount ? `默认：${item.defaultAccount.label}` : "缺默认账号"}</Tag>
              <Tag color={item.usable ? "green" : item.accounts.length ? "gold" : "default"}>{item.accounts.length ? `${item.accounts.length} 个账号` : "未新增"} · {item.usable ? "已探活" : item.defaultAccount?.lastProbeOk === false ? "探活未通过" : "待探活"}</Tag>
            </div>}
            <Button size="small" type={item.defaultAccount && item.usable ? "default" : "primary"} onClick={() => openCreateAccount(item.provider)}>
              新增{providerText(item.provider)}账号
            </Button>
          </div>
        ))}
      </div>
      <Tabs activeKey={activeTab} onChange={setActiveTab} items={[
        {
          key: "accounts",
          label: "账号列表",
          children: <>
            {loaded && !items.length && (
              <Alert
                className="page-alert"
                type="warning"
                showIcon
                title="还没有网盘账号"
                description="新增百度或夸克账号后，在管理端页面完成授权并设为默认，上传处理才会使用对应账号同步网盘。"
                action={<Button size="small" type="primary" onClick={() => setActiveTab("new")}>新增账号</Button>}
              />
            )}
            {(!!items.length || (!loaded && !loadError)) && <RecordTable<StorageAccount> rowKey="id" loading={!loaded} dataSource={items} columns={[
              { title: "网盘账号", width: "24%", render: (_, row) => <div>
                <strong>{row.label}</strong>
                <small>{providerText(row.provider)} {row.isDefault && <Tag color="gold">默认</Tag>}</small>
              </div> },
              { title: "授权账号", width: "17%", dataIndex: "accountName", render: (value) => value || <span className="muted-text">未识别</span> },
              {
                title: "最近探活",
                render: (_, row) => <div>
                  {row.lastProbeOk == null
                    ? <Tag>{row.lastProbeAt ? "状态未知" : "未探活"}</Tag>
                    : row.lastProbeOk ? <Tag color="green">可用</Tag> : <Tag color="red">不可用</Tag>}
                  {row.lastProbeAt && <small>{taskTime(row.lastProbeAt)}</small>}
                  {row.lastProbeMessage && <small>{row.lastProbeMessage}</small>}
                </div>,
              },
              {
                title: "操作",
                width: "32%",
                render: (_, row) => <Space wrap>
                  <Button size="small" loading={loadingAuth === "start" && authTarget?.id === row.id} type={row.lastProbeOk === true ? "default" : "primary"} disabled={!!busy || !!authTarget} onClick={() => openAuth(row)}>授权</Button>
                  <Button size="small" loading={busy === row.id} disabled={!!busy || !!authTarget} onClick={() => probe(row)}>探活</Button>
                  {!row.isDefault && <Button size="small" disabled={!!busy || !!authTarget} onClick={() => update("default", async () => {
                    await request(`/api/admin/storage-accounts/${row.id}/default`, { method: "POST" });
                    await load();
                  })}>设为默认</Button>}
                  <Button size="small" disabled={!!busy || !!authTarget} onClick={() => openRename(row)}>改名</Button>
                  <Popconfirm title="删除这个网盘账号？" description="未使用账号会直接移除；已有资源链接的账号会被停用并清理授权文件，资源链接不会被删除。" okText="删除" cancelText="取消" styles={{ root: { maxWidth: "min(360px, calc(100vw - 24px))" } }} onConfirm={() => update("delete", async () => {
                    await request(`/api/admin/storage-accounts/${row.id}`, { method: "DELETE" });
                    message.success("网盘账号已删除");
                    await load();
                  })}>
                    <Button size="small" disabled={!!busy || !!authTarget} danger>删除</Button>
                  </Popconfirm>
                </Space>,
              },
            ]} />}
          </>,
        },
        {
          key: "new",
          label: "新增账号",
          children: <Form form={form} layout="vertical" className="form-grid" initialValues={{ provider: "quark", isDefault: false }} onFinish={values => update("create", async () => {
            await request("/api/admin/storage-accounts", { method: "POST", body: JSON.stringify(values) });
            form.resetFields();
            await load();
            setActiveTab("accounts");
            message.success("网盘账号已创建，请继续授权");
          })}>
            <Alert className="page-alert" type="info" showIcon title="每种网盘的第一个账号会自动设为默认。每个账号使用独立授权态，上传时可以临时选择账号。" />
            <Form.Item label="网盘类型" name="provider" rules={[{ required: true }]}>
              <Select options={[
                { value: "quark", label: "夸克" },
                { value: "baidu", label: "百度" },
              ]} />
            </Form.Item>
            <Form.Item label="账号名称" name="label" rules={[{ required: true }]}><Input placeholder="例如：夸克主号、百度备用号" /></Form.Item>
            <Form.Item label="设为默认" name="isDefault" valuePropName="checked"><Switch /></Form.Item>
            <Button htmlType="submit" loading={busy === "create"} type="primary">保存账号</Button>
          </Form>,
        },
      ]} />
      <Modal
        title="修改账号名称"
        open={Boolean(renameTarget)}
        onCancel={() => setRenameTarget(null)}
        onOk={submitRename}
        confirmLoading={busy === "rename"}
        okText="保存"
        cancelText="取消"
      >
        <Form layout="vertical">
          <Form.Item label="账号名称" required>
            <Input value={renameValue} onChange={(event) => setRenameValue(event.target.value)} placeholder="输入新的账号名称" />
          </Form.Item>
        </Form>
      </Modal>
      <Modal
        title={authTarget ? `${providerText(authTarget.provider)}账号授权 · ${authTarget.label}` : "网盘账号授权"}
        open={Boolean(authTarget && (isBaidu || authUrl))}
        onCancel={closeAuth}
        footer={null}
        destroyOnHidden
        centered
      >
        {authError && <Alert className="modal-alert" type="error" showIcon title={authError} />}
        {authTarget && isBaidu && !authUrl && <>
          <Alert className="modal-alert" type="warning" showIcon title="百度网盘授权安全须知" description={<>
            <p>本服务将使用百度网盘上传、下载和分享壁纸。请核对授权页面的账号及权限，仅在可信设备和网络上操作，并备份重要数据。</p>
            <p>请勿在对话或公开仓库中透露授权链接或凭证。使用公共设备后，请退出登录并清除授权。不再使用时，可注销授权。</p>
          </>} />
          <Space wrap>
            <Button onClick={closeAuth}>取消</Button>
            <Button type="primary" loading={loadingAuth === "start"} onClick={() => requestAuth(authTarget, "start")}>已阅读，继续授权</Button>
          </Space>
        </>}
        {authTarget && authUrl && <>
          <Alert
            className="modal-alert"
            type="info"
            showIcon
            title={isBaidu ? "在新窗口完成百度授权后，回到这里检查登录。" : "打开授权链接后，把页面返回的授权码或完整回调 URL 粘贴到下面。"}
            description={isBaidu ? "请核对百度账号，勿向他人转发链接。链接失效时可重新获取。" : undefined}
          />
          <Space className="toolbar" wrap>
            <Button disabled={Boolean(loadingAuth)} onClick={() => window.open(authUrl, "_blank", "noopener,noreferrer")}>打开授权链接</Button>
            <Button disabled={Boolean(loadingAuth)} icon={<Copy size={14} />} onClick={() => copyText(authUrl, "授权链接已复制").catch(() => message.error("复制失败，请直接打开授权链接。"))}>复制链接</Button>
          </Space>
          {isBaidu ? <div>
            <Space wrap>
              <Button type="primary" loading={loadingAuth === "finish"} onClick={() => requestAuth(authTarget, "finish")}>我已授权，检查登录</Button>
              <Button disabled={Boolean(loadingAuth)} onClick={() => { setAuthUrl(""); setAuthError(""); }}>重新获取链接</Button>
              <Button onClick={closeAuth}>取消</Button>
            </Space>
          </div> : <>
            <code className="auth-url">{authUrl}</code>
            <Form layout="vertical" onFinish={(values: { code: string }) => requestAuth(authTarget, "finish", values.code)}>
              <Form.Item label="授权码 / 回调 URL" name="code" rules={[{ required: true, message: "请粘贴授权码或回调 URL" }]}>
                <Input.TextArea rows={3} placeholder="粘贴授权后得到的 code、授权码或完整回调 URL" />
              </Form.Item>
              <Button htmlType="submit" type="primary" loading={loadingAuth === "finish"}>完成授权</Button>
            </Form>
          </>}
        </>}
      </Modal>
    </section>
  );
}
