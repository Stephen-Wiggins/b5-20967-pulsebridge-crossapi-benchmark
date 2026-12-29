package store

import (
	"errors"
	"path/filepath"
	"testing"

	"pulsebridge/internal/model"
)

func TestWALReplayAndIdempotencyMismatch(t *testing.T) {
	tmp := t.TempDir()
	seed := filepath.Join("..", "..", "data", "seed_devices.json")
	st, err := New(tmp, seed)
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	_, _, err = st.ApplyCommand("gw-nb-01", model.CommandRequest{
		Action:          "set_mode",
		TargetMode:      "turbo",
		ExpectedVersion: 1,
	}, "key-1")
	if err != nil {
		t.Fatalf("ApplyCommand: %v", err)
	}
	_, _, err = st.ApplyCommand("gw-nb-01", model.CommandRequest{
		Action:          "set_mode",
		TargetMode:      "eco",
		ExpectedVersion: 1,
	}, "key-1")
	if !errors.Is(err, ErrIdempotencyMismatch) {
		t.Fatalf("expected ErrIdempotencyMismatch, got %v", err)
	}

	st2, err := New(tmp, seed)
	if err != nil {
		t.Fatalf("reopen store: %v", err)
	}
	dev, ok := st2.Get("gw-nb-01")
	if !ok || dev.Version != 2 || dev.TargetMode != "turbo" {
		t.Fatalf("unexpected reopened device: %+v", dev)
	}
}
