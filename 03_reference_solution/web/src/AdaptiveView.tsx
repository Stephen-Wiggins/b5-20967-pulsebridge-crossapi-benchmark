import { useCallback, useEffect, useMemo, useState } from 'react';

export interface TelemetryPoint {
  ts_offset_sec: number;
  cpu_pct: number;
  mem_mb: number;
  rtt_ms: number;
}

export interface DeviceItem {
  id: string;
  hostname?: string;
  zone: string;
  hardware_class?: string;
  firmware?: string;
  status: string;
  battery_pct: number;
  signal_dbm?: number;
  version: number;
  target_mode: string;
  hardware_spec?: string;
  notes?: string;
  updated_at?: string;
}

export interface NegotiateResponse {
  profile: string;
  layout_mode: string;
  columns: number;
  page_size: number;
  chart_downsample_points: number;
  field_projection: string[];
  polling_interval_ms: number;
  compact_units: boolean;
  max_payload_kb: number;
  etag: string;
}

export interface DeviceEnvelope {
  profile: string;
  layout_mode: string;
  device: DeviceItem;
  telemetry_points: TelemetryPoint[];
  point_count: number;
  field_projection: string[];
  etag: string;
}

interface QueuedOp {
  device_id: string;
  action: string;
  target_mode: string;
  expected_version: number;
}

const QUEUE_STORAGE_KEY = 'pulsebridge_offline_queue_v1';

function readStoredQueue(): QueuedOp[] {
  try {
    const raw = window.localStorage.getItem(QUEUE_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function detectDeviceClass(width: number): string {
  if (width < 640) return 'mobile';
  if (width < 1080) return 'tablet';
  return 'desktop';
}

export default function AdaptiveView() {
  const [viewportWidth, setViewportWidth] = useState<number>(() => window.innerWidth);
  const [profileOverride, setProfileOverride] = useState<string>('auto');
  const [networkTier, setNetworkTier] = useState<string>('broadband');
  const [negotiation, setNegotiation] = useState<NegotiateResponse | null>(null);

  const [devices, setDevices] = useState<DeviceItem[]>([]);
  const [totalDevices, setTotalDevices] = useState<number>(0);
  const [page, setPage] = useState<number>(1);
  const [zone, setZone] = useState<string>('');
  const [search, setSearch] = useState<string>('');
  const [selectedId, setSelectedId] = useState<string>('gw-nb-01');
  const [envelope, setEnvelope] = useState<DeviceEnvelope | null>(null);

  const [nextMode, setNextMode] = useState<string>('turbo');
  const [queue, setQueue] = useState<QueuedOp[]>(() => readStoredQueue());
  const [banner, setBanner] = useState<string>('');
  const [busy, setBusy] = useState<boolean>(false);

  useEffect(() => {
    try {
      window.localStorage.setItem(QUEUE_STORAGE_KEY, JSON.stringify(queue));
    } catch {
      // ignore storage quota failure
    }
  }, [queue]);

  useEffect(() => {
    const onResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const negotiate = useCallback(async () => {
    try {
      const res = await fetch('/api/v1/adapt/negotiate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          viewport_width: viewportWidth,
          viewport_height: window.innerHeight,
          dpr: window.devicePixelRatio || 1,
          device_class: detectDeviceClass(viewportWidth),
          network_tier: networkTier,
          telemetry_budget_kb: networkTier === '3g' || networkTier === 'offline-cache' ? 12 : 128,
          profile_override: profileOverride === 'auto' ? '' : profileOverride,
        }),
      });
      if (!res.ok) {
        setBanner(`能力协商失败 (${res.status}) / Adapt negotiation failed (${res.status})`);
        return;
      }
      const data: NegotiateResponse = await res.json();
      setNegotiation(data);
    } catch (err) {
      setBanner(`网络异常，无法连接后端协商接口 / Network error: ${err instanceof Error ? err.message : 'offline'}`);
    }
  }, [viewportWidth, networkTier, profileOverride]);

  useEffect(() => {
    void negotiate();
  }, [negotiate]);

  const pageSize = negotiation?.page_size ?? 16;

  useEffect(() => {
    setPage(1);
  }, [zone, search, pageSize]);

  const loadDevices = useCallback(async () => {
    const params = new URLSearchParams();
    params.set('page', String(page));
    params.set('page_size', String(pageSize));
    if (zone) params.set('zone', zone);
    if (search.trim()) params.set('q', search.trim());
    try {
      const res = await fetch(`/api/v1/devices?${params.toString()}`);
      if (!res.ok) {
        setBanner(`加载设备列表失败 (${res.status}) / Failed to load devices`);
        return;
      }
      const data = await res.json();
      const list: DeviceItem[] = data.items ?? [];
      setDevices(list);
      setTotalDevices(typeof data.total === 'number' ? data.total : list.length);
      if (list.length > 0 && !list.some((d) => d.id === selectedId)) {
        setSelectedId(list[0].id);
      }
    } catch (err) {
      setBanner(`网络断开，设备列表使用离线等待模式 / Offline: ${err instanceof Error ? err.message : 'fetch failed'}`);
    }
  }, [page, pageSize, zone, search, selectedId]);

  useEffect(() => {
    void loadDevices();
  }, [loadDevices]);

  const loadEnvelope = useCallback(async () => {
    if (!selectedId) return;
    const params = new URLSearchParams();
    params.set('width', String(viewportWidth));
    params.set('network', networkTier);
    if (profileOverride !== 'auto') {
      params.set('profile', profileOverride);
    }
    try {
      const res = await fetch(`/api/v1/devices/${encodeURIComponent(selectedId)}/envelope?${params.toString()}`);
      if (!res.ok) {
        setBanner(`读取设备信封失败 (${res.status}) / Envelope error (${res.status})`);
        return;
      }
      const env: DeviceEnvelope = await res.json();
      setEnvelope(env);
    } catch (err) {
      setBanner(`无法刷新设备遥测 / Telemetry network error: ${err instanceof Error ? err.message : 'offline'}`);
    }
  }, [selectedId, viewportWidth, networkTier, profileOverride]);

  useEffect(() => {
    void loadEnvelope();
  }, [loadEnvelope]);

  const pollingMs = negotiation?.polling_interval_ms ?? 3000;
  useEffect(() => {
    const timer = window.setInterval(() => {
      void loadDevices();
      void loadEnvelope();
    }, pollingMs);
    return () => window.clearInterval(timer);
  }, [pollingMs, loadDevices, loadEnvelope]);

  const dispatchCommand = async () => {
    if (!envelope) return;
    setBusy(true);
    setBanner('');
    try {
      const key = `ui-cmd-${envelope.device.id}-${envelope.device.version}-${Date.now()}`;
      const res = await fetch(`/api/v1/devices/${encodeURIComponent(envelope.device.id)}/command`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': key,
        },
        body: JSON.stringify({
          action: 'set_mode',
          target_mode: nextMode,
          expected_version: envelope.device.version,
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setBanner(`指令被拒绝 (${res.status}): ${body.error ?? 'error'} / Command rejected`);
      } else {
        setBanner(`已下发 ${nextMode} 至 ${envelope.device.id} (v${body.device.version}) / Dispatched`);
        await Promise.all([loadDevices(), loadEnvelope()]);
      }
    } catch (err) {
      setBanner(`下发失败（网络不可用，可先加入离线队列）/ Network failed: ${err instanceof Error ? err.message : 'offline'}`);
    } finally {
      setBusy(false);
    }
  };

  const enqueueOp = () => {
    if (!envelope) return;
    const nextExpected =
      queue.filter((q) => q.device_id === envelope.device.id).length + envelope.device.version;
    setQueue((prev) => [
      ...prev,
      {
        device_id: envelope.device.id,
        action: 'set_mode',
        target_mode: nextMode,
        expected_version: nextExpected,
      },
    ]);
    setBanner(`已入离线队列（localStorage 持久保存）：${envelope.device.id} -> ${nextMode} (预期 v${nextExpected})`);
  };

  const flushQueue = async () => {
    if (queue.length === 0) return;
    setBusy(true);
    setBanner('');
    try {
      const key = `ui-sync-${Date.now()}-${queue.length}`;
      const res = await fetch('/api/v1/devices/sync-queue', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': key,
        },
        body: JSON.stringify({
          client_id: negotiation?.profile ?? 'web-client',
          operations: queue,
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setBanner(`队列同步冲突 (${res.status}): ${body.error ?? 'error'} / Queue conflict`);
      } else {
        setQueue([]);
        setBanner(`已原子同步 ${body.applied_count} 条离线操作 (${body.operation_id}) / Synced`);
        await Promise.all([loadDevices(), loadEnvelope()]);
      }
    } catch (err) {
      setBanner(`队列同步网络失败，已保留本地缓存待重试 / Network failed: ${err instanceof Error ? err.message : 'offline'}`);
    } finally {
      setBusy(false);
    }
  };

  const chartStats = useMemo(() => {
    const pts = envelope?.telemetry_points ?? [];
    if (pts.length === 0) {
      return { path: '', minCpu: 0, maxCpu: 0, startSec: 0, endSec: 0 };
    }
    const w = 280;
    const h = 68;
    const minCpu = Math.min(...pts.map((p) => p.cpu_pct));
    const rawMax = Math.max(...pts.map((p) => p.cpu_pct));
    const span = Math.max(rawMax - minCpu, 1);
    const path = pts
      .map((p, idx) => {
        const x = pts.length === 1 ? w / 2 : (idx / (pts.length - 1)) * w;
        const y = h - 6 - ((p.cpu_pct - minCpu) / span) * (h - 12);
        return `${idx === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(' ');
    return {
      path,
      minCpu,
      maxCpu: rawMax,
      startSec: pts[0].ts_offset_sec,
      endSec: pts[pts.length - 1].ts_offset_sec,
    };
  }, [envelope]);

  const activeProfile = negotiation?.profile ?? 'desktop-wide';
  const layoutMode = negotiation?.layout_mode ?? 'desktop-grid';
  const totalPages = Math.max(1, Math.ceil(totalDevices / Math.max(1, pageSize)));
  const startRow = totalDevices === 0 ? 0 : (page - 1) * pageSize + 1;
  const endRow = Math.min(totalDevices, page * pageSize);

  return (
    <div
      className={`pb-shell profile-${activeProfile}`}
      data-testid="adaptive-shell"
      data-profile={activeProfile}
      data-layout={layoutMode}
    >
      <header className="pb-header">
        <div className="pb-brand">
          <h1>PulseBridge CrossAPI 跨端控制台</h1>
          <div className="pb-badges">
            <span className="pb-badge" data-testid="active-profile">
              {activeProfile}
            </span>
            <span className="pb-badge pb-badge-muted" data-testid="layout-mode">
              {layoutMode} · {negotiation?.chart_downsample_points ?? 28} pts · budget {negotiation?.max_payload_kb ?? 256} KB · poll {Math.round(pollingMs / 1000)}s
            </span>
          </div>
        </div>

        <div className="pb-controls">
          <label className="pb-field">
            <span>视口档位 / Profile</span>
            <select
              className="ctrl-touch"
              data-testid="profile-override"
              value={profileOverride}
              onChange={(e) => setProfileOverride(e.target.value)}
            >
              <option value="auto">Auto 自动 ({viewportWidth}px)</option>
              <option value="desktop-wide">desktop-wide 桌面宽屏</option>
              <option value="tablet-split">tablet-split 平板双栏</option>
              <option value="mobile-compact">mobile-compact 手机紧凑</option>
              <option value="low-bandwidth-eink">low-bandwidth-eink 弱网墨水</option>
            </select>
          </label>

          <label className="pb-field">
            <span>网络 / Network</span>
            <select
              className="ctrl-touch"
              data-testid="network-tier"
              value={networkTier}
              onChange={(e) => setNetworkTier(e.target.value)}
            >
              <option value="broadband">broadband 宽带</option>
              <option value="4g">4g 移动</option>
              <option value="3g">3g (low-bw 弱网)</option>
              <option value="offline-cache">offline-cache 离线</option>
            </select>
          </label>

          <label className="pb-field">
            <span>区域 / Zone</span>
            <select
              className="ctrl-touch"
              data-testid="zone-filter"
              value={zone}
              onChange={(e) => setZone(e.target.value)}
            >
              <option value="">all zones 全部</option>
              <option value="north-bay">north-bay</option>
              <option value="south-port">south-port</option>
              <option value="east-grid">east-grid</option>
              <option value="west-tunnel">west-tunnel</option>
            </select>
          </label>

          <label className="pb-field">
            <span>检索 / Search</span>
            <input
              className="ctrl-touch"
              data-testid="search-input"
              placeholder="筛选节点 ID / Filter..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </label>
        </div>
      </header>

      {banner && (
        <div className="pb-banner" data-testid="status-banner">
          {banner}
        </div>
      )}

      <main className="pb-workspace">
        <div className="pb-list-col">
          <section className="pb-grid" data-testid="device-grid">
            {devices.map((d) => {
              const active = d.id === selectedId;
              return (
                <button
                  key={d.id}
                  type="button"
                  data-testid={`device-card-${d.id}`}
                  className={`pb-card ctrl-touch ${active ? 'is-selected' : ''}`}
                  onClick={() => setSelectedId(d.id)}
                >
                  <div className="pb-card-top">
                    <strong>{d.id}</strong>
                    <span className={`pb-status st-${d.status}`}>{d.status}</span>
                  </div>
                  <div className="pb-card-meta">
                    <span>{d.zone}</span>
                    <span>mode: {d.target_mode}</span>
                    <span>v{d.version}</span>
                  </div>
                  {!negotiation?.compact_units && d.hostname && (
                    <div className="pb-card-sub">{d.hostname} · {d.firmware}</div>
                  )}
                </button>
              );
            })}
          </section>

          <div className="pb-pagination" data-testid="pagination-bar">
            <button
              type="button"
              className="pb-btn ctrl-touch"
              data-testid="page-prev"
              disabled={page <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
            >
              Prev 上一页
            </button>
            <span className="pb-page-info" data-testid="page-info">
              Page {page}/{totalPages} · {startRow}-{endRow} / {totalDevices} total
            </span>
            <button
              type="button"
              className="pb-btn ctrl-touch"
              data-testid="page-next"
              disabled={page >= totalPages}
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
            >
              Next 下一页
            </button>
          </div>
        </div>

        {envelope && (
          <aside className="pb-inspector" data-testid="device-inspector">
            <div className="pb-inspector-head">
              <div>
                <h2>{envelope.device.id}</h2>
                <p className="pb-subline">
                  Profile: <strong>{envelope.profile}</strong> · Version <strong>v{envelope.device.version}</strong> · Mode{' '}
                  <strong data-testid="inspector-mode">{envelope.device.target_mode}</strong>
                </p>
              </div>
              <a className="pb-link-btn ctrl-touch" href="/api/v1/devices/export.csv">
                Export CSV
              </a>
            </div>

            <div className="pb-chart-box">
              <div className="pb-chart-label">
                <span>CPU 遥测 / Telemetry Sparkline</span>
                <span data-testid="downsample-count">{envelope.point_count} points</span>
              </div>
              <svg
                viewBox="0 0 280 68"
                className="pb-sparkline"
                data-testid="telemetry-sparkline"
                data-points={envelope.point_count}
              >
                <path d={chartStats.path} fill="none" stroke="currentColor" strokeWidth="2.5" />
              </svg>
              <div className="pb-chart-axis" data-testid="chart-axis">
                <span>
                  {chartStats.startSec}s ~ {chartStats.endSec}s
                </span>
                <span>
                  {chartStats.minCpu.toFixed(1)}% – {chartStats.maxCpu.toFixed(1)}% CPU
                </span>
              </div>
            </div>

            <div className="pb-metrics">
              <div>
                <span>电量 Battery</span>
                <strong>{envelope.device.battery_pct}%</strong>
              </div>
              <div>
                <span>信号 Signal</span>
                <strong>{envelope.device.signal_dbm !== undefined ? `${envelope.device.signal_dbm} dBm` : 'N/A (投影裁剪)'}</strong>
              </div>
              <div>
                <span>区域 Zone</span>
                <strong>{envelope.device.zone}</strong>
              </div>
            </div>

            <div className="pb-action-bar">
              <select
                className="ctrl-touch"
                data-testid="target-mode-select"
                value={nextMode}
                onChange={(e) => setNextMode(e.target.value)}
              >
                <option value="balanced">balanced</option>
                <option value="eco">eco</option>
                <option value="turbo">turbo</option>
                <option value="standby">standby</option>
              </select>

              <button
                type="button"
                className="pb-btn pb-btn-primary ctrl-touch"
                data-testid="dispatch-btn"
                disabled={busy}
                onClick={dispatchCommand}
              >
                Dispatch / 立即下发
              </button>

              <button
                type="button"
                className="pb-btn ctrl-touch"
                data-testid="queue-add-btn"
                disabled={busy}
                onClick={enqueueOp}
              >
                Queue Offline / 离线入队
              </button>

              <button
                type="button"
                className="pb-btn ctrl-touch"
                data-testid="queue-flush-btn"
                disabled={busy || queue.length === 0}
                onClick={flushQueue}
              >
                Flush Queue ({queue.length})
              </button>
            </div>
          </aside>
        )}
      </main>
    </div>
  );
}
