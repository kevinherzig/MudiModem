#!/usr/bin/env python3
"""Minimal stand-in for OpenWrt's jsonfilter, for test/toggle.test.sh on a dev
box that has no jsonfilter. Supports exactly the form mudimodem-toggle uses:

    jsonfilter -i FILE -e "@.toggles[@.id='ID'].FIELD"

Like the real tool: one line per match (strings raw, numbers as JSON),
exit 1 with no output when nothing matches or the file is not valid JSON.
"""
import json
import re
import sys


def main(argv):
    path = expr = None
    i = 1
    while i < len(argv):
        if argv[i] == "-i":
            path = argv[i + 1]; i += 2
        elif argv[i] == "-e":
            expr = argv[i + 1]; i += 2
        else:
            return 2
    m = re.fullmatch(r"@\.toggles\[@\.id='([^']*)'\]\.(\w+)", expr or "")
    if not path or not m:
        return 2
    want, field = m.group(1), m.group(2)
    try:
        with open(path, encoding="utf-8") as f:
            doc = json.load(f)
    except (OSError, ValueError):
        return 1
    hits = []
    toggles = doc.get("toggles") if isinstance(doc, dict) else None
    for t in toggles if isinstance(toggles, list) else []:
        if isinstance(t, dict) and t.get("id") == want and field in t:
            v = t[field]
            if isinstance(v, (dict, list)):
                v = json.dumps(v)
            elif isinstance(v, bool):
                v = "true" if v else "false"
            elif v is None:
                continue
            hits.append(str(v))
    if not hits:
        return 1
    sys.stdout.write("\n".join(hits) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
