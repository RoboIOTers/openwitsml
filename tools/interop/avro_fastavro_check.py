# Independent Avro check: fastavro (the Apache Avro reference-compatible Python codec) against the
# compiled codec in packages/etp/src/avro.ts, byte for byte, on the ETP 1.2 messages written by
# tools/interop/avro-dump.mjs.
#   python -m venv .venv && .venv/Scripts/pip install fastavro
#   node tools/interop/avro-dump.mjs cases.json
#   python tools/interop/avro_fastavro_check.py cases.json [--golden packages/etp/src/v12/fixtures/fastavro.json]
# For every case: fastavro decodes OpenWITSML's bytes and the values must match what OpenWITSML decoded;
# fastavro encodes the same value and the bytes must be identical. --golden writes fastavro's own bytes and
# values to a fixture that etp12.test.ts replays without Python.
import base64, io, json, math, sys
from pathlib import Path

import fastavro
from fastavro import schemaless_reader, schemaless_writer
from fastavro.schema import parse_schema

HERE = Path(__file__).resolve().parent
AVPR = HERE.parent.parent / "packages" / "etp" / "schemas" / "etp-v12.avpr"

args = sys.argv[1:]
if not args:
    print(__doc__ or "usage: avro_fastavro_check.py cases.json [--golden out.json]"); sys.exit(2)
cases_path = Path(args[0])
golden_path = Path(args[args.index("--golden") + 1]) if "--golden" in args else None

# ---- the published schema. schemaless_reader/writer take one self-contained schema, so every named
# type is inlined where it is first used and referred to by name after that (the order the parser walks).
types = json.loads(AVPR.read_text(encoding="utf-8"))["types"]
raw = {f'{t["namespace"]}.{t["name"]}': t for t in types}
PRIMITIVE = {"null", "boolean", "int", "long", "float", "double", "bytes", "string"}

def inline(schema, seen):
    if isinstance(schema, str):
        if schema in PRIMITIVE or schema in seen:
            return schema
        if schema in raw:
            return inline(raw[schema], seen)
        raise SystemExit(f"unknown type {schema}")
    if isinstance(schema, list):
        return [inline(b, seen) for b in schema]
    t = schema["type"]
    if t in ("record", "enum", "fixed", "error"):
        full = f'{schema.get("namespace", "")}.{schema["name"]}' if "." not in schema["name"] else schema["name"]
        if full in seen:
            return full
        seen.add(full)
        out = {k: v for k, v in schema.items() if k not in ("fields", "protocol", "messageType", "multipartFlag", "senderRole", "fullName", "depends")}
        if t in ("record", "error"):
            out["fields"] = [{**f, "type": inline(f["type"], seen)} for f in schema["fields"]]
        return out
    if t == "array":
        return {**schema, "items": inline(schema["items"], seen)}
    if t == "map":
        return {**schema, "values": inline(schema["values"], seen)}
    return schema

_parsed = {}
def schema_of(full_name):
    if full_name not in _parsed:
        _parsed[full_name] = parse_schema(inline(full_name, set()))
    return _parsed[full_name]

# ---- JSON markers <-> Python values
def to_py(v):
    """Fixture value -> what fastavro writes. Unions use fastavro's tuple notation (branch name, value)."""
    if isinstance(v, list):
        return [to_py(x) for x in v]
    if isinstance(v, dict):
        if "$bytes" in v:
            return base64.b64decode(v["$bytes"])
        if "$num" in v:
            return float(v["$num"])
        if "$branch" in v:
            return (v["$branch"], to_py(v["value"]))
        return {k: to_py(x) for k, x in v.items()}
    return v

def from_py(v):
    """What fastavro read -> fixture value, same spelling as the Node side."""
    if isinstance(v, (bytes, bytearray)):
        return {"$bytes": base64.b64encode(bytes(v)).decode()}
    if isinstance(v, float):
        if math.isnan(v):
            return {"$num": "NaN"}
        if math.isinf(v):
            return {"$num": "Infinity" if v > 0 else "-Infinity"}
        if v == int(v) and abs(v) < 2**53:
            return int(v)  # JSON has one number type; 3.0 and 3 are the same datum
        return v
    if isinstance(v, list):
        return [from_py(x) for x in v]
    if isinstance(v, dict):
        return {k: from_py(x) for k, x in v.items()}
    return v

def same(a, b):
    if isinstance(a, dict) and isinstance(b, dict):
        return a.keys() == b.keys() and all(same(a[k], b[k]) for k in a)
    if isinstance(a, list) and isinstance(b, list):
        return len(a) == len(b) and all(same(x, y) for x, y in zip(a, b))
    if isinstance(a, (int, float)) and not isinstance(a, bool) and isinstance(b, (int, float)) and not isinstance(b, bool):
        return a == b
    return a == b

def encode(schema, value):
    bio = io.BytesIO()
    schemaless_writer(bio, schema, value)
    return bio.getvalue()

def first_diff(a, b):
    n = min(len(a), len(b))
    for i in range(n):
        if a[i] != b[i]:
            return i
    return n if len(a) != len(b) else -1

# ---- run
doc = json.loads(cases_path.read_text(encoding="utf-8"))
failures = 0
golden = []
for c in doc["cases"]:
    ours = base64.b64decode(c["bytes"])
    schema = schema_of(c["record"])
    label = f'{c["kind"]} {c["name"]}'
    bio = io.BytesIO(ours)
    try:
        if c["kind"] == "frame":
            header = schemaless_reader(bio, schema_of(c["headerRecord"]))
            ok_h = header == c["header"] == c["decodedHeader"]
            ext = None
            if header["messageFlags"] & 0x20:
                ext = schemaless_reader(bio, schema_of(c["extensionRecord"]))
            body = schemaless_reader(bio, schema)
            assert bio.read() == b"", "trailing bytes after the body"
            theirs = encode(schema_of(c["headerRecord"]), c["header"])
            if c.get("extensionWrite"):
                theirs += encode(schema_of(c["extensionRecord"]), to_py(c["extensionWrite"]))
            theirs += encode(schema, to_py(c["write"]))
            ok_ext = True
            if ext is not None:
                plain = {k: (v["item"]["values"] if isinstance(v["item"], dict) and "values" in v["item"] else v["item"]) for k, v in ext["extension"].items()}
                ok_ext = plain == c["decodedExtension"]
        else:
            ok_h = ok_ext = True
            body = schemaless_reader(bio, schema)
            assert bio.read() == b"", "trailing bytes after the body"
            theirs = encode(schema, to_py(c["write"]))
        decoded = from_py(body)
        ok_decode = same(decoded, c["decoded"])
        ok_bytes = theirs == ours
        ok = ok_h and ok_ext and ok_decode and ok_bytes
        note = ""
        if not ok_bytes:
            note += f" bytes differ at offset {first_diff(theirs, ours)} (fastavro {len(theirs)} B, ours {len(ours)} B)"
        if not ok_decode:
            note += " decoded values differ"
        if not ok_h:
            note += " header differs"
        if not ok_ext:
            note += " extension differs"
        print(f'{"ok  " if ok else "FAIL"} {label:58s} {len(ours):6d} B{note}')
        failures += 0 if ok else 1
        golden.append({"kind": c["kind"], "name": c["name"], "record": c["record"], "write": c["write"], "header": c.get("header"), "extension": c.get("extension"), "bytes": base64.b64encode(theirs).decode(), "decoded": decoded})
    except Exception as e:  # a decode that raises is a failure too
        failures += 1
        print(f"FAIL {label:58s} {len(ours):6d} B {type(e).__name__}: {e}")

print(f'\n{len(doc["cases"]) - failures}/{len(doc["cases"])} cases agree with fastavro {fastavro.__version__}')
if golden_path and failures == 0:
    golden_path.parent.mkdir(parents=True, exist_ok=True)
    golden_path.write_text(json.dumps({"fastavro": fastavro.__version__, "schema": "etp-v12.avpr", "items": doc["items"], "cases": golden}, separators=(",", ":")), encoding="utf-8", newline="\n")
    print(f"golden fixture -> {golden_path} ({golden_path.stat().st_size} B)")
sys.exit(1 if failures else 0)
