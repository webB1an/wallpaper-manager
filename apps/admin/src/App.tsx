import { Component, lazy, Suspense, useState, type ReactNode } from "react";
import { Alert, Button, ConfigProvider, Drawer, Grid, Layout, Menu, Popconfirm, Spin } from "antd";
import zhCN from "antd/locale/zh_CN";
import {
  Activity, CloudUpload, GalleryVerticalEnd, HardDrive, Home, ListChecks, LogOut, Menu as MenuIcon, MessageSquareHeart,
  PanelLeftClose, PanelLeftOpen, RadioTower, ReceiptText, Search, Settings as SettingsIcon, TrendingUp, UploadCloud,
} from "lucide-react";
import { Dashboard } from "./pages/Dashboard";
import { Login } from "./pages/Login";
import type { LibraryPreset } from "./types";

const Analytics = lazy(() => import("./pages/Analytics").then(page => ({ default: page.Analytics })));
const Channels = lazy(() => import("./pages/Channels").then(page => ({ default: page.Channels })));
const Diagnostics = lazy(() => import("./pages/Diagnostics").then(page => ({ default: page.Diagnostics })));
const Library = lazy(() => import("./pages/Library").then(page => ({ default: page.Library })));
const MemberRequests = lazy(() => import("./pages/MemberRequests").then(page => ({ default: page.MemberRequests })));
const OldImport = lazy(() => import("./pages/OldImport").then(page => ({ default: page.OldImport })));
const PaymentOrders = lazy(() => import("./pages/PaymentOrders").then(page => ({ default: page.PaymentOrders })));
const SearchLogs = lazy(() => import("./pages/SearchLogs").then(page => ({ default: page.SearchLogs })));
const Settings = lazy(() => import("./pages/Settings").then(page => ({ default: page.Settings })));
const StorageAccounts = lazy(() => import("./pages/StorageAccounts").then(page => ({ default: page.StorageAccounts })));
const Tasks = lazy(() => import("./pages/Tasks").then(page => ({ default: page.Tasks })));
const Uploader = lazy(() => import("./pages/Uploader").then(page => ({ default: page.Uploader })));

// 长时间打开的后台可能仍在引用上次部署的页面文件。保留导航并给出明确的恢复入口。
class PageBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    if (!this.state.failed) return this.props.children;
    return <Alert type="error" showIcon title="页面加载失败" description="请检查网络连接，或刷新以加载最新版本。"
      action={<Button onClick={() => window.location.reload()}>刷新页面</Button>} />;
  }
}

const menuItems = [
  { key: "overview", icon: <Home size={18} />, label: "概览" },
  { key: "library", icon: <GalleryVerticalEnd size={18} />, label: "资源库" },
  { key: "upload", icon: <UploadCloud size={18} />, label: "批量上传" },
  { key: "tasks", icon: <ListChecks size={18} />, label: "任务队列" },
  { key: "searchLogs", icon: <Search size={18} />, label: "搜索日志" },
  { key: "memberRequests", icon: <MessageSquareHeart size={18} />, label: "会员求图" },
  { key: "paymentOrders", icon: <ReceiptText size={18} />, label: "付费记录" },
  { key: "analytics", icon: <TrendingUp size={18} />, label: "运营分析" },
  { key: "import", icon: <CloudUpload size={18} />, label: "老封面迁移" },
  { key: "storageAccounts", icon: <HardDrive size={18} />, label: "网盘账号" },
  { key: "channels", icon: <RadioTower size={18} />, label: "腾讯频道" },
  { key: "settings", icon: <SettingsIcon size={18} />, label: "系统设置" },
  { key: "diagnostics", icon: <Activity size={18} />, label: "上线诊断" },
];

export function App() {
  const [authed, setAuthed] = useState(Boolean(localStorage.getItem("wm_token")));

  return (
    <ConfigProvider
      locale={zhCN}
      theme={{
        token: { borderRadius: 8, colorPrimary: "#C05621", colorLink: "#C05621", colorInfo: "#C05621" },
        components: {
          Menu: {
            darkItemBg: "transparent", darkItemColor: "#e6dfd9", darkItemSelectedBg: "#854421",
            darkItemHoverBg: "#392c24", collapsedIconSize: 18,
          },
        },
      }}
    >
      {authed ? <Workspace onLogout={() => {
        localStorage.removeItem("wm_token");
        setAuthed(false);
      }} /> : <Login onLogin={() => setAuthed(true)} />}
    </ConfigProvider>
  );
}

function SignOut({ collapsed, onLogout }: { collapsed?: boolean; onLogout: () => void }) {
  return (
    <Popconfirm title="退出管理端？" okText="退出" cancelText="取消" onConfirm={onLogout}>
      <button type="button" className="nav-toggle" aria-label="退出登录"><LogOut size={18} />{!collapsed && "退出登录"}</button>
    </Popconfirm>
  );
}

function Workspace({ onLogout }: { onLogout: () => void }) {
  const { lg: desktop } = Grid.useBreakpoint();
  const [collapsed, setCollapsed] = useState(false);
  const [active, setActive] = useState("overview");
  const [libraryPreset, setLibraryPreset] = useState<LibraryPreset | null>(null);

  const navigate = (key: string) => {
    setActive(key);
    window.scrollTo(0, 0);
  };

  const openLibrary = (preset?: LibraryPreset) => {
    setLibraryPreset(preset ? { ...preset, nonce: Date.now() } : null);
    navigate("library");
  };

  const selectPage = (key: string) => {
    if (key === "library") setLibraryPreset(null);
    navigate(key);
  };

  return (
    <Layout className="app-shell" hasSider={desktop}>
      {desktop ? (
        <Layout.Sider width={212} collapsedWidth={72} collapsed={collapsed} trigger={null} className="sider">
          <div className="brand">
            <div className="brand-mark"><GalleryVerticalEnd size={22} /></div>
            {!collapsed && (
              <div>
                <strong>Wallpaper Ops</strong>
                <span>wdbzk 内容中台</span>
              </div>
            )}
          </div>
          <NavigationMenu active={active} onSelect={selectPage} />
          <SignOut collapsed={collapsed} onLogout={onLogout} />
          <button className="nav-toggle" aria-label={collapsed ? "展开导航" : "收起导航"} aria-expanded={!collapsed} onClick={() => setCollapsed(!collapsed)}>
            {collapsed ? <PanelLeftOpen size={18} /> : <><PanelLeftClose size={18} />收起导航</>}
          </button>
        </Layout.Sider>
      ) : (
        <MobileNavigation active={active} onSelect={selectPage} onLogout={onLogout} />
      )}
      <Layout.Content className="content" data-page={active}>
        <PageBoundary key={active}>
          <Suspense fallback={<div role="status" className="page-loader"><Spin /> 正在加载页面</div>}>
            {active === "overview" && <Dashboard onNavigate={navigate} onOpenLibrary={openLibrary} />}
            {active === "library" && <Library preset={libraryPreset} />}
            {active === "upload" && <Uploader />}
            {active === "tasks" && <Tasks />}
            {active === "searchLogs" && <SearchLogs />}
            {active === "memberRequests" && <MemberRequests />}
            {active === "paymentOrders" && <PaymentOrders />}
            {active === "analytics" && <Analytics />}
            {active === "import" && <OldImport />}
            {active === "storageAccounts" && <StorageAccounts />}
            {active === "channels" && <Channels />}
            {active === "settings" && <Settings />}
            {active === "diagnostics" && <Diagnostics onNavigate={navigate} onOpenLibrary={openLibrary} />}
          </Suspense>
        </PageBoundary>
      </Layout.Content>
    </Layout>
  );
}

type NavigationProps = { active: string; onSelect: (key: string) => void };

function NavigationMenu({ active, onSelect }: NavigationProps) {
  return (
    <Menu
      theme="dark"
      mode="inline"
      aria-label="管理导航"
      items={menuItems}
      selectedKeys={[active]}
      onClick={({ key }) => onSelect(key)}
    />
  );
}

function MobileNavigation({ active, onSelect, onLogout }: NavigationProps & { onLogout: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <header className="mobile-nav">
      <button className="nav-toggle" aria-label="打开导航" aria-expanded={open} onClick={() => setOpen(true)}>
        <MenuIcon size={22} />
      </button>
      <strong>Wallpaper Ops</strong>
      <span>{menuItems.find((item) => item.key === active)?.label}</span>
      <Drawer
        rootClassName="nav-drawer"
        placement="left"
        size="min(288px, 88vw)"
        title="wdbzk 内容中台"
        closable={{ placement: "end" }}
        open={open}
        onClose={() => setOpen(false)}
      >
        <NavigationMenu active={active} onSelect={(key) => {
          setOpen(false);
          onSelect(key);
        }} />
        <SignOut onLogout={onLogout} />
      </Drawer>
    </header>
  );
}
