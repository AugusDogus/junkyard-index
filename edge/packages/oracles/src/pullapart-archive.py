"""Prepare the eight retained provider responses and public inventory projections for offline replay."""
import argparse
from collections import Counter
import hashlib
import json
import math
from pathlib import Path
import re
from tempfile import TemporaryDirectory
from urllib.parse import parse_qsl, urlsplit


# Bytes retained by the November 25 and 27 provider audits, before parsing.
RESPONSES = {
    # archive filename: (original filename, response rows, SHA256)
    "makes-42.json": ("pa42-makes.json", 36, "1c1b23042f800ad28f71c89b9f6a7485f51383645198fdb5e05dcd89d7b5b1b3"),
    "makes-43.json": ("pa-makes43.json", 40, "29e11b9bff9b5363f8dc671a93baac96ace635bbfdff09b44d011b48d9e9ac3f"),
    "search-42-16.json": ("pa42-16.json", 226, "e64ef8eeaf26f36d9a479830d297751fbfc20e81e44231408ba1b99229f1175d"),
    "search-42-24.json": ("pa42-24.json", 177, "2a8789cd192b3d020bf46695dcf0d531d62f67e0a92dfbd0e5555ee5db64d55a"),
    "search-43-16.json": ("pa-43-16.json", 149, "695f2ca6eaaae3b7ebd2ec39f87acfd639bae00d92787cc546acb63b6b70c7f9"),
    "search-43-24.json": ("pa-43-24.json", 207, "f9117922db27b2c8d968d97b4bccd79fed92272d57d7960e9703e04b92de3d70"),
    "search-43-27.json": ("pa-43-27.json", 74, "5960c5be4453a15235ea756322eb871482e197a1a175c767dd7cdfde5b8784cb"),
    "search-43-56.json": ("pa-43-56.json", 43, "2ba02703fceef1dd13b7cac42ca2a9b8a9daaeb2d54c130251ceb80f61a50f3a"),
}
SNAPSHOTS = {
    "previous": "fb3fe465ac39db30c66ba5fd2dff0dbbc7837de1671c9c9ca79684a3b8b5c289",
    "current": "2c8d6a7c7831f3560761bc8e0bb5757546670614bd1bd3ec1edff7bb7214d2b4",
}
TEXT = ("vin", "source", "make", "model", "location_code", "location_name", "location_city",
        "state", "state_abbr", "row", "stock_number")
OPTIONAL = ("color", "available_date", "section", "space", "engine", "trim", "transmission")
YARD_IDENTITY = ("locationCode", "locationName", "locationCity", "state", "stateAbbr", "lat", "lng")
QUERY = ("LocationID", "LocationPage", "Locations", "MakeID", "Models", "Years")


def require(condition, message):
    if not condition:
        raise ValueError(message)


def public_text(value):
    require(isinstance(value, str) and 0 < len(value) <= 256 and value.isprintable(),
            "Unexpected value in public text projection")
    return value


def camel(name):
    first, *rest = name.split("_")
    return first + "".join(word.capitalize() for word in rest)


def point(raw, boundary):
    value = float(raw)
    require(math.isfinite(value) and abs(value) <= boundary, "Invalid public yard coordinate")
    return value


def check_urls(row):
    detail = urlsplit(row["details_url"])
    query = parse_qsl(detail.query, keep_blank_values=True, strict_parsing=True)
    require(detail.scheme == "https" and detail.netloc in {"www.pullapart.com", "www.upullandpay.com"}
            and detail.path == "/inventory/search/" and detail.fragment == "results"
            and tuple(k for k, _ in query) == QUERY
            and all((v == "True" if k == "LocationPage" else bool(re.fullmatch("[0-9]+", v))) for k, v in query),
            "Unexpected public vehicle detail URL")
    if row["image_url"] is not None:
        image = urlsplit(row["image_url"])
        require(image.scheme == "https" and image.netloc == "papimages.blob.core.windows.net"
                and not image.query and not image.fragment
                and re.fullmatch(r"/carinventory/[0-9/]+/[A-Za-z0-9_.-]+\.png", image.path),
                "Unexpected public vehicle image URL")
    require(row["parts_url"] is None and row["prices_url"] is None, "Unreviewed auxiliary vehicle URL")


def vehicle(row):
    result = {camel(k): public_text(row[k]) for k in TEXT}
    result.update({camel(k): None if row[k] is None else public_text(row[k]) for k in OPTIONAL})
    require(type(row["year"]) is int and 1885 <= row["year"] <= 2100, "Invalid vehicle year")
    require(re.fullmatch("[A-Za-z0-9]+", row["vin"]) and re.fullmatch("[A-Z]{2}", row["state_abbr"]),
            "Invalid vehicle identity or state")
    check_urls(row)
    return {**result, "year": row["year"], "lat": point(row["lat"], 90), "lng": point(row["lng"], 180),
            "detailsUrl": row["details_url"], "imageUrl": row["image_url"], "partsUrl": None, "pricesUrl": None}


def compact(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":"))


def inventory(path, snapshot, root, native):
    counts, fresh = Counter(), Counter()
    yards, places, overlap, names = {}, {}, {}, {}
    seen = set()
    digest = hashlib.sha256()
    with path.open("rb") as source, (root / f"{snapshot}.ndjson").open("x", encoding="utf-8") as output:
        for line in source:
            digest.update(line)
            entry = json.loads(line)
            row = entry["row"]
            if row["source"] != "pullapart":
                continue
            if entry["table"] == "yard":
                code = public_text(row["code"])
                require(code not in yards and row["operator"] in {"Pull-A-Part", "U-Pull-&-Pay"}
                        and re.fullmatch(r"\d{5}(-\d{4})?", row["postal_code"]), "Unexpected public yard")
                yards[code] = {"operator": row["operator"], "postalCode": row["postal_code"]}
                continue
            require(entry["table"] == "vehicle", "Unreviewed source table")
            v = vehicle(row)
            code = v["locationCode"]
            vin = v["vin"]
            require(code in yards and vin not in seen, "Unknown yard or duplicate VIN in published inventory")
            seen.add(vin)
            require(type(row["missing_run_count"]) is int and row["missing_run_count"] >= 0,
                    "Invalid inventory absence count")
            counts[code] += 1
            fresh[code] += int(row["missing_run_count"] == 0)
            output.write(compact(v) + "\n")
            public_yard = {k: v[k] for k in YARD_IDENTITY}
            require(public_yard == places.setdefault(code, public_yard), "Conflicting public yard attributes")
            if vin in native:
                require(code == native[vin], "Historical VIN belongs to another published yard")
                overlap[vin] = v
                names[vin] = {"sourceMake": public_text(row["source_make"]), "sourceModel": public_text(row["source_model"])}
    require(digest.hexdigest() == SNAPSHOTS[snapshot], f"{snapshot} inventory source digest changed")
    require(overlap.keys() == native.keys() and places.keys() == yards.keys(), "Incomplete VIN or yard projection")
    summary = {"sourceSha256": digest.hexdigest(), "total": sum(counts.values()), "fresh": sum(fresh.values()),
               "freshByYard": dict(sorted(fresh.items())), "totalByYard": dict(sorted(counts.items()))}
    return summary, [{**places[c], **yards[c]} for c in sorted(yards)], overlap, names


def response_pages(loc43, loc42, root):
    native = {}
    for published, (original, total, digest) in RESPONSES.items():
        yard = published.split("-")[1].split(".")[0]
        body = ((loc43 if yard == "43" else loc42) / original).read_bytes()
        require(hashlib.sha256(body).hexdigest() == digest, f"Changed provider bytes: {original}")
        page = json.loads(body)
        if published.startswith("makes-"):
            require(len(page) == total and len({m["makeID"] for m in page}) == total, "Incomplete make roster")
        else:
            require(len(page) == 1 and page[0]["locationID"] == int(yard) and page[0]["other"] == []
                    and len(page[0]["exact"]) == total and page[0]["inventory"] is None, "Unexpected search group")
            make = int(published.split("-")[2].split(".")[0])
            for row in page[0]["exact"]:
                vin = public_text(row["vin"])
                require(vin not in native and row["locID"] == int(yard) and row["makeID"] == make
                        and row["extendedInfo"] is None, "Unexpected native row identity or enrichment")
                native[vin] = yard
        (root / published).write_bytes(body)
    require(len(native) == 876, "Incomplete native overlap")
    return native


def describe(path, total):
    with path.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    return {"sha256": digest, "bytes": path.stat().st_size, "rows": total}


def write_lines(path, values):
    with path.open("x", encoding="utf-8") as output:
        for v in values:
            output.write(compact(v) + "\n")


def materialize(args, root):
    native = response_pages(args.fort_myers, args.pittsburgh, root)
    previous, _, _, prior_names = inventory(args.previous, "previous", root, native)
    current, yards, overlap, current_names = inventory(args.current, "current", root, native)
    (root / "yards.json").write_text(compact(yards) + "\n", encoding="utf-8")
    write_lines(root / "overlap.ndjson", (overlap[vin] for vin in sorted(native)))
    write_lines(root / "source-names.ndjson", (
        {"vin": vin, "previous": prior_names[vin], "current": current_names[vin]} for vin in sorted(native)))
    counts = {name: n for name, (_, n, _) in RESPONSES.items()}
    counts.update({"previous.ndjson": previous["total"], "current.ndjson": current["total"], "yards.json": len(yards),
                   "overlap.ndjson": len(native), "source-names.ndjson": len(native)})
    docs = {name: describe(root / name, n) for name, n in sorted(counts.items())}
    return {"version": 1, "documents": docs, "previous": previous, "current": current, "rawVins": len(native)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ("fort_myers", "pittsburgh", "previous", "current", "output"):
        parser.add_argument(key, type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix=".pullapart-", dir=args.output.parent) as scratch:
        root = Path(scratch)
        manifest = materialize(args, root)
        args.output.mkdir(mode=0o700)
        for name in manifest["documents"]:
            (root / name).rename(args.output / name)
        # Publish the manifest only after every body and original digest passes.
        (args.output / "manifest.json").write_text(compact(manifest) + "\n", encoding="utf-8")
    print(compact({"documents": len(manifest["documents"]), "rawVins": manifest["rawVins"],
                   "previous": manifest["previous"]["total"], "current": manifest["current"]["total"]}))


if __name__ == "__main__":
    main()
