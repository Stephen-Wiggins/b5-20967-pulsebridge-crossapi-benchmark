# Independent Verifier Review Notes (`#11954` / `#20967`)

## 1. Design Intent & Isolation Boundaries
- `verify.mjs` acts as an external black-box harness building and launching the target Go microservice (`CGO_ENABLED=0`) + React 19 frontend on an ephemeral loopback port (`127.0.0.1:<port>`), asserting protocol semantics rather than internal private symbols.
- `self_test.sh` validates the verifier itself against five diagnostic cases:
  1. **Baseline regression (`02_initial_workspace`)**: Legacy endpoints (`C-01`) pass while missing cross-end adaptation (`REQ-CROSS-ADAPT` -> `C-02`, `C-07`) fails cleanly.
  2. **Reference `--strict` (`03_reference_solution`)**: All 8 checks (`C-01`–`C-08`) plus `go test ./...` and cross-OS builds (`GOOS=linux`, `GOOS=windows`) pass with zero warnings/errors.
  3. **Four isolated mutants**:
     - `mut_adapt_negotiate`: Disables mobile negotiation -> isolates **`C-02` only**.
     - `mut_cas_race`: Removes optimistic CAS version comparison -> isolates **`C-04` only**.
     - `mut_idem_conflict`: Disables `Idempotency-Key` body-digest mismatch rejection -> isolates **`C-05` only**.
     - `mut_mobile_overflow`: Forces fixed `min-width: 960px` desktop grid -> isolates **`C-07` only**.
  4. **Alternative valid implementation (`alt_valid`)**: Uses weak `W/` ETag tags, `201 Created` on `/sync-queue`, and alternative `PageSize=18` / `ChartDownsamplePoints=26` within specification bounds -> passes `8/8` (`C-01`–`C-08`).

## 2. Known Guardrails
- Downsampling is verified structurally (monotonic point reduction `eink < mobile < desktop`, strict preservation of initial `-930s` and latest `0s` points) rather than requiring exact hardcoded integer counts (`10` vs `12`).
- Playwright tests real viewport geometry (`scrollWidth <= innerWidth`, `>=44px` interactive controls on mobile), live network state changes (`POST /command`, `POST /sync-queue`), reload persistence, and zero console/page/external network leaks.
