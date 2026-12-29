package store

import (
	"bytes"
	"encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"pulsebridge/internal/model"
	"pulsebridge/internal/platform"
)

var (
	ErrNotFound        = errors.New("device not found")
	ErrVersionConflict = errors.New("version conflict")
)

type Store struct {
	mu        sync.RWMutex
	dataDir   string
	snapFile  string
	devices   map[string]model.Device
	order     []string
}

func New(dataDir, seedPath string) (*Store, error) {
	if dataDir == "" {
		dataDir = filepath.Join(os.TempDir(), "pulsebridge-baseline")
	}
	absDir, err := filepath.Abs(filepath.Clean(dataDir))
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(absDir, 0o755); err != nil {
		return nil, err
	}
	s := &Store{
		dataDir:  absDir,
		snapFile: filepath.Join(absDir, "devices_snapshot.json"),
		devices:  make(map[string]model.Device),
	}

	raw, err := os.ReadFile(s.snapFile)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			return nil, err
		}
		raw, err = os.ReadFile(seedPath)
		if err != nil {
			return nil, fmt.Errorf("read seed %s: %w", seedPath, err)
		}
	}

	var list []model.Device
	if err := json.Unmarshal(raw, &list); err != nil {
		return nil, err
	}
	for _, d := range list {
		s.devices[d.ID] = d
		s.order = append(s.order, d.ID)
	}
	sort.Strings(s.order)
	if err := s.flushLocked(); err != nil {
		return nil, err
	}
	return s, nil
}

func (s *Store) Ready() (bool, int) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return len(s.order) > 0, len(s.order)
}

func (s *Store) List(zone, status, q string) []model.Device {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]model.Device, 0, len(s.order))
	qLower := strings.ToLower(strings.TrimSpace(q))
	for _, id := range s.order {
		d := s.devices[id]
		if zone != "" && d.Zone != zone {
			continue
		}
		if status != "" && d.Status != status {
			continue
		}
		if qLower != "" {
			if !strings.Contains(strings.ToLower(d.ID), qLower) &&
				!strings.Contains(strings.ToLower(d.Hostname), qLower) {
				continue
			}
		}
		out = append(out, d)
	}
	return out
}

func (s *Store) ApplyCommand(id string, req model.CommandRequest) (model.Device, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	d, ok := s.devices[id]
	if !ok {
		return model.Device{}, ErrNotFound
	}
	if req.ExpectedVersion > 0 && req.ExpectedVersion != d.Version {
		return model.Device{}, ErrVersionConflict
	}
	if req.TargetMode != "" {
		d.TargetMode = req.TargetMode
	}
	if req.Firmware != "" {
		d.Firmware = req.Firmware
	}
	d.Version++
	d.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
	s.devices[id] = d
	if err := s.flushLocked(); err != nil {
		return model.Device{}, err
	}
	return d, nil
}

func (s *Store) ExportCSV() ([]byte, error) {
	items := s.List("", "", "")
	var buf bytes.Buffer
	buf.Write([]byte{0xEF, 0xBB, 0xBF})
	w := csv.NewWriter(&buf)
	_ = w.Write([]string{"id", "hostname", "zone", "status", "target_mode", "firmware", "version", "battery_pct", "signal_dbm", "updated_at"})
	for _, d := range items {
		_ = w.Write([]string{
			d.ID,
			d.Hostname,
			d.Zone,
			d.Status,
			d.TargetMode,
			d.Firmware,
			strconv.FormatInt(d.Version, 10),
			strconv.Itoa(d.BatteryPct),
			strconv.Itoa(d.SignalDBm),
			d.UpdatedAt,
		})
	}
	w.Flush()
	return buf.Bytes(), w.Error()
}

func (s *Store) flushLocked() error {
	list := make([]model.Device, 0, len(s.order))
	for _, id := range s.order {
		list = append(list, s.devices[id])
	}
	data, err := json.MarshalIndent(list, "", "  ")
	if err != nil {
		return err
	}
	tmp := s.snapFile + ".tmp"
	if err := os.WriteFile(tmp, data, 0o644); err != nil {
		return err
	}
	return platform.ReplaceFile(tmp, s.snapFile)
}
