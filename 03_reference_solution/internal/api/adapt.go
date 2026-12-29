package api

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
	"strings"

	"pulsebridge/internal/model"
)

func NegotiateProfile(req model.AdaptNegotiateRequest) model.AdaptNegotiateResponse {
	override := strings.ToLower(strings.TrimSpace(req.ProfileOverride))
	devClass := strings.ToLower(strings.TrimSpace(req.DeviceClass))
	netTier := strings.ToLower(strings.TrimSpace(req.NetworkTier))
	width := req.ViewportWidth
	if width <= 0 {
		switch devClass {
		case "mobile":
			width = 390
		case "tablet":
			width = 768
		case "eink":
			width = 600
		default:
			width = 1280
		}
	}

	var profile string
	switch {
	case override == "low-bandwidth-eink" || devClass == "eink" || netTier == "3g" || netTier == "2g" || netTier == "offline-cache" || (req.TelemetryBudgetKB > 0 && req.TelemetryBudgetKB <= 16):
		profile = "low-bandwidth-eink"
	case override == "mobile-compact" || (override == "" && (devClass == "mobile" || width < 640)):
		profile = "mobile-compact"
	case override == "tablet-split" || (override == "" && (devClass == "tablet" || (width >= 640 && width < 1080))):
		profile = "tablet-split"
	default:
		profile = "desktop-wide"
	}

	var resp model.AdaptNegotiateResponse
	switch profile {
	case "low-bandwidth-eink":
		resp = model.AdaptNegotiateResponse{
			Profile:               "low-bandwidth-eink",
			LayoutMode:            "eink-stack",
			Columns:               1,
			PageSize:              6,
			ChartDownsamplePoints: 6,
			FieldProjection:       []string{"id", "zone", "status", "target_mode", "version", "battery_pct"},
			PollingIntervalMs:     15000,
			CompactUnits:          true,
			MaxPayloadKB:          12,
		}
	case "mobile-compact":
		resp = model.AdaptNegotiateResponse{
			Profile:               "mobile-compact",
			LayoutMode:            "mobile-stack",
			Columns:               1,
			PageSize:              8,
			ChartDownsamplePoints: 10,
			FieldProjection:       []string{"id", "hostname", "zone", "status", "target_mode", "firmware", "version", "battery_pct", "signal_dbm"},
			PollingIntervalMs:     8000,
			CompactUnits:          true,
			MaxPayloadKB:          24,
		}
	case "tablet-split":
		resp = model.AdaptNegotiateResponse{
			Profile:               "tablet-split",
			LayoutMode:            "tablet-split",
			Columns:               2,
			PageSize:              12,
			ChartDownsamplePoints: 16,
			FieldProjection:       []string{"id", "hostname", "zone", "hardware_class", "status", "target_mode", "firmware", "version", "battery_pct", "signal_dbm", "updated_at"},
			PollingIntervalMs:     5000,
			CompactUnits:          false,
			MaxPayloadKB:          64,
		}
	default:
		resp = model.AdaptNegotiateResponse{
			Profile:               "desktop-wide",
			LayoutMode:            "desktop-grid",
			Columns:               3,
			PageSize:              16,
			ChartDownsamplePoints: 28,
			FieldProjection:       []string{"id", "hostname", "zone", "hardware_class", "status", "target_mode", "firmware", "version", "battery_pct", "signal_dbm", "hardware_spec", "notes", "updated_at"},
			PollingIntervalMs:     3000,
			CompactUnits:          false,
			MaxPayloadKB:          256,
		}
	}

	sum := sha256.Sum256([]byte(fmt.Sprintf("%s|%d|%d|%d|%v", resp.Profile, resp.Columns, resp.PageSize, resp.ChartDownsamplePoints, resp.CompactUnits)))
	resp.ETag = fmt.Sprintf(`"neg-%s"`, hex.EncodeToString(sum[:8]))
	return resp
}

func DownsampleTelemetry(series []model.TelemetryPoint, target int) []model.TelemetryPoint {
	n := len(series)
	if n == 0 || target <= 0 {
		return nil
	}
	if n <= target {
		out := make([]model.TelemetryPoint, n)
		copy(out, series)
		return out
	}
	if target == 1 {
		return []model.TelemetryPoint{series[n-1]}
	}
	out := make([]model.TelemetryPoint, target)
	for i := 0; i < target; i++ {
		idx := i * (n - 1) / (target - 1)
		out[i] = series[idx]
	}
	return out
}

func BuildDeviceEnvelope(dev model.Device, profileResp model.AdaptNegotiateResponse) model.DeviceEnvelope {
	pts := DownsampleTelemetry(dev.TelemetrySeries, profileResp.ChartDownsamplePoints)
	allowed := make(map[string]bool, len(profileResp.FieldProjection))
	for _, f := range profileResp.FieldProjection {
		allowed[f] = true
	}
	projected := model.Device{
		ID:         dev.ID,
		Zone:       dev.Zone,
		Status:     dev.Status,
		TargetMode: dev.TargetMode,
		Version:    dev.Version,
		BatteryPct: dev.BatteryPct,
	}
	if allowed["hostname"] {
		projected.Hostname = dev.Hostname
	}
	if allowed["hardware_class"] {
		projected.HardwareClass = dev.HardwareClass
	}
	if allowed["firmware"] {
		projected.Firmware = dev.Firmware
	}
	if allowed["signal_dbm"] {
		projected.SignalDBm = dev.SignalDBm
	}
	if allowed["hardware_spec"] {
		projected.HardwareSpec = dev.HardwareSpec
	}
	if allowed["notes"] {
		projected.Notes = dev.Notes
	}
	if allowed["updated_at"] {
		projected.UpdatedAt = dev.UpdatedAt
	}
	rawTag := fmt.Sprintf("%s|v%d|%s|%d", dev.ID, dev.Version, profileResp.Profile, len(pts))
	sum := sha256.Sum256([]byte(rawTag))
	etag := fmt.Sprintf(`"env-%s"`, hex.EncodeToString(sum[:8]))
	return model.DeviceEnvelope{
		Profile:         profileResp.Profile,
		LayoutMode:      profileResp.LayoutMode,
		Device:          projected,
		TelemetryPoints: pts,
		PointCount:      len(pts),
		FieldProjection: profileResp.FieldProjection,
		ETag:            etag,
	}
}

func negotiateFromRequest(r *http.Request) model.AdaptNegotiateRequest {
	q := r.URL.Query()
	widthStr := q.Get("width")
	if widthStr == "" {
		widthStr = r.Header.Get("X-Viewport-Width")
	}
	width, _ := strconv.Atoi(strings.TrimSpace(widthStr))
	dpr, _ := strconv.ParseFloat(strings.TrimSpace(q.Get("dpr")), 64)
	budgetKB, _ := strconv.Atoi(strings.TrimSpace(q.Get("budget_kb")))
	profileOverride := q.Get("profile")
	if profileOverride == "" {
		profileOverride = r.Header.Get("X-Client-Profile")
	}
	networkTier := q.Get("network")
	if networkTier == "" {
		networkTier = r.Header.Get("X-Network-Tier")
	}
	return model.AdaptNegotiateRequest{
		ViewportWidth:     width,
		DPR:               dpr,
		DeviceClass:       q.Get("device_class"),
		NetworkTier:       networkTier,
		TelemetryBudgetKB: budgetKB,
		ProfileOverride:   profileOverride,
	}
}

func (s *Server) handleAdaptNegotiate(w http.ResponseWriter, r *http.Request) {
	var req model.AdaptNegotiateRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid_json"})
		return
	}
	resp := NegotiateProfile(req)
	w.Header().Set("Vary", "X-Client-Profile, X-Viewport-Width, Accept-Encoding")
	w.Header().Set("ETag", resp.ETag)
	if etagMatches(r.Header.Get("If-None-Match"), resp.ETag) {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handleDeviceEnvelope(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	dev, ok := s.store.Get(id)
	if !ok {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "device_not_found"})
		return
	}
	negReq := negotiateFromRequest(r)
	profileResp := NegotiateProfile(negReq)
	env := BuildDeviceEnvelope(dev, profileResp)
	w.Header().Set("Vary", "X-Client-Profile, X-Viewport-Width, Accept-Encoding")
	w.Header().Set("ETag", env.ETag)
	if etagMatches(r.Header.Get("If-None-Match"), env.ETag) {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	writeJSON(w, http.StatusOK, env)
}

func etagMatches(headerVal, target string) bool {
	if strings.TrimSpace(headerVal) == "" {
		return false
	}
	for _, part := range strings.Split(headerVal, ",") {
		p := strings.TrimSpace(part)
		if p == "*" || p == target || strings.TrimPrefix(p, "W/") == target {
			return true
		}
	}
	return false
}
