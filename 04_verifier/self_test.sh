#!/usr/bin/env bash
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
REF="$ROOT/03_reference_solution"
INIT="$ROOT/02_initial_workspace"

TMP_BASE="$(mktemp -d)"
trap 'rm -rf "$TMP_BASE"' EXIT

echo "[1/5] Confirm 02_initial_workspace retains REQ-LEGACY and fails REQ-CROSS-ADAPT..."
node "$HERE/verify.mjs" "$INIT" --mode baseline --expect-fail REQ-CROSS-ADAPT > "$TMP_BASE/baseline_expect.json"
set +e
node "$HERE/verify.mjs" "$INIT" > "$TMP_BASE/baseline_raw.json" 2>&1
rc_init=$?
set -e
if [ "$rc_init" -eq 0 ]; then
  echo "FAIL: 02_initial_workspace unexpectedly passed full verification"
  exit 1
fi
echo "OK: 02_initial_workspace failed cleanly without --expect-fail (rc=$rc_init) and matched baseline expectation."

echo "[2/5] Confirm 03_reference_solution passes --strict (8/8)..."
node "$HERE/verify.mjs" "$REF" --strict --report "$TMP_BASE/ref_strict.json" > /dev/null
node -e '
const fs = require("fs");
const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
if (d.total !== 8 || d.passed !== 8) { console.error("Ref strict failed:", d); process.exit(1); }
console.log(`REF SUMMARY: passed=${d.passed}/${d.total}`);
' "$TMP_BASE/ref_strict.json"

clone_ref() {
  local dst="$1"
  mkdir -p "$dst"
  cp -R "$REF/cmd" "$REF/internal" "$REF/data" "$REF/go.mod" "$dst/"
  mkdir -p "$dst/web"
  cp "$REF/web/package.json" "$REF/web/tsconfig.json" "$REF/web/vite.config.ts" "$REF/web/index.html" "$dst/web/"
  if [ -f "$REF/web/package-lock.json" ]; then cp "$REF/web/package-lock.json" "$dst/web/"; fi
  cp -R "$REF/web/src" "$dst/web/"
  if [ -d "$REF/web/node_modules" ]; then
    ln -s "$REF/web/node_modules" "$dst/web/node_modules"
  fi
}

run_mutant() {
  local name="$1"
  local expected_fail="$2"
  local mode_arg="$3"
  local mdir="$TMP_BASE/$name"
  clone_ref "$mdir"
  python3 - "$mdir" "$name" <<'PYEOF'
import os, sys
mdir, kind = sys.argv[1], sys.argv[2]

if kind == "mut_adapt_negotiate":
    fp = os.path.join(mdir, "internal", "api", "adapt.go")
    txt = open(fp).read()
    old = 'case override == "mobile-compact" || (override == "" && (devClass == "mobile" || width < 640)):'
    new = 'case false && (override == "mobile-compact" || (override == "" && (devClass == "mobile" || width < 640))):'
    assert old in txt
    open(fp, "w").write(txt.replace(old, new, 1))
elif kind == "mut_cas_race":
    fp = os.path.join(mdir, "internal", "store", "devices.go")
    txt = open(fp).read()
    old = 'if req.ExpectedVersion > 0 && req.ExpectedVersion != d.Version {'
    new = 'if false && req.ExpectedVersion > 0 && req.ExpectedVersion != d.Version {'
    assert old in txt
    open(fp, "w").write(txt.replace(old, new, 1))
elif kind == "mut_idem_conflict":
    fp = os.path.join(mdir, "internal", "store", "devices.go")
    txt = open(fp).read()
    old = 'if rec.Digest != digest {'
    new = 'if false && rec.Digest != digest {'
    assert old in txt
    open(fp, "w").write(txt.replace(old, new, 1))
elif kind == "mut_mobile_overflow":
    fp = os.path.join(mdir, "web", "src", "styles.css")
    txt = open(fp).read()
    txt += "\n.pb-grid { min-width: 960px !important; }\n"
    open(fp, "w").write(txt)
else:
    raise ValueError(kind)
PYEOF

  set +e
  node "$HERE/verify.mjs" "$mdir" --mode "$mode_arg" --report "$TMP_BASE/$name.json" > /dev/null 2>&1
  local rc=$?
  set -e
  if [ "$rc" -ne 1 ]; then
    echo "FAIL: mutant $name exited $rc (expected 1)"
    cat "$TMP_BASE/$name.json"
    exit 1
  fi
  node -e '
const fs = require("fs");
const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const exp = process.argv[2];
const failed = d.results.filter(r => !r.ok).map(r => r.id);
if (failed.length !== 1 || failed[0] !== exp) {
  console.error(`Expected ONLY ${exp} to fail for mutant, got:`, failed, d);
  process.exit(1);
}
console.log(`MUTANT ISOLATION OK (${exp}): total=${d.total} passed=${d.passed} failed=[${failed[0]}]`);
' "$TMP_BASE/$name.json" "$expected_fail"
}

echo "[3/5] Verifying 4 isolated single-check mutants..."
run_mutant "mut_adapt_negotiate" "C-02" "func-only"
run_mutant "mut_cas_race" "C-04" "func-only"
run_mutant "mut_idem_conflict" "C-05" "func-only"
run_mutant "mut_mobile_overflow" "C-07" "full"

echo "[4/5] Verifying distinct alternative valid implementation (201 Created sync-queue + W/ weak ETag + adjusted bounds)..."
ALT="$TMP_BASE/alt_valid"
clone_ref "$ALT"
python3 - "$ALT" <<'PYEOF'
import os, sys
mdir = sys.argv[1]
adapt_fp = os.path.join(mdir, "internal", "api", "adapt.go")
atxt = open(adapt_fp).read()
atxt = atxt.replace('ChartDownsamplePoints: 28,', 'ChartDownsamplePoints: 26,', 1)
atxt = atxt.replace('PageSize:              16,', 'PageSize:              18,', 1)
atxt = atxt.replace('resp.ETag = fmt.Sprintf(`"neg-%s"`, hex.EncodeToString(sum[:8]))', 'resp.ETag = fmt.Sprintf(`W/"neg-alt-%s"`, hex.EncodeToString(sum[:8]))', 1)
open(adapt_fp, "w").write(atxt)

srv_fp = os.path.join(mdir, "internal", "api", "server.go")
stxt = open(srv_fp).read()
old_sq = """func (s *Server) handleSyncQueue(w http.ResponseWriter, r *http.Request) {
\tvar req model.SyncQueueRequest
\tif err := json.NewDecoder(r.Body).Decode(&req); err != nil {
\t\twriteJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid_json"})
\t\treturn
\t}
\tstatusCode, rawResp, err := s.store.SyncQueue(req, r.Header.Get("Idempotency-Key"))
\tif err != nil {
\t\twriteStoreError(w, err)
\t\treturn
\t}
\tw.Header().Set("Content-Type", "application/json; charset=utf-8")
\tw.WriteHeader(statusCode)"""
new_sq = old_sq.replace('w.WriteHeader(statusCode)', 'if statusCode == 200 { statusCode = 201 }\n\tw.WriteHeader(statusCode)')
assert old_sq in stxt
open(srv_fp, "w").write(stxt.replace(old_sq, new_sq, 1))
PYEOF
node "$HERE/verify.mjs" "$ALT" --strict --report "$TMP_BASE/alt_valid.json" > /dev/null
node -e '
const fs = require("fs");
const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
if (d.total !== 8 || d.passed !== 8) { console.error("alt_valid failed:", d); process.exit(1); }
console.log(`ALT_VALID SUMMARY: passed=${d.passed}/${d.total}`);
' "$TMP_BASE/alt_valid.json"

echo "[5/5] ALL PULSEBRIDGE CROSSAPI #11954 SELF-TEST CHECKS PASSED!"
