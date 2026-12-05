FROM caddy:2.9-alpine
RUN apk add --no-cache python3 py3-pip tzdata \
 && pip3 install --break-system-packages --no-cache-dir maxminddb tzfpy
COPY Caddyfile /etc/caddy/Caddyfile
COPY analytics.py /analytics.py
COPY entrypoint.sh /entrypoint.sh
COPY index.html scanner.html styles.css site.js /usr/share/caddy/
COPY images /usr/share/caddy/images
RUN python3 - << 'PY'
import gzip
import urllib.request
from datetime import date
from pathlib import Path

dest = Path("/usr/share/dbip-city-lite.mmdb")
year, month = date.today().year, date.today().month
urls = []
for _ in range(3):
    urls.append(f"https://download.db-ip.com/free/dbip-city-lite-{year:04d}-{month:02d}.mmdb.gz")
    month -= 1
    if month == 0:
        month = 12
        year -= 1
last_error = None
for url in urls:
    try:
        with urllib.request.urlopen(url, timeout=120) as response:
            dest.write_bytes(gzip.decompress(response.read()))
        break
    except Exception as exc:
        last_error = exc
else:
    raise SystemExit(f"Could not download the city database: {last_error}")
if dest.stat().st_size < 1_000_000:
    raise SystemExit("City database download was too small")
PY
RUN chmod +x /entrypoint.sh
EXPOSE 8080
CMD ["/entrypoint.sh"]
