package model

type TelemetryPoint struct {
	TsOffsetSec int     `json:"ts_offset_sec"`
	CPUPct      float64 `json:"cpu_pct"`
	MemMB       int     `json:"mem_mb"`
	RTTMs       int     `json:"rtt_ms"`
}

type Device struct {
	ID              string           `json:"id"`
	Hostname        string           `json:"hostname"`
	Zone            string           `json:"zone"`
	HardwareClass   string           `json:"hardware_class"`
	Firmware        string           `json:"firmware"`
	Status          string           `json:"status"`
	BatteryPct      int              `json:"battery_pct"`
	SignalDBm       int              `json:"signal_dbm"`
	Version         int64            `json:"version"`
	TargetMode      string           `json:"target_mode"`
	HardwareSpec    string           `json:"hardware_spec,omitempty"`
	Notes           string           `json:"notes,omitempty"`
	UpdatedAt       string           `json:"updated_at"`
	TelemetrySeries []TelemetryPoint `json:"telemetry_series"`
}

type CommandRequest struct {
	Action          string `json:"action"`
	TargetMode      string `json:"target_mode,omitempty"`
	Firmware        string `json:"firmware,omitempty"`
	ExpectedVersion int64  `json:"expected_version"`
}
