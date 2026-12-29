package store

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/csv"
	"encoding/hex"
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
	ErrNotFound            = errors.New("device not found")
	ErrVersionConflict     = errors.New("version conflict")
	ErrIdempotencyMismatch = errors.New("idempotency_payload_mismatch")
	ErrInvalidInput        = errors.New("invalid input")
)

type idempotencyRecord struct {
	Digest       string `json:"digest"`
	StatusCode   int    `json:"status_code"`
	ResponseJSON string `json:"response_json"`
}

type persistedSnapshot struct {
	Seq         int64                        `json:"seq"`
	Devices     []model.Device               `json:"devices"`
	Idempotency map[string]idempotencyRecord `json:"idempotency"`
}

type walEntry struct {
	Seq         int64          `json:"seq"`
	Kind        string         `json:"kind"`
	IdemKey     string         `json:"idem_key,omitempty"`
	IdemRecord  *idempotencyRecord `json:"idem_record,omitempty"`
	Devices     []model.Device `json:"devices"`
}

type Store struct {
	mu          sync.RWMutex
	dataDir     string
	snapFile    string
	walFile     string
	devices     map[string]model.Device
	order       []string
	idempotency map[string]idempotencyRecord
	seq         int64
}

func New(dataDir, seedPath string) (*Store, error) {
	if dataDir == "" {
		dataDir = filepath.Join(os.TempDir(), "pulsebridge-reference")
	}
	absDir, err := filepath.Abs(filepath.Clean(dataDir))
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(absDir, 0o755); err != nil {
		return nil, err
	}
	s := &Store{
		dataDir:     absDir,
		snapFile:    filepath.Join(absDir, "devices_snapshot.json"),
		walFile:     filepath.Join(absDir, "devices_wal.jsonl"),
		devices:     make(map[string]model.Device),
		idempotency: make(map[string]idempotencyRecord),
	}

	if rawSnap, err := os.ReadFile(s.snapFile); err == nil {
		var snap persistedSnapshot
		if err := json.Unmarshal(rawSnap, &snap); err != nil {
			return nil, fmt.Errorf("corrupt snapshot %s: %w", s.snapFile, err)
		}
		s.seq = snap.Seq
		for _, d := range snap.Devices {
			s.devices[d.ID] = d
		}
		if snap.Idempotency != nil {
			s.idempotency = snap.Idempotency
		}
	} else if errors.Is(err, os.ErrNotExist) {
		rawSeed, err := os.ReadFile(seedPath)
		if err != nil {
			return nil, fmt.Errorf("read seed %s: %w", seedPath, err)
		}
		var seed []model.Device
		if err := json.Unmarshal(rawSeed, &seed); err != nil {
			return nil, fmt.Errorf("parse seed %s: %w", seedPath, err)
		}
		for _, d := range seed {
			s.devices[d.ID] = d
		}
	} else {
		return nil, err
	}

	if err := s.replayWALLocked(); err != nil {
		return nil, err
	}
	s.rebuildOrderLocked()
	if err := s.writeSnapshotLocked(); err != nil {
		return nil, err
	}
	return s, nil
}

func (s *Store) rebuildOrderLocked() {
	s.order = make([]string, 0, len(s.devices))
	for id := range s.devices {
		s.order = append(s.order, id)
	}
	sort.Strings(s.order)
}

func (s *Store) replayWALLocked() error {
	f, err := os.Open(s.walFile)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer f.Close()

	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 0, 64*1024), 8*1024*1024)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" {
			continue
		}
		var entry walEntry
		if err := json.Unmarshal([]byte(line), &entry); err != nil {
			return fmt.Errorf("corrupt wal entry: %w", err)
		}
		if entry.Seq > s.seq {
			s.seq = entry.Seq
		}
		for _, d := range entry.Devices {
			existing, ok := s.devices[d.ID]
			if !ok || d.Version >= existing.Version {
				s.devices[d.ID] = d
			}
		}
		if entry.IdemKey != "" && entry.IdemRecord != nil {
			s.idempotency[entry.IdemKey] = *entry.IdemRecord
		}
	}
	return sc.Err()
}

func (s *Store) Ready() (bool, int) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	info, err := os.Stat(s.dataDir)
	return err == nil && info.IsDir() && len(s.order) > 0, len(s.order)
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
				!strings.Contains(strings.ToLower(d.Hostname), qLower) &&
				!strings.Contains(strings.ToLower(d.TargetMode), qLower) {
				continue
			}
		}
		out = append(out, d)
	}
	return out
}

func (s *Store) Get(id string) (model.Device, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	d, ok := s.devices[id]
	return d, ok
}

func RequestDigest(scope string, v any) string {
	raw, _ := json.Marshal(v)
	sum := sha256.Sum256([]byte(scope + "\n" + string(raw)))
	return hex.EncodeToString(sum[:])
}

func (s *Store) ApplyCommand(id string, req model.CommandRequest, idemKey string) (int, []byte, error) {
	if req.TargetMode == "" && req.Firmware == "" {
		return 0, nil, ErrInvalidInput
	}
	cleanKey := strings.TrimSpace(idemKey)
	digest := RequestDigest("command:"+id, req)

	s.mu.Lock()
	defer s.mu.Unlock()

	if cleanKey != "" {
		if rec, exists := s.idempotency[cleanKey]; exists {
			if rec.Digest != digest {
				return 0, nil, ErrIdempotencyMismatch
			}
			return rec.StatusCode, []byte(rec.ResponseJSON), nil
		}
	}

	d, ok := s.devices[id]
	if !ok {
		return 0, nil, ErrNotFound
	}
	if req.ExpectedVersion > 0 && req.ExpectedVersion != d.Version {
		return 0, nil, ErrVersionConflict
	}

	if req.TargetMode != "" {
		d.TargetMode = req.TargetMode
	}
	if req.Firmware != "" {
		d.Firmware = req.Firmware
	}
	d.Version++
	d.UpdatedAt = time.Now().UTC().Format(time.RFC3339)

	respPayload := map[string]any{
		"device":   d,
		"replayed": false,
	}
	respBytes, err := json.Marshal(respPayload)
	if err != nil {
		return 0, nil, err
	}

	s.seq++
	s.devices[id] = d
	var recPtr *idempotencyRecord
	if cleanKey != "" {
		replayPayload := map[string]any{
			"device":   d,
			"replayed": true,
		}
		replayBytes, _ := json.Marshal(replayPayload)
		rec := idempotencyRecord{
			Digest:       digest,
			StatusCode:   200,
			ResponseJSON: string(replayBytes),
		}
		s.idempotency[cleanKey] = rec
		recPtr = &rec
	}

	entry := walEntry{
		Seq:        s.seq,
		Kind:       "command",
		IdemKey:    cleanKey,
		IdemRecord: recPtr,
		Devices:    []model.Device{d},
	}
	if err := s.appendWALLocked(entry); err != nil {
		return 0, nil, err
	}
	if err := s.writeSnapshotLocked(); err != nil {
		return 0, nil, err
	}
	return 200, respBytes, nil
}

func (s *Store) SyncQueue(req model.SyncQueueRequest, idemKey string) (int, []byte, error) {
	if len(req.Operations) == 0 {
		return 0, nil, ErrInvalidInput
	}
	cleanKey := strings.TrimSpace(idemKey)
	digest := RequestDigest("sync_queue", req)

	s.mu.Lock()
	defer s.mu.Unlock()

	if cleanKey != "" {
		if rec, exists := s.idempotency[cleanKey]; exists {
			if rec.Digest != digest {
				return 0, nil, ErrIdempotencyMismatch
			}
			return rec.StatusCode, []byte(rec.ResponseJSON), nil
		}
	}

	working := make(map[string]model.Device, len(req.Operations))
	updatedOrder := make([]string, 0, len(req.Operations))
	seen := make(map[string]bool)
	nowStr := time.Now().UTC().Format(time.RFC3339)

	for _, op := range req.Operations {
		if op.DeviceID == "" || (op.TargetMode == "" && op.Firmware == "") {
			return 0, nil, ErrInvalidInput
		}
		d, ok := working[op.DeviceID]
		if !ok {
			orig, exists := s.devices[op.DeviceID]
			if !exists {
				return 0, nil, ErrNotFound
			}
			d = orig
		}
		if op.ExpectedVersion <= 0 || op.ExpectedVersion != d.Version {
			return 0, nil, ErrVersionConflict
		}
		if op.TargetMode != "" {
			d.TargetMode = op.TargetMode
		}
		if op.Firmware != "" {
			d.Firmware = op.Firmware
		}
		d.Version++
		d.UpdatedAt = nowStr
		working[op.DeviceID] = d
		if !seen[op.DeviceID] {
			seen[op.DeviceID] = true
			updatedOrder = append(updatedOrder, op.DeviceID)
		}
	}

	s.seq++
	updatedList := make([]model.Device, 0, len(updatedOrder))
	for _, id := range updatedOrder {
		d := working[id]
		s.devices[id] = d
		updatedList = append(updatedList, d)
	}

	res := model.SyncQueueResult{
		OperationID:    fmt.Sprintf("sq-%06d", s.seq),
		ClientID:       req.ClientID,
		AppliedCount:   len(req.Operations),
		UpdatedDevices: updatedList,
		Replayed:       false,
	}
	respBytes, err := json.Marshal(res)
	if err != nil {
		return 0, nil, err
	}

	var recPtr *idempotencyRecord
	if cleanKey != "" {
		replayRes := res
		replayRes.Replayed = true
		replayBytes, _ := json.Marshal(replayRes)
		rec := idempotencyRecord{
			Digest:       digest,
			StatusCode:   200,
			ResponseJSON: string(replayBytes),
		}
		s.idempotency[cleanKey] = rec
		recPtr = &rec
	}

	entry := walEntry{
		Seq:        s.seq,
		Kind:       "sync_queue",
		IdemKey:    cleanKey,
		IdemRecord: recPtr,
		Devices:    updatedList,
	}
	if err := s.appendWALLocked(entry); err != nil {
		return 0, nil, err
	}
	if err := s.writeSnapshotLocked(); err != nil {
		return 0, nil, err
	}
	return 200, respBytes, nil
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

func (s *Store) appendWALLocked(entry walEntry) error {
	raw, err := json.Marshal(entry)
	if err != nil {
		return err
	}
	f, err := os.OpenFile(s.walFile, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		return err
	}
	defer f.Close()
	if _, err := f.Write(append(raw, '\n')); err != nil {
		return err
	}
	return f.Sync()
}

func (s *Store) writeSnapshotLocked() error {
	list := make([]model.Device, 0, len(s.order))
	for _, id := range s.order {
		list = append(list, s.devices[id])
	}
	snap := persistedSnapshot{
		Seq:         s.seq,
		Devices:     list,
		Idempotency: s.idempotency,
	}
	raw, err := json.MarshalIndent(snap, "", "  ")
	if err != nil {
		return err
	}
	tmp := s.snapFile + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o644); err != nil {
		return err
	}
	return platform.ReplaceFile(tmp, s.snapFile)
}
