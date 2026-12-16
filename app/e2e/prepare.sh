#!/usr/bin/env bash
# 通しテスト用の登録カード（4人・3家族）を作り、登録コードを codes.json に書き出す
# E2E_YEAR（年度）と E2E_EXPIRES（有効期限）で変えられる（年度更新のテストでは前年度のデータを作る）
set -euo pipefail
E2E_DIR="${E2E_DIR:-/tmp/through-pass-e2e}"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
rm -rf "$E2E_DIR" && mkdir -p "$E2E_DIR"
YEAR=${E2E_YEAR:-$(python3 -c "import datetime as d; t=d.datetime.now(d.timezone.utc)+d.timedelta(hours=9); print(t.year if t.month>=4 else t.year-1)")}
EXPIRES=${E2E_EXPIRES:-$((YEAR + 1))-04-30}
cat > "$E2E_DIR/roster.csv" <<CSV
年,組,番号,兄弟グループ
1,1,1,
1,1,2,G1
5,2,3,G1
3,2,15,
CSV
python3 "$ROOT/tools/issue_cards/issue_cards.py" issue "$E2E_DIR/roster.csv" --year "$YEAR" \
  --base-url https://localhost --expires "$EXPIRES" --out "$E2E_DIR/e2e_out" > /dev/null
python3 - "$E2E_DIR" <<'PY'
import glob, json, re, sys, pdfplumber
d = sys.argv[1]; out = {}
for f in sorted(glob.glob(f"{d}/e2e_out/*/print/*.pdf")):
    with pdfplumber.open(f) as pdf:
        for page in pdf.pages[1:]:
            t = page.extract_text()
            label = re.search(r"(\d年\d組) (\d+)番", t)
            out[label.group(1) + label.group(2)] = re.findall(r"[2-9A-Z]{4}-[2-9A-Z]{4}-[2-9A-Z]{4}", t)
json.dump(out, open(f"{d}/codes.json", "w"), ensure_ascii=False)
PY
echo "prepared: $E2E_DIR"
