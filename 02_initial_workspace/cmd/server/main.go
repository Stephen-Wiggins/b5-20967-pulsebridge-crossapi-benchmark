package main

import (
	"context"
	"flag"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"pulsebridge/internal/api"
	"pulsebridge/internal/store"
)

func main() {
	addr := flag.String("addr", ":8080", "HTTP listen address")
	dataDir := flag.String("data-dir", "./runtime-data", "Data persistence directory")
	seedPath := flag.String("seed", "./data/seed_devices.json", "Path to seed JSON file")
	webDir := flag.String("web-dir", "./web/dist", "Static frontend dist directory")
	flag.Parse()

	st, err := store.New(*dataDir, *seedPath)
	if err != nil {
		log.Fatalf("store init: %v", err)
	}
	srv := api.NewServer(st, filepath.Clean(*webDir))
	httpSrv := &http.Server{
		Addr:              *addr,
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
	}

	go func() {
		log.Printf("pulsebridge baseline listening on %s", *addr)
		if err := httpSrv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Fatalf("http listen: %v", err)
		}
	}()

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	<-sigCh

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = httpSrv.Shutdown(ctx)
}
