package api

import (
	"compress/gzip"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"pulsebridge/internal/model"
	"pulsebridge/internal/store"
)

type Server struct {
	store  *store.Store
	webDir string
	mux    *http.ServeMux
}

func NewServer(st *store.Store, webDir string) *Server {
	s := &Server{store: st, webDir: webDir, mux: http.NewServeMux()}
	s.routes()
	return s
}

func (s *Server) Handler() http.Handler {
	return gzipMiddleware(s.mux)
}

func (s *Server) routes() {
	s.mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"status": "ok", "service": "pulsebridge-crossapi"})
	})
	s.mux.HandleFunc("GET /readyz", func(w http.ResponseWriter, r *http.Request) {
		ok, count := s.store.Ready()
		if !ok {
			writeJSON(w, http.StatusServiceUnavailable, map[string]any{"status": "not_ready"})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"status": "ready", "store": "wal+snapshot", "device_count": count})
	})
	s.mux.HandleFunc("GET /api/v1/devices", s.handleListDevices)
	s.mux.HandleFunc("GET /api/v1/devices/export.csv", s.handleExportCSV)
	s.mux.HandleFunc("POST /api/v1/devices/sync-queue", s.handleSyncQueue)
	s.mux.HandleFunc("POST /api/v1/devices/{id}/command", s.handleCommand)
	s.mux.HandleFunc("GET /api/v1/devices/{id}/envelope", s.handleDeviceEnvelope)
	s.mux.HandleFunc("POST /api/v1/adapt/negotiate", s.handleAdaptNegotiate)
	s.mux.HandleFunc("/", s.handleStatic)
}

const (
	defaultListPageSize = 16
	maxListPageSize     = 100
)

func (s *Server) handleListDevices(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	items := s.store.List(q.Get("zone"), q.Get("status"), q.Get("q"))
	page, _ := strconv.Atoi(q.Get("page"))
	if page < 1 {
		page = 1
	}
	pageSize, _ := strconv.Atoi(q.Get("page_size"))
	if pageSize <= 0 {
		pageSize = defaultListPageSize
	} else if pageSize > maxListPageSize {
		pageSize = maxListPageSize
	}
	total := len(items)
	start := (page - 1) * pageSize
	if start > total {
		start = total
	}
	end := start + pageSize
	if end > total {
		end = total
	}
	pageItems := make([]model.Device, end-start)
	copy(pageItems, items[start:end])
	for i := range pageItems {
		pageItems[i].TelemetrySeries = nil
	}
	fleetOnline, fleetDegraded := 0, 0
	for _, d := range s.store.List("", "", "") {
		switch d.Status {
		case "online":
			fleetOnline++
		case "degraded":
			fleetDegraded++
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"items":         pageItems,
		"total":         total,
		"page":          page,
		"page_size":     pageSize,
		"fleet_summary": map[string]int{"online": fleetOnline, "degraded": fleetDegraded},
	})
}

func (s *Server) handleCommand(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var req model.CommandRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid_json"})
		return
	}
	statusCode, rawResp, err := s.store.ApplyCommand(id, req, r.Header.Get("Idempotency-Key"))
	if err != nil {
		writeStoreError(w, err)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(statusCode)
	_, _ = w.Write(rawResp)
}

func (s *Server) handleSyncQueue(w http.ResponseWriter, r *http.Request) {
	var req model.SyncQueueRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid_json"})
		return
	}
	statusCode, rawResp, err := s.store.SyncQueue(req, r.Header.Get("Idempotency-Key"))
	if err != nil {
		writeStoreError(w, err)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(statusCode)
	_, _ = w.Write(rawResp)
}

func (s *Server) handleExportCSV(w http.ResponseWriter, r *http.Request) {
	data, err := s.store.ExportCSV()
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	w.Header().Set("Content-Type", "text/csv; charset=utf-8")
	w.Header().Set("Content-Disposition", "attachment; filename=\"devices.csv\"")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(data)
}

func (s *Server) handleStatic(w http.ResponseWriter, r *http.Request) {
	if strings.HasPrefix(r.URL.Path, "/api/") {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "not_found"})
		return
	}
	if s.webDir == "" {
		http.NotFound(w, r)
		return
	}
	rel := strings.TrimPrefix(filepath.Clean("/"+r.URL.Path), "/")
	if rel == "" {
		rel = "index.html"
	}
	p := filepath.Join(s.webDir, rel)
	if info, err := os.Stat(p); err != nil || info.IsDir() {
		p = filepath.Join(s.webDir, "index.html")
	}
	http.ServeFile(w, r, p)
}

func writeStoreError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, store.ErrNotFound):
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "device_not_found"})
	case errors.Is(err, store.ErrVersionConflict):
		writeJSON(w, http.StatusConflict, map[string]any{"error": "version_conflict"})
	case errors.Is(err, store.ErrIdempotencyMismatch):
		writeJSON(w, http.StatusConflict, map[string]any{"error": "idempotency_payload_mismatch"})
	case errors.Is(err, store.ErrInvalidInput):
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid_input"})
	default:
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
	}
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

type gzipResponseWriter struct {
	http.ResponseWriter
	writer      io.Writer
	wroteHeader bool
	compressed  bool
}

func (g *gzipResponseWriter) WriteHeader(statusCode int) {
	if g.wroteHeader {
		return
	}
	g.wroteHeader = true
	if statusCode == http.StatusNotModified || statusCode == http.StatusNoContent {
		g.ResponseWriter.WriteHeader(statusCode)
		return
	}
	g.ResponseWriter.Header().Set("Content-Encoding", "gzip")
	g.ResponseWriter.Header().Del("Content-Length")
	g.compressed = true
	g.ResponseWriter.WriteHeader(statusCode)
}

func (g *gzipResponseWriter) Write(p []byte) (int, error) {
	if !g.wroteHeader {
		g.WriteHeader(http.StatusOK)
	}
	if !g.compressed {
		return g.ResponseWriter.Write(p)
	}
	return g.writer.Write(p)
}

func gzipMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.URL.Path, "/api/") || !strings.Contains(r.Header.Get("Accept-Encoding"), "gzip") {
			next.ServeHTTP(w, r)
			return
		}
		gz := gzip.NewWriter(w)
		grw := &gzipResponseWriter{ResponseWriter: w, writer: gz}
		defer func() {
			if grw.compressed {
				_ = gz.Close()
			}
		}()
		next.ServeHTTP(grw, r)
	})
}
