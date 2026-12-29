import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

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

interface InFlightBatch {
  idempotencyKey: string;
  body: {
    client_id: string;
    operations: QueuedOp[];
  };
}

type Lang = 'zh' | 'en';
type ChartMetric = 'cpu' | 'mem' | 'rtt';

const QUEUE_STORAGE_KEY = 'pulsebridge_offline_queue_v1';
const INFLIGHT_STORAGE_KEY = 'pulsebridge_inflight_batch_v1';

const COPY = {
  zh: {
    title: 'PulseBridge 跨端网关控制台',
    profile: '视图档位',
    network: '网络档位',
    zone: '所属区域',
    search: '节点检索',
    searchPlaceholder: '输入节点 ID 或主机名...',
    allZones: '全部区域',
    filtersBtn: '筛选与档位',
    summaryOnline: '在线',
    summaryDegraded: '降级告警',
    summaryQueue: '待同步',
    prev: '上一页',
    next: '下一页',
    exportCsv: '导出 CSV',
    telemetryTitle: '时序遥测曲线',
    pointsUnit: '点',
    battery: '电量',
    signal: '信号强度',
    zoneLabel: '区域',
    signalProjected: '已投影裁剪',
    dispatch: '立即下发',
    queueAdd: '加入离线队列',
    queueFlush: '同步队列',
    queueClear: '清空待同步',
    autoPrefix: '自动',
    pollPrefix: '轮询',
    budgetPrefix: '上限',
    netOfflineList: '后端连接中断，当前展示已缓存列表；可将控制指令暂存离线队列，恢复后一键同步。',
    netOfflineAction: '网络暂不可用，待同步批次已持久化保存（原幂等键保留），恢复后可直接重试。',
    netOfflineEnv: '遥测接口暂不可达，请检查微服务连接状态。',
    negotiateErr: (status: number) => `视口能力协商返回异常 (${status})，已沿用上次适配配置。`,
    listErr: (status: number) => `设备列表请求失败 (${status})，请稍后重试。`,
    envErr: (id: string, status: number) => `设备 ${id} 遥测包络获取失败 (${status})。`,
    cmdConflict: (err: string) => `版本冲突：设备已被其他终端更新，请刷新后重试 (${err})`,
    cmdFail: (status: number, err: string) => `指令下发失败 (${status}): ${err}`,
    cmdSuccess: (mode: string, id: string, ver: number) => `已下发 ${mode} 至 ${id}（v${ver}）`,
    queuedMsg: (id: string, mode: string, ver: number) => `已写入本地离线队列：${id} → ${mode}（预期 v${ver}）`,
    syncConflict: (err: string) => `批量同步发生版本冲突，已原子回滚零脏写 (${err})，可点“清空待同步”清理过期项。`,
    syncFail: (status: number) => `队列同步失败 (${status})，原批次键与请求体已保留，可安全重试。`,
    syncSuccess: (count: number, opId: string, replayed: boolean) =>
      replayed
        ? `已通过原幂等键安全重放确认 ${count} 条指令（${opId}），未重复递增版本。`
        : `已原子同步 ${count} 条离线指令（${opId}）`,
    queueCleared: '已清空本地待同步与冻结批次缓存。',
    inFlightLocked: '当前设备有待确认的冻结同步批次，请先点击“同步队列”确认回执或“清空待同步”后再下发/追加指令。',
  },
  en: {
    title: 'PulseBridge CrossAPI Console',
    profile: 'Profile',
    network: 'Network',
    zone: 'Zone',
    search: 'Search',
    searchPlaceholder: 'Filter node ID or host...',
    allZones: 'All Zones',
    filtersBtn: 'Filters & Profile',
    summaryOnline: 'Online',
    summaryDegraded: 'Degraded',
    summaryQueue: 'Pending Sync',
    prev: 'Prev',
    next: 'Next',
    exportCsv: 'Export CSV',
    telemetryTitle: 'Telemetry Trend',
    pointsUnit: 'pts',
    battery: 'Battery',
    signal: 'Signal',
    zoneLabel: 'Zone',
    signalProjected: 'Omitted',
    dispatch: 'Dispatch',
    queueAdd: 'Queue Offline',
    queueFlush: 'Flush Queue',
    queueClear: 'Clear Queue',
    autoPrefix: 'Auto',
    pollPrefix: 'Poll',
    budgetPrefix: 'Budget',
    netOfflineList: 'Backend unreachable; showing cached devices. Stage changes offline and flush once restored.',
    netOfflineAction: 'Connection lost; frozen batch key and payload preserved for safe idempotent retry.',
    netOfflineEnv: 'Telemetry endpoint unreachable; verify microservice availability.',
    negotiateErr: (status: number) => `Capability negotiation failed (${status}); keeping previous profile.`,
    listErr: (status: number) => `Failed to load device list (${status}); please retry shortly.`,
    envErr: (id: string, status: number) => `Failed to fetch telemetry envelope for ${id} (${status}).`,
    cmdConflict: (err: string) => `Version conflict: device updated elsewhere (${err}). Refresh and retry.`,
    cmdFail: (status: number, err: string) => `Command rejected (${status}): ${err}`,
    cmdSuccess: (mode: string, id: string, ver: number) => `Dispatched ${mode} to ${id} (v${ver})`,
    queuedMsg: (id: string, mode: string, ver: number) => `Queued offline: ${id} -> ${mode} (expected v${ver})`,
    syncConflict: (err: string) => `Batch version conflict (${err}): atomically aborted. Use Clear Queue to discard stale ops.`,
    syncFail: (status: number) => `Queue sync failed (${status}); persisted key and payload retained for retry.`,
    syncSuccess: (count: number, opId: string, replayed: boolean) =>
      replayed
        ? `Idempotent replay confirmed ${count} op(s) (${opId}); version unchanged.`
        : `Atomically synced ${count} queued op(s) (${opId})`,
    queueCleared: 'Cleared local pending queue and frozen retry batch.',
    inFlightLocked: 'This device has an unconfirmed retry batch. Flush Queue or Clear Queue before issuing new ops.',
  },
} as const;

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

function readStoredInFlight(): InFlightBatch | null {
  try {
    const raw = window.localStorage.getItem(INFLIGHT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed.idempotencyKey === 'string' &&
      parsed.body &&
      Array.isArray(parsed.body.operations)
    ) {
      return parsed as InFlightBatch;
    }
    return null;
  } catch {
    return null;
  }
}

function makeBatchKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `ui-sync-${crypto.randomUUID()}`;
  }
  return `ui-sync-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function detectDeviceClass(width: number): string {
  if (width < 640) return 'mobile';
  if (width < 1080) return 'tablet';
  return 'desktop';
}

export default function AdaptiveView() {
  const [lang, setLang] = useState<Lang>('zh');
  const [viewportWidth, setViewportWidth] = useState<number>(() => window.innerWidth);
  const prevWideRef = useRef<boolean>(window.innerWidth >= 640);
  const [filtersOpen, setFiltersOpen] = useState<boolean>(() => window.innerWidth >= 640);
  const [profileOverride, setProfileOverride] = useState<string>('auto');
  const [networkTier, setNetworkTier] = useState<string>('broadband');
  const [negotiation, setNegotiation] = useState<NegotiateResponse | null>(null);

  const [devices, setDevices] = useState<DeviceItem[]>([]);
  const [totalDevices, setTotalDevices] = useState<number>(0);
  const [fleetCounts, setFleetCounts] = useState<{ online: number; degraded: number }>({ online: 0, degraded: 0 });
  const [page, setPage] = useState<number>(1);
  const [zone, setZone] = useState<string>('');
  const [statusFilter, setStatusFilter] = useState<string>('');
  const [search, setSearch] = useState<string>('');
  const [selectedId, setSelectedId] = useState<string>('gw-nb-01');
  const [envelope, setEnvelope] = useState<DeviceEnvelope | null>(null);
  const [chartMetric, setChartMetric] = useState<ChartMetric>('cpu');

  const [nextMode, setNextMode] = useState<string>('turbo');
  const [queue, setQueue] = useState<QueuedOp[]>(() => readStoredQueue());
  const [inFlight, setInFlight] = useState<InFlightBatch | null>(() => readStoredInFlight());
  const [banner, setBanner] = useState<{ tone: 'info' | 'warn'; text: string } | null>(null);
  const [busy, setBusy] = useState<boolean>(false);

  const t = COPY[lang];

  useEffect(() => {
    try {
      window.localStorage.setItem(QUEUE_STORAGE_KEY, JSON.stringify(queue));
    } catch {
      // ignore storage quota failure
    }
  }, [queue]);

  useEffect(() => {
    try {
      if (inFlight) {
        window.localStorage.setItem(INFLIGHT_STORAGE_KEY, JSON.stringify(inFlight));
      } else {
        window.localStorage.removeItem(INFLIGHT_STORAGE_KEY);
      }
    } catch {
      // ignore storage quota failure
    }
  }, [inFlight]);

  useEffect(() => {
    const onResize = () => {
      const w = window.innerWidth;
      setViewportWidth(w);
      const isWide = w >= 640;
      if (isWide !== prevWideRef.current) {
        prevWideRef.current = isWide;
        setFiltersOpen(isWide);
      }
    };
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
        setBanner({ tone: 'warn', text: COPY[lang].negotiateErr(res.status) });
        return;
      }
      const data: NegotiateResponse = await res.json();
      setNegotiation(data);
    } catch {
      setBanner({ tone: 'warn', text: COPY[lang].netOfflineList });
    }
  }, [viewportWidth, networkTier, profileOverride, lang]);

  useEffect(() => {
    void negotiate();
  }, [negotiate]);

  const pageSize = negotiation?.page_size ?? 16;

  useEffect(() => {
    setPage(1);
  }, [zone, statusFilter, search, pageSize]);

  const loadDevices = useCallback(async () => {
    const params = new URLSearchParams();
    params.set('page', String(page));
    params.set('page_size', String(pageSize));
    if (zone) params.set('zone', zone);
    if (statusFilter) params.set('status', statusFilter);
    if (search.trim()) params.set('q', search.trim());
    try {
      const res = await fetch(`/api/v1/devices?${params.toString()}`);
      if (!res.ok) {
        setBanner({ tone: 'warn', text: COPY[lang].listErr(res.status) });
        return;
      }
      const data = await res.json();
      const list: DeviceItem[] = data.items ?? [];
      setDevices(list);
      setTotalDevices(typeof data.total === 'number' ? data.total : list.length);
      if (list.length > 0 && !list.some((d) => d.id === selectedId)) {
        setSelectedId(list[0].id);
      }

      if (data.fleet_summary && typeof data.fleet_summary.online === 'number') {
        setFleetCounts({
          online: data.fleet_summary.online,
          degraded: Number(data.fleet_summary.degraded ?? 0),
        });
      } else {
        const online = list.filter((d) => d.status === 'online').length;
        const degraded = list.filter((d) => d.status === 'degraded').length;
        setFleetCounts({ online, degraded });
      }
    } catch {
      setBanner({ tone: 'warn', text: COPY[lang].netOfflineList });
    }
  }, [page, pageSize, zone, statusFilter, search, selectedId, lang]);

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
        setBanner({ tone: 'warn', text: COPY[lang].envErr(selectedId, res.status) });
        return;
      }
      const env: DeviceEnvelope = await res.json();
      setEnvelope(env);
    } catch {
      setBanner({ tone: 'warn', text: COPY[lang].netOfflineEnv });
    }
  }, [selectedId, viewportWidth, networkTier, profileOverride, lang]);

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
    setBanner(null);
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
        setBanner({
          tone: 'warn',
          text:
            res.status === 409
              ? t.cmdConflict(String(body.error ?? '409'))
              : t.cmdFail(res.status, String(body.error ?? 'error')),
        });
      } else {
        setBanner({ tone: 'info', text: t.cmdSuccess(nextMode, envelope.device.id, body.device.version) });
        await Promise.all([loadDevices(), loadEnvelope()]);
      }
    } catch {
      setBanner({ tone: 'warn', text: t.netOfflineAction });
    } finally {
      setBusy(false);
    }
  };

  const selectedLockedByInFlight = Boolean(
    inFlight && envelope && inFlight.body.operations.some((op) => op.device_id === envelope.device.id)
  );

  const enqueueOp = () => {
    if (!envelope || selectedLockedByInFlight) return;
    const queuedOffset = queue.filter((q) => q.device_id === envelope.device.id).length;
    const nextExpected = envelope.device.version + queuedOffset;
    setQueue((prev) => [
      ...prev,
      {
        device_id: envelope.device.id,
        action: 'set_mode',
        target_mode: nextMode,
        expected_version: nextExpected,
      },
    ]);
    setBanner({
      tone: 'info',
      text: t.queuedMsg(envelope.device.id, nextMode, nextExpected),
    });
  };

  const clearPendingSync = () => {
    setQueue([]);
    setInFlight(null);
    window.localStorage.removeItem(QUEUE_STORAGE_KEY);
    window.localStorage.removeItem(INFLIGHT_STORAGE_KEY);
    setBanner({ tone: 'info', text: t.queueCleared });
  };

  const flushQueue = async () => {
    const activeBatch: InFlightBatch | null =
      inFlight ??
      (queue.length > 0
        ? {
            idempotencyKey: makeBatchKey(),
            body: {
              client_id: negotiation?.profile ?? 'web-client',
              operations: queue,
            },
          }
        : null);
    if (!activeBatch) return;

    // Persist exact key + body BEFORE sending and clear staged queue so new ops never mutate this batch
    if (!inFlight) {
      setInFlight(activeBatch);
      setQueue([]);
      window.localStorage.setItem(INFLIGHT_STORAGE_KEY, JSON.stringify(activeBatch));
      window.localStorage.setItem(QUEUE_STORAGE_KEY, '[]');
    }

    setBusy(true);
    setBanner(null);
    try {
      const res = await fetch('/api/v1/devices/sync-queue', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': activeBatch.idempotencyKey,
        },
        body: JSON.stringify(activeBatch.body),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setBanner({
          tone: 'warn',
          text:
            res.status === 409
              ? t.syncConflict(String(body.error ?? '409'))
              : t.syncFail(res.status),
        });
      } else {
        setInFlight(null);
        window.localStorage.removeItem(INFLIGHT_STORAGE_KEY);
        setBanner({
          tone: 'info',
          text: t.syncSuccess(
            Number(body.applied_count ?? activeBatch.body.operations.length),
            String(body.operation_id ?? 'ok'),
            Boolean(body.replayed)
          ),
        });
        await Promise.all([loadDevices(), loadEnvelope()]);
      }
    } catch {
      setBanner({ tone: 'warn', text: t.netOfflineAction });
    } finally {
      setBusy(false);
    }
  };

  const chartStats = useMemo(() => {
    const pts = envelope?.telemetry_points ?? [];
    if (pts.length === 0) {
      return { path: '', minVal: 0, maxVal: 0, unit: '%', label: 'CPU', startSec: 0, endSec: 0 };
    }
    const vals = pts.map((p) =>
      chartMetric === 'cpu' ? p.cpu_pct : chartMetric === 'mem' ? p.mem_mb : p.rtt_ms
    );
    const w = 280;
    const h = 72;
    const minVal = Math.min(...vals);
    const maxVal = Math.max(...vals);
    const span = Math.max(maxVal - minVal, 1);
    const path = vals
      .map((v, idx) => {
        const x = vals.length === 1 ? w / 2 : (idx / (vals.length - 1)) * w;
        const y = h - 8 - ((v - minVal) / span) * (h - 16);
        return `${idx === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(' ');
    return {
      path,
      minVal,
      maxVal,
      unit: chartMetric === 'cpu' ? '%' : chartMetric === 'mem' ? ' MB' : ' ms',
      label: chartMetric === 'cpu' ? 'CPU' : chartMetric === 'mem' ? 'Memory' : 'RTT',
      startSec: pts[0].ts_offset_sec,
      endSec: pts[pts.length - 1].ts_offset_sec,
    };
  }, [envelope, chartMetric]);

  const activeProfile = negotiation?.profile ?? 'desktop-wide';
  const layoutMode = negotiation?.layout_mode ?? 'desktop-grid';
  const totalPages = Math.max(1, Math.ceil(totalDevices / Math.max(1, pageSize)));
  const startRow = totalDevices === 0 ? 0 : (page - 1) * pageSize + 1;
  const endRow = Math.min(totalDevices, page * pageSize);
  const pendingCount = (inFlight ? inFlight.body.operations.length : 0) + queue.length;

  return (
    <div
      className={`pb-shell profile-${activeProfile}`}
      data-testid="adaptive-shell"
      data-profile={activeProfile}
      data-layout={layoutMode}
    >
      <header className="pb-header">
        <div className="pb-top-row">
          <div className="pb-brand">
            <h1>{t.title}</h1>
            <div className="pb-badges">
              <span className="pb-badge" data-testid="active-profile">
                {activeProfile}
              </span>
              <span className="pb-badge pb-badge-muted" data-testid="layout-mode">
                {layoutMode} · {negotiation?.chart_downsample_points ?? 28} {t.pointsUnit} · {t.budgetPrefix} {negotiation?.max_payload_kb ?? 256} KB · {t.pollPrefix} {Math.round(pollingMs / 1000)}s
              </span>
            </div>
          </div>

          <div className="pb-quick-actions">
            <div className="pb-fleet-strip" data-testid="fleet-summary">
              <button
                type="button"
                className={`pb-pill ctrl-touch ${statusFilter === 'online' ? 'is-active' : ''}`}
                onClick={() => setStatusFilter((s) => (s === 'online' ? '' : 'online'))}
              >
                {t.summaryOnline} {fleetCounts.online}
              </button>
              <button
                type="button"
                className={`pb-pill pb-pill-warn ctrl-touch ${statusFilter === 'degraded' ? 'is-active' : ''}`}
                onClick={() => setStatusFilter((s) => (s === 'degraded' ? '' : 'degraded'))}
              >
                {t.summaryDegraded} {fleetCounts.degraded}
              </button>
              <span className="pb-pill pb-pill-queue">
                {t.summaryQueue} {pendingCount}
              </span>
            </div>

            <button
              type="button"
              className="pb-btn pb-btn-compact ctrl-touch"
              data-testid="lang-toggle"
              onClick={() => setLang((l) => (l === 'zh' ? 'en' : 'zh'))}
            >
              {lang === 'zh' ? 'EN / 中文' : '中文 / EN'}
            </button>

            {viewportWidth < 640 && (
              <button
                type="button"
                className="pb-btn pb-btn-compact ctrl-touch"
                data-testid="filters-toggle"
                onClick={() => setFiltersOpen((o) => !o)}
              >
                {t.filtersBtn} {filtersOpen ? '▲' : '▼'}
              </button>
            )}
          </div>
        </div>

        {(filtersOpen || viewportWidth >= 640) && (
          <div className="pb-controls" data-testid="controls-drawer">
            <label className="pb-field">
              <span>{t.profile}</span>
              <select
                className="ctrl-touch"
                data-testid="profile-override"
                value={profileOverride}
                onChange={(e) => setProfileOverride(e.target.value)}
              >
                <option value="auto">{t.autoPrefix} ({viewportWidth}px)</option>
                <option value="desktop-wide">desktop-wide</option>
                <option value="tablet-split">tablet-split</option>
                <option value="mobile-compact">mobile-compact</option>
                <option value="low-bandwidth-eink">low-bandwidth-eink</option>
              </select>
            </label>

            <label className="pb-field">
              <span>{t.network}</span>
              <select
                className="ctrl-touch"
                data-testid="network-tier"
                value={networkTier}
                onChange={(e) => setNetworkTier(e.target.value)}
              >
                <option value="broadband">broadband</option>
                <option value="4g">4g</option>
                <option value="3g">3g</option>
                <option value="offline-cache">offline-cache</option>
              </select>
            </label>

            <label className="pb-field">
              <span>{t.zone}</span>
              <select
                className="ctrl-touch"
                data-testid="zone-filter"
                value={zone}
                onChange={(e) => setZone(e.target.value)}
              >
                <option value="">{t.allZones}</option>
                <option value="north-bay">north-bay</option>
                <option value="south-port">south-port</option>
                <option value="east-grid">east-grid</option>
                <option value="west-tunnel">west-tunnel</option>
              </select>
            </label>

            <label className="pb-field">
              <span>{t.search}</span>
              <input
                className="ctrl-touch"
                data-testid="search-input"
                placeholder={t.searchPlaceholder}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </label>
          </div>
        )}
      </header>

      {banner && (
        <div
          className={`pb-banner ${banner.tone === 'warn' ? 'pb-banner-warn' : ''}`}
          data-testid="status-banner"
        >
          {banner.text}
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
                    <span>{d.target_mode}</span>
                    <span>v{d.version}</span>
                  </div>
                  <div className="pb-card-sub">
                    <span>{d.battery_pct}%</span>
                    {d.signal_dbm !== undefined && <span> · {d.signal_dbm} dBm</span>}
                    {!negotiation?.compact_units && d.hostname && <span> · {d.firmware}</span>}
                  </div>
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
              {t.prev}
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
              {t.next}
            </button>
          </div>
        </div>

        {envelope && (
          <aside className="pb-inspector" data-testid="device-inspector">
            <div className="pb-inspector-head">
              <div>
                <h2>{envelope.device.id}</h2>
                <p className="pb-subline">
                  {envelope.profile} · v{envelope.device.version} ·{' '}
                  <strong data-testid="inspector-mode">{envelope.device.target_mode}</strong>
                </p>
              </div>
              <a className="pb-link-btn ctrl-touch" href="/api/v1/devices/export.csv">
                {t.exportCsv}
              </a>
            </div>

            <div className="pb-chart-box">
              <div className="pb-chart-label">
                <span>{t.telemetryTitle}</span>
                <div className="pb-metric-tabs" data-testid="metric-tabs">
                  {(['cpu', 'mem', 'rtt'] as const).map((m) => (
                    <button
                      key={m}
                      type="button"
                      data-testid={`metric-tab-${m}`}
                      className={`pb-tab ${chartMetric === m ? 'is-active' : ''}`}
                      onClick={() => setChartMetric(m)}
                    >
                      {m.toUpperCase()}
                    </button>
                  ))}
                  <span data-testid="downsample-count">
                    {envelope.point_count} {t.pointsUnit}
                  </span>
                </div>
              </div>
              <svg
                viewBox="0 0 280 72"
                className="pb-sparkline"
                data-testid="telemetry-sparkline"
                data-points={envelope.point_count}
              >
                <line x1="0" y1="12" x2="280" y2="12" className="pb-gridline" />
                <line x1="0" y1="36" x2="280" y2="36" className="pb-gridline" />
                <line x1="0" y1="60" x2="280" y2="60" className="pb-gridline" />
                <path d={chartStats.path} fill="none" stroke="currentColor" strokeWidth="2.5" />
              </svg>
              <div className="pb-chart-axis" data-testid="chart-axis">
                <span>
                  {chartStats.startSec}s ~ {chartStats.endSec}s
                </span>
                <span>
                  {chartStats.label}: {chartStats.minVal.toFixed(chartMetric === 'cpu' ? 1 : 0)}
                  {chartStats.unit} – {chartStats.maxVal.toFixed(chartMetric === 'cpu' ? 1 : 0)}
                  {chartStats.unit}
                </span>
              </div>
            </div>

            <div className="pb-metrics" data-testid="inspector-metrics">
              <div>
                <span>{t.battery}</span>
                <strong>{envelope.device.battery_pct}%</strong>
              </div>
              <div>
                <span>{t.signal}</span>
                <strong>
                  {envelope.device.signal_dbm !== undefined
                    ? `${envelope.device.signal_dbm} dBm`
                    : t.signalProjected}
                </strong>
              </div>
              <div>
                <span>{t.zoneLabel}</span>
                <strong>{envelope.device.zone}</strong>
              </div>
            </div>

            {selectedLockedByInFlight && (
              <div className="pb-banner pb-banner-warn" data-testid="inflight-lock-hint">
                {t.inFlightLocked}
              </div>
            )}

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
                disabled={busy || selectedLockedByInFlight}
                onClick={dispatchCommand}
              >
                {t.dispatch}
              </button>

              <button
                type="button"
                className="pb-btn ctrl-touch"
                data-testid="queue-add-btn"
                disabled={busy || selectedLockedByInFlight}
                onClick={enqueueOp}
              >
                {t.queueAdd}
              </button>

              <button
                type="button"
                className="pb-btn ctrl-touch"
                data-testid="queue-flush-btn"
                disabled={busy || pendingCount === 0}
                onClick={flushQueue}
              >
                {t.queueFlush} ({pendingCount})
              </button>

              {pendingCount > 0 && (
                <button
                  type="button"
                  className="pb-btn pb-btn-compact ctrl-touch"
                  data-testid="queue-clear-btn"
                  disabled={busy}
                  onClick={clearPendingSync}
                >
                  {t.queueClear}
                </button>
              )}
            </div>
          </aside>
        )}
      </main>
    </div>
  );
}
