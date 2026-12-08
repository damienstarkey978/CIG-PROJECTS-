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
ASN_DB = os.environ.get("ASN_DB", "/usr/share/dbip-asn-lite.mmdb")
STATS_USER = os.environ.get("STATS_USER", "winebabe")
STATS_PASSWORD = os.environ.get("STATS_PASSWORD", "")
HOST = "127.0.0.1"
PORT = 8081
TEXT_COLUMNS = ("city", "region", "country", "timezone", "section", "client", "network")
SESSION_GAP = 30 * 60
MAX_SECONDS = 30 * 60

PATH_RE = re.compile(r"^/[A-Za-z0-9/_.-]{0,180}$")
SECTION_RE = re.compile(r"^[A-Za-z0-9_-]{0,40}$")
VID_RE = re.compile(r"^[A-Za-z0-9-]{8,80}$")

_db_lock = threading.Lock()
_geo_lock = threading.Lock()
_geo_reader = None
_asn_reader = None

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
    for name in TEXT_COLUMNS:
        if name not in existing:
            conn.execute(f"ALTER TABLE views ADD COLUMN {name} TEXT")
    if "seconds" not in existing:
        conn.execute("ALTER TABLE views ADD COLUMN seconds INTEGER")
    if "scripted" not in existing:
        conn.execute("ALTER TABLE views ADD COLUMN scripted INTEGER")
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


def open_reader(path, current):
    if current is not None or not os.path.exists(path):
        return current
    with _geo_lock:
        if current is None and os.path.exists(path):
            import maxminddb

            current = maxminddb.open_database(path)
    return current


def geo_reader():
    global _geo_reader
    _geo_reader = open_reader(GEO_DB, _geo_reader)
    return _geo_reader


def asn_reader():
    global _asn_reader
    _asn_reader = open_reader(ASN_DB, _asn_reader)
    return _asn_reader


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


def network_name(ip):
    if not ip:
        return ""
    try:
        reader = asn_reader()
        if reader is None:
            return ""
        record = reader.get(ip) or {}
        org = record.get("autonomous_system_organization") or ""
        return str(org).replace("\n", " ").replace("\r", "")[:80]
    except Exception:
        return ""


def client_label(user_agent):
    text = (user_agent or "").lower()
    if not text:
        return ""
    if "ipad" in text or ("macintosh" in text and "mobile" in text):
        device = "iPad"
    elif "iphone" in text or "ipod" in text:
        device = "iPhone"
    elif "android" in text:
        device = "Android phone" if "mobile" in text else "Android tablet"
    elif "cros" in text:
        device = "Chromebook"
    elif "macintosh" in text or "mac os" in text:
        device = "Mac"
    elif "windows" in text:
        device = "Windows"
    elif "linux" in text:
        device = "Linux"
    else:
        device = "Unknown device"
    if "instagram" in text:
        browser = "Instagram"
    elif "fbav" in text or "fban" in text:
        browser = "Facebook"
    elif "tiktok" in text or "musical_ly" in text:
        browser = "TikTok"
    elif "edg/" in text or "edge/" in text:
        browser = "Edge"
    elif "opr/" in text or "opera" in text:
        browser = "Opera"
    elif "samsungbrowser" in text:
        browser = "Samsung Internet"
    elif "firefox/" in text or "fxios" in text:
        browser = "Firefox"
    elif "crios/" in text or "chrome/" in text:
        browser = "Chrome"
    elif "safari/" in text:
        browser = "Safari"
    else:
        browser = "Unknown browser"
    return f"{device} · {browser}"


def looks_automated(user_agent):
    text = (user_agent or "").lower()
    markers = (
        "headless",
        "phantom",
        "playwright",
        "selenium",
        "puppeteer",
        "wget",
        "curl/",
        "python-requests",
        "go-http-client",
        "bytespider",
        "petalbot",
        "ahrefs",
        "semrush",
        "gptbot",
        "claudebot",
        "amazonbot",
        "applebot",
        "bingbot",
        "googlebot",
        "duckduckbot",
        "yandexbot",
        "baiduspider",
        "facebookexternalhit",
        "spider",
        "crawler",
        "slurp",
    )
    return any(marker in text for marker in markers)


def is_hosting(network):
    text = (network or "").lower()
    if not text or "fiber" in text or "google fi" in text:
        return False
    hints = (
        "amazon",
        "google",
        "microsoft",
        "azure",
        "digitalocean",
        "hetzner",
        "ovh",
        "cloudflare",
        "linode",
        "akamai",
        "leaseweb",
        "m247",
        "datacamp",
        "choopa",
        "vultr",
        "oracle",
        "alibaba",
        "tencent",
        "contabo",
        "scaleway",
        "hostinger",
        "psychz",
        "hivelocity",
        "quadranet",
        "serverius",
        "frantech",
        "buyvm",
        "zenlayer",
        "cdn77",
        "hostwinds",
        "ionos",
        "sharktech",
        "mullvad",
        "nordvpn",
        "expressvpn",
        "proton",
        "surfshark",
        "datapacket",
        "fastly",
        "fly.io",
        "colocrossing",
        "packethub",
    )
    return any(hint in text for hint in hints)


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
        ("/scanner", "click"): "Clicked Wine Babe Scanner",
    }
    named = names.get((path, section))
    if named:
        return named
    if section:
        return section.replace("-", " ").replace("_", " ").title()
    if path == "/":
        return "Home"
    return path


def record(path, vid, referrer, place, section, client, network, scripted):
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
                    ts, day, path, vid_hash, referrer, city, region, country, timezone,
                    section, client, network, scripted
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
                    client,
                    network,
                    1 if scripted else 0,
                ),
            )
            conn.commit()
        finally:
            conn.close()


def dwell(path, vid, section, seconds):
    seconds = max(0, min(int(seconds), MAX_SECONDS))
    if seconds <= 0:
        return
    vid_hash = hashlib.sha256(vid.encode()).hexdigest()
    earliest = int(datetime.now(ET).timestamp()) - SESSION_GAP
    with _db_lock:
        conn = connect()
        try:
            row = conn.execute(
                """
                SELECT id, COALESCE(seconds, 0)
                FROM views
                WHERE vid_hash = ? AND path = ? AND COALESCE(section, '') = ? AND ts >= ?
                ORDER BY ts DESC, id DESC
                LIMIT 1
                """,
                (vid_hash, path, section, earliest),
            ).fetchone()
            if row is None or seconds <= row[1]:
                return
            conn.execute("UPDATE views SET seconds = ? WHERE id = ?", (seconds, row[0]))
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
                SELECT path, COALESCE(section, ''), COUNT(*), COUNT(DISTINCT vid_hash),
                       AVG(CASE WHEN seconds > 0 THEN seconds END)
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
                       COALESCE(section, ''), seconds, COALESCE(client, ''),
                       COALESCE(network, ''), COALESCE(scripted, 0)
                FROM views
                ORDER BY ts ASC, id ASC
                """
            ).fetchall()
            clicks = {}
            for label, start in (("Today", windows["Today"]), ("Last 14 days", windows["Last 14 days"])):
                clicks[label] = conn.execute(
                    """
                    SELECT COUNT(*), COUNT(DISTINCT vid_hash)
                    FROM views
                    WHERE day >= ? AND path = '/scanner' AND COALESCE(section, '') = 'click'
                    """,
                    (start,),
                ).fetchone()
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
    return cards, days, pages, visits, places, clicks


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


def format_duration(seconds):
    seconds = int(seconds or 0)
    if seconds <= 0:
        return ""
    if seconds < 60:
        return f"{seconds}s"
    minutes, remainder = divmod(seconds, 60)
    if minutes < 60:
        return f"{minutes}m {remainder}s" if remainder else f"{minutes}m"
    hours, minutes = divmod(minutes, 60)
    return f"{hours}h {minutes}m" if minutes else f"{hours}h"


def ordinal(number):
    if 10 <= number % 100 <= 20:
        suffix = "th"
    else:
        suffix = {1: "st", 2: "nd", 3: "rd"}.get(number % 10, "th")
    return f"{number}{suffix}"


def group_visits(visits):
    sessions = []
    current = None
    seen = {}
    for ts, path, vid_hash, referrer, city, region, country, zone, section, seconds, client, network, scripted in visits:
        if current is None or current["vid"] != vid_hash or ts - current["last"] > SESSION_GAP:
            seen[vid_hash] = seen.get(vid_hash, 0) + 1
            current = {
                "vid": vid_hash,
                "start": ts,
                "last": ts,
                "last_seconds": int(seconds or 0),
                "referrer": referrer or "",
                "city": city or "",
                "region": region or "",
                "country": country or "",
                "zone": zone or "",
                "client": client or "",
                "network": network or "",
                "scripted": bool(scripted),
                "visit_number": seen[vid_hash],
                "events": [],
            }
            sessions.append(current)
        else:
            current["last"] = ts
            current["last_seconds"] = int(seconds or 0)
            if not current["referrer"] and referrer:
                current["referrer"] = referrer
            if not current["city"] and city:
                current["city"] = city
                current["region"] = region or ""
                current["country"] = country or ""
                current["zone"] = zone or ""
            if not current["client"] and client:
                current["client"] = client
            if not current["network"] and network:
                current["network"] = network
            current["scripted"] = current["scripted"] or bool(scripted)
        current["events"].append((ts, page_name(path, section), int(seconds or 0)))
    for session in sessions:
        pages = []
        events = session["events"]
        for index, (ts, name, seconds) in enumerate(events):
            shown = seconds
            if shown <= 0 and index + 1 < len(events):
                shown = min(MAX_SECONDS, max(0, events[index + 1][0] - ts))
            if pages and pages[-1][0] == name:
                pages[-1] = (name, pages[-1][1] + shown)
            else:
                pages.append([name, shown])
        session["pages"] = [(name, amount) for name, amount in pages]
        session["duration"] = max(0, session["last"] + session["last_seconds"] - session["start"])
        session["traffic"] = traffic_label(session)
    return sessions


def traffic_label(session):
    recorded = session["client"] or session["network"] or session["scripted"]
    if not recorded:
        return ""
    if session["scripted"]:
        return "Likely automated"
    if len(session["pages"]) >= 5 and session["duration"] <= 12:
        return "Likely automated"
    if is_hosting(session["network"]):
        return "Hosting or VPN"
    return "Likely a person"


def traffic_class(label):
    if label == "Likely automated":
        return "auto"
    if label == "Hosting or VPN":
        return "host"
    return ""


def page_trail(pages):
    parts = []
    for name, seconds in pages:
        label = format_duration(seconds)
        parts.append(f"{name} {label}".strip())
    return " → ".join(parts)


def page():
    cards, days, pages, visits, places, clicks = summary()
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
        number = session["visit_number"]
        if number <= 1:
            visitor = f"{browser_name(first_seen[session['vid']])} · New"
        else:
            visitor = f"{browser_name(first_seen[session['vid']])} · Returning, {ordinal(number)} visit"
        recent.append(
            (
                when,
                visitor,
                session["client"],
                session["network"],
                source_label(session["referrer"]),
                format_duration(session["duration"]),
                page_trail(session["pages"]),
                place_label(session["city"], session["region"], session["country"]),
                timezone_label(session["zone"]),
                session["traffic"],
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
        f"<tr><td>{esc(page_name(path, section))}</td><td>{views}</td><td>{visitors}</td>"
        f"<td>{esc(format_duration(average)) or '—'}</td></tr>"
        for path, section, views, visitors, average in pages
    ) or "<tr><td colspan='4'>No visits yet.</td></tr>"
    visit_rows = "".join(
        f"<tr><td>{esc(when)}</td><td>{esc(visitor)}</td><td>{esc(client) or '—'}</td>"
        f"<td>{esc(network) or '—'}</td><td>{esc(source)}</td><td>{esc(duration) or '—'}</td>"
        f"<td class=\"pages\">{esc(opened)}</td><td>{esc(place) or '—'}</td><td>{esc(zone) or '—'}</td>"
        f"<td class=\"{traffic_class(traffic)}\">{esc(traffic) or '—'}</td></tr>"
        for when, visitor, client, network, source, duration, opened, place, zone, traffic in recent
    ) or "<tr><td colspan='10'>No visits yet.</td></tr>"
    place_rows = "".join(
        f"<tr><td>{esc(place_label(city or '', region or '', country or ''))}</td>"
        f"<td>{esc(timezone_label(zone or '')) or '—'}</td><td>{views}</td><td>{visitors}</td></tr>"
        for city, region, country, zone, views, visitors in places
    ) or "<tr><td colspan='4'>No location yet. This fills in as new visits arrive.</td></tr>"
    today_clicks, today_clickers = clicks["Today"]
    recent_clicks, recent_clickers = clicks["Last 14 days"]
    return f"""<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex" />
  <title>Wine Babe visitors</title>
  <style>
    body {{ margin: 0; font: 16px/1.45 Georgia, serif; background: #f3ebe3; color: #241c16; }}
    main {{ width: min(96rem, calc(100% - 2rem)); margin: 2rem auto 3rem; }}
    h1 {{ font-weight: 600; font-size: 2rem; margin: 0 0 0.4rem; }}
    .note {{ color: #6d6258; margin: 0 0 1.5rem; }}
    .cards {{ display: grid; grid-template-columns: repeat(auto-fit, minmax(10rem, 1fr)); gap: 0.8rem; }}
    section {{ background: #fffaf6; padding: 0.9rem 1rem; }}
    h2 {{ font-size: 0.95rem; margin: 0 0 0.4rem; }}
    p {{ margin: 0.15rem 0; }}
    .table-wrap {{ overflow-x: auto; }}
    table {{ width: 100%; border-collapse: collapse; background: #fffaf6; margin-top: 0.6rem; }}
    th, td {{ text-align: left; padding: 0.45rem 0.6rem; border-bottom: 1px solid #eadfd4; white-space: nowrap; }}
    td.pages {{ white-space: normal; min-width: 18rem; }}
    td.auto {{ color: #8a3b2b; }}
    td.host {{ color: #6d5a2e; }}
    h3 {{ margin: 1.6rem 0 0.2rem; }}
  </style>
</head>
<body>
  <main>
    <h1>Wine Babe visitors</h1>
    <p class="note">Times in the first table are Eastern. The counts above are full page loads. Time on a page is how long it stayed on screen, up to 30 minutes, and it pauses while the tab is hidden. Session is the total time from arrival through the last page. A gap of 30 minutes starts another visit. The same browser keeps the same letter. New means that browser has not been here before, and Returning means it has. Device and browser come from the browser itself. Network is the internet provider or hosting company. Likely automated means a known crawler, an automated browser, or a visit that opened many pages too fast to read. Hosting or VPN means the network belongs to a data center, which can be a scanner or someone on a VPN. City and state are estimated from the connection. IP addresses are not stored. Older visits do not have these details. Location and network data by <a href="https://db-ip.com">DB-IP</a>.</p>
    <div class="cards">{card_html}</div>
    <h3>Last 14 days</h3>
    <table>
      <thead><tr><th>Day</th><th>Page views</th><th>Visitors</th></tr></thead>
      <tbody>{day_rows}</tbody>
    </table>
    <h3>Pages opened, last 14 days</h3>
    <div class="table-wrap">
    <table>
      <thead><tr><th>Page</th><th>Page views</th><th>Visitors</th><th>Typical time</th></tr></thead>
      <tbody>{page_rows}</tbody>
    </table>
    </div>
    <h3>Wine Babe Scanner link</h3>
    <p><strong>{today_clicks}</strong> clicks today by <strong>{today_clickers}</strong> visitors. <strong>{recent_clicks}</strong> clicks in the last 14 days by <strong>{recent_clickers}</strong> visitors. A click on the Wine Babe Scanner link is counted here. Opening the scanner page from a bookmark or a search result is listed as Wine Babe Scanner instead.</p>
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
      <thead><tr><th>Time</th><th>Visitor</th><th>Device</th><th>Network</th><th>Came from</th><th>Session</th><th>Pages opened</th><th>Place</th><th>Time zone</th><th>Traffic</th></tr></thead>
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
        path = clean_path(path)
        try:
            if payload.get("type") == "dwell":
                seconds = payload.get("seconds")
                if isinstance(seconds, bool) or not isinstance(seconds, (int, float)):
                    self._send(204)
                    return
                dwell(path, vid, section, seconds)
            else:
                user_agent = self.headers.get("User-Agent", "")[:300]
                ip = client_ip(self.headers)
                record(
                    path,
                    vid,
                    clean_referrer(payload.get("ref")),
                    locate(ip),
                    section,
                    client_label(user_agent),
                    network_name(ip),
                    payload.get("auto") is True or looks_automated(user_agent),
                )
        except sqlite3.Error:
            pass
        self._send(204)


def main():
    ThreadingHTTPServer((HOST, PORT), Handler).serve_forever()


if __name__ == "__main__":
    main()
