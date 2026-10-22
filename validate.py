import argparse
import copy
import json
import re
import sys
from collections import Counter
from datetime import date
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parent
HTML = ROOT / "index.html"
LOCAL_DATA = ROOT / "data.json"
PUBLIC_DATA = ROOT / "public-data.json"
WIKI = ROOT / "wiki_products.json"
CATALOG_MIGRATION = ROOT / "catalog-migration.js"
TIME_REFERENCE_SCHEMA = "hayday-production-time-reference-v1"

ITEM_RE = re.compile(
    r'\{id:"([^"]+)",nameCN:"([^"]+)",emoji:"[^"]*",'
    r'(?:bld:"([^"]+)",)?ing:\[(.*?)\],t:(\d+),tg:(\d+),st:"([^"]+)"\}'
)
ING_RE = re.compile(r'i:"([^"]+)",q:(\d+)')
BUILDING_RE = re.compile(
    r'\{id:"([^"]+)",nameCN:"([^"]+)"'
    r'(?:,emoji:"[^"]*")?(?:,slots:(\d+))?\}'
)
ICON_RE = re.compile(r'"([a-z][a-z0-9_]*)":"(icons/[a-z0-9_]+\.(?:png|webp))"')


def array_source(source, marker):
    marker_at = source.find(marker)
    if marker_at < 0:
        raise ValueError(f"Cannot find {marker}")
    start = source.find("[", marker_at + len(marker))
    depth = 0
    quote = None
    escaped = False
    for index in range(start, len(source)):
        char = source[index]
        if quote:
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == quote:
                quote = None
            continue
        if char in "\"'":
            quote = char
        elif char == "[":
            depth += 1
        elif char == "]":
            depth -= 1
            if depth == 0:
                return source[start + 1 : index]
    raise ValueError(f"Unclosed array after {marker}")


def parse_items(html):
    items = []
    for match in ITEM_RE.finditer(array_source(html, "\nitems:")):
        ingredients = [
            {"i": ing.group(1), "q": int(ing.group(2))}
            for ing in ING_RE.finditer(match.group(4))
        ]
        items.append(
            {
                "id": match.group(1),
                "nameCN": match.group(2),
                "bld": match.group(3) or "",
                "ing": ingredients,
                "t": int(match.group(5)),
                "tg": int(match.group(6)),
                "st": match.group(7),
            }
        )
    return items


def parse_buildings(html):
    buildings = {}
    for match in BUILDING_RE.finditer(array_source(html, "\nbuildings:")):
        buildings[match.group(1)] = {
            "nameCN": match.group(2),
            "slots": int(match.group(3) or 0),
        }
    return buildings


def catalog_id_maps():
    source = CATALOG_MIGRATION.read_text(encoding="utf-8")
    item_match = re.search(r"var ITEM_IDS=/\* CATALOG_ITEM_IDS \*/(\{.*?\});", source)
    building_match = re.search(r"var BUILDING_IDS=/\* CATALOG_BUILDING_IDS \*/(\{.*?\});", source)
    if not item_match or not building_match:
        raise ValueError("Cannot parse catalog ID migration maps")
    return json.loads(item_match.group(1)), json.loads(building_match.group(1))


def migrate_item_record(item, item_ids, building_ids):
    if not isinstance(item, dict):
        return copy.deepcopy(item)
    result = copy.deepcopy(item)
    if isinstance(result.get("id"), str):
        result["id"] = item_ids.get(result["id"], result["id"])
    if isinstance(result.get("bld"), str):
        result["bld"] = building_ids.get(result["bld"], result["bld"])
    if isinstance(result.get("ing"), list):
        for ingredient in result["ing"]:
            if isinstance(ingredient, dict) and isinstance(ingredient.get("i"), str):
                ingredient["i"] = item_ids.get(ingredient["i"], ingredient["i"])
    return result


def migrate_edits(edits, item_ids, building_ids):
    if not isinstance(edits, dict):
        return edits
    result = copy.deepcopy(edits)
    modified = {}
    for source_id, changes in result.get("mod", {}).items():
        target_id = item_ids.get(source_id, source_id)
        if target_id in modified:
            raise ValueError(f"Edit ID migration collision: {source_id} -> {target_id}")
        migrated = migrate_item_record(changes, item_ids, building_ids)
        if isinstance(migrated, dict):
            migrated.pop("id", None)
        modified[target_id] = migrated
    result["mod"] = modified
    result["add"] = [
        migrate_item_record(item, item_ids, building_ids)
        for item in result.get("add", [])
    ]
    result["del"] = list(
        dict.fromkeys(item_ids.get(item_id, item_id) for item_id in result.get("del", []))
    )
    return result


def load_edits():
    data_path = LOCAL_DATA if LOCAL_DATA.exists() else PUBLIC_DATA
    if not data_path.exists():
        return {}
    saved = json.loads(data_path.read_text(encoding="utf-8-sig"))
    raw = saved.get("hd_edits", "{}")
    edits = json.loads(raw) if isinstance(raw, str) else raw
    if str(saved.get("hd_catalog_id_version", "")) != "2":
        item_ids, building_ids = catalog_id_maps()
        edits = migrate_edits(edits, item_ids, building_ids)
    return edits if isinstance(edits, dict) else {}


def normalize_ingredients(ingredients):
    totals = {}
    for ingredient in ingredients if isinstance(ingredients, list) else []:
        item_id = ingredient.get("i") if isinstance(ingredient, dict) else None
        if item_id:
            totals[item_id] = totals.get(item_id, 0) + max(1, int(ingredient.get("q", 1)))
    return [{"i": item_id, "q": quantity} for item_id, quantity in totals.items()]


def apply_edits(base_items, edits):
    items = copy.deepcopy(base_items)
    modified = edits.get("mod", {}) if isinstance(edits.get("mod"), dict) else {}
    added = edits.get("add", []) if isinstance(edits.get("add"), list) else []
    deleted = set(edits.get("del", []) if isinstance(edits.get("del"), list) else [])

    known_ids = {item["id"] for item in items}
    for item in added:
        if isinstance(item, dict) and item.get("id") and item["id"] not in known_ids:
            items.append(copy.deepcopy(item))
            known_ids.add(item["id"])

    for item in items:
        if isinstance(modified.get(item["id"]), dict):
            item.update(copy.deepcopy(modified[item["id"]]))

    duplicate_ingredients = []
    for item in items:
        ingredient_ids = [ing.get("i") for ing in item.get("ing", []) if isinstance(ing, dict)]
        if len(ingredient_ids) != len(set(ingredient_ids)):
            duplicate_ingredients.append(item["id"])
        item["ing"] = normalize_ingredients(item.get("ing", []))

    referenced = {ing["i"] for item in items for ing in item["ing"]}
    retained = sorted(item["id"] for item in items if item["id"] in deleted and item["id"] in referenced)
    items = [item for item in items if item["id"] not in deleted or item["id"] in referenced]
    return items, retained, duplicate_ingredients


def integrity_errors(items, buildings):
    errors = []
    id_counts = Counter(item.get("id") for item in items)
    errors.extend(f"duplicate item id: {item_id}" for item_id, count in id_counts.items() if count > 1)

    item_ids = set(id_counts)
    for item in items:
        if not item.get("nameCN"):
            errors.append(f'{item.get("id")}: empty Chinese name')
        if item.get("bld") and item["bld"] not in buildings:
            errors.append(f'{item["id"]}: unknown building {item["bld"]}')
        if int(item.get("t", -1)) < 0:
            errors.append(f'{item["id"]}: negative production time')
        if int(item.get("tg", 0)) < 0:
            errors.append(f'{item["id"]}: target must be nonnegative')
        for ingredient in item.get("ing", []):
            if ingredient["i"] not in item_ids:
                errors.append(f'{item["id"]}: unknown ingredient {ingredient["i"]}')
            if int(ingredient["q"]) < 1:
                errors.append(f'{item["id"]}: invalid quantity for {ingredient["i"]}')

    graph = {item["id"]: [ing["i"] for ing in item.get("ing", [])] for item in items}
    state = {}

    def visit(item_id, path):
        if state.get(item_id) == 1:
            cycle_at = path.index(item_id) if item_id in path else 0
            errors.append("ingredient cycle: " + " -> ".join(path[cycle_at:] + [item_id]))
            return
        if state.get(item_id) == 2:
            return
        state[item_id] = 1
        for ingredient_id in graph.get(item_id, []):
            visit(ingredient_id, path + [item_id])
        state[item_id] = 2

    for item_id in graph:
        if not state.get(item_id):
            visit(item_id, [])
    return list(dict.fromkeys(errors))


def slug_id(value):
    return re.sub(r"[^a-z0-9]+", "_", str(value).lower()).strip("_")


def verified_time_record(product):
    """Accept only explicitly reviewed, traceable base-time records.

    Verification flags document a human review, not proof that a source is
    current or authoritative. This gate prevents legacy scraped columns from
    silently becoming production times; it never changes the application data.
    """
    if not isinstance(product, dict) or product.get("verified") is not True:
        return False
    if not isinstance(product.get("id"), str) or not re.fullmatch(r"[a-z][a-z0-9_]*", product["id"]):
        return False
    seconds = product.get("seconds")
    if isinstance(seconds, bool) or not isinstance(seconds, int) or seconds < 0:
        return False
    checked_at = product.get("verifiedAt")
    if not isinstance(checked_at, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", checked_at):
        return False
    source_url = product.get("sourceUrl")
    if not isinstance(source_url, str) or re.search(r"\s", source_url):
        return False
    try:
        date.fromisoformat(checked_at)
        source = urlsplit(source_url)
        return source.scheme == "https" and bool(source.hostname) and not source.username and not source.password
    except (TypeError, ValueError):
        return False


def load_time_reference(reference_path=None):
    """Load a separate reference format, never a backup/import format.

    Legacy wiki_products.json stores names in `level` and unlock levels in
    `time`; neither that column nor a name-derived ID is a safe time reference.
    Only an explicitly marked international, unboosted, seconds-based document
    with individually verified records is eligible for advisory comparison.
    """
    reference_path = WIKI if reference_path is None else Path(reference_path)
    if not reference_path.exists():
        return {}, "SKIPPED (no production-time reference file)"
    try:
        reference = json.loads(reference_path.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError) as error:
        return {}, f"SKIPPED (unreadable production-time reference: {error})"
    if not isinstance(reference, dict) or reference.get("schema") != TIME_REFERENCE_SCHEMA:
        return {}, "SKIPPED (legacy or unmarked Wiki fields are not verified production times)"
    if (
        reference.get("gameEdition") != "international"
        or reference.get("timeUnit") != "seconds"
        or reference.get("timeBasis") != "unboosted_base"
        or not isinstance(reference.get("products"), list)
    ):
        return {}, "SKIPPED (reference must declare international, seconds, unboosted_base, and products)"
    result = {}
    rejected = 0
    for product in reference["products"]:
        if not verified_time_record(product):
            rejected += 1
            continue
        item_id = product["id"]
        if item_id in result:
            return {}, f"SKIPPED (duplicate verified reference ID: {item_id})"
        result[item_id] = product["seconds"]
    if not result:
        return {}, f"SKIPPED (no verified production-time records; {rejected} rejected)"
    return result, f"{len(result)} verified base-time records ({rejected} unverified or invalid records skipped)"


def wiki_times():
    """Compatibility helper: legacy Wiki fields intentionally yield no times."""
    return load_time_reference()[0]


def fmt_time(seconds):
    hours, remainder = divmod(seconds, 3600)
    minutes, secs = divmod(remainder, 60)
    if hours:
        return f"{hours}h{minutes}m" if minutes else f"{hours}h"
    return f"{minutes}m{secs}s" if secs else f"{minutes}m"


def icon_format_error(relative_path):
    path = ROOT / relative_path
    if not path.exists():
        return None
    header = path.read_bytes()[:12]
    if relative_path.endswith(".png") and not header.startswith(b"\x89PNG\r\n\x1a\n"):
        return f"{relative_path} has a .png extension but is not PNG data"
    if relative_path.endswith(".webp") and not (header.startswith(b"RIFF") and header[8:12] == b"WEBP"):
        return f"{relative_path} has a .webp extension but is not WebP data"
    return None


def main():
    parser = argparse.ArgumentParser(description="Validate Hay Day planner data")
    parser.add_argument("--verbose", action="store_true", help="list warnings and verified reference differences")
    args = parser.parse_args()

    try:
        html = HTML.read_text(encoding="utf-8-sig")
        base_items = parse_items(html)
        buildings = parse_buildings(html)
        if not base_items or not buildings:
            raise ValueError("Parsed data is unexpectedly empty")
        base_item_emojis = re.findall(r'emoji:"([^"]*)"', array_source(html, "\nitems:"))
        if len(base_item_emojis) != len(base_items) or any(emoji != "📦" for emoji in base_item_emojis):
            raise ValueError("Every built-in item must use the unified 📦 fallback icon")
        edits = load_edits()
        items, retained, duplicate_ingredients = apply_edits(base_items, edits)
    except (OSError, ValueError, TypeError, json.JSONDecodeError) as error:
        print(f"ERROR: {error}")
        return 1

    errors = integrity_errors(items, buildings)
    icon_paths = dict(ICON_RE.findall(html))
    missing_icons = [item["id"] for item in items if item["id"] not in icon_paths or not (ROOT / icon_paths[item["id"]]).exists()]
    errors.extend(error for error in (icon_format_error(path) for path in sorted(set(icon_paths.values()))) if error)
    zero_times = [item["id"] for item in items if int(item.get("t", 0)) == 0]
    reference, reference_status = load_time_reference()
    mismatches = [
        (item, reference[item["id"]])
        for item in items
        if item["id"] in reference and int(item.get("t", 0)) != reference[item["id"]]
    ]

    print(f"Base data: {len(base_items)} items, {len(buildings)} buildings")
    print(
        f"Effective data: {len(items)} items "
        f"({len(edits.get('mod', {}))} modified, {len(edits.get('add', []))} added, "
        f"{len(edits.get('del', []))} deletion requests)"
    )
    print(f"Integrity: {'PASS' if not errors else f'FAIL ({len(errors)} errors)'}")
    print(f"Time reference: {reference_status}")
    if reference:
        print(f"Reference reminder: {len(mismatches)} time differences (manual overrides kept)")
    print(
        "Warnings: "
        f"{len(zero_times)} zero-time items, {len(missing_icons)} missing icons, "
        f"{len(duplicate_ingredients)} normalized duplicate recipes, {len(retained)} retained dependencies"
    )

    for error in errors:
        print(f"  ERROR {error}")
    if args.verbose:
        for item, wiki_time in mismatches:
            print(f'  REF {item["nameCN"]} ({item["id"]}): app={fmt_time(int(item["t"]))}, reference={fmt_time(wiki_time)}')
        for item_id in duplicate_ingredients:
            print(f"  WARN merged duplicate ingredient in {item_id}")
        for item_id in retained:
            print(f"  WARN retained deleted item because recipes still use it: {item_id}")
        for item_id in missing_icons:
            print(f"  WARN missing icon: {item_id}")

    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())
