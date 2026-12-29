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
  signal_dbm: number;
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
  const [zone, setZone] = useState<string>('');
  const [search, setSearch] = useState<string>('');
  const [selectedId, setSelectedId] = useState<string>('gw-nb-01');
  const [envelope, setEnvelope] = useState<DeviceEnvelope | null>(null);

  const [nextMode, setNextMode] = useState<string>('turbo');
  const [queue, setQueue] = useState<QueuedOp[]>([]);
  const [banner, setBanner] = useState<string>('');
  const [busy, setBusy] = useState<boolean>(false);

  useEffect(() => {
    const onResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const negotiate = useCallback(async () => {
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
    if (res.ok) {
      const data: NegotiateResponse = await res.json();
      setNegotiation(data);
    }
  }, [viewportWidth, networkTier, profileOverride]);

  useEffect(() => {
    void negotiate();
  }, [negotiate]);

  const loadDevices = useCallback(async () => {
    const pageSize = negotiation?.page_size ?? 16;
    const params = new URLSearchParams();
    params.set('page_size', String(pageSize));
    if (zone) params.set('zone', zone);
    if (search.trim()) params.set('q', search.trim());
    const res = await fetch(`/api/v1/devices?${params.toString()}`);
    if (res.ok) {
      const data = await res.json();
      const list: DeviceItem[] = data.items ?? [];
      setDevices(list);
      if (list.length > 0 && !list.some((d) => d.id === selectedId)) {
        setSelectedId(list[0].id);
      }
    }
  }, [negotiation?.page_size, zone, search, selectedId]);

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
    const res = await fetch(`/api/v1/devices/${encodeURIComponent(selectedId)}/envelope?${params.toString()}`);
    if (res.ok) {
      const env: DeviceEnvelope = await res.json();
      setEnvelope(env);
    }
  }, [selectedId, viewportWidth, networkTier, profileOverride]);

  useEffect(() => {
    void loadEnvelope();
  }, [loadEnvelope]);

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
      const body = await res.json();
      if (!res.ok) {
        setBanner(`Command rejected (${res.status}): ${body.error ?? 'error'}`);
      } else {
        setBanner(`Dispatched ${nextMode} to ${envelope.device.id} (v${body.device.version})`);
        await Promise.all([loadDevices(), loadEnvelope()]);
      }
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
    setBanner(`Queued ${nextMode} for ${envelope.device.id} (expected v${nextExpected})`);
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
      const body = await res.json();
      if (!res.ok) {
        setBanner(`Queue sync conflict (${res.status}): ${body.error ?? 'error'}`);
      } else {
        setQueue([]);
        setBanner(`Synced ${body.applied_count} queued ops (${body.operation_id})`);
        await Promise.all([loadDevices(), loadEnvelope()]);
      }
    } finally {
      setBusy(false);
    }
  };

  const sparklinePath = useMemo(() => {
    const pts = envelope?.telemetry_points ?? [];
    if (pts.length === 0) return '';
    const w = 280;
    const h = 68;
    const minCpu = Math.min(...pts.map((p) => p.cpu_pct));
    const maxCpu = Math.max(...pts.map((p) => p.cpu_pct), minCpu + 1);
    return pts
      .map((p, idx) => {
        const x = pts.length === 1 ? w / 2 : (idx / (pts.length - 1)) * w;
        const y = h - 6 - ((p.cpu_pct - minCpu) / (maxCpu - minCpu)) * (h - 12);
        return `${idx === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(' ');
  }, [envelope]);

  const activeProfile = negotiation?.profile ?? 'desktop-wide';
  const layoutMode = negotiation?.layout_mode ?? 'desktop-grid';

  return (
    <div
      className={`pb-shell profile-${activeProfile}`}
      data-testid="adaptive-shell"
      data-profile={activeProfile}
      data-layout={layoutMode}
    >
      <header className="pb-header">
        <div className="pb-brand">
          <h1>PulseBridge CrossAPI</h1>
          <div className="pb-badges">
            <span className="pb-badge" data-testid="active-profile">
              {activeProfile}
            </span>
            <span className="pb-badge pb-badge-muted" data-testid="layout-mode">
              {layoutMode} · {negotiation?.chart_downsample_points ?? 28} pts · budget {negotiation?.max_payload_kb ?? 256} KB
            </span>
          </div>
        </div>

        <div className="pb-controls">
          <label className="pb-field">
            <span>Profile</span>
            <select
              className="ctrl-touch"
              data-testid="profile-override"
              value={profileOverride}
              onChange={(e) => setProfileOverride(e.target.value)}
            >
              <option value="auto">Auto ({viewportWidth}px)</option>
              <option value="desktop-wide">desktop-wide</option>
              <option value="tablet-split">tablet-split</option>
              <option value="mobile-compact">mobile-compact</option>
              <option value="low-bandwidth-eink">low-bandwidth-eink</option>
            </select>
          </label>

          <label className="pb-field">
            <span>Network</span>
            <select
              className="ctrl-touch"
              data-testid="network-tier"
              value={networkTier}
              onChange={(e) => setNetworkTier(e.target.value)}
            >
              <option value="broadband">broadband</option>
              <option value="4g">4g</option>
              <option value="3g">3g (low-bw)</option>
              <option value="offline-cache">offline-cache</option>
            </select>
          </label>

          <label className="pb-field">
            <span>Zone</span>
            <select
              className="ctrl-touch"
              data-testid="zone-filter"
              value={zone}
              onChange={(e) => setZone(e.target.value)}
            >
              <option value="">all zones</option>
              <option value="north-bay">north-bay</option>
              <option value="south-port">south-port</option>
              <option value="east-grid">east-grid</option>
              <option value="west-tunnel">west-tunnel</option>
            </select>
          </label>

          <label className="pb-field">
            <span>Search</span>
            <input
              className="ctrl-touch"
              data-testid="search-input"
              placeholder="Filter node ID..."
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
                <span>Telemetry Sparkline</span>
                <span data-testid="downsample-count">{envelope.point_count} points</span>
              </div>
              <svg
                viewBox="0 0 280 68"
                className="pb-sparkline"
                data-testid="telemetry-sparkline"
                data-points={envelope.point_count}
              >
                <path d={sparklinePath} fill="none" stroke="currentColor" strokeWidth="2.5" />
              </svg>
            </div>

            <div className="pb-metrics">
              <div>
                <span>Battery</span>
                <strong>{envelope.device.battery_pct}%</strong>
              </div>
              <div>
                <span>Signal</span>
                <strong>{envelope.device.signal_dbm} dBm</strong>
              </div>
              <div>
                <span>Zone</span>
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
                Dispatch Command
              </button>

              <button
                type="button"
                className="pb-btn ctrl-touch"
                data-testid="queue-add-btn"
                disabled={busy}
                onClick={enqueueOp}
              >
                Queue Offline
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
