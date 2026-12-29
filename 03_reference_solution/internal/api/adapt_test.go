package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"pulsebridge/internal/model"
	"pulsebridge/internal/store"
)

func TestNegotiateProfileAndDownsample(t *testing.T) {
	desk := NegotiateProfile(model.AdaptNegotiateRequest{ViewportWidth: 1280, DeviceClass: "desktop", NetworkTier: "broadband"})
	if desk.Profile != "desktop-wide" || desk.ChartDownsamplePoints < 24 || desk.ChartDownsamplePoints > 32 {
		t.Fatalf("unexpected desktop profile: %+v", desk)
	}
	mob := NegotiateProfile(model.AdaptNegotiateRequest{ViewportWidth: 390, DeviceClass: "mobile", NetworkTier: "4g"})
	if mob.Profile != "mobile-compact" || !mob.CompactUnits || mob.ChartDownsamplePoints < 8 || mob.ChartDownsamplePoints > 12 {
		t.Fatalf("unexpected mobile profile: %+v", mob)
	}
	eink := NegotiateProfile(model.AdaptNegotiateRequest{ViewportWidth: 1280, NetworkTier: "3g"})
	if eink.Profile != "low-bandwidth-eink" || eink.ChartDownsamplePoints < 4 || eink.ChartDownsamplePoints > 8 {
		t.Fatalf("unexpected eink profile: %+v", eink)
	}

	series := make([]model.TelemetryPoint, 32)
	for i := range series {
		series[i] = model.TelemetryPoint{TsOffsetSec: -930 + i*30, CPUPct: float64(10 + i)}
	}
	ds := DownsampleTelemetry(series, 10)
	if len(ds) != 10 || ds[0].TsOffsetSec != series[0].TsOffsetSec || ds[9].TsOffsetSec != series[31].TsOffsetSec {
		t.Fatalf("downsample did not preserve endpoints: len=%d first=%+v last=%+v", len(ds), ds[0], ds[len(ds)-1])
	}
}

func TestListDevicesProjectionAndPageSizeBounds(t *testing.T) {
	seed := filepath.Join("..", "..", "data", "seed_devices.json")
	st, err := store.New(t.TempDir(), seed)
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	srv := NewServer(st, "")
	h := srv.Handler()

	// 1) Default (no page_size): bounded page size 16, omits telemetry_series
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/devices", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("default list status=%d body=%s", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), "telemetry_series") {
		t.Fatalf("list endpoint leaked telemetry_series in default response")
	}
	var listResp struct {
		Items        []model.Device `json:"items"`
		Total        int            `json:"total"`
		Page         int            `json:"page"`
		PageSize     int            `json:"page_size"`
		FleetSummary map[string]int `json:"fleet_summary"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &listResp); err != nil {
		t.Fatalf("unmarshal default list: %v", err)
	}
	if listResp.Total != 32 || listResp.PageSize != defaultListPageSize || len(listResp.Items) != defaultListPageSize {
		t.Fatalf("unexpected default list bounds: total=%d pageSize=%d len=%d", listResp.Total, listResp.PageSize, len(listResp.Items))
	}
	if listResp.FleetSummary["online"]+listResp.FleetSummary["degraded"] == 0 {
		t.Fatalf("expected non-empty fleet_summary in list response: %+v", listResp.FleetSummary)
	}

	// 2) E-ink 6-item page must stay well under 12KB budget
	recEink := httptest.NewRecorder()
	h.ServeHTTP(recEink, httptest.NewRequest(http.MethodGet, "/api/v1/devices?page=1&page_size=6", nil))
	if recEink.Code != http.StatusOK || recEink.Body.Len() >= 12*1024 {
		t.Fatalf("eink list failed budget: status=%d bytes=%d", recEink.Code, recEink.Body.Len())
	}

	// 3) Oversized page_size clamps to maxListPageSize instead of returning unbounded len(items)
	recCap := httptest.NewRecorder()
	h.ServeHTTP(recCap, httptest.NewRequest(http.MethodGet, "/api/v1/devices?page_size=999", nil))
	var capResp struct {
		Items    []model.Device `json:"items"`
		PageSize int            `json:"page_size"`
	}
	if err := json.Unmarshal(recCap.Body.Bytes(), &capResp); err != nil {
		t.Fatalf("unmarshal capped list: %v", err)
	}
	if capResp.PageSize != maxListPageSize || len(capResp.Items) != 32 {
		t.Fatalf("expected page_size clamped to %d and 32 seeded items, got pageSize=%d len=%d", maxListPageSize, capResp.PageSize, len(capResp.Items))
	}
	if strings.Contains(recCap.Body.String(), "telemetry_series") {
		t.Fatalf("capped list leaked telemetry_series")
	}

	// 4) Device envelope still has full 28 desktop downsampled points intact in store
	recEnv := httptest.NewRecorder()
	h.ServeHTTP(recEnv, httptest.NewRequest(http.MethodGet, "/api/v1/devices/gw-nb-01/envelope?width=1280&network=broadband", nil))
	var env model.DeviceEnvelope
	if err := json.Unmarshal(recEnv.Body.Bytes(), &env); err != nil || env.PointCount < 24 || env.PointCount > 32 {
		t.Fatalf("envelope telemetry intact check failed: count=%d err=%v", env.PointCount, err)
	}
}
