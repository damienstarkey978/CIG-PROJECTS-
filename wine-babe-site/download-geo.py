#!/usr/bin/env python3
"""Download the DB-IP city database used to place visitors. Not a secret."""

import gzip
import urllib.request
from datetime import date
from pathlib import Path

DEST = Path("/usr/share/dbip-city-lite.mmdb")


def month_urls():
    year, month = date.today().year, date.today().month
    urls = []
    for _ in range(3):
        urls.append(
            f"https://download.db-ip.com/free/dbip-city-lite-{year:04d}-{month:02d}.mmdb.gz"
        )
        month -= 1
        if month == 0:
            month = 12
            year -= 1
    return urls


def main():
    last_error = None
    for url in month_urls():
        try:
            request = urllib.request.Request(
                url,
                headers={"User-Agent": "Mozilla/5.0"},
            )
            with urllib.request.urlopen(request, timeout=120) as response:
                DEST.write_bytes(gzip.decompress(response.read()))
            break
        except Exception as exc:
            last_error = exc
    else:
        raise SystemExit(f"Could not download the city database: {last_error}")
    if DEST.stat().st_size < 1_000_000:
        raise SystemExit("City database download was too small")


if __name__ == "__main__":
    main()
