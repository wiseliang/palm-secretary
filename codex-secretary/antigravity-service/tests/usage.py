from pathlib import Path
import sys
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from usage_terminal import credits_row, quota_rows

quota = quota_rows([
    "Account: confidential@example.invalid", "GEMINI MODELS",
    "Weekly Limit Remaining", "[████░] 82.25%", "Refreshes in 2d 6h 9m",
    "Five Hour Limit Remaining", "[█████] 100.00%", "Quota available",
    "CLAUDE AND GPT MODELS", "Weekly Limit Remaining", "[████░] 80.00%",
    "Five Hour Limit Remaining", "[██░░░] 45.50%", "Refreshes in 1h 30m",
])
assert len(quota) == 2
assert quota[0]["weekly"] == {"remaining": 82.25, "reset": "2d 6h 9m"}
assert quota[1]["fiveHour"] == {"remaining": 45.5, "reset": "1h 30m"}
assert credits_row(["Remaining AI Credits: 1,204"])[0] == "1,204"
assert credits_row(["Remaining AI Credits: 0"])[0] == "0"
assert credits_row(["Remaining AI Credits: AI Credits not enabled (enable in /settings)"])[0] is None
assert credits_row(["Account: confidential@example.invalid"]) == (None, None)
print("Google CLI quota windows, numeric balances and disabled credit states pass.")
