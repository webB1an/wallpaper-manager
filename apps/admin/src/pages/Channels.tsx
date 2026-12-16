import { useEffect, useRef, useState } from "react";
import { Alert, Button, Empty, Form, Input, InputNumber, Modal, Popconfirm, Select, Space, Spin, Switch, Table, Tabs, Tag, Tooltip, message } from "antd";
import { request } from "../api";
import { taskTime } from "../format";
import { Header } from "../ui";
import type { AutoPublishBoardRow, ChannelAccount, TencentChannelOption, TencentGuildOption } from "../types";
import "../stack-table.css";
import "./Channels.css";

type BoardSource = { id: string; label: string; description: string; enabled: boolean };

function reportError(error: unknown) {
  message.error(error instanceof Error ? error.message : "操作失败，请稍后重试");
}

function parseSourceConfig(value?: string) {
  if (!value?.trim()) return {};
  const config = JSON.parse(value);
  if (!config || Array.isArray(config) || typeof config !== "object") throw new Error("请输入 JSON 对象");
  return config;
}

function BoardResult({ value }: { value?: string | null }) {
  const [expanded, setExpanded] = useState(false);
  const long = value && (value.length > 110 || value.includes("\n"));
  return (
    <div className="board-result">
      <span>最近结果</span>
      <div>
        <div className={long && !expanded ? "board-preview" : ""}>{value || "暂无记录"}</div>
        {long && <Button type="link" size="small" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? "收起" : "查看完整结果"}</Button>}
      </div>
    </div>
  );
}

export function BoardManager({ accounts }: { accounts: ChannelAccount[] }) {
  const [boards, setBoards] = useState<AutoPublishBoardRow[]>([]);
  const [sources, setSources] = useState<BoardSource[]>([]);
  const [open, setOpen] = useState(false);
  const [editingId, setEditingId] = useState<string>();
  const [busy, setBusy] = useState("");
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [form] = Form.useForm();
  const guild = Form.useWatch("guildId", form);
  const load = async () => {
    setLoading(true);
    try {
      const [rows, options] = await Promise.all([
        request<AutoPublishBoardRow[]>("/api/admin/auto-publish-boards"),
        request<BoardSource[]>("/api/admin/auto-publish-sources"),
      ]);
      setBoards(rows);
      setSources(options);
      setLoadError("");
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : "加载板块失败");
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { void load(); }, []);
  const guildOptions = Array.from(new Map(
    accounts.map((a): [string, string] => [a.guildId, a.guildName || a.guildId]),
  ), ([value, label]) => ({ value, label }));
  const channelOptions = Array.from(new Map(
    accounts.filter(a => a.guildId === guild).map((a): [string, string] => [a.channelId, a.channelName || a.channelId]),
  ), ([value, label]) => ({ value, label }));

  const change = async (key: string, action: () => Promise<void>) => {
    setBusy(key);
    try { await action(); } catch (error) { reportError(error); } finally { setBusy(""); }
  };
  const disabled = !!busy || loading || !!loadError;
  const runBoard = (id: string) => change("run-" + id, async () => {
    const result = await request<{ ok: boolean; message: string }>(`/api/admin/auto-publish-boards/${id}/run`, { method: "POST" });
    if (result.ok) message.success(result.message); else message.warning(result.message);
    await load();
  });
  const edit = (row?: AutoPublishBoardRow) => {
    setEditingId(row?.id);
    form.resetFields();
    if (row) {
      const config = Object.fromEntries(Object.entries(row.sourceConfig || {}).filter(([key]) => key !== "sources" && key !== "lastSource"));
      form.setFieldsValue({
        guildId: row.guildId, channelId: row.channelId, sources: row.sources?.length ? row.sources : [row.source],
        intervalHours: row.intervalHours, enabled: row.enabled, sourceConfig: Object.keys(config).length ? JSON.stringify(config, null, 2) : "",
      });
    }
    setOpen(true);
  };
  const save = (values: { guildId: string; channelId: string; sources: string[]; enabled: boolean; intervalHours: number; sourceConfig?: string }) => change("save", async () => {
    const account = accounts.find(a => a.guildId === values.guildId && a.channelId === values.channelId);
    if (!editingId && !account) throw new Error("请选择已有频道账号对应的板块");
    const body = {
      ...(!editingId && account ? { guildId: account.guildId, guildName: account.guildName, channelId: account.channelId, channelName: account.channelName } : {}),
      intervalHours: values.intervalHours, enabled: values.enabled, sources: values.sources, sourceConfig: parseSourceConfig(values.sourceConfig),
    };
    await request(editingId ? `/api/admin/auto-publish-boards/${editingId}` : "/api/admin/auto-publish-boards", {
      method: editingId ? "PATCH" : "POST", body: JSON.stringify(body),
    });
    message.success("已保存");
    setOpen(false);
    await load();
  });

  return (
    <div className="board-manager">
      <div className="board-toolbar">
        <span>{boards.length} 个板块 · 已启用 {boards.filter(row => row.enabled).length} 个</span>
        <Space wrap>
          <Button type="primary" disabled={disabled || !accounts.length} onClick={() => edit()}>新增自动发帖板块</Button>
          <Button loading={loading} disabled={!!busy} onClick={load}>刷新</Button>
        </Space>
      </div>
      {loadError && <Alert type="error" showIcon title={loadError} className="page-alert" />}
      {!accounts.length && <Alert type="warning" showIcon title="请先新增频道账号，再设置自动发帖板块。" className="page-alert" />}
      <Spin spinning={loading}>
        <div className="board-list">
          {!boards.length && !loading && !loadError && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无自动发帖板块" />}
          {boards.map(row => {
            const members = accounts.filter(a => a.guildId === row.guildId && a.channelId === row.channelId);
            const name = row.channelName || members[0]?.channelName || row.channelId;
            const eligible = members.filter(a => a.autoPublish && !a.unavailableAt).length;
            const selected = row.sources?.length ? row.sources : [row.source];
            return (
              <article key={row.id} className="board-card">
                <div className="board-title">
                  <div>
                    <strong>{name}</strong>
                    <span>{row.guildName || members[0]?.guildName || row.guildId}</span>
                  </div>
                  <label>
                    {row.enabled ? "已启用" : "已停用"}
                    <Switch checked={row.enabled} aria-label={`${name} 自动发帖`} disabled={disabled} loading={busy === row.id}
                      onChange={enabled => change(row.id, async () => {
                        await request(`/api/admin/auto-publish-boards/${row.id}`, { method: "PATCH", body: JSON.stringify({ enabled }) });
                        await load();
                      })} />
                  </label>
                </div>
                <div className="board-meta">
                  <span>每 {row.intervalHours} 小时</span>
                  <span className={eligible ? "" : "channel-warning"}>{eligible ? `${eligible} 个账号参与轮换` : "无可用自动发帖账号"}</span>
                  <span>上次计入周期 {row.lastRunAt ? taskTime(row.lastRunAt) : "—"}</span>
                </div>
                <div className="board-sources">
                  <span>壁纸来源</span>
                  <div>{selected.map(id => {
                    const source = sources.find(s => s.id === id);
                    return <Tag color={source?.enabled ? "green" : "default"} key={id}>{source?.label || id}{source?.enabled === false && " · 已停用"}</Tag>;
                  })}</div>
                </div>
                <BoardResult value={row.lastMessage} />
                <div className="board-actions">
                  <Popconfirm title="立即执行这个板块？" description="将按板块设置拉取壁纸并发帖。" okText="执行" cancelText="取消" disabled={disabled} onConfirm={() => runBoard(row.id)}>
                    <Button type="primary" disabled={disabled} loading={busy === "run-" + row.id}>立即执行</Button>
                  </Popconfirm>
                  <Button disabled={disabled} onClick={() => edit(row)}>修改</Button>
                  <Popconfirm title="删除这个自动发帖板块？" okText="删除" cancelText="取消" disabled={disabled} onConfirm={() => change("delete-" + row.id, async () => {
                    await request(`/api/admin/auto-publish-boards/${row.id}`, { method: "DELETE" });
                    message.success("已删除");
                    await load();
                  })}>
                    <Button danger disabled={disabled}>删除</Button>
                  </Popconfirm>
                </div>
              </article>
            );
          })}
        </div>
      </Spin>
      <details className="board-source-settings">
        <summary>全局数据源设置 <span>已启用 {sources.filter(s => s.enabled).length} / {sources.length}</span></summary>
        <p>每个板块轮换使用选中的来源。关闭数据源后，所有板块都会跳过该来源。</p>
        <div className="source-list">
          {sources.map(source => (
            <div key={source.id} className="source-row">
              <div><strong>{source.label}</strong><span className="form-hint">{source.description}</span></div>
              <Switch checked={source.enabled} aria-label={`全局启用 ${source.label}`} disabled={disabled} loading={busy === source.id}
                onChange={enabled => change(source.id, async () => {
                  await request(`/api/admin/auto-publish-sources/${source.id}`, { method: "PATCH", body: JSON.stringify({ enabled }) });
                  setSources(prev => prev.map(item => item.id === source.id ? { ...item, enabled } : item));
                  message.success(enabled ? "数据源已启用" : "数据源已停用");
                })} />
            </div>
          ))}
        </div>
      </details>
      <Modal title={editingId ? "编辑自动发帖板块" : "新增自动发帖板块"} forceRender open={open} confirmLoading={busy === "save"}
        onCancel={() => setOpen(false)} onOk={() => form.submit()} okText="保存" cancelText="取消">
        <Form form={form} layout="vertical" onFinish={save} initialValues={{ sources: ["wallpost"], intervalHours: 4, enabled: true }}>
          <Form.Item label="频道" name="guildId" rules={[{ required: true, message: "请选择频道" }]}>
            <Select showSearch optionFilterProp="label" placeholder="选择频道" options={guildOptions} disabled={!!editingId}
              onChange={() => form.setFieldValue("channelId", undefined)} />
          </Form.Item>
          <Form.Item label="板块" name="channelId" rules={[{ required: true, message: "请选择板块" }]} extra={editingId ? "已有板块的发帖目标固定。如需更换目标，请新增板块。" : undefined}>
            <Select showSearch optionFilterProp="label" placeholder={guild ? "选择板块" : "先选择频道"} disabled={!!editingId || !guild} options={channelOptions} />
          </Form.Item>
          <Form.Item label="壁纸来源（可多选）" name="sources" rules={[{ required: true, message: "请至少选择一个数据来源" }]}>
            <Select mode="multiple" placeholder="选择一个或多个数据来源" options={sources.map(source => ({ value: source.id, label: `${source.label}${source.enabled ? "" : "（已停用）"}` }))} />
          </Form.Item>
          <Form.Item label="周期（小时）" name="intervalHours" rules={[{ required: true, message: "请输入运行周期" }]}>
            <InputNumber min={1} max={72} precision={0} style={{ width: "100%" }} />
          </Form.Item>
          <Form.Item label="启用" name="enabled" valuePropName="checked"><Switch /></Form.Item>
          <Form.Item label="来源配置（JSON，可选）" name="sourceConfig" rules={[{ validator: async (_, value) => {
            try { parseSourceConfig(value); } catch { throw new Error("请填写有效的 JSON 对象，或留空"); }
          } }]}>
            <Input.TextArea rows={3} placeholder='例如 {"query":"wallpaper","categories":"111"}（WallPost 来源可留空）' />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
}

export function Channels() {
  const [items, setItems] = useState<ChannelAccount[]>([]);
  const [activeTab, setActiveTab] = useState("accounts");
  const [guildOptions, setGuildOptions] = useState<TencentGuildOption[]>([]);
  const [channelOptions, setChannelOptions] = useState<TencentChannelOption[]>([]);
  const [loadingGuilds, setLoadingGuilds] = useState(false);
  const [loadingChannels, setLoadingChannels] = useState(false);
  const [form] = Form.useForm();
  const selectedGuild = Form.useWatch("guildId", form);
  const selectedChannel = Form.useWatch("channelId", form);
  const guildRequest = useRef<AbortController | null>(null);
  const channelRequest = useRef<AbortController | null>(null);
  useEffect(() => () => {
    guildRequest.current?.abort();
    channelRequest.current?.abort();
  }, []);
  const [updating, setUpdating] = useState("");
  const [accountError, setAccountError] = useState("");
  const [loaded, setLoaded] = useState(false);
  const load = () => request<ChannelAccount[]>("/api/admin/channels")
    .then(rows => { setItems(rows); setAccountError(""); setLoaded(true); })
    .catch(error => setAccountError(error instanceof Error ? error.message : "加载账号失败"));
  const update = async (key: string, action: () => Promise<void>) => {
    setUpdating(key);
    try { await action(); await load(); } catch (error) { reportError(error); } finally { setUpdating(""); }
  };
  useEffect(() => { void load(); }, []);
  const defaultAccount = items.find((item) => item.isDefault);
  const [renameTarget, setRenameTarget] = useState<{ id: string; label: string } | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const openRename = (account: ChannelAccount) => {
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
      await request(`/api/admin/channels/${renameTarget.id}`, { method: "PATCH", body: JSON.stringify({ label }) });
      message.success("频道账号名称已更新");
      setRenameTarget(null);
    });
  };

  const [textTarget, setTextTarget] = useState<ChannelAccount | null>(null);
  const [textContent, setTextContent] = useState("");
  const [sendingText, setSendingText] = useState(false);
  const submitTextTest = async () => {
    if (!textTarget) return;
    setSendingText(true);
    try {
      const result = await request<{ message: string }>(`/api/admin/channels/${textTarget.id}/test-text`, {
        method: "POST",
        body: JSON.stringify({ content: textContent }),
      });
      message.success(result.message || "纯文字测试发帖成功");
      setTextTarget(null);
      setTextContent("");
      await load();
    } catch (error) {
      message.error(error instanceof Error ? error.message : "测试发帖失败");
      await load();
    } finally {
      setSendingText(false);
    }
  };

  const [tokenTarget, setTokenTarget] = useState<ChannelAccount | null>(null);
  const [tokenValue, setTokenValue] = useState("");
  const [savingToken, setSavingToken] = useState(false);
  const submitToken = async () => {
    if (!tokenTarget) return;
    const token = tokenValue.trim();
    if (!token) {
      message.warning("请填写新的 Token");
      return;
    }
    setSavingToken(true);
    try {
      await request(`/api/admin/channels/${tokenTarget.id}/token`, { method: "PATCH", body: JSON.stringify({ token }) });
      message.success("Token 已保存，不可用标记已清除；建议立即做一次纯文字发帖测试确认");
      setTokenTarget(null);
      setTokenValue("");
      await load();
    } catch (error) {
      message.error(error instanceof Error ? error.message : "Token 更新失败");
    } finally {
      setSavingToken(false);
    }
  };

  const unavailable = items.filter((item) => item.unavailableAt);

  const clearChannels = () => {
    channelRequest.current?.abort();
    setLoadingChannels(false);
    setChannelOptions([]);
    form.setFieldsValue({ channelId: "", channelName: "" });
  };

  const accountFieldsChanged = (values: Record<string, string>) => {
    if ("token" in values) {
      guildRequest.current?.abort();
      setLoadingGuilds(false);
      if (guildOptions.length || channelOptions.length || loadingGuilds || loadingChannels) {
        setGuildOptions([]);
        form.setFieldsValue({ guildId: "", guildName: "" });
        clearChannels();
      }
    } else if ("guildId" in values) {
      guildRequest.current?.abort();
      setLoadingGuilds(false);
      form.setFieldValue("guildName", guildOptions.find(g => g.id === values.guildId)?.name || "");
      clearChannels();
    } else if ("channelId" in values) {
      channelRequest.current?.abort();
      setLoadingChannels(false);
      form.setFieldValue("channelName", channelOptions.find(c => c.id === values.channelId)?.name || "");
    }
  };

  const discoverGuilds = async () => {
    const token = String(form.getFieldValue("token") || "").trim();
    if (!token) {
      message.warning("先填写 Token");
      return;
    }
    guildRequest.current?.abort();
    guildRequest.current = new AbortController();
    const { signal } = guildRequest.current;
    setLoadingGuilds(true);
    try {
      const guilds = await request<TencentGuildOption[]>("/api/admin/channels/discover-guilds", {
        method: "POST", signal,
        body: JSON.stringify({ token }),
      });
      if (signal.aborted) return;
      setGuildOptions(guilds);
      clearChannels();
      form.setFieldsValue({ guildId: "", guildName: "" });
      message.success(`已获取 ${guilds.length} 个频道`);
      if (guilds.length === 1) {
        form.setFieldsValue({ guildId: guilds[0].id, guildName: guilds[0].name, channelId: "", channelName: "" });
        await discoverChannels(guilds[0].id);
      }
    } catch (error) {
      if (!signal.aborted) reportError(error);
    } finally {
      if (!signal.aborted) setLoadingGuilds(false);
    }
  };

  const discoverChannels = async (selectedGuildId?: string) => {
    const token = String(form.getFieldValue("token") || "").trim();
    const guildId = String(selectedGuildId || form.getFieldValue("guildId") || "").trim();
    if (!token || !guildId) {
      message.warning("先填写 Token 和频道 ID");
      return;
    }
    clearChannels();
    channelRequest.current = new AbortController();
    const { signal } = channelRequest.current;
    setLoadingChannels(true);
    try {
      const channels = await request<TencentChannelOption[]>("/api/admin/channels/discover-channels", {
        method: "POST", signal,
        body: JSON.stringify({ token, guildId }),
      });
      if (signal.aborted) return;
      setChannelOptions(channels);
      message.success(`已获取 ${channels.length} 个版块`);
      if (channels.length === 1) {
        form.setFieldsValue({ channelId: channels[0].id, channelName: channels[0].name });
      }
    } catch (error) {
      if (!signal.aborted) reportError(error);
    } finally {
      if (!signal.aborted) setLoadingChannels(false);
    }
  };

  return (
    <section className="channel-page">
      <Header title="腾讯频道" subtitle="支持多个 Token 账号，上传批次和资源库手动发帖都可以选择频道账号。" />
      {accountError && <Alert className="page-alert" type="error" showIcon title={accountError} action={<Button onClick={load}>重试</Button>} />}
      <div className="channel-readiness">
        <div className={`channel-readiness-card${defaultAccount && !defaultAccount.unavailableAt ? " is-ready" : ""}`}>
          <div>
            <strong>默认频道账号</strong>
            <span>{!loaded ? (accountError ? "账号信息暂不可用" : "正在加载账号") : defaultAccount ? `${defaultAccount.guildName || defaultAccount.guildId} · ${defaultAccount.channelName || defaultAccount.channelId}` : "请新增频道账号或在下方设为默认"}</span>
          </div>
          {loaded && <div className="channel-readiness-meta">
            <Tag color={defaultAccount?.unavailableAt ? "red" : defaultAccount ? "green" : "gold"}>{defaultAccount ? `${defaultAccount.label}${defaultAccount.unavailableAt ? " · 不可用" : ""}` : "缺默认账号"}</Tag>
            <Tag color={items.length ? "green" : "default"}>{items.length ? `${items.length} 个账号` : "未新增"}</Tag>
            <Tag color="gold">静态最多 18 张 · 动态 1 个</Tag>
          </div>}
          <Button size="small" type={defaultAccount ? "default" : "primary"} onClick={() => setActiveTab("new")}>新增频道账号</Button>
        </div>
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
                title="还没有腾讯频道账号"
                description="保存账号并设为默认后，批量上传和资源库发帖才可以选择目标频道。"
                action={<Button size="small" type="primary" onClick={() => setActiveTab("new")}>新增账号</Button>}
              />
            )}
            {unavailable.length > 0 && (
              <Alert
                className="page-alert"
                type="warning"
                showIcon
                title={`${unavailable.length} 个账号当前不可用`}
                description={`${unavailable.map((item) => item.label).join("、")}：平台返回 Token 失效，自动发帖会跳过这些账号并用同板块其它账号继续。重新授权后点「更新 Token」即可恢复。`}
              />
            )}
            {!!items.length && <Table<ChannelAccount> className="stack-table channel-accounts" rowKey="id" tableLayout="fixed" size="middle"
              dataSource={items} pagination={{ hideOnSinglePage: true, showLessItems: true, onChange: () => window.scrollTo(0, 0) }} columns={[
                { title: "账号 / 状态", render: (_, row) => (
                  <div className="channel-identity">
                    <strong>{row.label}</strong>
                    <div>
                      {row.unavailableAt
                        ? <Tooltip title={`${taskTime(row.unavailableAt)} ${row.unavailableReason || "Token 失效"}`}><Tag color="red">不可用</Tag></Tooltip>
                        : <Tag color="green">正常</Tag>}
                      {row.isDefault && <Tag color="gold">默认</Tag>}
                      <span>Token ····{row.tokenTail}</span>
                    </div>
                  </div>
                ) },
                { title: "频道 / 板块", render: (_, row) => (
                  <div className="channel-target">
                    <span>{row.guildName || row.guildId}</span>
                    <strong>{row.channelName || row.channelId}</strong>
                  </div>
                ) },
                { title: "参与自动发帖", width: 134, render: (_, row) => (
                  <label className="channel-participation">
                    <Switch checked={row.autoPublish} aria-label={`${row.label} 参与自动发帖`} loading={updating === row.id} disabled={!!updating}
                      onChange={autoPublish => update(row.id, async () => {
                        await request(`/api/admin/channels/${row.id}/auto-publish`, { method: "PATCH", body: JSON.stringify({ autoPublish }) });
                        message.success(autoPublish ? "已开启参与自动发帖" : "已关闭参与自动发帖");
                      })} />
                    <span>{row.autoPublish ? "已开启" : "已关闭"}</span>
                  </label>
                ) },
                { title: "操作", width: "34%", render: (_, row) => (
                  <div className="channel-actions">
                    <Button size="small" onClick={() => openRename(row)}>改名</Button>
                    <Button size="small" type={row.unavailableAt ? "primary" : "default"} onClick={() => { setTokenTarget(row); setTokenValue(""); }}>
                      {row.unavailableAt ? "更新 Token" : "更换 Token"}
                    </Button>
                    <Button size="small" onClick={() => { setTextTarget(row); setTextContent(""); }}>发文字测试</Button>
                    {!row.isDefault && <Button size="small" disabled={!!updating} onClick={() => update("default-" + row.id, async () => {
                      await request(`/api/admin/channels/${row.id}/default`, { method: "POST" });
                    })}>设为默认</Button>}
                    <Popconfirm title="删除这个频道账号？" okText="删除" cancelText="取消" disabled={!!updating} onConfirm={() => update("delete-" + row.id, async () => {
                      await request(`/api/admin/channels/${row.id}`, { method: "DELETE" });
                      message.success("频道账号已删除");
                    })}>
                      <Button size="small" disabled={!!updating} danger>删除</Button>
                    </Popconfirm>
                  </div>
                ) },
              ]} />}
          </>,
        },
        {
          key: "new",
          label: "新增账号",
          children: <Form form={form} layout="vertical" className="form-grid" onValuesChange={accountFieldsChanged} onFinish={values => update("new", async () => {
            await request("/api/admin/channels", { method: "POST", body: JSON.stringify(values) });
            form.resetFields();
            setGuildOptions([]);
            setChannelOptions([]);
            setActiveTab("accounts");
            message.success("频道账号已保存");
          })}>
            <Alert className="page-alert" type="info" showIcon title="第一个账号会自动设为默认。保存前可验证 Token 并选择频道和板块。发帖内容不带网盘链接。" />
            <Form.Item label="账号名称" name="label" rules={[{ required: true }]}><Input /></Form.Item>
            <Form.Item label="Token" name="token" rules={[{ required: true }]}><Input.Password /></Form.Item>
            <Space className="toolbar">
              <Button loading={loadingGuilds} onClick={discoverGuilds}>验证 Token 并获取频道</Button>
              <Button loading={loadingChannels} disabled={loadingGuilds} onClick={() => discoverChannels()}>获取板块</Button>
            </Space>
            {guildOptions.length > 0 && (
              <Form.Item label="选择频道">
                <Select
                  showSearch
                  disabled={loadingGuilds}
                  value={guildOptions.find(g => g.id === selectedGuild)?.id}
                  placeholder="选择频道后会自动填写 ID"
                  optionFilterProp="label"
                  options={guildOptions.map((guild) => ({ label: `${guild.name} · ${guild.role}`, value: guild.id }))}
                  onChange={async (guildId) => {
                    const guild = guildOptions.find((item) => item.id === guildId);
                    form.setFieldsValue({ guildId, guildName: guild?.name, channelId: "", channelName: "" });
                    await discoverChannels(guildId);
                  }}
                />
              </Form.Item>
            )}
            <Form.Item label="频道 ID" name="guildId" rules={[{ required: true }]}><Input /></Form.Item>
            <Form.Item label="频道名称" name="guildName"><Input /></Form.Item>
            {channelOptions.length > 0 && (
              <Form.Item label="选择板块">
                <Select
                  showSearch
                  value={channelOptions.find(c => c.id === selectedChannel)?.id}
                  placeholder="选择板块后会自动填写 ID"
                  optionFilterProp="label"
                  options={channelOptions.map((channel) => ({ label: channel.type ? `${channel.name} · ${channel.type}` : channel.name, value: channel.id }))}
                  onChange={(channelId) => {
                    const channel = channelOptions.find((item) => item.id === channelId);
                    form.setFieldsValue({ channelId, channelName: channel?.name });
                  }}
                />
              </Form.Item>
            )}
            <Form.Item label="板块 ID" name="channelId" rules={[{ required: true }]}><Input /></Form.Item>
            <Form.Item label="板块名称" name="channelName"><Input /></Form.Item>
            <Form.Item label="设为默认" name="isDefault" valuePropName="checked"><Switch /></Form.Item>
            <Form.Item
              label="参与自动发帖"
              name="autoPublish"
              valuePropName="checked"
              initialValue={true}
              extra="开启后，定时自动下载流程会从这个账号中轮换发帖"
            >
              <Switch />
            </Form.Item>
            <Button htmlType="submit" loading={updating === "new"} disabled={loadingGuilds || loadingChannels} type="primary">保存账号</Button>
          </Form>,
        },
        {
          key: "boards",
          label: "自动发帖板块",
          children: <BoardManager accounts={items} />,
        },
      ]} />
      <Modal
        title="修改频道账号名称"
        open={Boolean(renameTarget)}
        onCancel={() => setRenameTarget(null)}
        onOk={submitRename}
        confirmLoading={updating === "rename"}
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
        title={`纯文字发帖测试${textTarget ? ` · ${textTarget.label}` : ""}`}
        open={Boolean(textTarget)}
        onCancel={() => setTextTarget(null)}
        onOk={submitTextTest}
        confirmLoading={sendingText}
        okText="发送"
        cancelText="取消"
      >
        <Alert
          className="page-alert"
          type="info"
          showIcon
          title="会真实发一条纯文字动态到该账号的版块"
          description="用于验证 Token 与版块发帖权限，不带图片或视频；发送成功会自动清除该账号的不可用标记。"
        />
        <Form layout="vertical">
          <Form.Item label="测试文案">
            <Input.TextArea
              rows={4}
              maxLength={200}
              showCount
              value={textContent}
              onChange={(event) => setTextContent(event.target.value)}
              placeholder="留空则发送一条带时间戳的默认测试文案"
            />
          </Form.Item>
        </Form>
      </Modal>
      <Modal
        title={`更新账号 Token${tokenTarget ? ` · ${tokenTarget.label}` : ""}`}
        open={Boolean(tokenTarget)}
        onCancel={() => setTokenTarget(null)}
        onOk={submitToken}
        confirmLoading={savingToken}
        okText="保存"
        cancelText="取消"
      >
        <Form layout="vertical">
          <Form.Item label="新的 Token" required extra="重新授权拿到新 Token 后粘贴进来；保存即清除不可用标记，建议随后做一次纯文字发帖测试。">
            <Input.Password value={tokenValue} onChange={(event) => setTokenValue(event.target.value)} placeholder="QQ_AI_CONNECT_TOKEN" />
          </Form.Item>
        </Form>
      </Modal>
    </section>
  );
}
