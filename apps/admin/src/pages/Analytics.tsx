import { useEffect, useState } from "react";
import { Alert, Button, Skeleton, Space, Statistic, Table, Tag } from "antd";
import { RefreshCw } from "lucide-react";
import { request } from "../api";
import { taskTypeText } from "../format";
import { Header, RankList, TagCloud, TrendBars } from "../ui";
import type { AnalyticsData } from "../types";
import "../stack-table.css";
import "./Analytics.css";

export function Analytics() {
  const [data, setData] = useState<AnalyticsData | null>(null);
  const [days, setDays] = useState(30);
  const [loading, setLoading] = useState(true);
  const load = async (nextDays = days) => {
    setDays(nextDays);
    setLoading(true);
    try {
      setData(await request<AnalyticsData>(`/api/admin/analytics?days=${nextDays}`));
    } catch {
      setData(null);
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { void load(); }, []);

  return (
    <section className="analytics">
      <Header title="运营分析" subtitle="内容趋势、热度排行、搜索洞察与发布健康度。" />
      <Space className="toolbar">
        {[7, 30].map((value) => <Button key={value} type={days === value ? "primary" : "default"} aria-pressed={days === value} disabled={loading} onClick={() => void load(value)}>{value} 天</Button>)}
        <Button icon={<RefreshCw size={16} />} loading={loading} onClick={() => void load()}>刷新</Button>
        <span className="muted">统计口径：已上架壁纸 / 点击 / 下载 / 收藏</span>
      </Space>
      {loading ? <Skeleton active /> : data ? (
        <AnalyticsPanels data={data} days={days} />
      ) : <Alert showIcon type="error" title="运营分析加载失败，请刷新重试。" />}
    </section>
  );
}

function AnalyticsPanels({ data, days }: { data: AnalyticsData; days: number }) {
  const { trends, hotWallpapers, hotTags, search, publish } = data;
  const metric = (title: string, values: number[]) => (
    <div className="ops-panel">
      <h2 className="ops-panel-title">{title}（近 {days} 天）</h2>
      {values?.some((value) => value > 0) && trends.labels.length ? (
        <>
          <TrendBars labels={trends.labels} values={values} />
          <div className="trend-dates">
            <span>{trends.labels[0]}</span>
            <span>{trends.labels.at(-1)}</span>
          </div>
        </>
      ) : <span className="muted">{values?.length && trends.labels.length ? "合计 0，暂无记录" : "暂无趋势数据"}</span>}
    </div>
  );
  return (
    <>
      <div className="overview-grid">
        {metric("新增上架", trends.published)}
        {metric("浏览", trends.views)}
        {metric("下载", trends.downloads)}
        {metric("收藏", trends.favorites)}
        {metric("搜索量", trends.searches)}
        <div className="ops-panel">
          <h2 className="ops-panel-title">近期热门标签</h2>
          <div className="hot-tag-cloud">
            {hotTags.map((tag) => <Tag key={tag.name} className="hot-tag">{tag.name} · {tag.heat}</Tag>)}
            {!hotTags.length && <span className="muted">暂无热门标签</span>}
          </div>
        </div>
      </div>

      <div className="overview-grid analytics-ranks">
        <div className="ops-panel">
          <h2 className="ops-panel-title">当日热门</h2>
          <RankList items={hotWallpapers.daily || []} />
        </div>
        <div className="ops-panel">
          <h2 className="ops-panel-title">近 7 天热门</h2>
          <RankList items={hotWallpapers.weekly || []} />
        </div>
        <div className="ops-panel">
          <h2 className="ops-panel-title">近 30 天热门</h2>
          <RankList items={hotWallpapers.monthly || []} />
        </div>
      </div>

      <div className="overview-grid">
        <div className="ops-panel">
          <h2 className="ops-panel-title">搜索洞察</h2>
          <div className="stat-grid">
            <Statistic title="搜索次数" value={search.total} />
            <Statistic title="命中率" value={search.hitRate} suffix="%" />
          </div>
          <div className="ops-subtitle">搜索词 Top</div>
          <TagCloud items={search.topTerms} gap={false} />
          <div className="ops-subtitle">有搜索、没结果（内容缺口）</div>
          <TagCloud items={search.gaps} gap />
        </div>
        <div className="ops-panel">
          <h2 className="ops-panel-title">发布与审核健康度</h2>
          <div className="stat-grid">
            <Statistic title="AI 已识别" value={publish.ai.analyzed} />
            <Statistic title="AI 拦截" value={publish.ai.blocked} />
            <Statistic title="拦截率" value={publish.ai.blockRate} suffix="%" />
            <Statistic title="发帖成功率" value={publish.publishSuccessRate} suffix="%" />
          </div>
          <div className="ops-subtitle">近期失败任务</div>
          <div className="hot-tag-cloud">
            {publish.taskFailures.map((item) => <Tag key={item.type} color="red">{taskTypeText(item.type)} · {item.count}</Tag>)}
            {!publish.taskFailures.length && <span className="muted">无</span>}
          </div>
        </div>
        <div className="ops-panel analytics-boards">
          <h2 className="ops-panel-title">自动发帖板块</h2>
          <Table
            className="stack-table"
            tableLayout="fixed"
            rowKey={(board) => `${board.guildName}-${board.channelName}-${board.source}`}
            size="small"
            dataSource={publish.boards}
            pagination={false}
            columns={[
              { title: "板块", width: "30%", render: (_, board) => `${board.guildName || "?"} / ${board.channelName || "?"}` },
              { title: "来源", dataIndex: "source", width: "20%" },
              { title: "状态", dataIndex: "enabled", width: 80, render: (value: boolean) => value ? <Tag color="green">开启</Tag> : <Tag>关闭</Tag> },
              { title: "最近", dataIndex: "lastMessage", render: (value) => value || "—" },
            ]}
          />
        </div>
      </div>
    </>
  );
}
