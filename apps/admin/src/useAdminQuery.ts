import { useEffect, useState } from "react";
import { request } from "./api";

/** 快速切换筛选时，仅允许当前查询更新列表。 */
export function useAdminQuery<T>(path: string) {
  const [data, setData] = useState<T>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setLoading(true);
    setError("");
    request<T>(path, { signal })
      .then(value => { if (!signal.aborted) setData(value); })
      .catch(error => {
        if (signal.aborted) return;
        setData(undefined);
        setError(error instanceof Error ? error.message : "加载失败，请刷新后重试");
      })
      .finally(() => { if (!signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [path, revision]);
  return { data, loading, error, refresh: () => setRevision(value => value + 1) };
}
