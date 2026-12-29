package model

type TelemetryPoint struct {
	TsOffsetSec int     `json:"ts_offset_sec"`
	CPUPct      float64 `json:"cpu_pct"`
	MemMB       int     `json:"mem_mb"`
	RTTMs       int     `json:"rtt_ms"`
}

type Device struct {
	ID              string           `json:"id"`
	Hostname        string           `json:"hostname,omitempty"`
	Zone            string           `json:"zone"`
	HardwareClass   string           `json:"hardware_class,omitempty"`
	Firmware        string           `json:"firmware,omitempty"`
	Status          string           `json:"status"`
	BatteryPct      int              `json:"battery_pct"`
	SignalDBm       int              `json:"signal_dbm,omitempty"`
	Version         int64            `json:"version"`
	TargetMode      string           `json:"target_mode"`
	HardwareSpec    string           `json:"hardware_spec,omitempty"`
	Notes           string           `json:"notes,omitempty"`
	UpdatedAt       string           `json:"updated_at,omitempty"`
	TelemetrySeries []TelemetryPoint `json:"telemetry_series,omitempty"`
}

type CommandRequest struct {
	Action          string `json:"action"`
	TargetMode      string `json:"target_mode,omitempty"`
	Firmware        string `json:"firmware,omitempty"`
	ExpectedVersion int64  `json:"expected_version"`
}

type AdaptNegotiateRequest struct {
	ViewportWidth     int     `json:"viewport_width"`
	ViewportHeight    int     `json:"viewport_height"`
	DPR               float64 `json:"dpr"`
	DeviceClass       string  `json:"device_class"`
	NetworkTier       string  `json:"network_tier"`
	TelemetryBudgetKB int     `json:"telemetry_budget_kb"`
	ProfileOverride   string  `json:"profile_override,omitempty"`
}

type AdaptNegotiateResponse struct {
	Profile               string   `json:"profile"`
	LayoutMode            string   `json:"layout_mode"`
	Columns               int      `json:"columns"`
	PageSize              int      `json:"page_size"`
	ChartDownsamplePoints int      `json:"chart_downsample_points"`
	FieldProjection       []string `json:"field_projection"`
	PollingIntervalMs     int      `json:"polling_interval_ms"`
	CompactUnits          bool     `json:"compact_units"`
	MaxPayloadKB          int      `json:"max_payload_kb"`
	ETag                  string   `json:"etag"`
}

type DeviceEnvelope struct {
	Profile         string           `json:"profile"`
	LayoutMode      string           `json:"layout_mode"`
	Device          Device           `json:"device"`
	TelemetryPoints []TelemetryPoint `json:"telemetry_points"`
	PointCount      int              `json:"point_count"`
	FieldProjection []string         `json:"field_projection"`
	ETag            string           `json:"etag"`
}

type SyncQueueOperation struct {
	DeviceID        string `json:"device_id"`
	Action          string `json:"action"`
	TargetMode      string `json:"target_mode,omitempty"`
	Firmware        string `json:"firmware,omitempty"`
	ExpectedVersion int64  `json:"expected_version"`
}

type SyncQueueRequest struct {
	ClientID   string               `json:"client_id"`
	Operations []SyncQueueOperation `json:"operations"`
}

type SyncQueueResult struct {
	OperationID    string   `json:"operation_id"`
	ClientID       string   `json:"client_id"`
	AppliedCount   int      `json:"applied_count"`
	UpdatedDevices []Device `json:"updated_devices"`
	Replayed       bool     `json:"replayed"`
}
