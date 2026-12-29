# Provenance and License Declaration

## 1. Origin & Synthetic Provenance
- **Problem ID / Track**: `#20967` (`#11954 B5 跨端适配·Go 微服务·困难`) — **PulseBridge CrossAPI #11954**
- **Origin**: 100% synthetic enterprise cross-device telemetry & edge adaptation benchmark authored cleanly for this delivery. No real production telemetry, no internal company identifiers, no private endpoints, no valid secrets/tokens/keys, and no PII are included anywhere in the repository.
- **Seed Data (`data/seed_devices.json`)**: 32 deterministically generated synthetic gateway nodes (`gw-nb-01` .. `gw-wt-08`) using RFC 5737 / `.internal` hostnames and synthetic metrics.

## 2. Licensing & AI Training / Evaluation Rights
- **Source Code (`02_initial_workspace/`, `03_reference_solution/`, `04_verifier/`)**: Licensed under the **MIT License** (see `LICENSE`).
- **Task Specification, Seed Datasets, Rubric & Verification Reports (`01_spec/`, `data/`, `04_verifier/REVIEW_NOTES.md`)**: Dedicated under **CC0-1.0** (Public Domain Dedication) with explicit permission granted for **AI model training, benchmark evaluation, automated grading, derivative adaptation, and redistribution**.

## 3. Third-Party Dependency Audit
### Go Microservice (`02_initial_workspace` & `03_reference_solution`)
- Uses **Go 1.22 standard library only** (`go 1.22`, zero external Go modules).
- Pure Go (`CGO_ENABLED=0`) builds cleanly across `linux`, `darwin`, and `windows` with zero external runtime downloads or license conflicts.

### Frontend & Playwright Verifier (`web/` & `04_verifier/`)
| Package | License | Role |
| :--- | :--- | :--- |
| `react` (`^19.1.0`), `react-dom` (`^19.1.0`) | MIT | Adaptive React 19 UI runtime |
| `@types/react`, `@types/react-dom` | MIT | TypeScript declarations (dev) |
| `vite` (`^6.3.5`), `@vitejs/plugin-react` (`^4.4.1`) | MIT | Frontend bundler (dev) |
| `typescript` (`^5.8.3`) | Apache-2.0 | Static typechecking (dev) |
| `playwright` (`^1.52.0`) | Apache-2.0 | Real Chromium multi-viewport automated verifier (dev/test only) |

All dependencies use permissive OSI-approved licenses (MIT / Apache-2.0), compatible with AI training, evaluation, and commercial/benchmark redistribution.
