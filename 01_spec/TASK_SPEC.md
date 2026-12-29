# TASK_SPEC: PulseBridge CrossAPI (#11954 / B5 Cross-End Adaptation Go Microservice)

> **中文导览**：本题要求在既有桌面端 Go 1.22 + React 19 网关运维微服务（`02_initial_workspace/`）上完成**三轮跨端适配演进**，保留原有列表、筛选、单指令与 UTF-8 BOM CSV 导出（`REQ-LEGACY` / `REQ-EXPORT-COMPAT`），新增四档位客户端能力协商（`POST /api/v1/adapt/negotiate`）、字段裁剪与端点保留降采样信封（`GET /api/v1/devices/{id}/envelope`，支持 `Vary` / `ETag` / `304` / `gzip`）、追加式 WAL+原子快照持久化（`REQ-STORAGE-WAL`）、并发乐观锁 CAS 与原子离线同步队列（`POST /api/v1/devices/sync-queue`），以及覆盖桌面 `1280×800`、平板 `768×1024`、手机 `390×844` 与弱网墨水屏的响应式前端（含分页、`localStorage` 队列持久化、协商轮询周期与断网提示）。

## 1. Background & Multi-Round Progression
You are extending **PulseBridge**, an existing Go 1.22 edge-gateway telemetry microservice with an attached React 19 + Vite 6 operations UI (`02_initial_workspace/`). Originally built only for wide desktop monitors on a LAN, field engineers now operate PulseBridge across desktops (`1280×800`), tablets (`768×1024`), phones (`390×844`), and throttled low-bandwidth/e-ink handsets (`3g` / `offline-cache`).

### Round 1 — Existing Legacy Baseline (Must Remain Intact)
- `GET /healthz` (`200`), `GET /readyz` (`200`, confirms storage readiness and 32 seeded devices).
- `GET /api/v1/devices` supporting deterministic ascending `id` ordering, filtering (`?zone=`, `?status=`, `?q=`), and pagination (`?page=`, `?page_size=`).
- `POST /api/v1/devices/{id}/command` dispatching mode/firmware updates (`expected_version` optimistic CAS + `Idempotency-Key`).
- `GET /api/v1/devices/export.csv` returning UTF-8 BOM (`\xEF\xBB\xBF`) CSV ordered by `id` ascending.

### Round 2 — Cross-End Capability Negotiation & Envelope Adaptation (`REQ-CROSS-ADAPT`)
Add `internal/api/adapt.go` and register two new endpoints:
1. `POST /api/v1/adapt/negotiate`
   - Request JSON: `{ "viewport_width": int, "viewport_height": int, "dpr": float64, "device_class": string, "network_tier": string, "telemetry_budget_kb": int, "profile_override": string }`.
   - Profile classification priority:
     - `low-bandwidth-eink`: if `profile_override == "low-bandwidth-eink"`, OR `device_class == "eink"`, OR `network_tier` in `["3g", "2g", "offline-cache"]`, OR (`telemetry_budget_kb > 0 && telemetry_budget_kb <= 16`).
     - `mobile-compact`: else if `profile_override == "mobile-compact"`, OR `device_class == "mobile"`, OR `viewport_width > 0 && viewport_width < 640`.
     - `tablet-split`: else if `profile_override == "tablet-split"`, OR `device_class == "tablet"`, OR `viewport_width >= 640 && viewport_width < 1080`.
     - `desktop-wide`: otherwise.
   - Output fields: `profile`, `layout_mode`, `columns`, `page_size`, `chart_downsample_points`, `field_projection`, `polling_interval_ms`, `compact_units`, `max_payload_kb`, `etag`.
   - HTTP caching & negotiation headers: `Vary: X-Client-Profile, X-Viewport-Width, Accept-Encoding`, deterministic `ETag` supporting `If-None-Match` -> `304 Not Modified`, and `Accept-Encoding: gzip` -> `Content-Encoding: gzip`.
2. `GET /api/v1/devices/{id}/envelope`
   - Accepts `?width=`, `?dpr=`, `?network=`, `?profile=`, `?budget_kb=` and/or headers `X-Viewport-Width`, `X-Client-Profile`, `X-Network-Tier`.
   - Returns `{ profile, layout_mode, device, telemetry_points, point_count, etag }` where `telemetry_points` length equals `chart_downsample_points` (preserving the earliest and latest timestamp points), `field_projection` omits heavy metadata fields in `mobile-compact` and `low-bandwidth-eink`, and `ETag` varies cleanly across both device `version` and negotiated `profile` (`If-None-Match` -> `304`).

### Round 3 — Atomic Sync Queue, WAL Durability & Cross-End React UI
1. **Storage Durability (`REQ-STORAGE-WAL`) & Cross-OS Safety**:
   - `internal/store/devices.go` persists every committed mutation via append-only WAL (`devices_wal.jsonl`) + compacted atomic snapshot (`devices_snapshot.json`) using OS-safe file replacement (`internal/platform/`).
   - Process restart reloads latest committed state and idempotency history without data loss or duplicate entries.
2. **Atomic Batch Offline Sync & CAS Concurrency (`REQ-CAS-SYNC`)**:
   - `POST /api/v1/devices/sync-queue`: executes queued offline client commands (`{ "client_id": string, "operations": [{ "device_id": string, "action": string, "target_mode": string, "firmware": string, "expected_version": int64 }] }`) **atomically**. If any operation fails validation or has a stale `expected_version`, the entire batch rejects with `409 Conflict` (`"version_conflict"`) and commits zero partial state. Accepted batches return `200 OK` or `201 Created`.
   - Parallel `/command` or `/sync-queue` writes on the same `expected_version` guarantee zero lost updates: exactly one writer advances `version`, conflicting writers receive `409 Conflict`.
3. **Strict Idempotency (`REQ-IDEMPOTENCY`)**:
   - Repeating the same `Idempotency-Key` with an identical JSON payload replays the original response without advancing `version`.
   - Reusing the same `Idempotency-Key` with a different JSON payload rejects with `409 Conflict` (`"idempotency_payload_mismatch"`).
4. **Adaptive React 19 UI (`REQ-UI-ADAPT`)**:
   - `web/src/AdaptiveView.tsx` reacts to viewport width (`1280×800`, `768×1024`, `390×844`) via `POST /api/v1/adapt/negotiate`, maintains `scrollWidth <= innerWidth` across all viewports, exposes manual profile override (`Auto`, `desktop-wide`, `tablet-split`, `mobile-compact`, `low-bandwidth-eink`), enforces `>=44px` interactive control height on mobile, supports queuing & flushing offline commands via `/api/v1/devices/sync-queue`, and preserves updated state across reloads.

## 2. Acceptance Criteria (`AC1–AC5`)
- **AC1**: Complete self-contained benchmark directory: `01_spec/`, `02_initial_workspace/`, `03_reference_solution/`, `04_verifier/`, `PROVENANCE_AND_LICENSE.md`, `LICENSE`.
- **AC2**: Clean independent build and reproducible startup (`Go 1.22` + `Node 22` / `React 19` / `Vite 6`, cross-OS `linux`/`windows` build green).
- **AC3**: Verifier covers legacy regression (`REQ-LEGACY`, `REQ-EXPORT-COMPAT`), cross-end API negotiation (`REQ-CROSS-ADAPT`), WAL restart persistence (`REQ-STORAGE-WAL`), parallel CAS (`REQ-CAS-SYNC`), idempotency mismatch (`REQ-IDEMPOTENCY`), multi-viewport Playwright UI (`REQ-UI-ADAPT`), and latency/payload budget (`REQ-PERF-BUDGET`).
- **AC4**: Baseline workspace fails `REQ-CROSS-ADAPT` while retaining `REQ-LEGACY`; incomplete/buggy mutants fail strictly on their isolated check; alternative valid implementations pass all checks.
- **AC5**: Full synthetic provenance and permissive licensing (`MIT` code, `CC0-1.0` specs/seeds/rubric, AI training/evaluation authorized).
