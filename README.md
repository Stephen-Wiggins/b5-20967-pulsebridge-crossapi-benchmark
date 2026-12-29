# PulseBridge CrossAPI (#11954 / #20967)

A full-stack **Cross-End Adaptation Go Microservice + Adaptive React 19 Benchmark Task** (`B5 跨端适配·Go 微服务·困难`).

> **中文概述**：本项目是围绕“既有 Go 1.22 微服务 + React 19 前端在多轮反馈下完成跨端适配”构建的完整评测基准题。`02_initial_workspace/` 保留单端桌面宽表与既有接口；`03_reference_solution/` 实现四档能力协商（`desktop-wide` / `tablet-split` / `mobile-compact` / `low-bandwidth-eink`）、严格 `field_projection` 裁剪与端点保留降采样、WAL+原子快照、并发 CAS 锁、严格幂等、`localStorage` 离线队列持久化、前后端分页、协商轮询与中英双语自适应控制台；`04_verifier/` 提供 `--strict` 全链路验收与 `self_test.sh` 变异体自测。

## Repository Structure (AC1)
- `01_spec/TASK_SPEC.md` — Multi-round engineering specification, REST/negotiation contracts, CAS/idempotency rules, responsive layout invariants, and acceptance criteria (`AC1–AC5`).
- `02_initial_workspace/` — Legacy desktop-only Go 1.22 + React 19 baseline: retains seeded device storage, filtering, single command dispatch, and UTF-8 BOM CSV export, while intentionally lacking capability negotiation (`REQ-CROSS-ADAPT`), gzip/ETag adaptive envelopes, atomic offline sync-queue, WAL journal durability, and mobile/tablet adaptive layout.
- `03_reference_solution/` — Complete cross-end reference implementation:
  - `internal/api/adapt.go`: Deterministic capability negotiation (`desktop-wide`, `tablet-split`, `mobile-compact`, `low-bandwidth-eink`), `Vary`, strong/weak `ETag` + `304 Not Modified`, transparent `gzip` compression, and endpoint-preserving telemetry downsampling.
  - `internal/store/devices.go`: Thread-safe append-only WAL (`devices_wal.jsonl`) + atomic snapshot (`devices_snapshot.json`), strict payload-digest `Idempotency-Key` guard (`409` on mismatch, replay on match), optimistic CAS `expected_version`, and atomic `sync-queue` execution.
  - `internal/platform/`: Cross-platform atomic replace helpers (`fs_unix.go`, `fs_windows.go`) verified with `GOOS=linux` and `GOOS=windows`.
  - `web/src/AdaptiveView.tsx`: Adaptive React 19 UI tested across `1280×800` desktop, `768×1024` tablet, `390×844` mobile, and `low-bandwidth-eink` mode with zero horizontal overflow and >=44px mobile touch targets.
- `04_verifier/` — Independent Playwright + Go/HTTP verifier (`verify.mjs`), mutant/alternative self-test harness (`self_test.sh`), and engineering review notes (`REVIEW_NOTES.md`).
- `PROVENANCE_AND_LICENSE.md` & `LICENSE` — Synthetic provenance, MIT/CC0 licensing, and AI training/evaluation permission.

## Quickstart & Independent Reproduction (AC2–AC4)
```bash
# 1. Install verifier and frontend dependencies
npm ci --prefix 04_verifier
npm ci --prefix 02_initial_workspace/web && npm run --prefix 02_initial_workspace/web build
npm ci --prefix 03_reference_solution/web && npm run --prefix 03_reference_solution/web build

# 2. Verify baseline preserves legacy features while failing REQ-CROSS-ADAPT
node 04_verifier/verify.mjs 02_initial_workspace --mode baseline --expect-fail REQ-CROSS-ADAPT

# 3. Verify reference solution (API functional only, then full strict + Playwright)
node 04_verifier/verify.mjs 03_reference_solution --mode func-only
node 04_verifier/verify.mjs 03_reference_solution --strict --report 04_verifier/verify_report.json

# 4. Run full self-test suite (baseline failure, strict ref pass, 4 isolated mutants, 1 alt implementation)
bash 04_verifier/self_test.sh
```
