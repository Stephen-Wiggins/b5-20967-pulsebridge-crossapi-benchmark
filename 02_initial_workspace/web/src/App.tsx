import { useEffect, useState } from 'react';

interface Device {
  id: string;
  hostname: string;
  zone: string;
  hardware_class: string;
  firmware: string;
  status: string;
  battery_pct: number;
  signal_dbm: number;
  version: number;
  target_mode: string;
}

export default function App() {
  const [devices, setDevices] = useState<Device[]>([]);
  const [zone, setZone] = useState('');

  useEffect(() => {
    const qs = zone ? `?zone=${encodeURIComponent(zone)}` : '';
    fetch(`/api/v1/devices${qs}`)
      .then((r) => r.json())
      .then((d) => setDevices(d.items ?? []))
      .catch(() => setDevices([]));
  }, [zone]);

  return (
    <div className="legacy-shell">
      <header className="legacy-header">
        <h1>PulseBridge Gateway Console (Desktop Legacy)</h1>
        <select value={zone} onChange={(e) => setZone(e.target.value)}>
          <option value="">All Zones</option>
          <option value="north-bay">north-bay</option>
          <option value="south-port">south-port</option>
          <option value="east-grid">east-grid</option>
          <option value="west-tunnel">west-tunnel</option>
        </select>
      </header>
      <table className="legacy-table">
        <thead>
          <tr>
            <th>ID</th>
            <th>Hostname</th>
            <th>Zone</th>
            <th>Hardware</th>
            <th>Firmware</th>
            <th>Mode</th>
            <th>Battery</th>
            <th>Signal</th>
            <th>Version</th>
          </tr>
        </thead>
        <tbody>
          {devices.map((d) => (
            <tr key={d.id}>
              <td>{d.id}</td>
              <td>{d.hostname}</td>
              <td>{d.zone}</td>
              <td>{d.hardware_class}</td>
              <td>{d.firmware}</td>
              <td>{d.target_mode}</td>
              <td>{d.battery_pct}%</td>
              <td>{d.signal_dbm} dBm</td>
              <td>v{d.version}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
