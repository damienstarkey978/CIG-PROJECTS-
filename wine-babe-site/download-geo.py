#!/usr/bin/env python3
"""Download the DB-IP databases used to place visitors. Not a secret."""

import gzip
import urllib.request
from datetime import date
from pathlib import Path

FILES = (
    ("dbip-city-lite", Path("/usr/share/dbip-city-lite.mmdb"), 1_000_000),
    ("dbip-asn-lite", Path("/usr/share/dbip-asn-lite.mmdb"), 100_000),
)


def month_urls(name):
    year, month = date.today().year, date.today().month
    urls = []
    for _ in range(3):
        urls.append(f"https://download.db-ip.com/free/{name}-{year:04d}-{month:02d}.mmdb.gz")
        month -= 1
        if month == 0:
            month = 12
            year -= 1
    return urls


def download(name, dest):
    last_error = None
    for url in month_urls(name):
        try:
            request = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(request, timeout=120) as response:
                dest.write_bytes(gzip.decompress(response.read()))
            return
        except Exception as exc:
            last_error = exc
    raise SystemExit(f"Could not download {name}: {last_error}")


def main():
    for name, dest, minimum in FILES:
        download(name, dest)
        if dest.stat().st_size < minimum:
            raise SystemExit(f"{name} download was too small")


if __name__ == "__main__":
    main()
