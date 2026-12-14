"""
Cubicle Hotel - workspace reservation service.

Zero external dependencies: Python standard library HTTP server + SQLite.
Serves the single-page UI from ./static and a JSON API under /api.
Admin endpoints live under /api/admin and require a signed-in user account
with the administrator role. The first admin is created in the browser on first start
(/api/setup), which only works while no administrator exists.
"""
import csv
import hashlib
import hmac
import io
import json
import os
import re
import secrets
import sqlite3
import threading
import time
import uuid
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import of108
from urllib.parse import parse_qs, urlparse

HERE = os.path.dirname(os.path.abspath(__file__))
STATIC_DIR = os.path.join(HERE, "static")
DB_PATH = os.environ.get("DB_PATH", os.path.join(HERE, "data", "reservations.db"))
def _read_version():
    try:
        with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "VERSION")) as fh:
            return fh.read().strip()[:60]
    except OSError:
        return "dev"


APP_VERSION = _read_version()   # "<commit> <build time>", written by the GitHub build
PLANS_DIR = os.path.join(os.path.dirname(DB_PATH), "plans")   # uploaded floor plan images
IMAGE_TYPES = {"image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif"}
PORT = int(os.environ.get("PORT", "8080"))
USER_SESSION_DAYS = 30
PBKDF2_ITERS = 200_000
# Username format: first name capitalised + last initial, e.g. MarvinW (optional digits for duplicates: MarvinW2)
USERNAME_RE = re.compile(r"^[A-Z][a-z]+[A-Z][0-9]{0,2}$")
MIN_PASSWORD = 8
_login_fails = {}  # username.lower() -> [count, locked_until]

# ---------------------------------------------------------------------------
# Space inventory: every labelled space drawn on the floor plan.
# status: shared (bookable) | assigned (dedicated to a person) | out_of_service
# ---------------------------------------------------------------------------
INITIAL_SHARED = {f"T0{n}" for n in range(27, 37)} | {"T049", "T050"}
ALL_SPACES = [f"T0{n}" for n in range(25, 37)] + ["T049", "T050"]  # T025/T026 shown as assigned context
OFFICES = set()  # T049/T050 are treated as workstations like the rest

# Default settings (env vars seed them on first start; afterwards edit in Admin)
# ----- time zone -----
# Containers often start without a time zone (ZimaOS can leave TZ empty), which makes the
# clock read as UTC. The admin-chosen zone in Booking rules is used for every date/time.
def _valid_tz(name):
    try:
        return bool(name) and ZoneInfo(name) is not None
    except (ZoneInfoNotFoundError, ValueError):
        return False


DEFAULT_TZ = os.environ.get("TZ", "").strip()
if not _valid_tz(DEFAULT_TZ):
    DEFAULT_TZ = "America/New_York"
_tz = ZoneInfo(DEFAULT_TZ)


def set_tz(name):
    global _tz
    if _valid_tz(name):
        _tz = ZoneInfo(name)


def now_local(tz=None):
    """Current wall-clock time in the configured zone, or a building's zone (naive, like the rest of the app)."""
    try:
        zone = ZoneInfo(tz) if tz else _tz
    except (ZoneInfoNotFoundError, ValueError):
        zone = _tz
    return datetime.now(zone).replace(tzinfo=None)


def today_local(tz=None):
    return now_local(tz).date()


DEFAULT_SETTINGS = {
    "open_hour": int(os.environ.get("OPEN_HOUR", "7")),
    "close_hour": int(os.environ.get("CLOSE_HOUR", "19")),
    "slot_minutes": 30,
    "max_days_ahead": int(os.environ.get("MAX_DAYS_AHEAD", "60")),
    "max_hours_per_booking": 0,       # 0 = no limit
    "max_upcoming_per_person": 0,     # 0 = no limit
    "weekends_open": 0,
    "allow_multiple_per_person": 0,   # 1 = a person may hold several spaces at once
    "restrict_org_spaces": 1,         # 1 = org cubes bookable only by that org
    "allow_self_registration": 1,     # 1 = anyone can create an account
    "outsider_days_ahead": 1,         # non-members may book an organization's space this many days ahead
    "roster_days": 5,                 # default range shown in the roster
    "shifts": [                       # quick-pick buttons on the booking form (end before start = overnight)
        {"name": "Days", "start": "07:00", "end": "15:00"},
        {"name": "Swings", "start": "15:00", "end": "23:00"},
        {"name": "Mids", "start": "23:00", "end": "07:00"},
    ],
    "week_start": 1,                  # roster weeks begin on: 0=Sun..6=Sat, -1 = the selected date
    "allow_past_times": 1,
    "own_org_first": 1,               # primary-organization cubes first: 0 off, 1 suggest, 2 require            # 1 = times earlier today can still be booked (e.g. someone forgot)
    "site_name": "West Wing",
    "timezone": DEFAULT_TZ,           # all dates and times (booking hours, "today") use this zone
}
# rules that can be set per building (overrides on top of the all-buildings defaults)
PER_BUILDING = ["timezone", "open_hour", "close_hour", "slot_minutes", "weekends_open", "allow_past_times", "shifts",
                "max_days_ahead", "max_hours_per_booking", "max_upcoming_per_person", "allow_multiple_per_person",
                "restrict_org_spaces", "outsider_days_ahead", "own_org_first"]
SETTING_RULES = {
    "open_hour": (int, 0, 23), "close_hour": (int, 1, 24),
    "slot_minutes": (int, 15, 60), "max_days_ahead": (int, 1, 365),
    "max_hours_per_booking": (int, 0, 24), "max_upcoming_per_person": (int, 0, 100),
    "weekends_open": (int, 0, 1), "allow_multiple_per_person": (int, 0, 1), "restrict_org_spaces": (int, 0, 1), "allow_self_registration": (int, 0, 1), "outsider_days_ahead": (int, 0, 365), "roster_days": (int, 1, 31), "week_start": (int, -1, 6), "allow_past_times": (int, 0, 1), "own_org_first": (int, 0, 2), "site_name": (str, 1, 60), "timezone": (str, 1, 64),
}

EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
TIME_RE = re.compile(r"^([01]\d|2[0-3]):([0-5]\d)$|^24:00$")
_db_lock = threading.Lock()


# ---------------------------------------------------------------------------
# Database
# ---------------------------------------------------------------------------
def db():
    conn = sqlite3.connect(DB_PATH, timeout=10)
    conn.row_factory = sqlite3.Row
    return conn


def init_db():
    os.makedirs(os.path.dirname(DB_PATH), exist_ok=True)
    with db() as conn:
        conn.execute("PRAGMA journal_mode=WAL")
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS reservations (
                id TEXT PRIMARY KEY, seat_id TEXT NOT NULL, name TEXT NOT NULL,
                email TEXT NOT NULL, department TEXT, day TEXT NOT NULL,
                start_min INTEGER NOT NULL, end_min INTEGER NOT NULL,
                notes TEXT, created_at TEXT NOT NULL);
            CREATE INDEX IF NOT EXISTS ix_res_day ON reservations(day);
            CREATE TABLE IF NOT EXISTS locations (
                id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, sort INTEGER NOT NULL DEFAULT 0);
            CREATE TABLE IF NOT EXISTS floors (
                id TEXT PRIMARY KEY, location_id TEXT NOT NULL, name TEXT NOT NULL,
                sort INTEGER NOT NULL DEFAULT 0, plan TEXT);
            CREATE INDEX IF NOT EXISTS ix_res_email ON reservations(email);
            CREATE TABLE IF NOT EXISTS seats (
                id TEXT PRIMARY KEY, type TEXT NOT NULL, status TEXT NOT NULL,
                assigned_to TEXT, note TEXT, sort INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS closures (day TEXT PRIMARY KEY, reason TEXT);
            CREATE TABLE IF NOT EXISTS organizations (
                id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE,
                color TEXT NOT NULL, sort INTEGER NOT NULL DEFAULT 0);
            """
        )
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS users (
                id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE,
                first_name TEXT NOT NULL, last_name TEXT NOT NULL, org TEXT,
                pw_hash TEXT NOT NULL, must_change INTEGER NOT NULL DEFAULT 0,
                disabled INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, last_login TEXT);
            CREATE TABLE IF NOT EXISTS user_sessions (
                token TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires REAL NOT NULL);
            """
        )
        cols = {r["name"] for r in conn.execute("PRAGMA table_info(seats)")}
        if "org_id" not in cols:
            conn.execute("ALTER TABLE seats ADD COLUMN org_id TEXT")
        if "assigned_user_id" not in cols:
            conn.execute("ALTER TABLE seats ADD COLUMN assigned_user_id TEXT")
        if "grp" not in {r["name"] for r in conn.execute("PRAGMA table_info(organizations)")}:
            # top level an organization belongs to (NO, NT…); optional. Filled in from names like "NO-DDI".
            conn.execute("ALTER TABLE organizations ADD COLUMN grp TEXT NOT NULL DEFAULT ''")
            for o in conn.execute("SELECT id, name FROM organizations").fetchall():
                m = re.match(r"^([A-Za-z]{2,5})[-–](.+)$", o["name"])
                if m:
                    conn.execute("UPDATE organizations SET grp=? WHERE id=?", (m.group(1).upper(), o["id"]))
        # organizations that may also book a space, besides the one it belongs to (a fallback for when theirs are full)
        conn.execute("CREATE TABLE IF NOT EXISTS seat_orgs (seat_id TEXT NOT NULL, org_id TEXT NOT NULL, PRIMARY KEY (seat_id, org_id))")
        if "unit" not in {r["name"] for r in conn.execute("PRAGMA table_info(seats)")}:
            # the bureau / directorate / office a space is handed to on Admin › Spaces (DT, DT/EI or DT/EI/NT)
            conn.execute("ALTER TABLE seats ADD COLUMN unit TEXT NOT NULL DEFAULT ''")
        ocols = {r["name"] for r in conn.execute("PRAGMA table_info(organizations)")}
        for col in ("office", "org", "tag"):   # directorate (DT/EI/NT) › organization (NO) › tag (Tools)
            if col not in ocols:
                conn.execute(f"ALTER TABLE organizations ADD COLUMN {col} TEXT NOT NULL DEFAULT ''")
        split_organizations(conn)
        seed_offices(conn)
        ocols = {r["name"] for r in conn.execute("PRAGMA table_info(organizations)")}
        if "bureau" not in ocols:   # DT (bureau) / EI (directorate) / NT (office), split out of the path
            for col in ("bureau", "dir", "ofc"):
                conn.execute(f"ALTER TABLE organizations ADD COLUMN {col} TEXT NOT NULL DEFAULT ''")
            for r in conn.execute("SELECT id, office FROM organizations").fetchall():
                parts = [x.strip() for x in (r["office"] or "").split("/") if x.strip()] + ["", "", ""]
                conn.execute("UPDATE organizations SET bureau=?, dir=?, ofc=? WHERE id=?", (parts[0], parts[1], "/".join(p for p in parts[2:] if p), r["id"]))
        rcols = {r["name"] for r in conn.execute("PRAGMA table_info(reservations)")}
        if "link_id" not in rcols:   # the two halves of an overnight booking share a link_id
            conn.execute("ALTER TABLE reservations ADD COLUMN link_id TEXT")
        if "booked_by_id" not in rcols:   # set when someone books on another person's behalf
            conn.execute("ALTER TABLE reservations ADD COLUMN booked_by_id TEXT")
            conn.execute("ALTER TABLE reservations ADD COLUMN booked_by TEXT")
        if "user_id" not in rcols:
            conn.execute("ALTER TABLE reservations ADD COLUMN user_id TEXT")
            conn.execute("ALTER TABLE reservations ADD COLUMN username TEXT")
        conn.execute("CREATE INDEX IF NOT EXISTS ix_res_user ON reservations(user_id)")
        ucols = {r["name"] for r in conn.execute("PRAGMA table_info(users)")}
        if "is_admin" not in ucols:
            conn.execute("ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0")
        if "can_book_any" not in ucols:
            conn.execute("ALTER TABLE users ADD COLUMN can_book_any INTEGER NOT NULL DEFAULT 0")
        if "books_for_all" not in ucols:   # "Booking agent" role: books for anyone, no Admin area
            conn.execute("ALTER TABLE users ADD COLUMN books_for_all INTEGER NOT NULL DEFAULT 0")
        if "manages_orgs" not in ucols:
            # JSON list of organization ids this person is a group admin for (can book on members' behalf)
            conn.execute("ALTER TABLE users ADD COLUMN manages_orgs TEXT NOT NULL DEFAULT '[]'")
        if "extra_orgs" not in ucols:
            # JSON list of organization ids this person may also book as a member
            conn.execute("ALTER TABLE users ADD COLUMN extra_orgs TEXT NOT NULL DEFAULT '[]'")
        conn.execute("DELETE FROM user_sessions WHERE expires < ?", (time.time(),))
        fcols = {r["name"] for r in conn.execute("PRAGMA table_info(floors)")}
        if "image" not in fcols:    # uploaded tracing image (file name in PLANS_DIR)
            conn.execute("ALTER TABLE floors ADD COLUMN image TEXT")
        if "layout" not in fcols:   # editor layout: size, cubes, rooms, corridors (JSON)
            conn.execute("ALTER TABLE floors ADD COLUMN layout TEXT")
        lcols = {r["name"] for r in conn.execute("PRAGMA table_info(locations)")}
        if "settings" not in lcols:   # this building's rule overrides (JSON)
            conn.execute("ALTER TABLE locations ADD COLUMN settings TEXT NOT NULL DEFAULT '{}'")
        # closures per building ('' = all buildings)
        conn.execute("CREATE TABLE IF NOT EXISTS closures2 (day TEXT NOT NULL, location_id TEXT NOT NULL DEFAULT '', "
                     "reason TEXT, PRIMARY KEY (day, location_id))")
        if not conn.execute("SELECT 1 FROM closures2").fetchone():
            conn.execute("INSERT OR IGNORE INTO closures2 (day, location_id, reason) SELECT day, '', reason FROM closures")
        # ----- locations & floors: the original drawing is the "builtin" plan of one floor -----
        scols = {r["name"] for r in conn.execute("PRAGMA table_info(seats)")}
        if "floor_id" not in scols:
            conn.execute("ALTER TABLE seats ADD COLUMN floor_id TEXT")
        if "number" not in scols:   # the cube number people see; unique per floor, may repeat elsewhere
            conn.execute("ALTER TABLE seats ADD COLUMN number TEXT")
        if not conn.execute("SELECT 1 FROM locations").fetchone():
            row = conn.execute("SELECT value FROM settings WHERE key='site_name'").fetchone()
            name = (json.loads(row["value"]) if row else "") or "Casa Mordor"
            lid = secrets.token_hex(6)
            conn.execute("INSERT INTO locations (id, name, sort) VALUES (?,?,0)", (lid, name))
            conn.execute("INSERT INTO floors (id, location_id, name, sort, plan) VALUES (?,?,?,?,?)", (secrets.token_hex(6), lid, "Floor 1", 1, None))
            conn.execute("INSERT INTO floors (id, location_id, name, sort, plan) VALUES (?,?,?,?,?)", (secrets.token_hex(6), lid, "Floor 2", 2, "builtin"))
        builtin = conn.execute("SELECT id FROM floors WHERE plan='builtin' ORDER BY sort LIMIT 1").fetchone()
        bf = builtin["id"] if builtin else None
        for i, sid in enumerate(ALL_SPACES if bf else []):
            conn.execute(
                "INSERT OR IGNORE INTO seats(id,type,status,assigned_to,note,sort,floor_id,number) VALUES (?,?,?,?,?,?,?,?)",
                (sid, "office" if sid in OFFICES else "workstation",
                 "shared" if sid in INITIAL_SHARED else "assigned", "", "", i, bf, sid[1:]),
            )
        conn.execute("UPDATE seats SET type='workstation' WHERE type='office'")
        if bf:
            conn.execute("UPDATE seats SET floor_id=? WHERE floor_id IS NULL", (bf,))
        conn.execute("UPDATE seats SET number=substr(id, 2) WHERE number IS NULL OR number=''")
        # drop spaces no longer on the original drawing (and their bookings); other floors are untouched
        if bf:
            marks = ",".join("?" * len(ALL_SPACES))
            gone = [r["id"] for r in conn.execute(
                f"SELECT id FROM seats WHERE floor_id=? AND id NOT IN ({marks})", (bf, *ALL_SPACES))]
            for sid in gone:
                conn.execute("DELETE FROM reservations WHERE seat_id=?", (sid,))
                conn.execute("DELETE FROM seats WHERE id=?", (sid,))
        for k, v in DEFAULT_SETTINGS.items():
            conn.execute("INSERT OR IGNORE INTO settings VALUES (?,?)", (k, json.dumps(v)))
        seed_first_floor(conn)
        fix_first_floor_desks(conn)
        upgrade_second_floor(conn)
        # spaces already given to a division sit in that division's office
        conn.execute("UPDATE seats SET unit=(SELECT office FROM organizations o WHERE o.id=seats.org_id) "
                     "WHERE unit='' AND org_id IS NOT NULL AND EXISTS (SELECT 1 FROM organizations o WHERE o.id=seats.org_id AND o.office<>'')")
        bookable_conference_rooms(conn)
        fix_second_floor_t217(conn)
        fix_second_floor_t219(conn)
        fix_second_floor_t219_corner(conn)
        rooms_open_to_everyone(conn)
        vehicle_tables(conn)


def vehicle_tables(conn):
    """Vehicle reservations: a fleet and its trips, kept apart from desks and rooms."""
    conn.execute("CREATE TABLE IF NOT EXISTS vehicles (id TEXT PRIMARY KEY, name TEXT NOT NULL, plate TEXT NOT NULL DEFAULT '', "
                 "kind TEXT NOT NULL DEFAULT '', seats INTEGER NOT NULL DEFAULT 0, odometer INTEGER NOT NULL DEFAULT 0, "
                 "status TEXT NOT NULL DEFAULT 'active', note TEXT NOT NULL DEFAULT '', sort INTEGER NOT NULL DEFAULT 0)")
    conn.execute("CREATE TABLE IF NOT EXISTS vtrips (id TEXT PRIMARY KEY, vehicle_id TEXT NOT NULL, user_id TEXT NOT NULL, "
                 "name TEXT NOT NULL, booked_by TEXT NOT NULL DEFAULT '', day TEXT NOT NULL, start_min INTEGER NOT NULL, "
                 "end_min INTEGER NOT NULL, destination TEXT NOT NULL DEFAULT '', purpose TEXT NOT NULL DEFAULT '', "
                 "miles_out INTEGER, miles_in INTEGER, fuel TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '', "
                 "attention INTEGER NOT NULL DEFAULT 0, picked_up TEXT NOT NULL DEFAULT '', returned TEXT NOT NULL DEFAULT '', "
                 "created TEXT NOT NULL)")
    conn.execute("CREATE INDEX IF NOT EXISTS vtrips_day ON vtrips(day, vehicle_id)")
    # details the other vehicle forms ask for (DS-1892, the monthly fuel and mileage report)
    have = {r[1] for r in conn.execute("PRAGMA table_info(vehicles)")}
    for col in ("unit_no", "state", "state_plate", "year", "make", "model", "office", "fuel_type", "custodian", "custodian_phone"):
        if col not in have:
            conn.execute(f"ALTER TABLE vehicles ADD COLUMN {col} TEXT NOT NULL DEFAULT ''")
    have = {r[1] for r in conn.execute("PRAGMA table_info(vtrips)")}
    for col, decl in (("driver_title", "TEXT NOT NULL DEFAULT ''"), ("home_to_work", "INTEGER NOT NULL DEFAULT 0"),
                      ("h2w_official", "TEXT NOT NULL DEFAULT ''"), ("h2w_title", "TEXT NOT NULL DEFAULT ''")):
        if col not in have:
            conn.execute(f"ALTER TABLE vtrips ADD COLUMN {col} {decl}")
    # fuel and other purchases (the monthly fuel and mileage report), from End trip or logged by an admin
    conn.execute("CREATE TABLE IF NOT EXISTS vexpenses (id TEXT PRIMARY KEY, vehicle_id TEXT NOT NULL, day TEXT NOT NULL, "
                 "kind TEXT NOT NULL, quantity REAL, unit TEXT NOT NULL DEFAULT '', price REAL, cost REAL, "
                 "fuel_type TEXT NOT NULL DEFAULT '', odometer INTEGER, location TEXT NOT NULL DEFAULT '', "
                 "note TEXT NOT NULL DEFAULT '', trip_id TEXT NOT NULL DEFAULT '', recorded_by TEXT NOT NULL DEFAULT '', created TEXT NOT NULL)")
    conn.execute("CREATE INDEX IF NOT EXISTS vexpenses_day ON vexpenses(day, vehicle_id)")
    if "title" not in {r[1] for r in conn.execute("PRAGMA table_info(users)")}:   # job title, for "Operator/Title"
        conn.execute("ALTER TABLE users ADD COLUMN title TEXT NOT NULL DEFAULT ''")
    # saved Daily Vehicle Use Records (OF 108): one per driver, vehicle and day (a second part past 16 trips)
    conn.execute("CREATE TABLE IF NOT EXISTS vrecords (vehicle_id TEXT NOT NULL, day TEXT NOT NULL, user_id TEXT NOT NULL, "
                 "part INTEGER NOT NULL DEFAULT 1, driver TEXT NOT NULL, vehicle TEXT NOT NULL, trips INTEGER NOT NULL, "
                 "updated TEXT NOT NULL, PRIMARY KEY (vehicle_id, day, user_id, part))")
    # Form 108 (Daily Vehicle Use Record) fields
    have = {r[1] for r in conn.execute("PRAGMA table_info(vehicles)")}
    for col, decl in (("vin", "TEXT NOT NULL DEFAULT ''"), ("inventory", "TEXT NOT NULL DEFAULT ''"), ("units", "TEXT NOT NULL DEFAULT 'mi'")):
        if col not in have:
            conn.execute(f"ALTER TABLE vehicles ADD COLUMN {col} {decl}")
    have = {r[1] for r in conn.execute("PRAGMA table_info(vtrips)")}
    for col, decl in (("departure", "TEXT NOT NULL DEFAULT ''"), ("use_type", "TEXT NOT NULL DEFAULT 'official'"),
                      ("authorized_by", "TEXT NOT NULL DEFAULT ''"), ("passengers", "TEXT NOT NULL DEFAULT ''"),
                      # back of Form 108: checklist (Part II), condition, comments (19), defects (21), service (Part IV)
                      ("checklist", "TEXT NOT NULL DEFAULT ''"), ("condition", "TEXT NOT NULL DEFAULT ''"),
                      ("comments", "TEXT NOT NULL DEFAULT ''"), ("defects", "TEXT NOT NULL DEFAULT ''"),
                      ("fuel_added", "REAL"), ("fuel_unit", "TEXT NOT NULL DEFAULT 'gal'"), ("fuel_cost", "REAL"),
                      ("oil_added", "REAL"), ("oil_unit", "TEXT NOT NULL DEFAULT 'qt'"), ("oil_cost", "REAL"),
                      ("codrivers", "TEXT NOT NULL DEFAULT ''")):   # drivers 2 and 3 on the record (box 2)
        if col not in have:
            conn.execute(f"ALTER TABLE vtrips ADD COLUMN {col} {decl}")


FUEL_LEVELS = ("Empty", "1/4", "1/2", "3/4", "Full")
# Form 108 Part II. The third value: can "mechanic required" be marked (the shaded boxes on the form can't)?
CHECK_DAILY = [("plates", "License plates, forms (including accident report)", False), ("lights", "Lights, signals, windshield wipers, horn", True),
               ("tools", "Tools and safety equipment", False), ("clean", "Clean vehicle", False), ("oil", "Engine oil level", True),
               ("coolant", "Radiator coolant level and hoses", True), ("tires", "Tire condition, pressure and tread wear", True),
               ("battery", "Battery fluid level", True), ("steering", "Power steering fluid level, hoses, and lines", True),
               ("trans", "Automatic transmission fluid level", True), ("gauges", "Gauges and indicator lights", True), ("fuel", "Fuel level", False)]
CHECK_WEEKLY = [("belts", "Tension and condition of drive belts", True), ("brake", "Brake master cylinder fluid level", True),
                ("battclean", "Tighten battery brackets and cables; clean and grease corroded terminals", True),
                ("leaks", "Engine compartment and surface under vehicle for leaks", True)]
CHECK_MARKS = ("checked", "action", "mechanic")


def vehicle_checks(conn, vid, day):
    """Who did today's daily check on a vehicle, and whether its weekly check is due (none in the last 7 days)."""
    daily = weekly = None
    for r in conn.execute("SELECT name, picked_up, checklist, day FROM vtrips WHERE vehicle_id=? AND checklist<>'' AND day<=? "
                          "ORDER BY day DESC, picked_up DESC", (vid, day)):
        c = json.loads(r["checklist"] or "{}")
        if daily is None and r["day"] == day and any(k in c for k, *_ in CHECK_DAILY):
            daily = {"by": r["name"], "at": r["picked_up"][11:16]}
        if weekly is None and any(k in c for k, *_ in CHECK_WEEKLY):
            weekly = r["day"]
        if (daily or r["day"] != day) and weekly:
            break
    due = weekly is None or (date.fromisoformat(day) - date.fromisoformat(weekly)).days >= 7
    return {"daily_done": daily, "weekly_last": weekly, "weekly_due": due}


def vehicle_public(r):
    return {"id": r["id"], "name": r["name"], "plate": r["plate"], "kind": r["kind"], "seats": r["seats"],
            "odometer": r["odometer"], "status": r["status"], "note": r["note"], "sort": r["sort"],
            "vin": r["vin"], "inventory": r["inventory"], "units": r["units"],
            **{k: r[k] for k in ("unit_no", "state", "state_plate", "year", "make", "model", "office", "fuel_type", "custodian", "custodian_phone") if k in r.keys()}}


def trip_public(r, viewer, vehicle_name=""):
    """Everyone sees who has a vehicle when and where it's going; the purpose, mileage and notes are for
    the driver, whoever booked it, and administrators."""
    mine = r["user_id"] == viewer["id"] or r["booked_by"] == viewer["username"]
    full = mine or bool(viewer["is_admin"]) or books_for_all(viewer)
    out = {"id": r["id"], "vehicle_id": r["vehicle_id"], "vehicle": vehicle_name, "name": r["name"], "date": r["day"],
           "start": to_hhmm(r["start_min"]), "end": to_hhmm(r["end_min"]), "destination": r["destination"],
           "mine": r["user_id"] == viewer["id"], "can_manage": full,
           "picked_up": bool(r["picked_up"]), "returned": bool(r["returned"])}
    if full:
        out.update(user_id=r["user_id"], codrivers=[x for x in r["codrivers"].split("\n") if x], purpose=r["purpose"], booked_by=r["booked_by"], miles_out=r["miles_out"], miles_in=r["miles_in"],
                   fuel=r["fuel"], notes=r["notes"], attention=bool(r["attention"]), departure=r["departure"],
                   use_type=r["use_type"], authorized_by=r["authorized_by"], passengers=r["passengers"],
                   driver_title=r["driver_title"], home_to_work=bool(r["home_to_work"]), h2w_official=r["h2w_official"], h2w_title=r["h2w_title"],
                   # actual departure / arrival times (Form 108 box 10), when recorded
                   dep_time=r["picked_up"][11:16] if r["picked_up"] else "", arr_time=r["returned"][11:16] if r["returned"] else "",
                   checklist=json.loads(r["checklist"] or "{}"), condition=r["condition"], comments=r["comments"], defects=r["defects"],
                   fuel_added=r["fuel_added"], fuel_unit=r["fuel_unit"], fuel_cost=r["fuel_cost"],
                   oil_added=r["oil_added"], oil_unit=r["oil_unit"], oil_cost=r["oil_cost"])
    return out


RECORDS_DIR = os.path.join(os.path.dirname(os.path.abspath(DB_PATH)), "records")


def record_path(vehicle_id, day, user_id, part=1):
    return os.path.join(RECORDS_DIR, f"OF108_{day}_{vehicle_id}_{user_id}" + (f"_part{part}" if part > 1 else "") + ".pdf")


def record_trips(conn, vehicle_id, day, user_id):
    """One driver's trips in one vehicle on one day, as the form needs them, in the order driven."""
    rows = conn.execute("SELECT * FROM vtrips WHERE vehicle_id=? AND day=? AND user_id=? AND picked_up<>'' "
                        "ORDER BY picked_up, start_min", (vehicle_id, day, user_id)).fetchall()
    out = []
    for r in rows:
        t = dict(r)
        t["checklist"] = json.loads(r["checklist"] or "{}")
        t["dep_time"] = r["picked_up"][11:16]
        t["arr_time"] = r["returned"][11:16] if r["returned"] else ""
        t["minutes"] = None
        if r["returned"]:
            t["minutes"] = max(0, int((datetime.fromisoformat(r["returned"]) - datetime.fromisoformat(r["picked_up"])).total_seconds() // 60))
        t["returned"] = bool(r["returned"])
        out.append(t)
    return out


def build_records(conn, vehicle_id, day, user_id):
    """Fill OF 108 for this driver/vehicle/day; returns [(part, pdf bytes)]. 16 trips per form."""
    v = conn.execute("SELECT * FROM vehicles WHERE id=?", (vehicle_id,)).fetchone()
    trips = record_trips(conn, vehicle_id, day, user_id)
    if not v or not trips:
        return []
    vd = dict(v)
    return [(i // of108.ROWS + 1, of108.fill(vd, date.fromisoformat(day), trips[i:i + of108.ROWS], vd.get("units") or "mi"))
            for i in range(0, len(trips), of108.ROWS)]


def save_records(conn, vehicle_id, day, user_id):
    """Save (or refresh) the completed record after a trip ends; removes it when no trips are left."""
    if not of108.available():
        return
    os.makedirs(RECORDS_DIR, exist_ok=True)
    done = [t for t in record_trips(conn, vehicle_id, day, user_id) if t["returned"]]
    parts = build_records(conn, vehicle_id, day, user_id) if done else []
    v = conn.execute("SELECT name FROM vehicles WHERE id=?", (vehicle_id,)).fetchone()
    driver = conn.execute("SELECT first_name||' '||last_name FROM users WHERE id=?", (user_id,)).fetchone()
    for part, pdf in parts:
        tmp = record_path(vehicle_id, day, user_id, part) + ".tmp"
        with open(tmp, "wb") as fh:
            fh.write(pdf)
        os.replace(tmp, record_path(vehicle_id, day, user_id, part))
        n = min(of108.ROWS, len(done) - (part - 1) * of108.ROWS)
        conn.execute("INSERT OR REPLACE INTO vrecords VALUES (?,?,?,?,?,?,?,?)",
                     (vehicle_id, day, user_id, part, (driver[0] if driver else "").strip(), v["name"] if v else "",
                      max(0, n), now_local().isoformat(timespec="seconds")))
    for (part,) in conn.execute("SELECT part FROM vrecords WHERE vehicle_id=? AND day=? AND user_id=? AND part>?",
                                (vehicle_id, day, user_id, len(parts))).fetchall():
        try:
            os.remove(record_path(vehicle_id, day, user_id, part))
        except FileNotFoundError:
            pass
    conn.execute("DELETE FROM vrecords WHERE vehicle_id=? AND day=? AND user_id=? AND part>?", (vehicle_id, day, user_id, len(parts)))


EXPENSE_KINDS = {"fuel": "Fuel", "oil": "Oil", "wash": "Car wash", "tolls": "Tolls", "parking": "Parking", "other": "Other"}


def _amount(p, k, cap):
    v = str(p.get(k, "") or "").replace("$", "").replace(",", "").strip()
    if not v:
        return None
    try:
        x = float(v)
    except ValueError:
        raise ApiError(400, "Amounts, prices and costs must be numbers.")
    if not 0 <= x <= cap:
        raise ApiError(400, "One of the amounts doesn't look right.")
    return round(x, 3)


def add_expense(conn, vehicle, day, kind, recorded_by, quantity=None, unit="", price=None, cost=None, odometer=None,
                location="", note="", trip_id=""):
    """One purchase. Cost = quantity x price when only those are given; price = cost / quantity the other way round."""
    if kind not in EXPENSE_KINDS:
        raise ApiError(400, "Choose fuel, oil, car wash, tolls, parking or other.")
    if cost is None and quantity and price is not None:
        cost = round(quantity * price, 2)
    if price is None and quantity and cost is not None:
        price = round(cost / quantity, 3)
    if cost is None and quantity is None:
        return
    conn.execute("INSERT INTO vexpenses (id, vehicle_id, day, kind, quantity, unit, price, cost, fuel_type, odometer, location, note, "
                 "trip_id, recorded_by, created) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                 (secrets.token_hex(8), vehicle["id"], day, kind, quantity, unit, price, cost,
                  (vehicle["fuel_type"] if "fuel_type" in vehicle.keys() else "") if kind == "fuel" else "",
                  odometer, location[:120], note[:200], trip_id, recorded_by, now_local().isoformat(timespec="seconds")))


def rooms_open_to_everyone(conn):
    """Spaces with no division or office are now for administrators only (not set up yet). Conference rooms
    were made bookable on purpose, so the ones nobody owns are opened to everyone, once."""
    if conn.execute("SELECT 1 FROM settings WHERE key='rooms_everyone_v1'").fetchone():
        return
    n = conn.execute("UPDATE seats SET unit='*' WHERE type='room' AND org_id IS NULL AND unit=''").rowcount
    conn.execute("INSERT OR REPLACE INTO settings VALUES ('rooms_everyone_v1', ?)", (str(n),))


SEED_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "seed")
FIRST_FLOOR_RE = re.compile(r"^\s*(floor\s*0?1|first\s+floor|1st\s+floor|level\s*1)\s*$", re.I)


# corrections to the shipped First Floor: returns on the shared wall of back-to-back pairs, U-shaped desk in 131-001.
# (number, value it shipped with, corrected value) - only applied where the cube still has the shipped value
FIRST_FLOOR_FIXES = [("016", "left", "right"), ("015", "left", "right"), ("017", "right", "left"), ("018", "right", "left"),
                     ("020", "left", "right"), ("019", "left", "right"), ("021", "right", "left"), ("022", "right", "left"),
                     ("131-001", "right", "both")]


def fix_first_floor_desks(conn):
    if conn.execute("SELECT 1 FROM settings WHERE key='first_floor_desks_v2'").fetchone():
        return
    fixed = 0
    for f in conn.execute("SELECT id, layout FROM floors WHERE plan='drawn' AND layout IS NOT NULL").fetchall():
        try:
            L = json.loads(f["layout"])
        except ValueError:
            continue
        cubes = {str(i.get("number")): i for i in L.get("items", []) if i.get("type") == "cube"}
        if "131-001" not in cubes or "015" not in cubes:   # only the traced First Floor
            continue
        n = 0
        for num, old, new in FIRST_FLOOR_FIXES:
            it = cubes.get(num)
            if it and it.get("ret", "right") == old:
                it["ret"] = new; n += 1
        if n:
            conn.execute("UPDATE floors SET layout=? WHERE id=?", (json.dumps(L), f["id"])); fixed += n
    conn.execute("INSERT OR REPLACE INTO settings VALUES ('first_floor_desks_v2', ?)", (json.dumps(fixed),))


def _save_seed_image(fid, name):
    try:
        with open(os.path.join(SEED_DIR, name), "rb") as fh:
            png = fh.read()
        os.makedirs(PLANS_DIR, exist_ok=True)
        image = f"{fid}-{secrets.token_hex(4)}.png"
        with open(os.path.join(PLANS_DIR, image), "wb") as fh:
            fh.write(png)
        return image
    except OSError:
        return None


def upgrade_second_floor(conn):
    """One time: replace the original drawing of Floor 2 with the full traced plan (seed/second_floor.json).
    Spaces already on the floor are matched by number, so they keep their id, bookings, organization and status;
    the rest of the floor's cubes are added as shared spaces. Other floors are not touched."""
    if conn.execute("SELECT 1 FROM settings WHERE key='second_floor_v1'").fetchone():
        return
    done = lambda why: conn.execute("INSERT OR REPLACE INTO settings VALUES ('second_floor_v1', ?)", (json.dumps(why),))
    try:
        data = json.load(open(os.path.join(SEED_DIR, "second_floor.json")))
    except (OSError, ValueError):
        return done("no seed file")
    bf = conn.execute("SELECT * FROM floors WHERE plan='builtin' ORDER BY sort LIMIT 1").fetchone()
    if not bf:
        return done("no original drawing")
    fid = bf["id"]
    have = {str(r["number"]).lower(): r["id"] for r in conn.execute("SELECT id, number FROM seats WHERE floor_id=?", (fid,))}
    sort0 = conn.execute("SELECT COALESCE(MAX(sort), 0) FROM seats").fetchone()[0]
    L, items, kept = data["layout"], [], 0
    for i, it in enumerate(L["items"]):
        it = dict(it)
        if it["type"] == "cube":
            sid = have.pop(str(it["number"]).lower(), None)
            if sid:
                kept += 1
            else:
                sid = "S" + secrets.token_hex(5)
                conn.execute("INSERT INTO seats(id,type,status,assigned_to,note,sort,floor_id,number) VALUES (?,?,?,?,?,?,?,?)",
                             (sid, "workstation", "shared", "", "", sort0 + i + 1, fid, it["number"]))
            it["seat_id"] = sid
        items.append(it)
    layout = {"width": L["width"], "height": L["height"], "items": items, "outline": L.get("outline") or [],
              "show_image": bool(L.get("show_image", True)), "image_opacity": float(L.get("image_opacity") or 0.35)}
    conn.execute("UPDATE floors SET layout=?, plan='drawn', image=? WHERE id=?",
                 (json.dumps(layout), _save_seed_image(fid, "second_floor.png"), fid))
    done(f"kept {kept}, added {sum(1 for i in items if i['type'] == 'cube') - kept}, not on new plan: {sorted(have)}")


CONFERENCE_ROOMS = {"T130": "131-001", "T209": "048", "T216": "048"}   # room -> a cube that identifies its floor


def bookable_conference_rooms(conn):
    """One time: make the conference rooms T130 (First Floor), T209 and T216 (Second Floor) reservable."""
    if conn.execute("SELECT 1 FROM settings WHERE key='conference_rooms_v1'").fetchone():
        return
    added = []
    for f in conn.execute("SELECT id, layout FROM floors WHERE plan='drawn' AND layout IS NOT NULL").fetchall():
        try:
            L = json.loads(f["layout"])
        except ValueError:
            continue
        cubes = {str(i.get("number")) for i in L.get("items", []) if i.get("type") == "cube"}
        taken = {str(r["number"]).lower() for r in conn.execute("SELECT number FROM seats WHERE floor_id=?", (f["id"],))}
        changed = False
        for it in L.get("items", []):
            name = it.get("label", "")
            if it.get("type") != "room" or name not in CONFERENCE_ROOMS or CONFERENCE_ROOMS[name] not in cubes:
                continue
            if it.get("bookable") or name.lower() in taken:
                continue
            sid = "S" + secrets.token_hex(5)
            sort0 = conn.execute("SELECT COALESCE(MAX(sort), 0) FROM seats").fetchone()[0]
            conn.execute("INSERT INTO seats(id,type,status,assigned_to,note,sort,floor_id,number) VALUES (?,?,?,?,?,?,?,?)",
                         (sid, "room", "shared", "", "", sort0 + 1, f["id"], name))
            it.update(bookable=True, seat_id=sid, sub=it.get("sub") or "Conference room")
            changed = True; added.append(name)
        if changed:
            conn.execute("UPDATE floors SET layout=? WHERE id=?", (json.dumps(L), f["id"]))
    conn.execute("INSERT OR REPLACE INTO settings VALUES ('conference_rooms_v1', ?)", (json.dumps(added),))


def fix_second_floor_t217(conn):
    """One time: T217 on Second Floor reaches down to the bottom of conference room T216 (it stopped short)."""
    if conn.execute("SELECT 1 FROM settings WHERE key='second_floor_t217_v1'").fetchone():
        return
    fixed = 0
    for f in conn.execute("SELECT id, layout FROM floors WHERE plan='drawn' AND layout IS NOT NULL").fetchall():
        try:
            L = json.loads(f["layout"])
        except ValueError:
            continue
        rooms = {i.get("label"): i for i in L.get("items", []) if i.get("type") == "room"}
        a, b = rooms.get("T217"), rooms.get("T216")
        if not a or not b or abs(a["h"] - 166.1) > 1 or abs(a["y"] - b["y"]) > 1:   # only the shipped shape
            continue
        a["h"] = round(b["y"] + b["h"] - a["y"], 1)
        conn.execute("UPDATE floors SET layout=? WHERE id=?", (json.dumps(L), f["id"])); fixed += 1
    conn.execute("INSERT OR REPLACE INTO settings VALUES ('second_floor_t217_v1', ?)", (json.dumps(fixed),))


def fix_second_floor_t219(conn):
    """One time: T219 on Second Floor is one L-shaped (offset) room, not two rooms with a line between them."""
    if conn.execute("SELECT 1 FROM settings WHERE key='second_floor_t219_v1'").fetchone():
        return
    fixed = 0
    for f in conn.execute("SELECT id, layout FROM floors WHERE plan='drawn' AND layout IS NOT NULL").fetchall():
        try:
            L = json.loads(f["layout"])
        except ValueError:
            continue
        items = L.get("items", [])
        top = next((i for i in items if i.get("type") == "room" and i.get("label") == "T219" and not i.get("poly")), None)
        low = top and next((i for i in items if i.get("type") == "room" and not i.get("label")
                            and abs(i["x"] - top["x"]) < 1 and abs(i["y"] - (top["y"] + top["h"])) < 1 and i["w"] < top["w"]), None)
        if not low:
            continue
        H = round(top["h"] + low["h"], 1)
        top["poly"] = [[0, 0], [top["w"], 0], [top["w"], top["h"]], [low["w"], top["h"]], [low["w"], H], [0, H]]
        top["h"] = H
        items.remove(low)
        conn.execute("UPDATE floors SET layout=? WHERE id=?", (json.dumps(L), f["id"])); fixed += 1
    conn.execute("INSERT OR REPLACE INTO settings VALUES ('second_floor_t219_v1', ?)", (json.dumps(fixed),))


def fix_second_floor_t219_corner(conn):
    """One time: the corner cut out of T219 is part of the corridor, so it gets the corridor colour."""
    if conn.execute("SELECT 1 FROM settings WHERE key='second_floor_t219_corner_v1'").fetchone():
        return
    fixed = 0
    for f in conn.execute("SELECT id, layout FROM floors WHERE plan='drawn' AND layout IS NOT NULL").fetchall():
        try:
            L = json.loads(f["layout"])
        except ValueError:
            continue
        items = L.get("items", [])
        r = next((i for i in items if i.get("type") == "room" and i.get("label") == "T219" and len(i.get("poly") or []) == 6), None)
        if not r:
            continue
        cx, cy = r["x"] + r["poly"][3][0], r["y"] + r["poly"][2][1]
        if any(i.get("type") == "corridor" and abs(i["x"] - cx) < 1 and abs(i["y"] - cy) < 1 for i in items):
            continue
        items.insert(0, {"type": "corridor", "label": "", "x": round(cx, 1), "y": round(cy, 1),
                         "w": round(r["w"] - r["poly"][3][0], 1), "h": round(r["h"] - r["poly"][2][1], 1)})
        conn.execute("UPDATE floors SET layout=? WHERE id=?", (json.dumps(L), f["id"])); fixed += 1
    conn.execute("INSERT OR REPLACE INTO settings VALUES ('second_floor_t219_corner_v1', ?)", (json.dumps(fixed),))


def seed_first_floor(conn):
    """One time: put the traced First Floor plan (seed/first_floor.json) on the building that has the original
    drawing. Uses that building's empty "Floor 1" (or adds one); never touches a floor that already has a plan."""
    if conn.execute("SELECT 1 FROM settings WHERE key='seed_first_floor_v1'").fetchone():
        return
    done = lambda why: conn.execute("INSERT OR REPLACE INTO settings VALUES ('seed_first_floor_v1', ?)", (json.dumps(why),))
    try:
        data = json.load(open(os.path.join(SEED_DIR, "first_floor.json")))
    except (OSError, ValueError):
        return done("no seed file")
    bf = conn.execute("SELECT * FROM floors WHERE plan='builtin' ORDER BY sort LIMIT 1").fetchone()
    if not bf:
        return done("no original floor")
    lid = bf["location_id"]
    floor = next((f for f in conn.execute("SELECT * FROM floors WHERE location_id=? AND plan IS NOT 'builtin' ORDER BY sort", (lid,))
                  if FIRST_FLOOR_RE.match(f["name"] or "")), None)
    if floor:
        has_layout = floor["plan"] or (floor["layout"] and json.loads(floor["layout"]).get("items"))
        if has_layout or conn.execute("SELECT 1 FROM seats WHERE floor_id=?", (floor["id"],)).fetchone():
            return done("floor 1 already has a plan")
        fid = floor["id"]
    else:
        fid = secrets.token_hex(6)
        low = conn.execute("SELECT COALESCE(MIN(sort), 1) FROM floors WHERE location_id=?", (lid,)).fetchone()[0]
        conn.execute("INSERT INTO floors (id, location_id, name, sort, plan) VALUES (?,?,?,?,?)", (fid, lid, "Floor 1", low - 1, None))
    L = data["layout"]
    sort0 = conn.execute("SELECT COALESCE(MAX(sort), 0) FROM seats").fetchone()[0]
    items = []
    for i, it in enumerate(L["items"]):
        it = dict(it)
        if it["type"] == "cube":
            it["seat_id"] = "S" + secrets.token_hex(5)
            conn.execute("INSERT INTO seats(id,type,status,assigned_to,note,sort,floor_id,number) VALUES (?,?,?,?,?,?,?,?)",
                         (it["seat_id"], "workstation", "shared", "", "", sort0 + i + 1, fid, it["number"]))
        items.append(it)
    layout = {"width": L["width"], "height": L["height"], "items": items, "outline": L.get("outline") or [],
              "show_image": bool(L.get("show_image", True)), "image_opacity": float(L.get("image_opacity") or 0.35)}
    image = None
    try:
        with open(os.path.join(SEED_DIR, "first_floor.png"), "rb") as fh:
            png = fh.read()
        os.makedirs(PLANS_DIR, exist_ok=True)
        image = f"{fid}-{secrets.token_hex(4)}.png"
        with open(os.path.join(PLANS_DIR, image), "wb") as fh:
            fh.write(png)
    except OSError:
        image = None
    conn.execute("UPDATE floors SET layout=?, plan='drawn', image=? WHERE id=?", (json.dumps(layout), image, fid))
    done("added")


def get_settings(conn, location_id=None):
    """All-buildings settings; with a location, that building's overrides applied on top."""
    s = dict(DEFAULT_SETTINGS)
    for r in conn.execute("SELECT key, value FROM settings"):
        try:
            s[r["key"]] = json.loads(r["value"])
        except (TypeError, ValueError):   # a value that isn't JSON is kept as plain text rather than stopping the app
            s[r["key"]] = r["value"]
    if location_id:
        s.update(location_overrides(conn, location_id))
    return s


def location_overrides(conn, location_id):
    row = conn.execute("SELECT settings FROM locations WHERE id=?", (location_id,)).fetchone()
    try:
        o = json.loads(row["settings"]) if row and row["settings"] else {}
    except (ValueError, TypeError):
        o = {}
    return {k: v for k, v in o.items() if k in PER_BUILDING}


def canon_seat(conn, seat_id):
    """A space id as stored. Original spaces are like T028; spaces made in the floor plan editor are like
    S3fa9c01b2e, so ids are matched without regard to letter case and never uppercased."""
    sid = str(seat_id or "").strip()
    r = conn.execute("SELECT id FROM seats WHERE id=? COLLATE NOCASE", (sid,)).fetchone()
    return r["id"] if r else sid


def seat_location(conn, seat_id):
    r = conn.execute("SELECT f.location_id FROM seats s JOIN floors f ON f.id=s.floor_id WHERE s.id=?", (seat_id,)).fetchone()
    return r["location_id"] if r else None


def closure_for(conn, day, location_id):
    """A closure that applies to this building on this day (building-specific or all buildings)."""
    return conn.execute("SELECT reason FROM closures2 WHERE day=? AND (location_id='' OR location_id=?) "
                        "ORDER BY location_id DESC LIMIT 1", (day, location_id or "")).fetchone()


def seat_dict(r):
    is_office, is_room = r["type"] == "office", r["type"] == "room"
    return {
        "id": r["id"], "type": r["type"], "status": r["status"],
        "assigned_to": r["assigned_to"] or "", "note": r["note"] or "",
        "org_id": r["org_id"] if "org_id" in r.keys() else None,
        "also_orgs": [x for x in (r["also_orgs"] or "").split(",") if x] if "also_orgs" in r.keys() else [],
        "unit": r["unit"] if "unit" in r.keys() else "",
        "assigned_user_id": (r["assigned_user_id"] if "assigned_user_id" in r.keys() else None) or None,
        "floor_id": r["floor_id"] if "floor_id" in r.keys() else None,
        "number": (r["number"] if "number" in r.keys() else None) or dn(r["id"]),
        "label": "Conference room" if is_room else "Enclosed focus office" if is_office else "Open workstation",
        "features": ([] if is_room else ["Enclosed / acoustic privacy", "Monitor", "Power & data"] if is_office
                     else ["Height-adjustable desk", "Monitor", "Power & data"]),
    }


HEX_RE = re.compile(r"^#[0-9a-fA-F]{6}$")


def hash_password(pw):
    salt = secrets.token_bytes(16)
    dk = hashlib.pbkdf2_hmac("sha256", pw.encode(), salt, PBKDF2_ITERS)
    return f"pbkdf2_sha256${PBKDF2_ITERS}${salt.hex()}${dk.hex()}"


def check_password(pw, stored):
    try:
        _, iters, salt, digest = stored.split("$")
        dk = hashlib.pbkdf2_hmac("sha256", pw.encode(), bytes.fromhex(salt), int(iters))
        return hmac.compare_digest(dk.hex(), digest)
    except (ValueError, AttributeError):
        return False


def check_new_password(pw):
    if len(pw) < MIN_PASSWORD:
        raise ApiError(400, f"Password must be at least {MIN_PASSWORD} characters.")
    if len(pw) > 128:
        raise ApiError(400, "Password is too long.")


def temp_password():
    # readable, easy to read aloud: Welcome-4821
    return f"Welcome-{secrets.randbelow(9000) + 1000}"


def extra_org_ids(r):
    try:
        v = json.loads(r["extra_orgs"]) if "extra_orgs" in r.keys() and r["extra_orgs"] else []
        return [str(x) for x in v if isinstance(x, str)]
    except (ValueError, TypeError):
        return []


def member_org_ids(conn, user):
    """Organization rows a person counts as a member of: their own, any an administrator added
    ("Can also book for"), and - for someone in a tag such as NO · Tools - the organization itself (NO)."""
    ids = set(extra_org_ids(user))
    own = conn.execute("SELECT id, org FROM organizations WHERE name=? COLLATE NOCASE", ((user["org"] or "").strip(),)).fetchone()
    if own:
        ids.add(own["id"])
        for r in conn.execute("SELECT id FROM organizations WHERE org=? COLLATE NOCASE AND tag=''", (own["org"] or "",)):
            ids.add(r["id"])
    return ids


def in_unit(unit, path):
    """True when path (DT/EI/NT/NO) is the unit (DT/EI) or sits under it."""
    unit, path = (unit or "").lower(), (path or "").lower()
    return bool(unit) and (path == unit or path.startswith(unit + "/"))


def valid_unit(conn, unit):
    """A bureau, directorate or office that exists in the list of offices (DT, DT/EI, DT/EI/NT)."""
    if str(unit or "").strip() == "*":   # open to everyone
        return "*"
    unit = "/".join(x.strip() for x in str(unit or "").split("/") if x.strip())
    if not unit:
        return ""
    for (path,) in conn.execute("SELECT path FROM offices"):
        if in_unit(unit, path):
            return "/".join(path.split("/")[:unit.count("/") + 1])
    raise ApiError(400, f"{unit} isn't a bureau, directorate or office in the list.")


def managed_org_ids(r):
    try:
        v = json.loads(r["manages_orgs"]) if "manages_orgs" in r.keys() and r["manages_orgs"] else []
        return [str(x) for x in v if isinstance(x, str)]
    except (ValueError, TypeError):
        return []


def bookable_people(conn, user):
    """Other people this user may book for: everyone for admins; for a group admin, the members
    (primary or additional organization) of the organizations they manage."""
    rows = conn.execute("SELECT * FROM users WHERE disabled=0 AND id<>? "
                        "ORDER BY first_name COLLATE NOCASE, last_name COLLATE NOCASE", (user["id"],)).fetchall()
    if full_booker(user):
        return rows
    mine = set(managed_org_ids(user))
    if not mine:
        return []
    by_name = {r["name"].lower(): r["id"] for r in conn.execute("SELECT id, name FROM organizations")}
    return [r for r in rows if by_name.get((r["org"] or "").lower()) in mine or mine & set(extra_org_ids(r))]


GUEST = "__guest"   # the "Someone without an account" choice in Booking for


def guest_id(name):
    """Bookings for people without an account are keyed by their name, so limits and history follow the name."""
    return "guest:" + " ".join(name.lower().split())


def guest_orgs(conn, user):
    """Organizations this user can book guests into: all for admins and booking agents, the ones they manage
    for a group admin, none for everyone else."""
    rows = conn.execute("SELECT id, name FROM organizations ORDER BY sort, name").fetchall()
    if full_booker(user):
        return rows
    mine = set(managed_org_ids(user))
    return [r for r in rows if r["id"] in mine]


def guest_person(conn, user, p):
    """A stand-in 'user' for a guest booking, checked against what the booker may do."""
    name = " ".join(str(p.get("guest_name", "")).split())[:80]
    if len(name) < 2:
        raise ApiError(400, "Enter the name of the person who will use the space.")
    if name == name.lower():   # "jane doe" -> "Jane Doe"
        name = name.title()
    allowed = {r["id"]: r for r in guest_orgs(conn, user)}
    if not allowed:
        raise ApiError(403, "Only administrators, booking agents and group admins can book for someone without an account.")
    oid = str(p.get("guest_org", "")).strip()
    if not oid:
        raise ApiError(400, "Choose the division the person is with.")
    if oid not in allowed:
        raise ApiError(403, "You can only book guests into the divisions you manage.")
    contact = str(p.get("guest_contact", "")).strip()[:120]
    return {"id": guest_id(name), "username": "", "first_name": name, "last_name": "", "org": allowed[oid]["name"],
            "extra_orgs": "[]", "manages_orgs": "[]", "is_admin": 0, "can_book_any": 0, "books_for_all": 0,
            "guest": True, "contact": contact}


def is_guest_row(r):
    return str(r["user_id"] or "").startswith("guest:")


def person_public(r):
    return {"id": r["id"], "username": r["username"], "name": f"{r['first_name']} {r['last_name']}",
            "first_name": r["first_name"], "last_name": r["last_name"], "org": r["org"] or "",
            "extra_orgs": extra_org_ids(r), "is_admin": bool(r["is_admin"]), "can_book_any": bool(r["can_book_any"]),
            "books_for_all": books_for_all(r)}


def clean_extra_orgs(conn, value):
    if not isinstance(value, list):
        raise ApiError(400, "Additional divisions must be a list.")
    known = {r["id"] for r in conn.execute("SELECT id FROM organizations")}
    out = []
    for x in value:
        x = str(x)
        if x not in known:
            raise ApiError(400, "One of the selected divisions no longer exists. Reload and try again.")
        if x not in out:
            out.append(x)
    return json.dumps(out)


def user_public(r):
    return {"id": r["id"], "username": r["username"], "first_name": r["first_name"],
            "last_name": r["last_name"], "name": f"{r['first_name']} {r['last_name']}",
            "org": r["org"] or "", "must_change": bool(r["must_change"]),
            "title": (r["title"] if "title" in r.keys() else "") or "",
            "is_admin": bool(r["is_admin"]) if "is_admin" in r.keys() else False,
            "can_book_any": bool(r["can_book_any"]) if "can_book_any" in r.keys() else False,
            "books_for_all": books_for_all(r),
            "extra_orgs": extra_org_ids(r), "manages_orgs": managed_org_ids(r),
            "role": user_role(r)}


def books_for_all(r):
    return "books_for_all" in r.keys() and bool(r["books_for_all"])


def full_booker(r):
    """Admins and booking agents: book anyone into any space, skipping organization rules and limits."""
    return bool(r["is_admin"]) or books_for_all(r)


def user_role(r):
    keys = r.keys()
    if "is_admin" in keys and r["is_admin"]:
        return "admin"
    if books_for_all(r):
        return "booking_agent"
    if "can_book_any" in keys and r["can_book_any"]:
        return "any_space"
    return "user"


# role -> (is_admin, can_book_any, books_for_all)
ROLES = {"user": (0, 0, 0), "any_space": (0, 1, 0), "booking_agent": (0, 1, 1), "admin": (1, 0, 0)}


def clean_name(v, field):
    v = re.sub(r"\s+", " ", str(v or "")).strip()
    if not (1 <= len(v) <= 40) or not re.fullmatch(r"[A-Za-zÀ-ÿ' .-]+", v):
        raise ApiError(400, f"Enter a valid {field}.")
    if v.islower() or v.isupper():  # "dave" / "DAVE" -> "Dave"
        v = v.title()
    return v


ADMIN_USERNAME_RE = re.compile(r"^[A-Za-z][A-Za-z0-9._-]{1,29}$")


def check_username_admin(u):
    """Admins may choose any simple username (letters, digits, . _ -)."""
    u = str(u or "").strip()
    if not ADMIN_USERNAME_RE.match(u):
        raise ApiError(400, "Usernames are 2–30 characters: letters, digits, dot, dash or underscore, starting with a letter.")
    return u


def check_username(u):
    u = str(u or "").strip()
    if not USERNAME_RE.match(u):
        raise ApiError(400, "Username must be your first name with a capital letter, then your last "
                            "initial in capitals, for example MarvinW. Add a number if it's taken, e.g. MarvinW2.")
    return u


def seed_offices(conn):
    """The list of offices (DT/EI/NT…) divisions are chosen under, so nobody mixes levels by typing.
    One time: start it from the offices already in use plus DT/EI/IM, and add today's 2nd-floor
    divisions SLS (DT/EI/IM) and ITL (DT/EI/NT) if they aren't there yet."""
    conn.execute("CREATE TABLE IF NOT EXISTS offices (path TEXT PRIMARY KEY COLLATE NOCASE)")
    if conn.execute("SELECT 1 FROM settings WHERE key='offices_v1'").fetchone():
        return
    for r in conn.execute("SELECT DISTINCT office FROM organizations WHERE office<>''").fetchall():
        conn.execute("INSERT OR IGNORE INTO offices VALUES (?)", (r["office"],))
    conn.execute("INSERT OR IGNORE INTO offices VALUES ('DT/EI/NT')")
    conn.execute("INSERT OR IGNORE INTO offices VALUES ('DT/EI/IM')")
    cols = {r["name"] for r in conn.execute("PRAGMA table_info(organizations)")}
    n = conn.execute("SELECT COALESCE(MAX(sort),0) FROM organizations").fetchone()[0]
    for div, office, color in (("SLS", "DT/EI/IM", "#0d9488"), ("ITL", "DT/EI/NT", "#be123c")):
        if not conn.execute("SELECT 1 FROM organizations WHERE name=? COLLATE NOCASE OR (org=? COLLATE NOCASE AND tag='')", (div, div)).fetchone():
            n += 1
            if "bureau" in cols:
                b, d, o = office.split("/")
                conn.execute("INSERT INTO organizations (id, name, color, sort, office, org, tag, bureau, dir, ofc) VALUES (?,?,?,?,?,?,?,?,?,?)",
                             (uuid.uuid4().hex[:12], div, color, n, office, div, "", b, d, o))
            else:
                conn.execute("INSERT INTO organizations (id, name, color, sort, office, org, tag) VALUES (?,?,?,?,?,?,?)",
                             (uuid.uuid4().hex[:12], div, color, n, office, div, ""))
    conn.execute("INSERT OR REPLACE INTO settings VALUES ('offices_v1', '1')")


def office_list(conn):
    return [r["path"] for r in conn.execute("SELECT path FROM offices ORDER BY path COLLATE NOCASE")]


def leaf_name(org, tag):
    """The stored name of an organization row: "NPA", or "NO-Tools" for a tag."""
    return f"{org}-{tag}" if tag else org


def rename_org_row(conn, oid, old, new):
    """Rename an organization row and keep people's organization and future bookings' label in step."""
    if not old or old == new:
        return
    conn.execute("UPDATE organizations SET name=? WHERE id=?", (new, oid))
    conn.execute("UPDATE users SET org=? WHERE org=? COLLATE NOCASE", (new, old))
    conn.execute("UPDATE reservations SET department=? WHERE department=? COLLATE NOCASE AND day>=?",
                 (new, old, today_local().isoformat()))


def split_organizations(conn):
    """One time: split today's organization names into directorate › organization › tag.
    "NO-Tools", "NO-DDI"… (a prefix several share) become organization NO with tags Tools, DDI…;
    "NT-NPA" (NT is part of the directorate) becomes organization NPA; NO and NPA sit under DT/EI/NT.
    Anything else becomes an organization of its own, with no tag and no directorate yet."""
    if conn.execute("SELECT 1 FROM settings WHERE key='org_levels_v1'").fetchone():
        return
    rows = conn.execute("SELECT * FROM organizations ORDER BY sort").fetchall()
    pref = {}
    for r in rows:
        m = re.match(r"^([A-Za-z]{2,5})[-–](.+)$", r["name"])
        if m:
            pref.setdefault(m.group(1).upper(), []).append(r["id"])
    known_office = {"NO": "DT/EI/NT", "NPA": "DT/EI/NT"}
    for r in rows:
        m = re.match(r"^([A-Za-z]{2,5})[-–](.+)$", r["name"])
        if m and len(pref[m.group(1).upper()]) > 1:          # NO-Tools: organization NO, tag Tools
            org, tag = m.group(1).upper(), m.group(2).strip()
        elif m:                                              # NT-NPA: organization NPA (NT is part of the directorate)
            org, tag = m.group(2).strip(), ""
        else:
            org, tag = r["name"], ""
        office = known_office.get(org.upper(), "DT/EI/" + m.group(1).upper() if m and not tag and m.group(1).upper() == "NT" else "")
        conn.execute("UPDATE organizations SET office=?, org=?, tag=? WHERE id=?", (office, org, tag, r["id"]))
        if r["name"] != leaf_name(org, tag) and not conn.execute(
                "SELECT 1 FROM organizations WHERE name=? COLLATE NOCASE AND id<>?", (leaf_name(org, tag), r["id"])).fetchone():
            rename_org_row(conn, r["id"], r["name"], leaf_name(org, tag))
    # an organization with tags also exists on its own ("NO"), so a person or space can be NO without a tag
    n = conn.execute("SELECT COALESCE(MAX(sort),0) FROM organizations").fetchone()[0]
    for r in conn.execute("SELECT org, MIN(office) office FROM organizations WHERE tag<>'' GROUP BY org COLLATE NOCASE").fetchall():
        if not conn.execute("SELECT 1 FROM organizations WHERE (org=? COLLATE NOCASE AND tag='') OR name=? COLLATE NOCASE", (r["org"], r["org"])).fetchone():
            n += 1
            conn.execute("INSERT INTO organizations (id, name, color, sort, office, org, tag) VALUES (?,?,?,?,?,?,?)",
                         (uuid.uuid4().hex[:12], r["org"], "#475569", n, r["office"], r["org"], ""))
    conn.execute("INSERT OR REPLACE INTO settings VALUES ('org_levels_v1', '1')")


def org_short(name, grp):
    """The name without its top level ("NO-DDI" in NO -> "DDI"), for legends grouped by top level."""
    if grp and re.match(rf"^{re.escape(grp)}\s*[-–]\s*", name, re.I):
        return re.sub(rf"^{re.escape(grp)}\s*[-–]\s*", "", name, flags=re.I) or name
    return name


def org_list(conn, with_managers=False):
    rows = conn.execute(
        "SELECT o.*, (SELECT COUNT(*) FROM seats s WHERE s.org_id=o.id) AS spaces "
        "FROM organizations o ORDER BY o.office='' , o.office COLLATE NOCASE, COALESCE(NULLIF(o.org,''), o.name) COLLATE NOCASE, "
        "o.tag<>'', o.tag COLLATE NOCASE").fetchall()
    also = {r["org_id"]: r["n"] for r in conn.execute("SELECT org_id, COUNT(*) n FROM seat_orgs GROUP BY org_id")}
    out = [{"id": r["id"], "name": r["name"], "color": r["color"], "spaces": r["spaces"], "also": also.get(r["id"], 0),
            "office": r["office"] or "", "org": r["org"] or r["name"], "tag": r["tag"] or "",
            "bureau": r["bureau"] if "bureau" in r.keys() else "", "directorate": r["dir"] if "dir" in r.keys() else "",
            "ofc": r["ofc"] if "ofc" in r.keys() else "",
            "label": f"{r['org'] or r['name']} · {r['tag']}" if r["tag"] else (r["org"] or r["name"])} for r in rows]
    if with_managers:
        users = conn.execute("SELECT id, username, first_name, last_name, manages_orgs FROM users "
                             "WHERE disabled=0 AND manages_orgs<>'[]'").fetchall()
        for o in out:
            o["managers"] = [{"id": u["id"], "username": u["username"], "name": f"{u['first_name']} {u['last_name']}"}
                             for u in users if o["id"] in managed_org_ids(u)]
    return out


def _layout(raw):
    try:
        return json.loads(raw) if raw else None
    except (ValueError, TypeError):
        return None


def location_list(conn):
    floors = conn.execute(
        "SELECT f.*, (SELECT COUNT(*) FROM seats s WHERE s.floor_id=f.id) AS spaces, "
        "(SELECT COUNT(*) FROM seats s WHERE s.floor_id=f.id AND s.status='shared') AS bookable "
        "FROM floors f ORDER BY f.sort, f.name COLLATE NOCASE").fetchall()
    out = []
    for loc in conn.execute("SELECT * FROM locations ORDER BY sort, name COLLATE NOCASE"):
        out.append({"id": loc["id"], "name": loc["name"], "floors": [
            {"id": f["id"], "name": f["name"], "plan": f["plan"] or "", "spaces": f["spaces"], "bookable": f["bookable"],
             "has_image": bool(f["image"]) if "image" in f.keys() else False,
             "layout": _layout(f["layout"]) if "layout" in f.keys() else None}
            for f in floors if f["location_id"] == loc["id"]]})
    return out


def dn(sid):
    """The number people see for a space: its number on the floor plan (027, T130); the original drawing's
    ids are shown without the leading T (T027 -> 027)."""
    sid = str(sid or "")
    try:
        conn = db()
        try:
            r = conn.execute("SELECT number FROM seats WHERE id=?", (sid,)).fetchone()
        finally:
            conn.close()
        if r and r["number"]:
            return r["number"]
    except sqlite3.Error:
        pass
    return sid[1:] if sid.startswith("T") else sid


def to_min(hhmm):
    h, m = hhmm.split(":")
    return int(h) * 60 + int(m)


def to_hhmm(mins):
    return f"{mins // 60:02d}:{mins % 60:02d}"


def row_public(r, include_private=False):
    out = {
        "id": r["id"], "seat_id": r["seat_id"], "name": r["name"],
        "department": r["department"] or "", "date": r["day"],
        "start": to_hhmm(r["start_min"]), "end": to_hhmm(r["end_min"]),
        "username": (r["username"] if "username" in r.keys() else None) or "",
        "booked_by": (r["booked_by"] if "booked_by" in r.keys() else None) or "",
        "linked": bool(r["link_id"]) if "link_id" in r.keys() else False,
        "guest": is_guest_row(r),
    }
    if include_private:
        out.update(email=r["email"], notes=r["notes"] or "", created_at=r["created_at"],
                   username=(r["username"] if "username" in r.keys() else None) or "")
    return out


def parse_day(s, field="date"):
    try:
        return date.fromisoformat(str(s))
    except ValueError:
        raise ApiError(400, f"Invalid {field}.")


class ApiError(Exception):
    def __init__(self, status, message, **extra):
        super().__init__(message)
        self.status, self.message, self.extra = status, message, extra


# ---------------------------------------------------------------------------
# Booking validation
# ---------------------------------------------------------------------------
def clean_shifts(v):
    if not isinstance(v, list) or len(v) > 8:
        raise ApiError(400, "Shifts must be a list of up to 8.")
    out = []
    for i, sh in enumerate(v, 1):
        if not isinstance(sh, dict):
            raise ApiError(400, "Each shift needs a name, start and end.")
        name = str(sh.get("name", "")).strip()[:20]
        st, en = str(sh.get("start", "")).strip(), str(sh.get("end", "")).strip()
        if not name:
            raise ApiError(400, f"Shift {i} needs a name.")
        if not TIME_RE.match(st) or not TIME_RE.match(en) or st == "24:00":
            raise ApiError(400, f"{name}: choose a start and end time.")
        if en == st:
            raise ApiError(400, f"{name}: start and end can't be the same.")
        out.append({"name": name, "start": st, "end": en})
    return out


def validate_booking(conn, p, user, by_admin=False, total_minutes=None, continuation=False):
    """Check a booking for `user`. by_admin: an administrator is booking it (for anyone),
    so organization restrictions, the priority window and per-person limits don't apply."""
    seat_id = canon_seat(conn, p.get("seat_id", ""))
    name = f"{user['first_name']} {user['last_name']}".strip()
    guest = isinstance(user, dict) and user.get("guest")
    dept = (user["org"] if guest else (str(p.get("department", "")).strip() or (user["org"] or "").strip()))[:80]   # defaults to the person's organization
    notes = str(p.get("notes", "")).strip()[:500]
    start, end = str(p.get("start", "")).strip(), str(p.get("end", "")).strip()

    seat = conn.execute("SELECT * FROM seats WHERE id=?", (seat_id,)).fetchone()
    if not seat or seat["status"] != "shared":
        raise ApiError(400, "That space is not available for reservation.")
    loc = seat_location(conn, seat_id)
    cfg = get_settings(conn, loc)   # this building's rules
    tz = cfg["timezone"]
    is_admin = full_booker(user) or by_admin
    elevated = is_admin or bool(user["can_book_any"])          # "Book any space" role or admin
    d = parse_day(p.get("date", ""))
    unit = (seat["unit"] if "unit" in seat.keys() else "") or ""
    # a space with no division, office or "Everyone" hasn't been set up yet: only administrators can book it
    # (conference rooms are the exception: one nobody owns is open to everyone)
    if not seat["org_id"] and not unit and seat["type"] != "room" and not elevated:
        raise ApiError(400, f"{dn(seat_id)} isn't set up for booking yet. An administrator needs to give it to a "
                            f"division or office, or open it to everyone.")
    if seat["org_id"]:
        org = conn.execute("SELECT name FROM organizations WHERE id=?", (seat["org_id"],)).fetchone()
        # members: the space's own organization (and, for a plain organization like NO, all of its tags),
        # plus any organizations an administrator lets book this space too; a guest has only their own
        bookers = {seat["org_id"]} | {r["org_id"] for r in conn.execute("SELECT org_id FROM seat_orgs WHERE seat_id=?", (seat_id,))}
        mine = ({r["id"] for r in conn.execute("SELECT id FROM organizations WHERE name=? COLLATE NOCASE", (user["org"],))}
                if isinstance(user, dict) else member_org_ids(conn, user))
        member = bool(org) and bool(bookers & mine)
        if org and not member:
            if cfg["restrict_org_spaces"] and not elevated:
                raise ApiError(400, f"{dn(seat_id)} is reserved for {org['name']}. "
                                    f"Ask an administrator if you need to book it.")
            # priority: members get first pick; others may only book close to the date
            ahead = (d - today_local(tz)).days
            if not is_admin and ahead > cfg["outsider_days_ahead"]:
                n = cfg["outsider_days_ahead"]
                when = "on the day" if n == 0 else ("the day before or on the day" if n == 1 else f"up to {n} days ahead")
                opens = (d - timedelta(days=n)).strftime("%a %b %-d")
                raise ApiError(400, f"{dn(seat_id)} belongs to {org['name']}, whose members get priority. "
                                    f"Others can book it {when} (from {opens}).")
    elif unit and unit != "*":
        own = conn.execute("SELECT office, org FROM organizations WHERE name=? COLLATE NOCASE", ((user["org"] or "").strip(),)).fetchone()
        member = bool(own) and in_unit(seat["unit"], f"{own['office']}/{own['org']}")
        if not member:
            if cfg["restrict_org_spaces"] and not elevated:
                raise ApiError(400, f"{dn(seat_id)} is reserved for {seat['unit']}. Ask an administrator if you need to book it.")
            ahead = (d - today_local(tz)).days
            if not is_admin and ahead > cfg["outsider_days_ahead"]:
                n = cfg["outsider_days_ahead"]
                when = "on the day" if n == 0 else ("the day before or on the day" if n == 1 else f"up to {n} days ahead")
                raise ApiError(400, f"{dn(seat_id)} belongs to {seat['unit']}, whose people get priority. Others can book it {when}.")
    today = today_local(tz)
    if d < today:
        raise ApiError(400, "Reservations can't be made for past dates.")
    # continuation = the after-midnight half of an overnight shift; it belongs to the day the shift starts
    if (d - today).days > cfg["max_days_ahead"] and not continuation:
        raise ApiError(400, f"Reservations open {cfg['max_days_ahead']} days in advance.")
    if d.weekday() >= 5 and not cfg["weekends_open"] and not continuation:
        raise ApiError(400, "The floor is open Monday through Friday.")
    closed = None if continuation else closure_for(conn, d.isoformat(), loc)
    if closed:
        raise ApiError(400, f"The office is closed that day{': ' + closed['reason'] if closed['reason'] else ''}.")
    if not TIME_RE.match(start) or not TIME_RE.match(end):
        raise ApiError(400, "Please choose a start and end time.")
    s, e = to_min(start), to_min(end)
    slot = cfg["slot_minutes"]
    if s % slot or e % slot:
        raise ApiError(400, f"Times must be in {slot}-minute increments.")
    if s < cfg["open_hour"] * 60 or e > cfg["close_hour"] * 60:
        raise ApiError(400, f"Bookable hours are {to_hhmm(cfg['open_hour']*60)}–{to_hhmm(cfg['close_hour']*60)}.")
    if e <= s:
        raise ApiError(400, "End time must be after the start time.")
    if cfg["max_hours_per_booking"] and not elevated and (total_minutes or (e - s)) > cfg["max_hours_per_booking"] * 60:
        raise ApiError(400, f"Reservations are limited to {cfg['max_hours_per_booking']} hours.")
    if d == today and not cfg["allow_past_times"]:
        now = now_local(tz)
        if e <= now.hour * 60 + now.minute:
            raise ApiError(400, "That time window has already passed. An administrator can allow booking "
                                "earlier times today in Booking rules.")
    is_room = seat["type"] == "room"   # meeting rooms don't count toward a person's cube limits
    if cfg["max_upcoming_per_person"] and not elevated and not is_room:
        n = conn.execute("SELECT COUNT(*) FROM reservations WHERE user_id=? AND day>=? AND seat_id NOT IN (SELECT id FROM seats WHERE type='room')",
                         (user["id"], today.isoformat())).fetchone()[0]
        if n >= cfg["max_upcoming_per_person"]:
            who = user["first_name"] if guest else "You"
            raise ApiError(400, f"{who} can hold at most {cfg['max_upcoming_per_person']} upcoming reservations.")
    return dict(seat_id=seat_id, name=name, department=dept, user_id=user["id"], elevated=elevated, loc=loc, room=is_room,
                contact=(user.get("contact", "") if guest else ""),
                username=user["username"], notes=notes, day=d.isoformat(), start_min=s, end_min=e)


# ---------------------------------------------------------------------------
# HTTP handler
# ---------------------------------------------------------------------------
class Handler(SimpleHTTPRequestHandler):
    server_version = "CubicleHotel/2.0"

    def __init__(self, *a, **kw):
        super().__init__(*a, directory=STATIC_DIR, **kw)

    def log_message(self, fmt, *args):
        print("%s - %s" % (self.address_string(), fmt % args), flush=True)

    # ---------- helpers ----------
    def send_json(self, status, payload):
        self._responded = True
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def read_json(self, limit=20_000):
        length = int(self.headers.get("Content-Length") or 0)
        if length > limit:
            raise ApiError(413, "Request too large.")
        try:
            return json.loads(self.rfile.read(length) or b"{}")
        except json.JSONDecodeError:
            raise ApiError(400, "Invalid JSON.")

    def require_admin(self):
        user = self.require_user()
        if not user["is_admin"]:
            raise ApiError(403, "Administrators only.")
        return user

    def require_user(self, allow_must_change=False):
        tok = self.headers.get("X-Session-Token", "")
        if tok:
            with db() as conn:
                row = conn.execute(
                    "SELECT u.* FROM user_sessions s JOIN users u ON u.id=s.user_id "
                    "WHERE s.token=? AND s.expires>?", (tok, time.time())).fetchone()
            if row and not row["disabled"]:
                if row["must_change"] and not allow_must_change:
                    raise ApiError(403, "Set a new password before continuing.", must_change=True)
                return row
        raise ApiError(401, "Sign in to continue.", signin=True)

    def _new_session(self, conn, uid):
        tok = secrets.token_urlsafe(32)
        conn.execute("INSERT INTO user_sessions VALUES (?,?,?)", (tok, uid, time.time() + USER_SESSION_DAYS * 86400))
        conn.execute("UPDATE users SET last_login=? WHERE id=?", (now_local().isoformat(timespec="seconds"), uid))
        return tok

    def route(self, method):
        url = urlparse(self.path)
        q = {k: v[0] for k, v in parse_qs(url.query).items()}
        path = url.path.rstrip("/")
        try:
            # ----- public -----
            if method == "GET" and path == "/api/health":
                return self.send_json(200, {"ok": True, "version": APP_VERSION})
            if method == "GET" and path == "/api/config":
                return self.config()
            if method == "GET" and path == "/api/reservations":
                self.require_user()
                return self.list_range(q)
            m = re.fullmatch(r"/api/plan-image/([0-9a-f]{12})", path)
            if method == "GET" and m:
                self.require_user()
                return self.send_plan_image(m.group(1))
            if method == "GET" and path == "/api/book-for":
                return self.book_for(self.require_user())
            if method == "GET" and path == "/api/reservations/mine":
                return self.list_mine(self.require_user())
            if method == "POST" and path == "/api/reservations":
                return self.create(self.read_json(), self.require_user())
            m = re.fullmatch(r"/api/reservations/([0-9a-f-]{36})", path)
            if method == "DELETE" and m:
                return self.cancel(m.group(1), self.require_user())

            # ----- vehicles -----
            if method == "GET" and path == "/api/vehicles":
                return self.vehicles_day(q, self.require_user())
            if method == "GET" and path == "/api/vehicles/mine":
                return self.vehicle_trips_mine(self.require_user())
            if method == "POST" and path == "/api/vehicles/expenses":
                return self.admin_add_expense(self.read_json(), self.require_user())
            if method == "GET" and path == "/api/vehicles/record.pdf":
                return self.vehicle_record_pdf(q, self.require_user())
            if method == "GET" and path == "/api/vehicles/record":
                return self.vehicle_record(q, self.require_user())
            if method == "POST" and path == "/api/vehicles/trips":
                return self.vehicle_book(self.read_json(), self.require_user())
            m = re.fullmatch(r"/api/vehicles/trips/([0-9a-f]{16})(/pickup|/return)?", path)
            if m and method == "DELETE" and not m.group(2):
                return self.vehicle_cancel(m.group(1), self.require_user())
            if m and method == "POST" and m.group(2):
                return self.vehicle_checkpoint(m.group(1), m.group(2)[1:], self.read_json(), self.require_user())

            # ----- user accounts -----
            if method == "POST" and path == "/api/setup":
                return self.first_setup(self.read_json())
            if method == "POST" and path == "/api/auth/register":
                return self.register(self.read_json())
            if method == "POST" and path == "/api/auth/login":
                return self.user_login(self.read_json())
            if method == "POST" and path == "/api/auth/logout":
                return self.user_logout()
            if method == "GET" and path == "/api/auth/me":
                return self.send_json(200, {"user": user_public(self.require_user(allow_must_change=True))})
            if method == "POST" and path == "/api/auth/password":
                return self.change_password(self.read_json(), self.require_user(allow_must_change=True))

            # ----- admin -----
            if path.startswith("/api/admin/"):
                self.admin = self.require_admin()
                if method == "PUT" and path == "/api/admin/seats/bulk":
                    return self.admin_bulk_seats(self.read_json())
                m = re.fullmatch(r"/api/admin/seats/([A-Za-z0-9_-]{2,40})", path)
                if method == "PUT" and m:
                    return self.admin_update_seat(m.group(1), self.read_json())
                if method == "POST" and path == "/api/admin/orgs":
                    return self.admin_save_org(None, self.read_json())
                m = re.fullmatch(r"/api/admin/orgs/([0-9a-f]{12})", path)
                if method == "PUT" and m:
                    return self.admin_save_org(m.group(1), self.read_json())
                if method == "DELETE" and m:
                    return self.admin_delete_org(m.group(1))
                # ----- locations & floors -----
                if method == "POST" and path == "/api/admin/locations":
                    return self.admin_save_location(None, self.read_json())
                m = re.fullmatch(r"/api/admin/locations/([0-9a-f]{12})", path)
                if m and method == "PUT":
                    return self.admin_save_location(m.group(1), self.read_json())
                if m and method == "DELETE":
                    return self.admin_delete_location(m.group(1))
                m = re.fullmatch(r"/api/admin/locations/([0-9a-f]{12})/floors", path)
                if m and method == "POST":
                    return self.admin_save_floor(None, {**self.read_json(), "location_id": m.group(1)})
                m = re.fullmatch(r"/api/admin/floors/([0-9a-f]{12})/image", path)
                if m and method == "POST":
                    return self.admin_floor_image(m.group(1))
                if m and method == "DELETE":
                    return self.admin_floor_image(m.group(1), remove=True)
                m = re.fullmatch(r"/api/admin/floors/([0-9a-f]{12})/layout", path)
                if m and method == "PUT":
                    return self.admin_floor_layout(m.group(1), self.read_json(limit=600_000))
                m = re.fullmatch(r"/api/admin/floors/([0-9a-f]{12})", path)
                if m and method == "PUT":
                    return self.admin_save_floor(m.group(1), self.read_json())
                if m and method == "DELETE":
                    return self.admin_delete_floor(m.group(1))
                if path == "/api/admin/offices" and method == "POST":
                    return self.admin_add_office(self.read_json())
                if path == "/api/admin/offices" and method == "DELETE":
                    return self.admin_delete_office(q.get("path", ""))
                m = re.fullmatch(r"/api/admin/orgs/([0-9a-f]{12})/also", path)
                if method == "PUT" and m:
                    return self.admin_org_also(m.group(1), self.read_json())
                m = re.fullmatch(r"/api/admin/orgs/([0-9a-f]{12})/managers", path)
                if method == "PUT" and m:
                    return self.admin_org_managers(m.group(1), self.read_json())
                if method == "PUT" and path == "/api/admin/settings":
                    return self.admin_settings(self.read_json())
                if method == "POST" and path == "/api/admin/closures":
                    return self.admin_add_closure(self.read_json())
                m = re.fullmatch(r"/api/admin/closures/(\d{4}-\d{2}-\d{2})", path)
                if method == "DELETE" and m:
                    return self.admin_del_closure(m.group(1), q.get("location_id", ""))
                if method == "GET" and path == "/api/admin/reservations":
                    return self.admin_reservations(q)
                m = re.fullmatch(r"/api/admin/reservations/([0-9a-f-]{36})", path)
                if method == "DELETE" and m:
                    return self.admin_cancel(m.group(1))
                if method == "GET" and path == "/api/admin/export.csv":
                    return self.admin_export(q)
                if method == "GET" and path == "/api/admin/usage":
                    return self.admin_usage(q)
                if method == "POST" and path == "/api/admin/vehicles":
                    return self.admin_save_vehicle(None, self.read_json())
                m = re.fullmatch(r"/api/admin/vehicles/([0-9a-f]{12})", path)
                if m and method == "PUT":
                    return self.admin_save_vehicle(m.group(1), self.read_json())
                if m and method == "DELETE":
                    return self.admin_delete_vehicle(m.group(1))
                if method == "GET" and path == "/api/admin/vehicles/trips":
                    return self.admin_vehicle_trips(q)
                if method == "GET" and path == "/api/admin/vehicles/expenses":
                    return self.admin_vehicle_expenses(q)
                if method == "POST" and path == "/api/admin/vehicles/expenses":
                    return self.admin_add_expense(self.read_json(), self.admin)
                m = re.fullmatch(r"/api/admin/vehicles/expenses/([0-9a-f]{16})", path)
                if m and method == "DELETE":
                    with _db_lock, db() as conn:
                        conn.execute("DELETE FROM vexpenses WHERE id=?", (m.group(1),))
                    return self.send_json(200, {"ok": True})
                if method == "GET" and path == "/api/admin/vehicles/fuel-report.xlsx":
                    return self.admin_fuel_report(q)
                if method == "GET" and path == "/api/admin/vehicles/records":
                    return self.admin_vehicle_records(q)
                if method == "POST" and path == "/api/admin/vehicles/trips/delete":
                    return self.admin_delete_trips(self.read_json())
                if method == "PUT" and path == "/api/admin/vehicles/qr":
                    with _db_lock, db() as conn:
                        on = bool(self.read_json().get("on"))
                        conn.execute("INSERT OR REPLACE INTO settings VALUES ('vehicle_qr', ?)", ("1" if on else "0",))
                    return self.send_json(200, {"vehicle_qr": on})
                if method == "GET" and path == "/api/admin/users":
                    return self.admin_users()
                if method == "POST" and path == "/api/admin/users":
                    return self.admin_create_user(self.read_json())
                m = re.fullmatch(r"/api/admin/users/([0-9a-f]{16})/link-guests", path)
                if m and method == "POST":
                    return self.admin_link_guests(m.group(1))
                m = re.fullmatch(r"/api/admin/users/([0-9a-f]{16})(/reset)?", path)
                if m and method == "POST" and m.group(2):
                    return self.admin_reset_password(m.group(1), self.read_json())
                if m and method == "PUT" and not m.group(2):
                    return self.admin_update_user(m.group(1), self.read_json())
                if m and method == "DELETE" and not m.group(2):
                    return self.admin_delete_user(m.group(1))
            if path.startswith("/api/"):
                raise ApiError(404, "Not found.")
        except ApiError as e:
            return self.send_json(e.status, {"error": e.message, **e.extra})
        except Exception as e:  # pragma: no cover
            print("ERROR", repr(e), flush=True)
            return self.send_json(500, {"error": "Unexpected server error."})
        return None  # fall through to static

    # ---------- public endpoints ----------
    def config(self):
        # Signed-out visitors only get what the sign-in / sign-up / setup screens need.
        try:
            self.require_user()
        except ApiError:
            with db() as conn:
                cfg = get_settings(conn)
                needs_setup = not conn.execute("SELECT 1 FROM users WHERE is_admin=1 AND disabled=0").fetchone()
                orgs = [{"name": o["name"], "color": o["color"]} for o in org_list(conn)]
            return self.send_json(200, {
                "public": True, "needs_setup": needs_setup, "organizations": orgs,
                "settings": {"site_name": cfg["site_name"], "allow_self_registration": cfg["allow_self_registration"]}})
        with db() as conn:
            cfg = get_settings(conn)
            seats = [seat_dict(r) for r in conn.execute(
                "SELECT s.*, (SELECT group_concat(org_id) FROM seat_orgs WHERE seat_id=s.id) AS also_orgs FROM seats s ORDER BY s.sort")]
            orgs = org_list(conn, with_managers=True)
            locations = location_list(conn)
            for l in locations:   # each building's effective rules, plus its own "today"/"now"
                ls = get_settings(conn, l["id"])
                l["settings"] = ls; l["custom"] = sorted(location_overrides(conn, l["id"]))
                l["open"], l["close"] = to_hhmm(ls["open_hour"] * 60), to_hhmm(ls["close_hour"] * 60)
                l["today"] = today_local(ls["timezone"]).isoformat()
                l["now"] = now_local(ls["timezone"]).isoformat(timespec="minutes")
            needs_setup = not conn.execute("SELECT 1 FROM users WHERE is_admin=1 AND disabled=0").fetchone()
            closures = [dict(r) for r in conn.execute(
                "SELECT day, location_id, reason FROM closures2 WHERE day>=? ORDER BY day, location_id",
                ((today_local() - timedelta(days=31)).isoformat(),))]
        self.send_json(200, {
            "settings": cfg, "open": to_hhmm(cfg["open_hour"] * 60),
            "close": to_hhmm(cfg["close_hour"] * 60), "slot_minutes": cfg["slot_minutes"],
            "max_days_ahead": cfg["max_days_ahead"], "today": today_local().isoformat(),
            "now": now_local().isoformat(timespec="minutes"), "timezone": cfg["timezone"],
            "seats": seats, "closures": closures, "organizations": orgs, "locations": locations, "offices": office_list(conn),
            "vehicles": conn.execute("SELECT COUNT(*) FROM vehicles").fetchone()[0],
            "vehicle_qr": (conn.execute("SELECT value FROM settings WHERE key='vehicle_qr'").fetchone() or ["0"])[0] == "1",
            "needs_setup": needs_setup})

    def list_range(self, q):
        start = parse_day(q.get("from") or q.get("date") or today_local().isoformat())
        end = parse_day(q.get("to") or start.isoformat())
        if end < start or (end - start).days > 62:
            raise ApiError(400, "Invalid date range.")
        with db() as conn:
            rows = conn.execute(
                "SELECT * FROM reservations WHERE day BETWEEN ? AND ? ORDER BY day, seat_id, start_min",
                (start.isoformat(), end.isoformat())).fetchall()
        self.send_json(200, {"from": start.isoformat(), "to": end.isoformat(),
                             "reservations": [row_public(r) for r in rows]})

    def list_mine(self, user):
        with db() as conn:
            rows = conn.execute(
                "SELECT * FROM reservations WHERE (user_id=? OR booked_by_id=?) AND day>=? ORDER BY day, start_min",
                (user["id"], user["id"], today_local().isoformat())).fetchall()
        out = []
        for r in rows:
            d = row_public(r, True)
            d["for_other"] = r["user_id"] != user["id"]   # I booked this for someone else
            out.append(d)
        self.send_json(200, {"reservations": out})

    def book_for(self, user):
        with db() as conn:
            people = [person_public(r) for r in bookable_people(conn, user)]
            orgs = guest_orgs(conn, user)
            names = {o["name"].lower() for o in orgs}
            guests, seen = [], set()
            if orgs:   # names used before, newest first, so recurring people stay consistent
                for r in conn.execute("SELECT name, department, email FROM reservations WHERE user_id LIKE 'guest:%' "
                                      "ORDER BY created_at DESC LIMIT 2000"):
                    k = r["name"].lower()
                    if k in seen or (r["department"] or "").lower() not in names:
                        continue
                    seen.add(k)
                    guests.append({"name": r["name"], "org": r["department"] or "", "contact": r["email"] or ""})
        self.send_json(200, {"people": people, "guest_orgs": [{"id": o["id"], "name": o["name"]} for o in orgs],
                             "guests": guests[:300]})

    def create(self, payload, user):
        with _db_lock, db() as conn:
            target, booker = user, None
            fid = str(payload.get("for_user_id") or "").strip()
            if fid == GUEST:
                target, booker = guest_person(conn, user, payload), user
            elif fid and fid != user["id"]:
                allowed = {r["id"]: r for r in bookable_people(conn, user)}
                if fid not in allowed:
                    raise ApiError(403, "You can only book for members of the divisions you manage.")
                target, booker = allowed[fid], user
            # the person it's for: their membership and limits apply, unless an admin is booking
            end = str(payload.get("end", "")).strip()
            overnight = end.endswith("+1")
            if overnight:
                # e.g. Mids 23:00 -> 07:00: one booking tonight until midnight, one tomorrow from midnight
                end = end[:-2]
                if not TIME_RE.match(end) or not TIME_RE.match(str(payload.get("start", ""))):
                    raise ApiError(400, "Please choose a start and end time.")
                cfg = get_settings(conn, seat_location(conn, canon_seat(conn, payload.get("seat_id", ""))))
                if cfg["open_hour"] != 0 or cfg["close_hour"] != 24:
                    raise ApiError(400, "Overnight bookings need the floor open around the clock. An administrator "
                                        "can set Opens at 12:00 AM and Closes at midnight in Booking rules.")
                total = (1440 - to_min(payload["start"])) + to_min(end)
                nxt = (parse_day(payload.get("date", "")) + timedelta(days=1)).isoformat()
                parts = [validate_booking(conn, {**payload, "end": "24:00"}, target, full_booker(user), total),
                         validate_booking(conn, {**payload, "date": nxt, "start": "00:00", "end": end}, target,
                                          full_booker(user), total, continuation=True)]
            else:
                parts = [validate_booking(conn, payload, target, by_admin=full_booker(user))]
            for b in parts:
                self._check_free(conn, b, target, booker)
            self._own_org_first(conn, parts, target, booker, payload)
            link = str(uuid.uuid4()) if len(parts) > 1 else None
            ids = []
            for b in parts:
                ids.append(self._insert_booking(conn, b, booker, link))
            row = conn.execute("SELECT * FROM reservations WHERE id=?", (ids[0],)).fetchone()
            out = row_public(row, True)
            if link:
                last = conn.execute("SELECT * FROM reservations WHERE id=?", (ids[-1],)).fetchone()
                out["end"] = to_hhmm(last["end_min"]); out["overnight"] = True; out["end_date"] = last["day"]
        self.send_json(201, {"reservation": out})

    def _own_org_first(self, conn, parts, target, booker, payload):
        """Primary organization first: if the person's own organization has a cube free for the whole
        window, say so before they take another organization's cube or an unassigned one.
        Suggest = they can confirm and go ahead; Require = refused (an admin/booking agent booking
        for them can still go ahead)."""
        mode = get_settings(conn, parts[0].get("loc"))["own_org_first"]
        if parts[0].get("room"):   # applies to cubes, not meeting rooms
            return
        if not mode or full_booker(target) or not (target["org"] or "").strip():
            return
        own = conn.execute("SELECT id, name FROM organizations WHERE name=? COLLATE NOCASE", (target["org"].strip(),)).fetchone()
        seat = conn.execute("SELECT org_id FROM seats WHERE id=?", (parts[0]["seat_id"],)).fetchone()
        if not own or (seat and seat["org_id"] == own["id"]):
            return
        free = []
        for r in conn.execute("SELECT id FROM seats WHERE status='shared' AND org_id=? AND type!='room' ORDER BY id", (own["id"],)):
            if all(not conn.execute("SELECT 1 FROM reservations WHERE seat_id=? AND day=? AND start_min<? AND end_min>?",
                                    (r["id"], b["day"], b["end_min"], b["start_min"])).fetchone() for b in parts):
                free.append(r["id"])
        if not free:
            return
        overridable = mode == 1 or (booker is not None and full_booker(booker))
        if overridable and payload.get("confirm_outside"):
            return
        b0, bl = parts[0], parts[-1]
        t12 = lambda m: "midnight" if m in (0, 1440) else f"{(m // 60) % 12 or 12}:{m % 60:02d} {'AM' if m < 720 else 'PM'}"
        when = f"{t12(b0['start_min'])}–{t12(bl['end_min'])}" + (" (next day)" if len(parts) > 1 else "")
        who = "Your" if booker is None else f"{target['first_name']}'s"
        n = len(free)
        msg = (f"{who} division ({own['name']}) has {n} cube{'s' if n != 1 else ''} free for {when}: "
               f"{', '.join(dn(x) for x in free)}. ")
        msg += ("Please book one of those first." if not overridable else "Book one of those, or confirm to book this one anyway.")
        raise ApiError(409, msg, own_org_free=[dn(x) for x in free], own_org_ids=free, own_org=own["name"],
                       can_override=overridable)

    def _check_free(self, conn, b, target, booker):
        clash = conn.execute(
            "SELECT start_min, end_min FROM reservations "
            "WHERE seat_id=? AND day=? AND start_min<? AND end_min>?",
            (b["seat_id"], b["day"], b["end_min"], b["start_min"])).fetchone()
        if clash:
            # Overlap only: back-to-back bookings (e.g. 09–12 then 12–17) are allowed.
            cfg = get_settings(conn, b.get("loc"))
            taken = conn.execute("SELECT start_min, end_min FROM reservations WHERE seat_id=? AND day=? "
                                 "ORDER BY start_min", (b["seat_id"], b["day"])).fetchall()
            gaps, cur = [], cfg["open_hour"] * 60
            for t in taken:
                if t["start_min"] > cur:
                    gaps.append(f"{to_hhmm(cur)}–{to_hhmm(t['start_min'])}")
                cur = max(cur, t["end_min"])
            if cur < cfg["close_hour"] * 60:
                gaps.append(f"{to_hhmm(cur)}–{to_hhmm(cfg['close_hour'] * 60)}")
            free = f" Still free that day: {', '.join(gaps)}." if gaps else " It's fully booked that day."
            raise ApiError(409, f"{dn(b['seat_id'])} is already reserved "
                           f"{to_hhmm(clash['start_min'])}–{to_hhmm(clash['end_min'])}.{free}")
        # one cube at a time per person; meeting rooms are separate (a person can hold a cube and a room)
        dup = None if (get_settings(conn, b.get("loc"))["allow_multiple_per_person"] or b["elevated"] or b.get("room")) else conn.execute(
            "SELECT seat_id, start_min, end_min FROM reservations "
            "WHERE user_id=? AND day=? AND start_min<? AND end_min>? AND seat_id NOT IN (SELECT id FROM seats WHERE type='room')",
            (b["user_id"], b["day"], b["end_min"], b["start_min"])).fetchone()
        if dup:
            who = f"{target['first_name']} already has" if booker else "You already have"
            raise ApiError(409, f"{who} {dn(dup['seat_id'])} booked "
                           f"{to_hhmm(dup['start_min'])}–{to_hhmm(dup['end_min'])} that day.")

    def _insert_booking(self, conn, b, booker, link):
        rid = str(uuid.uuid4())
        conn.execute(
            "INSERT INTO reservations (id, seat_id, name, email, department, day, start_min, end_min, notes, "
            "created_at, user_id, username, booked_by_id, booked_by, link_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (rid, b["seat_id"], b["name"], b.get("contact", ""), b["department"], b["day"], b["start_min"], b["end_min"],
             b["notes"], now_local().isoformat(timespec="seconds"), b["user_id"], b["username"],
             booker["id"] if booker else None, booker["username"] if booker else None, link))
        if b["department"] and not b["user_id"].startswith("guest:"):  # remember an organization only if the account has none yet
            conn.execute("UPDATE users SET org=? WHERE id=? AND COALESCE(org,'')=''", (b["department"], b["user_id"]))
        return rid

    def cancel(self, rid, user):
        with _db_lock, db() as conn:
            row = conn.execute("SELECT * FROM reservations WHERE id=?", (rid,)).fetchone()
            if not row:
                raise ApiError(404, "Reservation not found.")
            mine = row["user_id"] == user["id"] or row["booked_by_id"] == user["id"]
            if is_guest_row(row) and not mine:   # a guest booking: admins, agents, or a group admin of their organization
                mine = any(o["name"].lower() == (row["department"] or "").lower() for o in guest_orgs(conn, user))
            if not mine and not any(p["id"] == row["user_id"] for p in bookable_people(conn, user)):
                raise ApiError(403, "Only the person it's for, whoever booked it, or their group admin can cancel this reservation.")
            self._delete_linked(conn, row)
        self.send_json(200, {"cancelled": rid})

    @staticmethod
    def _delete_linked(conn, row):
        """Delete a reservation; for an overnight booking, both halves."""
        if row["link_id"]:
            return conn.execute("DELETE FROM reservations WHERE link_id=?", (row["link_id"],)).rowcount
        return conn.execute("DELETE FROM reservations WHERE id=?", (row["id"],)).rowcount

    # ---------- user accounts ----------
    def first_setup(self, p):
        """Create the first administrator. Only allowed while no active admin exists."""
        with _db_lock, db() as conn:
            if conn.execute("SELECT 1 FROM users WHERE is_admin=1 AND disabled=0").fetchone():
                raise ApiError(409, "Setup is already complete. Sign in instead.")
            first, last = clean_name(p.get("first_name"), "first name"), clean_name(p.get("last_name"), "last name")
            username = check_username(p.get("username"))
            pw = str(p.get("password", ""))
            check_new_password(pw)
            row = conn.execute("SELECT id FROM users WHERE username=?", (username,)).fetchone()
            if row:  # an existing user becomes the admin (e.g. all admins were removed outside the app)
                uid = row["id"]
                conn.execute("UPDATE users SET first_name=?, last_name=?, pw_hash=?, must_change=0, disabled=0, "
                             "is_admin=1 WHERE id=?", (first, last, hash_password(pw), uid))
            else:
                uid = secrets.token_hex(8)
                conn.execute("INSERT INTO users (id, username, first_name, last_name, org, pw_hash, must_change, "
                             "disabled, created_at, is_admin) VALUES (?,?,?,?,?,?,0,0,?,1)",
                             (uid, username, first, last, "", hash_password(pw),
                              now_local().isoformat(timespec="seconds")))
            tok = self._new_session(conn, uid)
            u = conn.execute("SELECT * FROM users WHERE id=?", (uid,)).fetchone()
        print(f"Administrator account '{username}' created.", flush=True)
        self.send_json(201, {"token": tok, "user": user_public(u)})

    def register(self, p):
        with _db_lock, db() as conn:
            if not get_settings(conn)["allow_self_registration"]:
                raise ApiError(403, "Self-registration is turned off. Ask an administrator to create your account.")
            first, last = clean_name(p.get("first_name"), "first name"), clean_name(p.get("last_name"), "last name")
            username = check_username(p.get("username"))
            pw = str(p.get("password", ""))
            check_new_password(pw)
            if conn.execute("SELECT 1 FROM users WHERE username=?", (username,)).fetchone():
                raise ApiError(409, f"The username {username} is taken. Add a number, e.g. {username}2.")
            uid = secrets.token_hex(8)
            conn.execute("INSERT INTO users (id, username, first_name, last_name, org, pw_hash, must_change, disabled, "
                         "created_at) VALUES (?,?,?,?,?,?,0,0,?)",
                         (uid, username, first, last, str(p.get("org", "")).strip()[:80], hash_password(pw),
                          now_local().isoformat(timespec="seconds")))
            tok = self._new_session(conn, uid)
            row = conn.execute("SELECT * FROM users WHERE id=?", (uid,)).fetchone()
        self.send_json(201, {"token": tok, "user": user_public(row)})

    def user_login(self, p):
        username = str(p.get("username", "")).strip()
        pw = str(p.get("password", ""))
        key, now = username.lower(), time.time()
        fails = _login_fails.get(key)
        if fails and fails[1] > now:
            raise ApiError(429, f"Too many attempts. Try again in {int((fails[1] - now) // 60) + 1} minute(s).")
        time.sleep(0.25)
        with _db_lock, db() as conn:
            row = conn.execute("SELECT * FROM users WHERE username=?", (username,)).fetchone()
            if not row or not check_password(pw, row["pw_hash"]):
                cnt = (fails[0] if fails else 0) + 1
                _login_fails[key] = [cnt, now + 300 if cnt >= 5 else 0]
                raise ApiError(401, "Incorrect username or password.")
            if row["disabled"]:
                raise ApiError(403, "This account is disabled. Contact an administrator.")
            _login_fails.pop(key, None)
            tok = self._new_session(conn, row["id"])
        self.send_json(200, {"token": tok, "user": user_public(row)})

    def user_logout(self):
        tok = self.headers.get("X-Session-Token", "")
        with db() as conn:
            conn.execute("DELETE FROM user_sessions WHERE token=?", (tok,))
        self.send_json(200, {"ok": True})

    def change_password(self, p, user):
        new = str(p.get("new_password", ""))
        if not user["must_change"] and not check_password(str(p.get("current_password", "")), user["pw_hash"]):
            raise ApiError(400, "Your current password is incorrect.")
        check_new_password(new)
        if check_password(new, user["pw_hash"]):
            raise ApiError(400, "Choose a password different from the current one.")
        tok = self.headers.get("X-Session-Token", "")
        with _db_lock, db() as conn:
            conn.execute("UPDATE users SET pw_hash=?, must_change=0 WHERE id=?", (hash_password(new), user["id"]))
            # sign out other devices
            conn.execute("DELETE FROM user_sessions WHERE user_id=? AND token<>?", (user["id"], tok))
            row = conn.execute("SELECT * FROM users WHERE id=?", (user["id"],)).fetchone()
        self.send_json(200, {"user": user_public(row)})

    # ---------- admin endpoints ----------
    # ----- spaces (single + bulk share one code path) -----
    @staticmethod
    def _seat_changes(conn, ids, p):
        """Validate requested changes; return list of (sid, new_values) and conflict count."""
        if not ids:
            raise ApiError(400, "Select at least one space.")
        if "status" in p and p["status"] not in ("shared", "assigned", "out_of_service"):
            raise ApiError(400, "Status must be shared, assigned or out_of_service.")
        if "org_id" in p and p["org_id"]:
            if not conn.execute("SELECT 1 FROM organizations WHERE id=?", (p["org_id"],)).fetchone():
                raise ApiError(400, "Unknown division.")
        new_unit = valid_unit(conn, p["unit"]) if "unit" in p else None
        today = today_local().isoformat()
        plan, conflicts = [], 0
        for sid in ids:
            row = conn.execute("SELECT * FROM seats WHERE id=?", (sid,)).fetchone()
            if not row:
                raise ApiError(404, f"Unknown space {dn(sid)}.")
            status = p.get("status", row["status"])
            assigned_to = str(p.get("assigned_to", row["assigned_to"] or "")).strip()[:80]
            assigned_uid = row["assigned_user_id"]
            if "assigned_user_id" in p:
                assigned_uid = p["assigned_user_id"] or None
                if assigned_uid:  # assigned to a user account: label follows their name
                    u = conn.execute("SELECT first_name, last_name FROM users WHERE id=?", (assigned_uid,)).fetchone()
                    if not u:
                        raise ApiError(400, "That user no longer exists.")
                    assigned_to = f"{u['first_name']} {u['last_name']}"
                    if "status" not in p:
                        status = "assigned"
            note = str(p.get("note", row["note"] or "")).strip()[:200]
            org_id = (p.get("org_id") or None) if "org_id" in p else row["org_id"]
            unit = row["unit"] if "unit" in row.keys() else ""
            if new_unit is not None:
                unit = new_unit
                # moving a space to another bureau / directorate / office takes it away from a division outside it
                if org_id and not in_unit(unit, (conn.execute("SELECT office FROM organizations WHERE id=?", (org_id,)).fetchone() or {"office": ""})["office"]):
                    org_id = None
            elif "org_id" in p and org_id:
                # a division taking a space: it sits in that division's office
                office = conn.execute("SELECT office FROM organizations WHERE id=?", (org_id,)).fetchone()["office"]
                if office and not in_unit(unit, office):
                    unit = office
            # a space can be assigned before the person is known; the name can be added later
            if status != "shared":  # non-shared spaces can't keep future bookings
                conflicts += conn.execute(
                    "SELECT COUNT(*) FROM reservations WHERE seat_id=? AND day>=?", (sid, today)).fetchone()[0]
            keep = status == "assigned"
            plan.append((sid, status, assigned_to if keep else "", note, org_id, assigned_uid if keep else None, unit))
        return plan, conflicts

    @staticmethod
    def _apply_seat_changes(conn, plan):
        today, cancelled = today_local().isoformat(), 0
        for sid, status, assigned_to, note, org_id, assigned_uid, unit in plan:
            if status != "shared":
                cancelled += conn.execute(
                    "DELETE FROM reservations WHERE seat_id=? AND day>=?", (sid, today)).rowcount
            conn.execute("UPDATE seats SET status=?, assigned_to=?, note=?, org_id=?, assigned_user_id=?, unit=? WHERE id=?",
                         (status, assigned_to, note, org_id, assigned_uid, unit, sid))
        return cancelled

    def admin_update_seat(self, sid, p):
        with _db_lock, db() as conn:
            plan, conflicts = self._seat_changes(conn, [sid], p)
            if conflicts and not p.get("cancel_conflicts"):
                raise ApiError(409, f"{dn(sid)} has {conflicts} upcoming reservation(s).", conflicts=conflicts)
            cancelled = self._apply_seat_changes(conn, plan)
            row = conn.execute("SELECT * FROM seats WHERE id=?", (sid,)).fetchone()
        self.send_json(200, {"seat": seat_dict(row), "cancelled": cancelled})

    def admin_bulk_seats(self, p):
        changes = {k: p[k] for k in ("status", "assigned_to", "note", "org_id", "unit") if k in p}
        if not changes:
            raise ApiError(400, "Nothing to change.")
        with _db_lock, db() as conn:
            ids = [canon_seat(conn, i) for i in p.get("ids", [])][:100]
            plan, conflicts = self._seat_changes(conn, ids, changes)
            if conflicts and not p.get("cancel_conflicts"):
                raise ApiError(409, f"The selected spaces have {conflicts} upcoming reservation(s).", conflicts=conflicts)
            cancelled = self._apply_seat_changes(conn, plan)
        self.send_json(200, {"updated": len(plan), "cancelled": cancelled})

    # ----- organizations -----
    def admin_save_org(self, oid, p):
        clean = lambda k, n: re.sub(r"\s+", " ", str(p.get(k, "")).strip())[:n]
        office, org, tag = clean("office", 40), clean("org", 30), clean("tag", 30)
        # bureau / directorate / office given separately: the path DT/EI/NT is built from them
        levels = [clean("bureau", 20), clean("directorate", 20), clean("ofc", 20)]
        if any(k in p for k in ("bureau", "directorate", "ofc")):
            if any("/" in x for x in levels):
                raise ApiError(400, "Bureau, directorate and office can't contain a slash.")
            office = "/".join(x for x in levels if x)
        office_given = any(k in p for k in ("bureau", "directorate", "ofc", "office"))
        if org and ("-" in org or "–" in org):
            raise ApiError(400, "A division code can't contain a dash.")
        name = leaf_name(org, tag) if org else str(p.get("name", "")).strip()[:40]
        color = str(p.get("color", "#3f72c0")).strip()
        if tag and not org:
            raise ApiError(400, "Choose the division this team belongs to.")
        if not name:
            raise ApiError(400, "Enter a division name.")
        if not HEX_RE.match(color):
            raise ApiError(400, "Pick a color.")
        with _db_lock, db() as conn:
            clash = conn.execute("SELECT name FROM organizations WHERE name=? COLLATE NOCASE AND id<>?",
                                 (name, oid or "")).fetchone()
            if clash:
                raise ApiError(409, f"{clash['name']} already exists.")
            if office_given and office and not tag:
                known = conn.execute("SELECT path FROM offices WHERE path=? COLLATE NOCASE", (office,)).fetchone()
                if not known:
                    raise ApiError(400, f"{office} isn't in the list of offices. Add it with New office first.")
                office = known["path"]
            org = org or name
            if oid:
                old = conn.execute("SELECT * FROM organizations WHERE id=?", (oid,)).fetchone()
                if not old:
                    raise ApiError(404, "Division not found.")
                lv = [x for x in office.split("/")] + ["", "", ""]
                conn.execute("UPDATE organizations SET color=?, office=?, org=?, tag=?, bureau=?, dir=?, ofc=? WHERE id=?",
                             (color, office, org, tag, lv[0], lv[1], "/".join(x for x in lv[2:] if x), oid))
                rename_org_row(conn, oid, old["name"], name)
                # renaming an organization or moving it to another directorate carries its tags along
                old_org = old["org"] or old["name"]
                if not old["tag"] and not tag and (old_org != org or (old["office"] or "") != office):
                    for t in conn.execute("SELECT * FROM organizations WHERE org=? COLLATE NOCASE AND tag<>'' AND id<>?", (old_org, oid)).fetchall():
                        conn.execute("UPDATE organizations SET org=?, office=?, bureau=?, dir=?, ofc=? WHERE id=?",
                                     (org, office, lv[0], lv[1], "/".join(x for x in lv[2:] if x), t["id"]))
                        rename_org_row(conn, t["id"], t["name"], leaf_name(org, t["tag"]))
            else:
                oid = uuid.uuid4().hex[:12]
                n = conn.execute("SELECT COALESCE(MAX(sort),0)+1 FROM organizations").fetchone()[0]
                if tag:   # a tag sits under its organization: same directorate, and the organization itself exists too
                    base = conn.execute("SELECT * FROM organizations WHERE org=? COLLATE NOCASE ORDER BY tag<>'' LIMIT 1", (org,)).fetchone()
                    if base:
                        office, org = office or base["office"], base["org"] or org
                        name = leaf_name(org, tag)
                    elif not conn.execute("SELECT 1 FROM organizations WHERE name=? COLLATE NOCASE", (org,)).fetchone():
                        lv = [x for x in office.split("/")] + ["", "", ""]
                        conn.execute("INSERT INTO organizations (id, name, color, sort, office, org, tag, bureau, dir, ofc) VALUES (?,?,?,?,?,?,?,?,?,?)",
                                     (uuid.uuid4().hex[:12], org, "#475569", n, office, org, "", lv[0], lv[1], "/".join(x for x in lv[2:] if x)))
                lv = [x for x in office.split("/")] + ["", "", ""]
                conn.execute("INSERT INTO organizations (id, name, color, sort, office, org, tag, bureau, dir, ofc) VALUES (?,?,?,?,?,?,?,?,?,?)",
                             (oid, name, color, n + 1, office, org, tag, lv[0], lv[1], "/".join(x for x in lv[2:] if x)))
            orgs = org_list(conn)
        self.send_json(200, {"id": oid, "organizations": orgs})

    # ----- locations & floors -----
    def admin_save_location(self, lid, p):
        name = str(p.get("name", "")).strip()[:60]
        if not name:
            raise ApiError(400, "Enter a location name.")
        with _db_lock, db() as conn:
            if conn.execute("SELECT 1 FROM locations WHERE name=? COLLATE NOCASE AND id<>?", (name, lid or "")).fetchone():
                raise ApiError(409, f"There's already a location called {name}.")
            if lid:
                if not conn.execute("UPDATE locations SET name=? WHERE id=?", (name, lid)).rowcount:
                    raise ApiError(404, "Location not found.")
                if "move" in p:   # -1 up / +1 down
                    self._move(conn, "locations", lid, int(p["move"]))
            else:
                lid = secrets.token_hex(6)
                n = conn.execute("SELECT COALESCE(MAX(sort), 0) + 1 FROM locations").fetchone()[0]
                conn.execute("INSERT INTO locations (id, name, sort) VALUES (?,?,?)", (lid, name, n))
                conn.execute("INSERT INTO floors (id, location_id, name, sort, plan) VALUES (?,?,?,?,?)", (secrets.token_hex(6), lid, "Floor 1", 1, None))
            out = location_list(conn)
        self.send_json(200, {"id": lid, "locations": out})

    def admin_delete_location(self, lid):
        with _db_lock, db() as conn:
            n = conn.execute("SELECT COUNT(*) FROM seats s JOIN floors f ON f.id=s.floor_id WHERE f.location_id=?", (lid,)).fetchone()[0]
            if n:
                raise ApiError(400, f"This location still has {n} space(s). Remove its floors' spaces first.")
            if conn.execute("SELECT COUNT(*) FROM locations").fetchone()[0] <= 1:
                raise ApiError(400, "There must be at least one location.")
            conn.execute("DELETE FROM floors WHERE location_id=?", (lid,))
            if not conn.execute("DELETE FROM locations WHERE id=?", (lid,)).rowcount:
                raise ApiError(404, "Location not found.")
            out = location_list(conn)
        self.send_json(200, {"locations": out})

    def admin_save_floor(self, fid, p):
        name = str(p.get("name", "")).strip()[:40]
        if not name:
            raise ApiError(400, "Enter a floor name, e.g. Floor 1.")
        with _db_lock, db() as conn:
            if fid:
                row = conn.execute("SELECT * FROM floors WHERE id=?", (fid,)).fetchone()
                if not row:
                    raise ApiError(404, "Floor not found.")
                lid = row["location_id"]
            else:
                lid = p.get("location_id")
                if not conn.execute("SELECT 1 FROM locations WHERE id=?", (lid,)).fetchone():
                    raise ApiError(404, "Location not found.")
            if conn.execute("SELECT 1 FROM floors WHERE location_id=? AND name=? COLLATE NOCASE AND id<>?",
                            (lid, name, fid or "")).fetchone():
                raise ApiError(409, f"This location already has a floor called {name}.")
            if fid:
                conn.execute("UPDATE floors SET name=? WHERE id=?", (name, fid))
                if "move" in p:
                    self._move(conn, "floors", fid, int(p["move"]), "location_id=?", (lid,))
            else:
                fid = secrets.token_hex(6)
                n = conn.execute("SELECT COALESCE(MAX(sort), 0) + 1 FROM floors WHERE location_id=?", (lid,)).fetchone()[0]
                conn.execute("INSERT INTO floors (id, location_id, name, sort, plan) VALUES (?,?,?,?,?)", (fid, lid, name, n, None))
            out = location_list(conn)
        self.send_json(200, {"id": fid, "locations": out})

    def admin_delete_floor(self, fid):
        with _db_lock, db() as conn:
            row = conn.execute("SELECT * FROM floors WHERE id=?", (fid,)).fetchone()
            if not row:
                raise ApiError(404, "Floor not found.")
            n = conn.execute("SELECT COUNT(*) FROM seats WHERE floor_id=?", (fid,)).fetchone()[0]
            if n or row["plan"] == "builtin":
                raise ApiError(400, f"This floor has {n} space(s) on its plan, so it can't be deleted.")
            conn.execute("DELETE FROM floors WHERE id=?", (fid,))
            out = location_list(conn)
        self.send_json(200, {"locations": out})

    # ----- floor plan images & layouts -----
    def admin_floor_image(self, fid, remove=False):
        with _db_lock, db() as conn:
            row = conn.execute("SELECT * FROM floors WHERE id=?", (fid,)).fetchone()
            if not row:
                raise ApiError(404, "Floor not found.")
            old = row["image"]
            if remove:
                conn.execute("UPDATE floors SET image=NULL WHERE id=?", (fid,))
                name = None
            else:
                ctype = (self.headers.get("Content-Type") or "").split(";")[0].strip().lower()
                if ctype not in IMAGE_TYPES:
                    raise ApiError(400, "Upload a PNG, JPG, WebP or GIF image of the floor.")
                length = int(self.headers.get("Content-Length") or 0)
                if not 0 < length <= 12_000_000:
                    raise ApiError(413, "That image is too large (12 MB at most).")
                data = self.rfile.read(length)
                os.makedirs(PLANS_DIR, exist_ok=True)
                name = f"{fid}-{secrets.token_hex(4)}.{IMAGE_TYPES[ctype]}"
                with open(os.path.join(PLANS_DIR, name), "wb") as fh:
                    fh.write(data)
                conn.execute("UPDATE floors SET image=? WHERE id=?", (name, fid))
            if old and old != name:
                try:
                    os.remove(os.path.join(PLANS_DIR, os.path.basename(old)))
                except OSError:
                    pass
            out = location_list(conn)
        self.send_json(200, {"locations": out})

    def send_plan_image(self, fid):
        with db() as conn:
            row = conn.execute("SELECT image FROM floors WHERE id=?", (fid,)).fetchone()
        path = os.path.join(PLANS_DIR, os.path.basename(row["image"])) if row and row["image"] else None
        if not path or not os.path.exists(path):
            raise ApiError(404, "No image for this floor.")
        ext = path.rsplit(".", 1)[-1]
        ctype = {v: k for k, v in IMAGE_TYPES.items()}.get(ext, "application/octet-stream")
        with open(path, "rb") as fh:
            body = fh.read()
        self._responded = True
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Cache-Control", "private, max-age=3600")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def admin_floor_layout(self, fid, p):
        """Save an editor layout. Cubes in it become the floor's spaces: new ones are created (shared),
        renumbered ones keep their bookings, and cubes removed from the layout are deleted."""
        try:
            width = max(400, min(6000, int(p.get("width") or 1200)))
            height = max(300, min(6000, int(p.get("height") or 800)))
        except (TypeError, ValueError):
            raise ApiError(400, "Invalid floor size.")
        items = p.get("items")
        if not isinstance(items, list) or len(items) > 800:
            raise ApiError(400, "Invalid layout.")
        num = lambda v: round(float(v), 1)
        with _db_lock, db() as conn:
            row = conn.execute("SELECT * FROM floors WHERE id=?", (fid,)).fetchone()
            if not row:
                raise ApiError(404, "Floor not found.")
            if row["plan"] == "builtin":
                raise ApiError(400, "This floor uses the original drawing and can't be edited here.")
            existing = {r["id"]: r for r in conn.execute("SELECT * FROM seats WHERE floor_id=?", (fid,))}
            clean, numbers, keep = [], set(), set()
            for it in items:
                if not isinstance(it, dict) or it.get("type") not in ("cube", "room", "corridor", "label"):
                    raise ApiError(400, "Invalid layout item.")
                try:
                    x, y, w, h = (num(it.get(k, 0)) for k in ("x", "y", "w", "h"))
                except (TypeError, ValueError):
                    raise ApiError(400, "Invalid layout item.")
                c = {"type": it["type"], "x": x, "y": y, "w": max(10, w), "h": max(10, h)}
                if it["type"] == "cube":
                    number = str(it.get("number", "")).strip()[:12]
                    if not number:
                        raise ApiError(400, "Every cube needs a number.")
                    if number.lower() in numbers:
                        raise ApiError(400, f"Cube number {number} is used twice on this floor.")
                    numbers.add(number.lower())
                    sid = it.get("seat_id") if it.get("seat_id") in existing else None
                    c.update(number=number, desk=it.get("desk") if it.get("desk") in ("top", "bottom", "left", "right") else "top",
                             ret=it.get("ret") if it.get("ret") in ("left", "right", "both", "top", "bottom") else "right", seat_id=sid)
                    if isinstance(it.get("room"), str) and it["room"].strip():   # a desk inside an office
                        c["room"] = it["room"].strip()[:24]
                else:
                    c["label"] = str(it.get("label", "")).strip()[:40]
                    if it["type"] == "room" and str(it.get("sub", "")).strip():
                        c["sub"] = str(it["sub"]).strip()[:40]
                    if it["type"] == "room" and isinstance(it.get("poly"), list) and 3 <= len(it["poly"]) <= 40:   # L-shaped / offset rooms
                        try:
                            c["poly"] = [[num(pt[0]), num(pt[1])] for pt in it["poly"]]
                        except (TypeError, ValueError, IndexError):
                            raise ApiError(400, "Invalid room shape.")
                    if it["type"] == "room":   # an office: its desks are cubes linked by rid; the office itself is never booked
                        try:
                            desks = max(0, min(8, int(it.get("desks") or 0)))
                        except (TypeError, ValueError):
                            desks = 0
                        if desks:
                            c["desks"] = desks
                            c["rid"] = str(it.get("rid") or "")[:24]
                            it = {**it, "bookable": False}
                    if it["type"] == "room" and it.get("bookable"):   # a meeting room people can reserve
                        if not c["label"]:
                            raise ApiError(400, "A bookable room needs a name.")
                        if c["label"].lower() in numbers:
                            raise ApiError(400, f"{c['label']} is used twice on this floor.")
                        numbers.add(c["label"].lower())
                        c.update(bookable=True, seat_id=it.get("seat_id") if it.get("seat_id") in existing else None)
                clean.append(c)
            removed = [sid for sid in existing if sid not in {c.get("seat_id") for c in clean}]
            upcoming = conn.execute(
                f"SELECT COUNT(*) FROM reservations WHERE day>=? AND seat_id IN ({','.join('?' * len(removed)) or 'NULL'})",
                (today_local().isoformat(), *removed)).fetchone()[0] if removed else 0
            if upcoming and not p.get("confirm_remove"):
                raise ApiError(409, f"Removing {len(removed)} cube(s) would cancel {upcoming} upcoming reservation(s).",
                               conflicts=upcoming, removed=len(removed))
            for sid in removed:
                conn.execute("DELETE FROM reservations WHERE seat_id=?", (sid,))
                conn.execute("DELETE FROM seats WHERE id=?", (sid,))
            sort0 = conn.execute("SELECT COALESCE(MAX(sort), 0) FROM seats").fetchone()[0]
            for i, c in enumerate(clean):
                if c["type"] != "cube" and not c.get("bookable"):
                    continue
                kind, number = ("workstation", c["number"]) if c["type"] == "cube" else ("room", c["label"])
                if c["seat_id"]:
                    conn.execute("UPDATE seats SET number=?, type=? WHERE id=?", (number, kind, c["seat_id"]))
                else:
                    c["seat_id"] = "S" + secrets.token_hex(5)
                    # a room ticked "people can reserve" is set up on purpose: open to everyone until given to a division
                    conn.execute("INSERT INTO seats(id,type,status,assigned_to,note,sort,floor_id,number,unit) VALUES (?,?,?,?,?,?,?,?,?)",
                                 (c["seat_id"], kind, "shared", "", "", sort0 + i + 1, fid, number, "*" if kind == "room" else ""))
            outline = []
            raw = p.get("outline") or []
            if isinstance(raw, list) and 3 <= len(raw) <= 400:
                try:
                    outline = [[num(pt[0]), num(pt[1])] for pt in raw]
                except (TypeError, ValueError, IndexError, KeyError):
                    raise ApiError(400, "Invalid floor outline.")
            layout = {"width": width, "height": height, "items": clean, "outline": outline,
                      "show_image": bool(p.get("show_image")), "image_opacity": max(0.05, min(1.0, float(p.get("image_opacity") or 0.35)))}
            conn.execute("UPDATE floors SET layout=?, plan=? WHERE id=?",
                         (json.dumps(layout), "drawn" if any(c["type"] == "cube" for c in clean) or clean else None, fid))
            out = location_list(conn)
        self.send_json(200, {"locations": out, "removed": len(removed)})

    @staticmethod
    def _move(conn, table, rid, step, where="1=1", args=()):
        ids = [r["id"] for r in conn.execute(f"SELECT id FROM {table} WHERE {where} ORDER BY sort, name COLLATE NOCASE", args)]
        i = ids.index(rid); j = max(0, min(len(ids) - 1, i + (1 if step > 0 else -1)))
        ids[i], ids[j] = ids[j], ids[i]
        for n, x in enumerate(ids, 1):
            conn.execute(f"UPDATE {table} SET sort=? WHERE id=?", (n, x))

    def admin_org_managers(self, oid, p):
        """Set who is a group admin for this organization (replaces the current list)."""
        ids = p.get("user_ids")
        if not isinstance(ids, list):
            raise ApiError(400, "Choose the group admins.")
        ids = {str(i) for i in ids}
        with _db_lock, db() as conn:
            if not conn.execute("SELECT 1 FROM organizations WHERE id=?", (oid,)).fetchone():
                raise ApiError(404, "Division not found.")
            users = conn.execute("SELECT id, manages_orgs FROM users").fetchall()
            known = {u["id"] for u in users}
            if ids - known:
                raise ApiError(400, "One of the selected people no longer exists. Reload and try again.")
            for u in users:
                cur = managed_org_ids(u)
                new = [x for x in cur if x != oid] + ([oid] if u["id"] in ids else [])
                if new != cur:
                    conn.execute("UPDATE users SET manages_orgs=? WHERE id=?", (json.dumps(new), u["id"]))
        self.send_json(200, {"managers": len(ids)})

    def admin_add_office(self, p):
        """Add an office to the list: bureau / directorate / office, e.g. DT / EI / IM."""
        parts = [re.sub(r"\s+", " ", str(p.get(k, "")).strip())[:20] for k in ("bureau", "directorate", "office")]
        if not all(parts):
            raise ApiError(400, "Choose a bureau and a directorate, and name the office.")
        if any("/" in x for x in parts):
            raise ApiError(400, "Names can't contain a slash.")
        path = "/".join(parts)
        with _db_lock, db() as conn:
            if conn.execute("SELECT 1 FROM offices WHERE path=? COLLATE NOCASE", (path,)).fetchone():
                raise ApiError(409, f"{path} is already in the list.")
            conn.execute("INSERT INTO offices VALUES (?)", (path,))
            offices = office_list(conn)
        self.send_json(200, {"office": path, "offices": offices})

    def admin_delete_office(self, path):
        with _db_lock, db() as conn:
            n = conn.execute("SELECT COUNT(*) FROM organizations WHERE office=? COLLATE NOCASE", (path,)).fetchone()[0]
            if n:
                raise ApiError(409, f"{path} still has {n} division(s) or team(s). Move them to another office first.")
            conn.execute("DELETE FROM offices WHERE path=? COLLATE NOCASE", (path,))
            offices = office_list(conn)
        self.send_json(200, {"offices": offices})

    def admin_org_also(self, oid, p):
        """Replace the spaces an organization can book besides its own."""
        ids = [str(x) for x in (p.get("seat_ids") or [])][:2000]
        with _db_lock, db() as conn:
            if not conn.execute("SELECT 1 FROM organizations WHERE id=?", (oid,)).fetchone():
                raise ApiError(404, "Division not found.")
            conn.execute("DELETE FROM seat_orgs WHERE org_id=?", (oid,))
            for sid in ids:
                sid = canon_seat(conn, sid)
                if conn.execute("SELECT 1 FROM seats WHERE id=? AND COALESCE(org_id,'')<>?", (sid, oid)).fetchone():
                    conn.execute("INSERT OR IGNORE INTO seat_orgs VALUES (?,?)", (sid, oid))
            orgs = org_list(conn)
        self.send_json(200, {"organizations": orgs})

    def admin_delete_org(self, oid):
        with _db_lock, db() as conn:
            n = conn.execute("UPDATE seats SET org_id=NULL WHERE org_id=?", (oid,)).rowcount
            if not conn.execute("DELETE FROM organizations WHERE id=?", (oid,)).rowcount:
                raise ApiError(404, "Division not found.")
            conn.execute("DELETE FROM seat_orgs WHERE org_id=?", (oid,))
            for u in conn.execute("SELECT id, extra_orgs FROM users WHERE extra_orgs LIKE ?", (f'%"{oid}"%',)).fetchall():
                conn.execute("UPDATE users SET extra_orgs=? WHERE id=?",
                             (json.dumps([x for x in extra_org_ids(u) if x != oid]), u["id"]))
            for u in conn.execute("SELECT id, manages_orgs FROM users WHERE manages_orgs LIKE ?", (f'%"{oid}"%',)).fetchall():
                conn.execute("UPDATE users SET manages_orgs=? WHERE id=?",
                             (json.dumps([x for x in managed_org_ids(u) if x != oid]), u["id"]))
            orgs = org_list(conn)
        self.send_json(200, {"removed": oid, "unassigned_spaces": n, "organizations": orgs})

    # ----- users -----
    def admin_link_guests(self, uid):
        """Move bookings made for a guest with this person's name onto their new account."""
        with _db_lock, db() as conn:
            u = conn.execute("SELECT * FROM users WHERE id=?", (uid,)).fetchone()
            if not u:
                raise ApiError(404, "User not found.")
            name = f"{u['first_name']} {u['last_name']}"
            n = conn.execute("UPDATE reservations SET user_id=?, username=?, name=? WHERE user_id=?",
                             (u["id"], u["username"], name, guest_id(name))).rowcount
        self.send_json(200, {"linked": n})

    def admin_users(self):
        today = today_local().isoformat()
        with db() as conn:
            rows = conn.execute(
                "SELECT u.*, (SELECT COUNT(*) FROM reservations r WHERE r.user_id=u.id AND r.day>=?) AS upcoming "
                "FROM users u ORDER BY u.username COLLATE NOCASE", (today,)).fetchall()
            guest_n = {r["user_id"]: (r["n"], r["up"]) for r in conn.execute(
                "SELECT user_id, COUNT(*) n, SUM(day>=?) up FROM reservations WHERE user_id LIKE 'guest:%' GROUP BY user_id", (today,))}
        self.send_json(200, {"me": self.admin["id"],
                             "users": [{**user_public(r), "disabled": bool(r["disabled"]), "upcoming": r["upcoming"],
                                        "created_at": r["created_at"], "last_login": r["last_login"] or "",
                                        "guest_bookings": (guest_n.get(guest_id(f"{r['first_name']} {r['last_name']}")) or (0, 0))[0],
                                        "guest_upcoming": (guest_n.get(guest_id(f"{r['first_name']} {r['last_name']}")) or (0, 0))[1] or 0}
                                       for r in rows]})

    def admin_create_user(self, p):
        first, last = clean_name(p.get("first_name"), "first name"), clean_name(p.get("last_name"), "last name")
        username = check_username_admin(p.get("username"))
        pw = str(p.get("password", "")).strip() or temp_password()
        check_new_password(pw)
        with _db_lock, db() as conn:
            if conn.execute("SELECT 1 FROM users WHERE username=?", (username,)).fetchone():
                raise ApiError(409, f"The username {username} is taken. Add a number, e.g. {username}2.")
            uid = secrets.token_hex(8)
            extra = clean_extra_orgs(conn, p.get("extra_orgs") or [])
            conn.execute("INSERT INTO users (id, username, first_name, last_name, org, pw_hash, must_change, disabled, "
                         "created_at, is_admin, can_book_any, books_for_all, extra_orgs, title) VALUES (?,?,?,?,?,?,1,0,?,?,?,?,?,?)",
                         (uid, username, first, last, str(p.get("org", "")).strip()[:80], hash_password(pw),
                          now_local().isoformat(timespec="seconds"),
                          *ROLES.get(p.get("role") or ("admin" if p.get("is_admin") else "user"), (0, 0, 0)), extra,
                          str(p.get("title", "")).strip()[:60]))
        self.send_json(201, {"id": uid, "username": username, "temp_password": pw})

    def admin_reset_password(self, uid, p):
        pw = str(p.get("password", "")).strip() or temp_password()
        check_new_password(pw)
        with _db_lock, db() as conn:
            row = conn.execute("SELECT username FROM users WHERE id=?", (uid,)).fetchone()
            if not row:
                raise ApiError(404, "User not found.")
            conn.execute("UPDATE users SET pw_hash=?, must_change=1 WHERE id=?", (hash_password(pw), uid))
            conn.execute("DELETE FROM user_sessions WHERE user_id=?", (uid,))
        _login_fails.pop(row["username"].lower(), None)
        self.send_json(200, {"username": row["username"], "temp_password": pw})

    def admin_update_user(self, uid, p):
        with _db_lock, db() as conn:
            row = conn.execute("SELECT * FROM users WHERE id=?", (uid,)).fetchone()
            if not row:
                raise ApiError(404, "User not found.")
            first = clean_name(p["first_name"], "first name") if "first_name" in p else row["first_name"]
            last = clean_name(p["last_name"], "last name") if "last_name" in p else row["last_name"]
            org = str(p.get("org", row["org"] or "")).strip()[:80]
            disabled = int(bool(p.get("disabled", row["disabled"])))
            extra = clean_extra_orgs(conn, p["extra_orgs"]) if "extra_orgs" in p else (row["extra_orgs"] or "[]")
            is_admin, can_any, for_all = int(row["is_admin"]), int(row["can_book_any"]), int(books_for_all(row))
            if "role" in p:
                if p["role"] not in ROLES:
                    raise ApiError(400, "Role must be user, any_space, booking_agent or admin.")
                is_admin, can_any, for_all = ROLES[p["role"]]
            elif "is_admin" in p:
                is_admin = int(bool(p["is_admin"]))
            if uid == self.admin["id"] and (disabled or not is_admin):
                raise ApiError(400, "You can't disable your own account or remove your own admin role.")
            if row["is_admin"] and (disabled or not is_admin):
                others = conn.execute("SELECT COUNT(*) FROM users WHERE is_admin=1 AND disabled=0 AND id<>?",
                                      (uid,)).fetchone()[0]
                if not others:
                    raise ApiError(400, "There must always be at least one active administrator.")
            title = str(p.get("title", row["title"] if "title" in row.keys() else "")).strip()[:60]
            conn.execute("UPDATE users SET first_name=?, last_name=?, org=?, disabled=?, is_admin=?, can_book_any=?, "
                         "books_for_all=?, extra_orgs=?, title=? WHERE id=?",
                         (first, last, org, disabled, is_admin, can_any, for_all, extra, title, uid))
            # cubes assigned to this person show their current name
            conn.execute("UPDATE seats SET assigned_to=? WHERE assigned_user_id=?", (f"{first} {last}", uid))
            if disabled:
                conn.execute("DELETE FROM user_sessions WHERE user_id=?", (uid,))
        self.send_json(200, {"ok": True})

    def admin_delete_user(self, uid):
        today = today_local().isoformat()
        with _db_lock, db() as conn:
            row = conn.execute("SELECT * FROM users WHERE id=?", (uid,)).fetchone()
            if not row:
                raise ApiError(404, "User not found.")
            if uid == self.admin["id"]:
                raise ApiError(400, "You can't delete your own account.")
            if row["is_admin"] and not conn.execute(
                    "SELECT 1 FROM users WHERE is_admin=1 AND disabled=0 AND id<>?", (uid,)).fetchone():
                raise ApiError(400, "There must always be at least one active administrator.")
            cancelled = conn.execute("DELETE FROM reservations WHERE user_id=? AND day>=?", (uid, today)).rowcount
            conn.execute("UPDATE seats SET assigned_user_id=NULL WHERE assigned_user_id=?", (uid,))  # keeps the name
            conn.execute("DELETE FROM user_sessions WHERE user_id=?", (uid,))
            conn.execute("DELETE FROM users WHERE id=?", (uid,))
        self.send_json(200, {"deleted": uid, "cancelled": cancelled})

    def admin_settings(self, p):
        clean = {}
        for k, v in p.items():
            if k == "shifts":
                clean[k] = clean_shifts(v)
                continue
            if k not in SETTING_RULES:
                continue
            typ, lo, hi = SETTING_RULES[k]
            if typ is int:
                try:
                    v = int(v)
                except (TypeError, ValueError):
                    raise ApiError(400, f"{k} must be a number.")
                if not lo <= v <= hi:
                    raise ApiError(400, f"{k} must be between {lo} and {hi}.")
            else:
                v = str(v).strip()
                if not lo <= len(v) <= hi:
                    raise ApiError(400, f"{k} must be {lo}–{hi} characters.")
                if k == "timezone" and not _valid_tz(v):
                    raise ApiError(400, f"{v} isn't a time zone I recognise. Pick one from the list.")
            clean[k] = v
        lid = p.get("location_id") or None
        with _db_lock, db() as conn:
            if lid:
                # one building: only the fields marked custom become overrides; the rest follow the defaults
                if not conn.execute("SELECT 1 FROM locations WHERE id=?", (lid,)).fetchone():
                    raise ApiError(404, "Building not found.")
                custom = [k for k in (p.get("custom") or []) if k in PER_BUILDING and k in clean]
                overrides = {k: clean[k] for k in custom}
                merged = {**get_settings(conn), **overrides}
            else:
                merged = {**get_settings(conn), **clean}
            if merged["close_hour"] <= merged["open_hour"]:
                raise ApiError(400, "Closing hour must be after opening hour.")
            if merged["slot_minutes"] not in (15, 30, 60):
                raise ApiError(400, "Time increment must be 15, 30 or 60 minutes.")
            if lid:
                conn.execute("UPDATE locations SET settings=? WHERE id=?", (json.dumps(overrides), lid))
            else:
                for k, v in clean.items():
                    conn.execute("INSERT OR REPLACE INTO settings VALUES (?,?)", (k, json.dumps(v)))
                if "timezone" in clean:
                    set_tz(clean["timezone"])
            cfg = get_settings(conn, lid)
        self.send_json(200, {"settings": cfg})

    def admin_add_closure(self, p):
        d = parse_day(p.get("date", ""))
        reason = str(p.get("reason", "")).strip()[:80]
        lid = str(p.get("location_id") or "")   # '' = all buildings
        with _db_lock, db() as conn:
            if lid and not conn.execute("SELECT 1 FROM locations WHERE id=?", (lid,)).fetchone():
                raise ApiError(404, "Building not found.")
            scope = ("SELECT r.id FROM reservations r WHERE r.day=?" if not lid else
                     "SELECT r.id FROM reservations r JOIN seats s ON s.id=r.seat_id JOIN floors f ON f.id=s.floor_id "
                     "WHERE r.day=? AND f.location_id=?")
            ids = [r["id"] for r in conn.execute(scope, (d.isoformat(), lid) if lid else (d.isoformat(),))]
            if ids and not p.get("cancel_conflicts"):
                raise ApiError(409, f"{len(ids)} reservation(s) exist on {d.isoformat()}" + (" in that building." if lid else "."), conflicts=len(ids))
            for rid in ids:
                conn.execute("DELETE FROM reservations WHERE id=?", (rid,))
            conn.execute("INSERT OR REPLACE INTO closures2 (day, location_id, reason) VALUES (?,?,?)", (d.isoformat(), lid, reason))
        self.send_json(201, {"closure": {"day": d.isoformat(), "location_id": lid, "reason": reason}, "cancelled": len(ids)})

    def admin_del_closure(self, day, lid=""):
        with _db_lock, db() as conn:
            conn.execute("DELETE FROM closures2 WHERE day=? AND location_id=?", (day, lid or ""))
        self.send_json(200, {"removed": day})

    @staticmethod
    def _scope(conn, q):
        """Seat ids for a building/floor filter (?location_id= / ?floor_id=), or None for everything."""
        if q.get("floor_id"):
            return [r["id"] for r in conn.execute("SELECT id FROM seats WHERE floor_id=?", (q["floor_id"],))]
        if q.get("location_id"):
            return [r["id"] for r in conn.execute(
                "SELECT s.id FROM seats s JOIN floors f ON f.id=s.floor_id WHERE f.location_id=?", (q["location_id"],))]
        return None

    def _admin_query(self, q):
        start = parse_day(q.get("from") or today_local().isoformat(), "from date")
        end = parse_day(q.get("to") or (start + timedelta(days=30)).isoformat(), "to date")
        if end < start:
            raise ApiError(400, "The end date is before the start date.")
        sql = "SELECT * FROM reservations WHERE day BETWEEN ? AND ?"
        args = [start.isoformat(), end.isoformat()]
        if q.get("seat"):
            sql += " AND seat_id=? COLLATE NOCASE"
            args.append(q["seat"].strip())
        if q.get("q"):
            sql += " AND (name LIKE ? OR email LIKE ? OR department LIKE ? OR username LIKE ?)"
            like = f"%{q['q']}%"
            args += [like, like, like, like]
        sql += " ORDER BY day, start_min, seat_id LIMIT 5000"
        with db() as conn:
            ids = self._scope(conn, q)
            if ids is not None:
                sql = sql.replace(" ORDER BY", f" AND seat_id IN ({','.join('?' * len(ids)) or 'NULL'}) ORDER BY")
                args += ids
            return start, end, conn.execute(sql, args).fetchall()

    def admin_reservations(self, q):
        start, end, rows = self._admin_query(q)
        self.send_json(200, {"from": start.isoformat(), "to": end.isoformat(),
                             "reservations": [row_public(r, True) for r in rows]})

    def admin_cancel(self, rid):
        with _db_lock, db() as conn:
            row = conn.execute("SELECT * FROM reservations WHERE id=?", (rid,)).fetchone()
            n = self._delete_linked(conn, row) if row else 0
        if not n:
            raise ApiError(404, "Reservation not found.")
        self.send_json(200, {"cancelled": rid})

    def admin_export(self, q):
        start, end, rows = self._admin_query(q)
        buf = io.StringIO()
        w = csv.writer(buf)
        w.writerow(["Date", "Location", "Floor", "Space", "Start", "End", "Hours", "Name", "Username", "Division", "Guest", "Contact", "Booked by", "Notes", "Booked at"])
        with db() as conn:
            where = {r["sid"]: (r["loc"] or "", r["floor"] or "", r["num"] or dn(r["sid"])) for r in conn.execute(
                "SELECT s.id sid, s.number num, f.name floor, l.name loc FROM seats s "
                "LEFT JOIN floors f ON f.id=s.floor_id LEFT JOIN locations l ON l.id=f.location_id")}
        for r in rows:
            loc, floor, num = where.get(r["seat_id"], ("", "", dn(r["seat_id"])))
            w.writerow([r["day"], loc, floor, num, to_hhmm(r["start_min"]), to_hhmm(r["end_min"]),
                        round((r["end_min"] - r["start_min"]) / 60, 2), r["name"], r["username"] or "",
                        r["department"] or "", "Yes" if is_guest_row(r) else "", r["email"] or "",
                        r["booked_by"] or "", r["notes"] or "", r["created_at"]])
        body = buf.getvalue().encode("utf-8-sig")
        self.send_response(200)
        self.send_header("Content-Type", "text/csv; charset=utf-8")
        self._responded = True
        self.send_header("Content-Disposition",
                         f'attachment; filename="reservations_{start}_{end}.csv"')
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    # ----- vehicles -----
    def vehicles_day(self, q, user):
        d = parse_day(q.get("date") or today_local().isoformat())
        with db() as conn:
            vs = conn.execute("SELECT * FROM vehicles ORDER BY sort, name").fetchall()
            names = {v["id"]: v["name"] for v in vs}
            trips = conn.execute("SELECT * FROM vtrips WHERE day=? ORDER BY start_min", (d.isoformat(),)).fetchall()
            checks = {v["id"]: vehicle_checks(conn, v["id"], today_local().isoformat()) for v in vs}
        self.send_json(200, {"date": d.isoformat(), "vehicles": [{**vehicle_public(v), **checks[v["id"]]} for v in vs],
                             "trips": [trip_public(t, user, names.get(t["vehicle_id"], "")) for t in trips],
                             "checklist": {"daily": [{"key": k, "label": l, "mechanic": m} for k, l, m in CHECK_DAILY],
                                           "weekly": [{"key": k, "label": l, "mechanic": m} for k, l, m in CHECK_WEEKLY]}})

    def vehicle_record(self, q, user):
        """A Daily Vehicle Use Record (OF 108): one driver, one vehicle, one day. Drivers get their own;
        administrators and booking agents can get anyone's."""
        d = parse_day(q.get("date", ""))
        uid = str(q.get("user_id") or user["id"])
        if uid != user["id"] and not (user["is_admin"] or books_for_all(user)):
            raise ApiError(403, "You can only open your own records.")
        with db() as conn:
            v = conn.execute("SELECT * FROM vehicles WHERE id=?", (str(q.get("vehicle_id", "")),)).fetchone()
            if not v:
                raise ApiError(404, "That vehicle no longer exists.")
            rows = conn.execute("SELECT * FROM vtrips WHERE vehicle_id=? AND day=? AND user_id=? ORDER BY start_min",
                                (v["id"], d.isoformat(), uid)).fetchall()
        viewer = user if uid == user["id"] else {**dict(user), "is_admin": 1}
        self.send_json(200, {"vehicle": vehicle_public(v), "date": d.isoformat(),
                             "trips": [trip_public(t, viewer, v["name"]) for t in rows],
                             "checklist": {"daily": [{"key": k, "label": l, "mechanic": m} for k, l, m in CHECK_DAILY],
                                           "weekly": [{"key": k, "label": l, "mechanic": m} for k, l, m in CHECK_WEEKLY]}})

    def vehicle_record_pdf(self, q, user):
        """The official OF 108 for one driver/vehicle/day: the saved copy once a trip has ended, filled live otherwise."""
        if not of108.available():
            raise ApiError(503, "The form filler isn't installed on this server. Update to the latest image.")
        d = parse_day(q.get("date", ""))
        uid, vid = str(q.get("user_id") or user["id"]), str(q.get("vehicle_id", ""))
        if uid != user["id"] and not (user["is_admin"] or books_for_all(user)):
            raise ApiError(403, "You can only open your own records.")
        try:
            part = max(1, int(q.get("part") or 1))
        except ValueError:
            part = 1
        with db() as conn:
            parts = dict(build_records(conn, vid, d.isoformat(), uid)) if not os.path.exists(record_path(vid, d.isoformat(), uid, part)) else None
        if parts is None:
            with open(record_path(vid, d.isoformat(), uid, part), "rb") as fh:
                body = fh.read()
        elif part in parts:
            body = parts[part]
        else:
            raise ApiError(404, "There's no record for that driver, vehicle and day yet. It's filled in once a trip has started.")
        self.send_response(200); self._responded = True
        self.send_header("Content-Type", "application/pdf")
        self.send_header("Content-Disposition", f'inline; filename="OF108_{d.isoformat()}.pdf"')
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)

    def admin_vehicle_expenses(self, q):
        end = parse_day(q.get("to") or today_local().isoformat(), "to date")
        start = parse_day(q.get("from") or (end - timedelta(days=29)).isoformat(), "from date")
        with db() as conn:
            names = {v["id"]: v["name"] for v in conn.execute("SELECT id, name FROM vehicles")}
            rows = conn.execute("SELECT * FROM vexpenses WHERE day BETWEEN ? AND ? ORDER BY day DESC, created DESC",
                                (start.isoformat(), end.isoformat())).fetchall()
        self.send_json(200, {"expenses": [{**dict(r), "vehicle": names.get(r["vehicle_id"], "(deleted)"), "kind_label": EXPENSE_KINDS.get(r["kind"], r["kind"])} for r in rows]})

    def admin_add_expense(self, p, user):
        """Admins log anything; anyone else, for a vehicle they have a booking with on that day (not in the future)."""
        d = parse_day(p.get("date", ""))
        if d > today_local():
            raise ApiError(400, "Log purchases on or after the day they were made.")
        kind = str(p.get("kind", ""))
        qty = _amount(p, "quantity", 500) if kind in ("fuel", "oil") else None
        unit = p.get("unit") if p.get("unit") in ("gal", "ltr", "qt") else ("gal" if kind == "fuel" else "qt" if kind == "oil" else "")
        price, cost = _amount(p, "price", 50), _amount(p, "cost", 5000)
        if kind in ("fuel", "oil") and qty is None:
            raise ApiError(400, "Enter how much was added.")
        if cost is None and (price is None or qty is None):
            raise ApiError(400, "Enter the cost (or the price per gallon).")
        odo = None
        if str(p.get("odometer", "")).strip():
            try:
                odo = int(str(p["odometer"]).replace(",", ""))
            except ValueError:
                raise ApiError(400, "The odometer reading must be a whole number.")
        with _db_lock, db() as conn:
            v = conn.execute("SELECT * FROM vehicles WHERE id=?", (str(p.get("vehicle_id", "")),)).fetchone()
            if not v:
                raise ApiError(400, "Pick a vehicle.")
            if not (user["is_admin"] or books_for_all(user)) and not conn.execute(
                    "SELECT 1 FROM vtrips WHERE vehicle_id=? AND day=? AND (user_id=? OR booked_by=?)",
                    (v["id"], d.isoformat(), user["id"], user["username"])).fetchone():
                raise ApiError(403, f"You can log fuel and expenses for {v['name']} on days you have it booked.")
            add_expense(conn, v, d.isoformat(), kind, (user["first_name"] + " " + user["last_name"]).strip(),
                        qty, unit, price, cost, odo, str(p.get("location", "")).strip(), str(p.get("note", "")).strip())
            if odo:
                conn.execute("UPDATE vehicles SET odometer=MAX(odometer, ?) WHERE id=?", (odo, v["id"]))
        self.send_json(201, {"ok": True})

    def admin_fuel_report(self, q):
        end = parse_day(q.get("to") or today_local().isoformat(), "to date")
        start = parse_day(q.get("from") or (end - timedelta(days=29)).isoformat(), "from date")
        try:
            import fuelreport
            body = fuelreport.build(DB_PATH, start, end)
        except ImportError:
            raise ApiError(503, "The Excel writer isn't installed on this server. Update to the latest image.")
        self.send_response(200); self._responded = True
        self.send_header("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
        self.send_header("Content-Disposition", f'attachment; filename="Fuel and Mileage Report {start:%m-%d-%Y} to {end:%m-%d-%Y}.xlsx"')
        self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)

    def admin_vehicle_records(self, q):
        end = parse_day(q.get("to") or today_local().isoformat(), "to date")
        start = parse_day(q.get("from") or (end - timedelta(days=29)).isoformat(), "from date")
        with db() as conn:
            rows = conn.execute("SELECT * FROM vrecords WHERE day BETWEEN ? AND ? ORDER BY day DESC, vehicle, driver, part",
                                (start.isoformat(), end.isoformat())).fetchall()
        self.send_json(200, {"records": [dict(r) for r in rows], "available": of108.available()})

    def vehicle_trips_mine(self, user):
        since = (today_local() - timedelta(days=14)).isoformat()
        with db() as conn:
            names = {v["id"]: v["name"] for v in conn.execute("SELECT id, name FROM vehicles")}
            rows = conn.execute("SELECT * FROM vtrips WHERE (user_id=? OR booked_by=?) AND (day>=? OR (picked_up<>'' AND returned='')) "
                                "ORDER BY day, start_min", (user["id"], user["username"], since)).fetchall()
        self.send_json(200, {"trips": [trip_public(t, user, names.get(t["vehicle_id"], "")) for t in rows]})

    def vehicle_book(self, p, user):
        with _db_lock, db() as conn:
            v = conn.execute("SELECT * FROM vehicles WHERE id=?", (str(p.get("vehicle_id", "")),)).fetchone()
            if not v:
                raise ApiError(400, "Pick a vehicle.")
            if v["status"] != "active":
                raise ApiError(400, f"{v['name']} is out of service{': ' + v['note'] if v['note'] else ''}.")
            # who it's for: yourself, or (admins, booking agents, group admins) someone you may book for
            target, by = user, ""
            fid = str(p.get("for_user_id") or "").strip()
            if fid and fid != user["id"]:
                allowed = {r["id"]: r for r in bookable_people(conn, user)}
                if fid not in allowed:
                    raise ApiError(403, "You can't book for that person.")
                target, by = conn.execute("SELECT * FROM users WHERE id=?", (fid,)).fetchone(), user["username"]
            cfg = get_settings(conn)
            d, today = parse_day(p.get("date", "")), today_local(cfg["timezone"])
            if d < today:
                raise ApiError(400, "Vehicles can't be booked for past dates.")
            if (d - today).days > cfg["max_days_ahead"] and not full_booker(user):
                raise ApiError(400, f"Vehicles can be booked up to {cfg['max_days_ahead']} days ahead.")
            start, end = str(p.get("start", "")), str(p.get("end", ""))
            if not TIME_RE.match(start) or not TIME_RE.match(end):
                raise ApiError(400, "Choose a departure and return time.")
            s, e, slot = to_min(start), to_min(end), cfg["slot_minutes"]
            if s % slot or e % slot:
                raise ApiError(400, f"Times must be in {slot}-minute steps.")
            if e <= s:
                raise ApiError(400, "The return time must be after the departure time.")
            if d == today and not cfg["allow_past_times"]:
                now = now_local(cfg["timezone"])
                if e <= now.hour * 60 + now.minute:
                    raise ApiError(400, "That time has already passed.")
            dest = str(p.get("destination", "")).strip()[:120]
            purpose = str(p.get("purpose", "")).strip()[:300]
            if not dest:
                raise ApiError(400, "Where is the vehicle going? Add a destination.")
            if not purpose:
                raise ApiError(400, "Add the purpose of the trip.")
            departure = str(p.get("departure", "")).strip()[:120]
            if not departure:
                raise ApiError(400, "Add the point of departure.")
            use_type = p.get("use_type", "official")
            if use_type not in ("official", "other"):
                raise ApiError(400, "Choose official business or other authorized use.")
            authorized = str(p.get("authorized_by", "")).strip()[:80]
            if not authorized:
                raise ApiError(400, "Add who authorized the trip.")
            passengers = str(p.get("passengers", "")).strip()[:300]
            h2w = 1 if p.get("home_to_work") else 0
            h2w_official, h2w_title = str(p.get("h2w_official", "")).strip()[:80], str(p.get("h2w_title", "")).strip()[:80]
            if h2w and not (h2w_official and h2w_title):
                raise ApiError(400, "A home-to-work trip needs the name and title of the authorizing official.")
            if not h2w:
                h2w_official = h2w_title = ""
            clash = conn.execute("SELECT name, start_min, end_min FROM vtrips WHERE vehicle_id=? AND day=? AND start_min<? AND end_min>?",
                                 (v["id"], d.isoformat(), e, s)).fetchone()
            if clash:   # checked and saved under one lock, so two people can't both get the same time
                raise ApiError(409, f"{v['name']} is already booked {to_hhmm(clash['start_min'])}–{to_hhmm(clash['end_min'])} by {clash['name']}.")
            tid = secrets.token_hex(8)
            name = f"{target['first_name']} {target['last_name']}".strip()
            conn.execute("INSERT INTO vtrips (id, vehicle_id, user_id, name, booked_by, day, start_min, end_min, destination, purpose, created, "
                         "departure, use_type, authorized_by, passengers, driver_title, home_to_work, h2w_official, h2w_title) "
                         "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                         (tid, v["id"], target["id"], name, by, d.isoformat(), s, e, dest, purpose,
                          now_local().isoformat(timespec="seconds"), departure, use_type, authorized, passengers,
                          (target["title"] if "title" in target.keys() else "") or "", h2w, h2w_official, h2w_title))
            row = conn.execute("SELECT * FROM vtrips WHERE id=?", (tid,)).fetchone()
        self.send_json(201, {"trip": trip_public(row, user, v["name"])})

    def _trip_for(self, conn, tid, user):
        t = conn.execute("SELECT * FROM vtrips WHERE id=?", (tid,)).fetchone()
        if not t:
            raise ApiError(404, "That booking no longer exists.")
        if not (t["user_id"] == user["id"] or t["booked_by"] == user["username"] or user["is_admin"] or books_for_all(user)):
            raise ApiError(403, "That isn't your booking.")
        return t

    def vehicle_cancel(self, tid, user):
        with _db_lock, db() as conn:
            t = self._trip_for(conn, tid, user)
            if t["picked_up"] and not user["is_admin"]:
                raise ApiError(400, "This trip has started. End the trip instead of cancelling it.")
            conn.execute("DELETE FROM vtrips WHERE id=?", (tid,))
        self.send_json(200, {"ok": True})

    def vehicle_checkpoint(self, tid, step, p, user):
        """pickup: mileage out. return: mileage in, fuel, condition notes; a problem flags the vehicle for an admin."""
        def miles(k):
            try:
                n = int(str(p.get(k, "")).replace(",", "").strip())
            except ValueError:
                raise ApiError(400, "Enter the mileage as a whole number.")
            if not 0 <= n < 10_000_000:
                raise ApiError(400, "That mileage doesn't look right.")
            return n
        stamp = now_local().isoformat(timespec="seconds")
        with _db_lock, db() as conn:
            t = self._trip_for(conn, tid, user)
            v = conn.execute("SELECT * FROM vehicles WHERE id=?", (t["vehicle_id"],)).fetchone()
            if step == "pickup":
                if t["returned"]:
                    raise ApiError(400, "This trip is already finished.")
                n = miles("miles_out")
                # Part II: the daily check once per vehicle per day, the weekly one when it's due
                st = vehicle_checks(conn, t["vehicle_id"], t["day"])
                got = p.get("checklist") or {}
                if not isinstance(got, dict):
                    raise ApiError(400, "Bad checklist.")
                need = ([] if st["daily_done"] else CHECK_DAILY) + (CHECK_WEEKLY if st["weekly_due"] else [])
                optional = (CHECK_DAILY if st["daily_done"] else []) + ([] if st["weekly_due"] else CHECK_WEEKLY)
                clean = {}
                for k, label, mech in need + optional:
                    mark = got.get(k)
                    if mark is None or mark == "":
                        if (k, label, mech) in need:
                            raise ApiError(400, f"Check every item on the list. Missing: {label}.")
                        continue
                    if mark not in CHECK_MARKS or (mark == "mechanic" and not mech):
                        raise ApiError(400, f"{label}: choose checked or action taken.")
                    clean[k] = mark
                comments = str(p.get("comments", "")).strip()[:500]
                if any(m != "checked" for m in clean.values()) and not comments:
                    raise ApiError(400, "Say what action you took or what the mechanic needs to look at, in the comments.")
                condition = str(p.get("condition", "")).strip()[:500]
                co = p.get("codrivers") or []
                if not isinstance(co, list) or len(co) > 2:
                    raise ApiError(400, "A trip can have up to two other drivers.")
                co = [str(x).strip()[:60] for x in co]
                if any(not x for x in co):
                    raise ApiError(400, "Enter a name for each additional driver, or choose fewer.")
                conn.execute("UPDATE vtrips SET miles_out=?, picked_up=?, checklist=?, condition=?, comments=?, codrivers=? WHERE id=?",
                             (n, t["picked_up"] or stamp, json.dumps(clean) if clean else "", condition, comments, "\n".join(co), tid))
                if v and "mechanic" in clean.values():   # a mechanic is needed: no new bookings until an admin clears it
                    what = ", ".join(l for k, l, _ in CHECK_DAILY + CHECK_WEEKLY if clean.get(k) == "mechanic")
                    conn.execute("UPDATE vehicles SET status='maintenance', note=? WHERE id=?", (f"Mechanic required ({t['name']}): {what}"[:200], v["id"]))
            else:
                if not t["picked_up"]:
                    raise ApiError(400, "Start the trip first, to record the departure odometer.")
                n = miles("miles_in")
                if t["miles_out"] is not None and n < t["miles_out"]:
                    raise ApiError(400, f"The arrival odometer can't be less than the departure reading ({t['miles_out']:,}).")
                fuel = str(p.get("fuel", ""))
                if fuel not in FUEL_LEVELS:
                    raise ApiError(400, "Choose the fuel level.")
                notes = str(p.get("notes", "")).strip()[:500]
                defects = str(p.get("defects", "")).strip()[:500]
                attention = 1 if p.get("attention") else 0
                if attention and not (notes or defects):
                    raise ApiError(400, "Describe the problem so it can be fixed.")
                # Part IV: fuel and oil added on the trip
                def amount(k, cap):
                    v_ = str(p.get(k, "") or "").replace("$", "").replace(",", "").strip()
                    if not v_:
                        return None
                    try:
                        x = float(v_)
                    except ValueError:
                        raise ApiError(400, "Amounts and costs must be numbers.")
                    if not 0 <= x <= cap:
                        raise ApiError(400, "One of the amounts doesn't look right.")
                    return round(x, 2)
                fa, fc, oa, oc = amount("fuel_added", 500), amount("fuel_cost", 5000), amount("oil_added", 50), amount("oil_cost", 1000)
                fu = p.get("fuel_unit") if p.get("fuel_unit") in ("gal", "ltr") else "gal"
                ou = p.get("oil_unit") if p.get("oil_unit") in ("qt", "gal", "ltr") else "qt"
                conn.execute("UPDATE vtrips SET miles_in=?, fuel=?, notes=?, attention=?, returned=?, defects=?, fuel_added=?, fuel_unit=?, "
                             "fuel_cost=?, oil_added=?, oil_unit=?, oil_cost=? WHERE id=?",
                             (n, fuel, notes, attention, stamp, defects, fa, fu, fc, oa, ou, oc, tid))
                if v:
                    conn.execute("UPDATE vehicles SET odometer=MAX(odometer, ?) WHERE id=?", (n, v["id"]))
                    who = (user["first_name"] + " " + user["last_name"]).strip()
                    loc = str(p.get("fuel_location", "")).strip()
                    if fa is not None:
                        add_expense(conn, v, t["day"], "fuel", who, fa, fu, _amount(p, "fuel_price", 50), fc, n, loc, trip_id=tid)
                    if oa is not None:
                        add_expense(conn, v, t["day"], "oil", who, oa, ou, None, oc, n, loc, trip_id=tid)
                    ok_kind = p.get("other_kind")
                    if ok_kind in ("wash", "tolls", "parking", "other") and _amount(p, "other_cost", 5000) is not None:
                        add_expense(conn, v, t["day"], ok_kind, who, cost=_amount(p, "other_cost", 5000), odometer=n,
                                    location=str(p.get("other_location", "") or loc).strip(), note=str(p.get("other_note", "")).strip(), trip_id=tid)
                    save_records(conn, t["vehicle_id"], t["day"], t["user_id"])   # the completed record is saved as each trip ends
                    if attention:   # a reported problem takes it off the road until an admin clears it
                        conn.execute("UPDATE vehicles SET status='maintenance', note=? WHERE id=?", (f"Reported by {t['name']}: {defects or notes}"[:200], v["id"]))
            row = conn.execute("SELECT * FROM vtrips WHERE id=?", (tid,)).fetchone()
        self.send_json(200, {"trip": trip_public(row, user, v["name"] if v else "")})

    def admin_save_vehicle(self, vid, p):
        name = str(p.get("name", "")).strip()[:40]
        if not name:
            raise ApiError(400, "Give the vehicle a name.")
        status = p.get("status", "active")
        if status not in ("active", "maintenance"):
            raise ApiError(400, "Unknown status.")
        try:
            seats, odo = max(0, min(99, int(p.get("seats") or 0))), max(0, int(str(p.get("odometer") or 0).replace(",", "")))
        except ValueError:
            raise ApiError(400, "Seats and odometer must be numbers.")
        extra = {k: str(p.get(k, "")).strip()[:lim] for k, lim in (("unit_no", 30), ("state", 2), ("state_plate", 20), ("year", 4),
                                                                   ("make", 30), ("model", 30), ("office", 80), ("fuel_type", 20),
                                                                   ("custodian", 80), ("custodian_phone", 30))}
        extra["state"] = extra["state"].upper()
        if extra["year"] and not re.fullmatch(r"(19|20)\d\d", extra["year"]):
            raise ApiError(400, "Year should be four digits, e.g. 2022.")
        if extra["state"] and not re.fullmatch(r"[A-Z]{2}", extra["state"]):
            raise ApiError(400, "State is the two-letter abbreviation, e.g. VA.")
        units = p.get("units", "mi")
        if units not in ("mi", "km"):
            raise ApiError(400, "Odometer units are mi or km.")
        vals = (name, str(p.get("plate", "")).strip()[:20], str(p.get("kind", "")).strip()[:40], seats, odo, status,
                str(p.get("note", "")).strip()[:200], str(p.get("vin", "")).strip().upper()[:17], str(p.get("inventory", "")).strip()[:30], units,
                *[extra[k] for k in ("unit_no", "state", "state_plate", "year", "make", "model", "office", "fuel_type", "custodian", "custodian_phone")])
        with _db_lock, db() as conn:
            if conn.execute("SELECT 1 FROM vehicles WHERE name=? COLLATE NOCASE AND id<>?", (name, vid or "")).fetchone():
                raise ApiError(400, f"There is already a vehicle called {name}.")
            if vid:
                if not conn.execute("UPDATE vehicles SET name=?, plate=?, kind=?, seats=?, odometer=?, status=?, note=?, vin=?, inventory=?, units=?, "
                                    "unit_no=?, state=?, state_plate=?, year=?, make=?, model=?, office=?, fuel_type=?, custodian=?, custodian_phone=? WHERE id=?",
                                    (*vals, vid)).rowcount:
                    raise ApiError(404, "That vehicle no longer exists.")
            else:
                vid = secrets.token_hex(6)
                sort = conn.execute("SELECT COALESCE(MAX(sort),0)+1 FROM vehicles").fetchone()[0]
                conn.execute("INSERT INTO vehicles (name, plate, kind, seats, odometer, status, note, vin, inventory, units, unit_no, state, "
                             "state_plate, year, make, model, office, fuel_type, custodian, custodian_phone, id, sort) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                             (*vals, vid, sort))
            v = conn.execute("SELECT * FROM vehicles WHERE id=?", (vid,)).fetchone()
        self.send_json(200, {"vehicle": vehicle_public(v)})

    def admin_delete_vehicle(self, vid):
        with _db_lock, db() as conn:
            n = conn.execute("SELECT COUNT(*) FROM vtrips WHERE vehicle_id=? AND day>=?", (vid, today_local().isoformat())).fetchone()[0]
            if n:
                raise ApiError(400, f"This vehicle has {n} upcoming booking(s). Cancel them first, or mark it out of service.")
            conn.execute("DELETE FROM vehicles WHERE id=?", (vid,))
        self.send_json(200, {"ok": True})

    def admin_delete_trips(self, p):
        """Remove trips outright (test records, mistakes), whatever their state."""
        ids = [str(i) for i in (p.get("ids") or []) if re.fullmatch(r"[0-9a-f]{16}", str(i))]
        if not ids:
            raise ApiError(400, "Choose the trips to delete.")
        with _db_lock, db() as conn:
            touched = conn.execute(f"SELECT DISTINCT vehicle_id, day, user_id FROM vtrips WHERE id IN ({','.join('?' * len(ids))})", ids).fetchall()
            n = conn.execute(f"DELETE FROM vtrips WHERE id IN ({','.join('?' * len(ids))})", ids).rowcount
            conn.execute(f"DELETE FROM vexpenses WHERE trip_id IN ({','.join('?' * len(ids))})", ids)
            for r in touched:   # the saved records follow: rebuilt without the deleted trips, or removed
                save_records(conn, r["vehicle_id"], r["day"], r["user_id"])
        self.send_json(200, {"deleted": n})

    def admin_vehicle_trips(self, q):
        end = parse_day(q.get("to") or today_local().isoformat(), "to date")
        start = parse_day(q.get("from") or (end - timedelta(days=29)).isoformat(), "from date")
        with db() as conn:
            vplates = conn.execute("SELECT id, name, plate FROM vehicles").fetchall()
            conn_vehicles = [dict(r) for r in conn.execute("SELECT * FROM vehicles")]
            names = {v["id"]: v["name"] for v in vplates}
            rows = conn.execute("SELECT * FROM vtrips WHERE day BETWEEN ? AND ? ORDER BY day DESC, start_min DESC",
                                (start.isoformat(), end.isoformat())).fetchall()
        trips = [trip_public(t, self.admin, names.get(t["vehicle_id"], "(deleted)")) for t in rows]
        if q.get("format") != "csv":
            return self.send_json(200, {"from": start.isoformat(), "to": end.isoformat(), "trips": trips})
        buf = io.StringIO(); w = csv.writer(buf)
        w.writerow(["Date", "Vehicle", "Tag number", "Driver", "Point of departure", "Purpose", "Destination", "Use",
                    "Authorized by", "Booked from", "Booked to", "Time dep", "Time arr", "Travel time (h)",
                    "Odometer dep", "Odometer arr", "Distance", "Passengers", "Fuel at return", "Problem reported", "Notes", "Booked by",
                    "Checklist: action taken", "Checklist: mechanic required", "Condition", "Comments", "Defects / road repairs",
                    "Fuel added", "Fuel unit", "Fuel cost", "Oil added", "Oil unit", "Oil cost",
                    "Driver title", "Other drivers", "Home-to-work", "Authorizing official", "Official's title",
                    "Bureau vehicle unit number", "State", "State plate", "Year", "Make", "Model", "Vehicle office"])
        vinfo = {v["id"]: v for v in conn_vehicles}
        labels = {k: l for k, l, _ in CHECK_DAILY + CHECK_WEEKLY}
        tag = {v["id"]: v["plate"] for v in vplates}
        for t in trips:
            dist = t["miles_in"] - t["miles_out"] if t["miles_in"] is not None and t["miles_out"] is not None else ""
            tt = round((to_min(t["arr_time"]) - to_min(t["dep_time"])) / 60, 2) if t["dep_time"] and t["arr_time"] else ""
            w.writerow([t["date"], t["vehicle"], tag.get(t["vehicle_id"], ""), t["name"], t["departure"], t["purpose"], t["destination"],
                        "Official business" if t["use_type"] == "official" else "Other authorized use", t["authorized_by"],
                        t["start"], t["end"], t["dep_time"], t["arr_time"], tt,
                        "" if t["miles_out"] is None else t["miles_out"], "" if t["miles_in"] is None else t["miles_in"],
                        dist, t["passengers"], t["fuel"], "Yes" if t["attention"] else "", t["notes"], t["booked_by"],
                        "; ".join(labels[k] for k, m in t["checklist"].items() if m == "action" and k in labels),
                        "; ".join(labels[k] for k, m in t["checklist"].items() if m == "mechanic" and k in labels),
                        t["condition"], t["comments"], t["defects"],
                        "" if t["fuel_added"] is None else t["fuel_added"], t["fuel_unit"] if t["fuel_added"] is not None else "",
                        "" if t["fuel_cost"] is None else t["fuel_cost"], "" if t["oil_added"] is None else t["oil_added"],
                        t["oil_unit"] if t["oil_added"] is not None else "", "" if t["oil_cost"] is None else t["oil_cost"],
                        t["driver_title"], "; ".join(t["codrivers"]), "Yes" if t["home_to_work"] else "", t["h2w_official"], t["h2w_title"],
                        *[(vinfo.get(t["vehicle_id"]) or {}).get(k, "") for k in ("unit_no", "state", "state_plate", "year", "make", "model", "office")]])
        body = buf.getvalue().encode("utf-8-sig")
        self.send_response(200); self._responded = True
        self.send_header("Content-Type", "text/csv; charset=utf-8")
        self.send_header("Content-Disposition", f'attachment; filename="vehicle_trips_{start}_{end}.csv"')
        self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)

    def admin_usage(self, q):
        end = parse_day(q.get("to") or today_local().isoformat(), "to date")
        start = parse_day(q.get("from") or (end - timedelta(days=29)).isoformat(), "from date")
        if end < start or (end - start).days > 366:
            raise ApiError(400, "Invalid date range.")
        with db() as conn:
            lid = q.get("location_id") or (conn.execute("SELECT location_id FROM floors WHERE id=?", (q["floor_id"],)).fetchone() or {"location_id": None})["location_id"] if q.get("floor_id") else q.get("location_id")
            cfg = get_settings(conn, lid)   # that building's hours/weekends when filtered
            closed = {r["day"] for r in conn.execute("SELECT day FROM closures2 WHERE location_id='' OR location_id=?", (lid or "",))}
            include_assigned = q.get("include_assigned") in ("1", "true", "yes")
            statuses = ("shared", "assigned") if include_assigned else ("shared",)
            ids = self._scope(conn, q)
            scope_sql, scope_args = ("", []) if ids is None else (f" AND seat_id IN ({','.join('?' * len(ids)) or 'NULL'})", ids)
            seats = conn.execute(f"SELECT * FROM seats WHERE status IN ({','.join('?' * len(statuses))})"
                                 + scope_sql.replace("seat_id", "id") + " ORDER BY sort", (*statuses, *scope_args)).fetchall()
            rng = (start.isoformat(), end.isoformat(), *scope_args)
            rows = conn.execute(
                "SELECT seat_id, COUNT(*) n, SUM(end_min-start_min) mins, COUNT(DISTINCT COALESCE(user_id, email)) people "
                "FROM reservations WHERE day BETWEEN ? AND ?" + scope_sql + " GROUP BY seat_id", rng).fetchall()
            people = conn.execute(
                "SELECT COUNT(DISTINCT COALESCE(user_id, email)) FROM reservations WHERE day BETWEEN ? AND ?" + scope_sql, rng).fetchone()[0]
            by_dow = conn.execute(
                "SELECT strftime('%w', day) dow, SUM(end_min-start_min) mins FROM reservations "
                "WHERE day BETWEEN ? AND ?" + scope_sql + " GROUP BY dow", rng).fetchall()
        open_days = 0
        d = start
        while d <= end:
            if (cfg["weekends_open"] or d.weekday() < 5) and d.isoformat() not in closed:
                open_days += 1
            d += timedelta(days=1)
        day_mins = (cfg["close_hour"] - cfg["open_hour"]) * 60
        cap = open_days * day_mins
        stats = {r["seat_id"]: r for r in rows}
        out = []
        assigned_count = 0
        for s in seats:
            if s["status"] == "assigned":
                # a dedicated space counts as fully used on every open day
                assigned_count += 1
                out.append({"seat_id": s["id"], "assigned": True, "assigned_to": s["assigned_to"] or "",
                            "reservations": 0, "hours": round(cap / 60, 1), "people": 1 if s["assigned_to"] else 0,
                            "utilization": 100.0 if cap else 0})
                continue
            r = stats.get(s["id"])
            mins = (r["mins"] if r else 0) or 0
            out.append({"seat_id": s["id"], "reservations": r["n"] if r else 0,
                        "hours": round(mins / 60, 1), "people": r["people"] if r else 0,
                        "utilization": round(100 * mins / cap, 1) if cap else 0})
        shared_ids = {s["id"] for s in seats if s["status"] == "shared"}
        total_mins = sum((r["mins"] or 0) for r in rows if r["seat_id"] in shared_ids)
        dow_names = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
        self.send_json(200, {
            "from": start.isoformat(), "to": end.isoformat(), "open_days": open_days,
            "seats": out, "unique_people": people,
            "total_reservations": sum(r["n"] for r in rows),
            "total_hours": round(total_mins / 60, 1),
            "overall_utilization": round(100 * (total_mins + assigned_count * cap) / (cap * len(seats)), 1) if cap and seats else 0,
            "assigned_spaces": assigned_count, "include_assigned": include_assigned,
            "by_weekday": [{"day": dow_names[int(r["dow"])], "hours": round((r["mins"] or 0) / 60, 1)} for r in by_dow],
        })

    # ---------- verbs ----------
    def do_GET(self):
        if self.route("GET") is None and not self.path.startswith("/api/"):
            if urlparse(self.path).path in ("", "/"):
                self.path = "/index.html"
            super().do_GET()

    def _api_verb(self, verb):
        self._responded = False
        self.route(verb)
        if not self._responded:  # only answer 404 if no handler replied
            self.send_json(404, {"error": "Not found."})

    def do_POST(self):
        self._api_verb("POST")

    def do_PUT(self):
        self._api_verb("PUT")

    def do_DELETE(self):
        self._api_verb("DELETE")

    def end_headers(self):
        self.send_header("X-Content-Type-Options", "nosniff")
        if not self.path.startswith("/api/"):
            self.send_header("Cache-Control", "no-cache")
        super().end_headers()


class Server(ThreadingHTTPServer):
    """One thread per request. A larger connection backlog (default is only 5) so a burst of
    people loading the page or booking at the same moment queue up instead of being refused."""
    request_queue_size = 256
    daemon_threads = True


if __name__ == "__main__":
    init_db()
    with db() as conn:
        set_tz(get_settings(conn)["timezone"])
        if not conn.execute("SELECT 1 FROM users WHERE is_admin=1 AND disabled=0").fetchone():
            print("FIRST START: open the app in a browser to create the administrator account.", flush=True)
    print(f"Cubicle Hotel listening on :{PORT}  (db: {DB_PATH}, time zone: {_tz.key}, now {now_local():%Y-%m-%d %H:%M})", flush=True)
    Server(("0.0.0.0", PORT), Handler).serve_forever()
