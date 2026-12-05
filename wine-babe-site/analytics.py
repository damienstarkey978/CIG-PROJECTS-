#!/usr/bin/env python3
"""Private visitor counts for the Wine Babe site.

Browsers send one page view to /collect. /stats is a password-protected
summary. Nothing here is shown on the public pages.
"""

import base64
import hashlib
import ipaddress
import json
import os
import re
import secrets
import sqlite3
import threading
from datetime import datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse
from zoneinfo import ZoneInfo

ET = ZoneInfo("America/New_York")
DB_PATH = os.environ.get("STATS_DB", "/data/visits.sqlite")
GEO_DB = os.environ.get("GEO_DB", "/usr/share/dbip-city-lite.mmdb")
STATS_USER = os.environ.get("STATS_USER", "winebabe")
STATS_PASSWORD = os.environ.get("STATS_PASSWORD", "")
HOST = "127.0.0.1"
PORT = 8081
PLACE_COLUMNS = ("city", "region", "country", "timezone", "section")
SESSION_GAP = 30 * 60

PATH_RE = re.compile(r"^/[A-Za-z0-9/_.-]{0,180}$")
SECTION_RE = re.compile(r"^[A-Za-z0-9_-]{0,40}$")
VID_RE = re.compile(r"^[A-Za-z0-9-]{8,80}$")

_db_lock = threading.Lock()
_geo_lock = threading.Lock()
_geo_reader = None

# Short names for the zones visitors are most likely to be in.
ZONE_NAMES = {
    "America/New_York": "Eastern",
    "America/Detroit": "Eastern",
    "America/Indiana/Indianapolis": "Eastern",
    "America/Indiana/Marengo": "Eastern",
    "America/Indiana/Petersburg": "Eastern",
    "America/Indiana/Vevay": "Eastern",
    "America/Indiana/Vincennes": "Eastern",
    "America/Indiana/Winamac": "Eastern",
    "America/Kentucky/Louisville": "Eastern",
    "America/Kentucky/Monticello": "Eastern",
    "America/Chicago": "Central",
    "America/Indiana/Knox": "Central",
    "America/Indiana/Tell_City": "Central",
    "America/Menominee": "Central",
    "America/North_Dakota/Beulah": "Central",
    "America/North_Dakota/Center": "Central",
    "America/North_Dakota/New_Salem": "Central",
    "America/Denver": "Mountain",
    "America/Boise": "Mountain",
    "America/Phoenix": "Arizona",
    "America/Los_Angeles": "Pacific",
    "America/Anchorage": "Alaska",
    "America/Juneau": "Alaska",
    "America/Metlakatla": "Alaska",
    "America/Nome": "Alaska",
    "America/Sitka": "Alaska",
    "America/Yakutat": "Alaska",
    "Pacific/Honolulu": "Hawaii",
    "America/Adak": "Hawaii-Aleutian",
}


def connect():
    folder = os.path.dirname(DB_PATH)
    if folder:
        os.makedirs(folder, exist_ok=True)
    conn = sqlite3.connect(DB_PATH, timeout=5)
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS views (
            id INTEGER PRIMARY KEY,
            ts INTEGER NOT NULL,
            day TEXT NOT NULL,
            path TEXT NOT NULL,
            vid_hash TEXT NOT NULL,
            referrer TEXT
        )
        """
    )
    conn.execute("CREATE INDEX IF NOT EXISTS idx_views_day ON views(day)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_views_vid_ts ON views(vid_hash, ts)")
    existing = {row[1] for row in conn.execute("PRAGMA table_info(views)")}
    for name in PLACE_COLUMNS:
        if name not in existing:
            conn.execute(f"ALTER TABLE views ADD COLUMN {name} TEXT")
    return conn


def today():
    return datetime.now(ET).date()


def clean_referrer(value):
    if not isinstance(value, str):
        return ""
    value = value.strip().replace("\n", " ").replace("\r", "")
    return value[:300]


def client_ip(headers):
    for name in ("Fly-Client-IP", "X-Forwarded-For"):
        raw = headers.get(name, "")
        if not raw:
            continue
        candidate = raw.split(",")[0].strip()
        try:
            address = ipaddress.ip_address(candidate)
        except ValueError:
            continue
        if address.is_global:
            return candidate
    return ""


def geo_reader():
    global _geo_reader
    if _geo_reader is not None or not os.path.exists(GEO_DB):
        return _geo_reader
    with _geo_lock:
        if _geo_reader is None and os.path.exists(GEO_DB):
            import maxminddb

            _geo_reader = maxminddb.open_database(GEO_DB)
    return _geo_reader


def english_name(node):
    if not isinstance(node, dict):
        return ""
    names = node.get("names")
    if isinstance(names, dict):
        return str(names.get("en") or "")[:80]
    return ""


def locate(ip):
    blank = ("", "", "", "")
    if not ip:
        return blank
    try:
        reader = geo_reader()
        if reader is None:
            return blank
        record = reader.get(ip) or {}
        city = english_name(record.get("city"))
        subdivisions = record.get("subdivisions") or []
        region = english_name(subdivisions[0]) if subdivisions else ""
        country = english_name(record.get("country"))
        location = record.get("location") or {}
        latitude = location.get("latitude")
        longitude = location.get("longitude")
        zone = ""
        if latitude is not None and longitude is not None:
            import tzfpy

            zone = tzfpy.get_tz(lng=float(longitude), lat=float(latitude)) or ""
        return (city, region, country, zone[:80])
    except Exception:
        return blank


def clean_path(path):
    if path == "/index.html":
        return "/"
    if len(path) > 1 and path.endswith("/"):
        return path[:-1]
    return path


def page_name(path, section):
    path = clean_path(path or "/")
    section = section or ""
    if section == "top":
        section = ""
    names = {
        ("/", ""): "Home",
        ("/", "story"): "Our story",
        ("/", "wines"): "Wines",
        ("/", "why"): "Why Wine Babe",
        ("/", "gifting"): "Babe Boutique",
        ("/", "club"): "Wine Babe Club",
        ("/", "terms"): "Terms",
        ("/scanner", ""): "Wine Babe Scanner",
    }
    named = names.get((path, section))
    if named:
        return named
    if section:
        return section.replace("-", " ").replace("_", " ").title()
    if path == "/":
        return "Home"
    return path


def record(path, vid, referrer, place, section):
    now = datetime.now(ET)
    vid_hash = hashlib.sha256(vid.encode()).hexdigest()
    ts = int(now.timestamp())
    hour_ago = ts - 3600
    city, region, country, zone = place
    with _db_lock:
        conn = connect()
        try:
            recent = conn.execute(
                "SELECT COUNT(*) FROM views WHERE vid_hash = ? AND ts >= ?",
                (vid_hash, hour_ago),
            ).fetchone()[0]
            if recent >= 60:
                return
            conn.execute(
                """
                INSERT INTO views (
                    ts, day, path, vid_hash, referrer, city, region, country, timezone, section
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    ts,
                    now.date().isoformat(),
                    path,
                    vid_hash,
                    referrer or None,
                    city,
                    region,
                    country,
                    zone,
                    section,
                ),
            )
            conn.commit()
        finally:
            conn.close()


def summary():
    start_today = today()
    windows = {
        "Today": start_today.isoformat(),
        "Last 7 days": (start_today - timedelta(days=6)).isoformat(),
        "Last 14 days": (start_today - timedelta(days=13)).isoformat(),
        "All time": "1970-01-01",
    }
    with _db_lock:
        conn = connect()
        try:
            cards = []
            for label, start in windows.items():
                row = conn.execute(
                    """
                    SELECT COUNT(*), COUNT(DISTINCT vid_hash)
                    FROM views
                    WHERE day >= ? AND COALESCE(section, '') = ''
                    """,
                    (start,),
                ).fetchone()
                cards.append((label, row[0], row[1]))
            days = conn.execute(
                """
                SELECT day, COUNT(*), COUNT(DISTINCT vid_hash)
                FROM views
                WHERE day >= ? AND COALESCE(section, '') = ''
                GROUP BY day
                ORDER BY day DESC
                """,
                (windows["Last 14 days"],),
            ).fetchall()
            pages = conn.execute(
                """
                SELECT path, COALESCE(section, ''), COUNT(*), COUNT(DISTINCT vid_hash)
                FROM views
                WHERE day >= ?
                GROUP BY path, COALESCE(section, '')
                ORDER BY COUNT(*) DESC
                LIMIT 16
                """,
                (windows["Last 14 days"],),
            ).fetchall()
            visits = conn.execute(
                """
                SELECT ts, path, vid_hash, referrer, city, region, country, timezone,
                       COALESCE(section, '')
                FROM views
                ORDER BY ts ASC, id ASC
                """
            ).fetchall()
            places = conn.execute(
                """
                SELECT city, region, country, timezone, COUNT(*), COUNT(DISTINCT vid_hash)
                FROM views
                WHERE day >= ?
                  AND COALESCE(section, '') = ''
                  AND COALESCE(city, '') || COALESCE(region, '') || COALESCE(country, '') != ''
                GROUP BY city, region, country, timezone
                ORDER BY COUNT(*) DESC
                LIMIT 12
                """,
                (windows["Last 14 days"],),
            ).fetchall()
        finally:
            conn.close()
    return cards, days, pages, visits, places


def browser_name(index):
    letters = ""
    number = index
    while True:
        letters = chr(ord("A") + (number % 26)) + letters
        number = number // 26 - 1
        if number < 0:
            break
    return f"Browser {letters}"


def source_label(referrer):
    if not referrer:
        return "Direct"
    host = (urlparse(referrer).hostname or "").lower().removeprefix("www.")
    if not host:
        return "Direct"
    names = {
        "google.com": "Google",
        "bing.com": "Bing",
        "yahoo.com": "Yahoo",
        "duckduckgo.com": "DuckDuckGo",
        "facebook.com": "Facebook",
        "instagram.com": "Instagram",
        "t.co": "X",
        "twitter.com": "X",
        "x.com": "X",
        "tiktok.com": "TikTok",
        "pinterest.com": "Pinterest",
        "linkedin.com": "LinkedIn",
    }
    for domain, name in names.items():
        if host == domain or host.endswith("." + domain):
            return name
    return host


def esc(value):
    return (
        str(value)
        .replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace('"', "&quot;")
    )


def timezone_label(zone):
    if not zone:
        return ""
    nickname = ZONE_NAMES.get(zone)
    if nickname:
        return f"{nickname} · {zone}"
    return zone


def place_label(city, region, country):
    parts = [part for part in (city, region) if part]
    if country and (country != "United States" or not parts):
        parts.append(country)
    return ", ".join(parts)


def group_visits(visits):
    sessions = []
    current = None
    for ts, path, vid_hash, referrer, city, region, country, zone, section in visits:
        if current is None or current["vid"] != vid_hash or ts - current["last"] > SESSION_GAP:
            current = {
                "vid": vid_hash,
                "start": ts,
                "last": ts,
                "referrer": referrer or "",
                "city": city or "",
                "region": region or "",
                "country": country or "",
                "zone": zone or "",
                "pages": [],
            }
            sessions.append(current)
        else:
            current["last"] = ts
            if not current["referrer"] and referrer:
                current["referrer"] = referrer
            if not current["city"] and city:
                current["city"] = city
                current["region"] = region or ""
                current["country"] = country or ""
                current["zone"] = zone or ""
        name = page_name(path, section)
        if not current["pages"] or current["pages"][-1] != name:
            current["pages"].append(name)
    return sessions


def page():
    cards, days, pages, visits, places = summary()
    first_seen = {}
    for row in visits:
        vid_hash = row[2]
        if vid_hash not in first_seen:
            first_seen[vid_hash] = len(first_seen)
    recent = []
    for session in reversed(group_visits(visits)[-40:]):
        moment = datetime.fromtimestamp(session["start"], ET)
        hour = moment.strftime("%I").lstrip("0")
        when = f"{moment.strftime('%a, %b')} {moment.day}, {hour}:{moment.strftime('%M')}{moment.strftime('%p').lower()}"
        recent.append(
            (
                when,
                browser_name(first_seen[session["vid"]]),
                source_label(session["referrer"]),
                " → ".join(session["pages"]),
                place_label(session["city"], session["region"], session["country"]),
                timezone_label(session["zone"]),
            )
        )
    card_html = "".join(
        f"<section><h2>{esc(label)}</h2><p><strong>{views}</strong> page views</p>"
        f"<p><strong>{visitors}</strong> visitors</p></section>"
        for label, views, visitors in cards
    )
    day_rows = "".join(
        f"<tr><td>{esc(day)}</td><td>{views}</td><td>{visitors}</td></tr>"
        for day, views, visitors in days
    ) or "<tr><td colspan='3'>No visits yet.</td></tr>"
    page_rows = "".join(
        f"<tr><td>{esc(page_name(path, section))}</td><td>{views}</td><td>{visitors}</td></tr>"
        for path, section, views, visitors in pages
    ) or "<tr><td colspan='3'>No visits yet.</td></tr>"
    visit_rows = "".join(
        f"<tr><td>{esc(when)}</td><td>{esc(browser)}</td><td>{esc(source)}</td><td class=\"pages\">{esc(opened)}</td>"
        f"<td>{esc(place) or '—'}</td><td>{esc(zone) or '—'}</td></tr>"
        for when, browser, source, opened, place, zone in recent
    ) or "<tr><td colspan='6'>No visits yet.</td></tr>"
    place_rows = "".join(
        f"<tr><td>{esc(place_label(city or '', region or '', country or ''))}</td>"
        f"<td>{esc(timezone_label(zone or '')) or '—'}</td><td>{views}</td><td>{visitors}</td></tr>"
        for city, region, country, zone, views, visitors in places
    ) or "<tr><td colspan='4'>No location yet. This fills in as new visits arrive.</td></tr>"
    return f"""<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex" />
  <title>Wine Babe visitors</title>
  <style>
    body {{ margin: 0; font: 16px/1.45 Georgia, serif; background: #f3ebe3; color: #241c16; }}
    main {{ width: min(72rem, calc(100% - 2rem)); margin: 2rem auto 3rem; }}
    h1 {{ font-weight: 600; font-size: 2rem; margin: 0 0 0.4rem; }}
    .note {{ color: #6d6258; margin: 0 0 1.5rem; }}
    .cards {{ display: grid; grid-template-columns: repeat(auto-fit, minmax(10rem, 1fr)); gap: 0.8rem; }}
    section {{ background: #fffaf6; padding: 0.9rem 1rem; }}
    h2 {{ font-size: 0.95rem; margin: 0 0 0.4rem; }}
    p {{ margin: 0.15rem 0; }}
    .table-wrap {{ overflow-x: auto; }}
    table {{ width: 100%; border-collapse: collapse; background: #fffaf6; margin-top: 0.6rem; }}
    th, td {{ text-align: left; padding: 0.45rem 0.6rem; border-bottom: 1px solid #eadfd4; white-space: nowrap; }}
    td.pages {{ white-space: normal; min-width: 16rem; }}
    h3 {{ margin: 1.6rem 0 0.2rem; }}
  </style>
</head>
<body>
  <main>
    <h1>Wine Babe visitors</h1>
    <p class="note">Times in the first table are Eastern. The counts above are full page loads. Pages opened also includes sections they scrolled to, such as Wines and Babe Boutique. A visit is one run of activity, and a gap of 30 minutes starts another. City, state, and time zone are estimated from the visitor’s internet connection, and older visits do not have one. The same browser keeps the same letter. Direct means they opened the site themselves. IP addresses are not stored. Location data by <a href="https://db-ip.com">DB-IP</a>.</p>
    <div class="cards">{card_html}</div>
    <h3>Last 14 days</h3>
    <table>
      <thead><tr><th>Day</th><th>Page views</th><th>Visitors</th></tr></thead>
      <tbody>{day_rows}</tbody>
    </table>
    <h3>Pages opened, last 14 days</h3>
    <div class="table-wrap">
    <table>
      <thead><tr><th>Page</th><th>Page views</th><th>Visitors</th></tr></thead>
      <tbody>{page_rows}</tbody>
    </table>
    </div>
    <h3>Where they are, last 14 days</h3>
    <div class="table-wrap">
    <table>
      <thead><tr><th>Place</th><th>Time zone</th><th>Page views</th><th>Visitors</th></tr></thead>
      <tbody>{place_rows}</tbody>
    </table>
    </div>
    <h3>Where they came from</h3>
    <div class="table-wrap">
    <table>
      <thead><tr><th>Time</th><th>Browser</th><th>Came from</th><th>Pages opened</th><th>Place</th><th>Time zone</th></tr></thead>
      <tbody>{visit_rows}</tbody>
    </table>
    </div>
  </main>
</body>
</html>
"""


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        return

    def _send(self, status, body=b"", content_type="text/plain; charset=utf-8", extra=None):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Robots-Tag", "noindex")
        if extra:
            for key, value in extra:
                self.send_header(key, value)
        self.end_headers()
        if body:
            self.wfile.write(body)

    def _authorized(self):
        if not STATS_PASSWORD:
            return False
        header = self.headers.get("Authorization", "")
        if not header.startswith("Basic "):
            return False
        try:
            decoded = base64.b64decode(header[6:], validate=True).decode()
        except (ValueError, UnicodeDecodeError):
            return False
        user, sep, password = decoded.partition(":")
        if not sep:
            return False
        return secrets.compare_digest(user, STATS_USER) and secrets.compare_digest(password, STATS_PASSWORD)

    def do_GET(self):
        path = urlparse(self.path).path
        if path != "/stats":
            self._send(404, b"Not found")
            return
        if not self._authorized():
            self._send(401, b"Sign in required", extra=[("WWW-Authenticate", 'Basic realm="Wine Babe visitors"')])
            return
        body = page().encode()
        self._send(200, body, "text/html; charset=utf-8")

    def do_POST(self):
        if urlparse(self.path).path != "/collect":
            self._send(404, b"Not found")
            return
        length = int(self.headers.get("Content-Length", "0") or "0")
        if length <= 0 or length > 2048:
            self._send(204)
            return
        raw = self.rfile.read(length)
        try:
            payload = json.loads(raw)
        except json.JSONDecodeError:
            self._send(204)
            return
        path = payload.get("path")
        vid = payload.get("vid")
        section = payload.get("section") or ""
        if not isinstance(path, str) or not PATH_RE.match(path) or path.startswith("/stats"):
            self._send(204)
            return
        if not isinstance(section, str) or not SECTION_RE.match(section):
            self._send(204)
            return
        if not isinstance(vid, str) or not VID_RE.match(vid):
            self._send(204)
            return
        if section == "top":
            section = ""
        try:
            record(
                clean_path(path),
                vid,
                clean_referrer(payload.get("ref")),
                locate(client_ip(self.headers)),
                section,
            )
        except sqlite3.Error:
            pass
        self._send(204)


def main():
    ThreadingHTTPServer((HOST, PORT), Handler).serve_forever()


if __name__ == "__main__":
    main()
