package api

import (
	"testing"

	"pulsebridge/internal/model"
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
