import copy
import json
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

import validate  # noqa: E402


def test_time_reference_gate():
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / "reference.json"

        def load(payload):
            path.write_text(json.dumps(payload), encoding="utf-8")
            return validate.load_time_reference(path)

        legacy = {"Feed Mill": {"products": [{"name": "", "level": "Chicken Feed", "time": "3"}]}}
        times, status = load(legacy)
        assert times == {}, "An unlock level must never be interpreted as minutes"
        assert "legacy" in status

        record = {
            "id": "chicken_feed", "seconds": 300, "verified": True,
            "sourceUrl": "https://example.com/verified-source", "verifiedAt": "2026-10-08",
        }
        reference = {
            "schema": validate.TIME_REFERENCE_SCHEMA,
            "gameEdition": "international", "timeUnit": "seconds",
            "timeBasis": "unboosted_base", "products": [record],
        }
        times, status = load(reference)
        assert times == {"chicken_feed": 300}
        assert "1 verified" in status
        for key, value in [("gameEdition", "mainland"), ("timeUnit", "minutes"), ("timeBasis", "mastery")]:
            changed = copy.deepcopy(reference)
            changed[key] = value
            assert load(changed)[0] == {}, f"Unsafe reference metadata: {key}"

        for changes in [
            {"verified": False}, {"verified": "true"}, {"id": ""}, {"id": "Chicken Feed"},
            {"seconds": "300"}, {"seconds": True}, {"seconds": -1},
            {"sourceUrl": ""}, {"sourceUrl": 123}, {"sourceUrl": "https://example.com bad"},
            {"sourceUrl": "javascript:alert(1)"},
            {"sourceUrl": "https://user:password@example.com/"},
            {"sourceUrl": "https://[broken"}, {"verifiedAt": "2026-02-30"},
            {"verifiedAt": ""},
        ]:
            changed = copy.deepcopy(reference)
            changed["products"][0].update(changes)
            assert load(changed)[0] == {}, f"Unverified or invalid record accepted: {changes}"

        changed = copy.deepcopy(reference)
        changed["products"].append({"id": "cow_feed", "time": "6", "verified": True})
        assert load(changed)[0] == {"chicken_feed": 300}
        changed["products"].append(copy.deepcopy(record))
        assert load(changed)[0] == {}, "Duplicate IDs must not use last-value-wins"

        zero = copy.deepcopy(reference)
        zero["products"][0]["seconds"] = 0
        assert load(zero)[0] == {"chicken_feed": 0}
        path.write_text("{broken", encoding="utf-8")
        assert validate.load_time_reference(path)[0] == {}, "Broken advisory data must not crash the integrity audit"
        assert validate.load_time_reference(Path(directory) / "absent.json")[0] == {}


def main():
    base = [{"id": "wheat", "nameCN": "小麦", "bld": "", "ing": [], "t": 120, "tg": 10, "st": "silo_field"}]
    edits = {
        "add": [{"id": "custom_demo", "nameCN": "测试物品", "bld": "bakery", "ing": [], "t": 60, "tg": 2, "st": "barn"}],
        "mod": {"custom_demo": {"nameCN": "修改后的测试物品", "ing": [{"i": "wheat", "q": 2}]}},
        "del": [],
    }
    items, retained, duplicates = validate.apply_edits(base, edits)
    custom = next(item for item in items if item["id"] == "custom_demo")
    assert custom["nameCN"] == "修改后的测试物品"
    assert custom["ing"] == [{"i": "wheat", "q": 2}]
    assert retained == []
    assert duplicates == []
    zero_target = copy.deepcopy(base)
    zero_target[0]["tg"] = 0
    assert validate.integrity_errors(zero_target, {}) == [], "Zero target means no safety stock, not invalid data"
    negative_target = copy.deepcopy(base)
    negative_target[0]["tg"] = -1
    assert any("target must be nonnegative" in error for error in validate.integrity_errors(negative_target, {}))
    test_time_reference_gate()
    print("validate tests passed")


if __name__ == "__main__":
    main()
