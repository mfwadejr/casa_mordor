# Cubicle Hotel – Workspace Reservations

An interactive floor-plan app for reserving hoteling spaces in the West Wing.
Bookable spaces: **027–036** and **049, 050** (all workstations; shown without the T used internally, e.g. T027).

## Run it (Docker)

```bash
docker compose up -d --build
open http://localhost:8686
```

Stop: `docker compose down`  ·  Logs: `docker compose logs -f`
Reservations are stored in SQLite on the named volume `cubicle-data`, so they survive restarts and rebuilds.
To wipe all data: `docker compose down -v`.

## Run the published image (no build needed)

Every push to `main` builds the image with GitHub Actions and publishes it to
`ghcr.io/mfwadejr/casa_mordor` (works on Apple-silicon Macs and Intel/AMD servers).
To run that image instead of building locally, change the top of `docker-compose.yml` to:

```yaml
services:
  cubicle-hotel:
    image: ghcr.io/mfwadejr/casa_mordor:latest
    # build: .        # not needed when pulling the published image
```

then:

```bash
docker compose pull && docker compose up -d
```

If the image is private, sign in to the registry once first (use a personal access token with
`read:packages`; type it at the prompt, don't put it in files):

```bash
docker login ghcr.io -u mfwadejr
```

To update later: `docker compose pull && docker compose up -d`. Your data stays on the `cubicle-data` volume.

## Install on ZimaOS / CasaOS

Use [`zimaos/docker-compose.yml`](zimaos/docker-compose.yml): in the ZimaOS dashboard open the
**App Store**, click **+** › **Custom Install**, choose **Import**, paste the file, and install.
The app opens on port **8686** and keeps its data in `/DATA/AppData/cubicle-hotel/data`.
Updating the app in ZimaOS pulls the newest `latest` image; your data stays put.

## First start

Open the app in a browser right after the first `docker compose up`. It shows **Set up Cubicle Hotel**:
enter your first name, last name and a password. Your username is filled in as first name plus last
initial (for example **MarvinW**) and becomes the administrator account. The setup screen only appears
while no administrator exists, so complete it straight away.

## How it works

- **Accounts:** everything requires signing in. Signed-out visitors see only the sign-in page; the
  floor plan, roster and reservations are not shown or sent until someone signs in. People create their own
  account (**Sign in → Create account**) with first name, last name and a password. Usernames are the
  first name plus last initial, e.g. **MarvinW** (add a number if taken: MarvinW2). No emails are sent:
  if someone forgets their password, an admin resets it.
- **Floor plan:** click a highlighted space, choose date, hours and organization, then **Reserve space**.
  Colors reflect the time window picked in the toolbar.
- **Roster:** a single-day timeline, or a 5/10/20-day grid (default set in Admin). Click a cell to book it.
- **My reservations:** your upcoming bookings (from the menu under your username); cancel any of them.
- **Change password:** from the menu under your username.

## Admin tab (admins only)

The first admin is created on the setup screen the first time the app is opened (see First start).
Admins can make other users admins (and remove that role) in **Admin > Users**. There is always at
least one active admin: you can't remove your own admin role, or disable or delete yourself.

| Section | What you can do |
|---|---|
| Spaces | Mark any space on the plan **Shared**, **Assigned** (to a named person/team) or **Out of service**, with a note, and set its **organization**. Tick several spaces (or click them on the mini plan) to set organization or status in bulk. If a space has upcoming bookings you're asked whether to cancel them. |
| Organizations | Create teams such as FWOPS or NetOpsT3, each with a color. Rename, recolor or delete them. |
| Users | Create accounts (admins may choose any username, e.g. FrontDesk), edit names/organizations, **reset passwords** to a temporary one (the person must choose a new password at next sign-in), set each person's **role** (User / Book any space / Admin), disable or delete accounts. |
| Reservations | Filter by date range, space, or name/username/organization; cancel any booking; **Export CSV**. |
| Booking rules | Site name, open/close hours, 15/30/60-min increments, weekend bookings, booking window (days ahead), max hours per booking, max upcoming bookings per person, allow one person to hold multiple spaces at once, only that organization can book its spaces, let people create their own accounts, default roster range. |
| Closures | Block whole days (holidays, moves). Existing bookings that day can be cancelled. |
| Usage | Utilization %, hours, reservations and unique people per space for any date range. |

Sign-ins last 30 days. Five wrong passwords lock that username for 5 minutes.
Nobody is emailed (no mail server is configured).

## Roles and organization spaces

| Role | Can do |
|---|---|
| User | Book unassigned shared spaces and their own organization's spaces, within the booking rules. |
| Book any space | Also book other organizations' spaces (within the priority window), and isn't held to the per-person limits (max hours, max upcoming, one space at a time). |
| Admin | Everything, any space at any time, plus the Admin area. |

**Membership** is the organization on a person's account (chosen at sign-up, editable by admins in Users).
**Spaces:** pick each organization's cubes with **Choose spaces** on its row in Admin › Organizations
(or bulk-assign in Admin › Spaces).
**Group admins:** on the same row, **Group admins › Choose** nominates people who can book and cancel on
behalf of that organization's members. When booking they get a **Book for** list of those members; the
booking is in the member's name, follows the member's rules, and records who made it.
**Booking agent role:** in Users › Role. Books any space for anyone (a Book for list with everyone),
skipping organization rules, the priority window and per-person limits, but has no Admin area.
**Earlier times today:** Booking rules › "Allow booking earlier times today" (on by default) lets someone
book a window that has already started or passed today, e.g. if they arrived and forgot to book.
**Shifts:** the booking form's quick buttons are shifts, set in Booking rules › Shifts (default Days 7a–3p,
Swings 3p–11p, Mids 11p–7a). A shift that ends before it starts is overnight: it's stored as tonight until
midnight plus tomorrow from midnight, and cancelling either half cancels both. Overnight shifts need the
floor open 24 hours (Opens 12:00 AM, Closes Midnight). The morning half isn't blocked by weekends or closures.
**First day of the week:** Booking rules › General; the multi-day roster starts on it.
**Who can book what:** the floor plan marks each cube for the person being booked for (follows the
Book for list): ★ = their organization (priority), plain = can book, faded with 🔒 = can't book right now.
Hovering explains why. The organization filter has **My spaces** to show only what they can book, and
Users › Edit shows a live preview (today / tomorrow / in a week) as you change someone's organizations.
**Own organization first:** Booking rules › Organization spaces. When someone picks another organization's
cube or an unassigned one while a cube in their primary organization is free for the whole window, the
booking panel says so, their free cubes pulse on the plan, and "Switch to …" moves the booking there.
Suggest (default) asks them to confirm before booking elsewhere; Require refuses until their organization
is full. Admins and booking agents are exempt, and can always go ahead when booking for someone.
**Locations and floors:** Admin › Locations adds sites and their floors (rename, reorder, delete empty ones).
The toolbar's picker (location dropdown when there's more than one, floor tabs) chooses what the plan and
roster show; it opens on the person's home floor and remembers their last choice. Cube numbers are unique per
floor, so the same number can exist at other floors and sites. The original drawing is Floor 2 of the first
location; floors without a plan show an empty state until their plan is drawn.
**Zoom and slide the plan:** + / − / fit buttons in the plan's corner, Ctrl/⌘ + scroll or pinch to zoom at the
pointer, then drag (or scroll) to slide it inside the frame. Clicking a cube still selects it.
**Time zone:** set in Admin › Booking rules › General. All dates and hours use it, so the app shows the
right time even when the server or container runs on UTC.
**Additional organizations:** in Admin > Users > Edit, pick one or many organizations under *Can also book for*.
The person is then treated as a member of each one (books its spaces even when restricted, and gets members'
priority). They show as `+ NAME` chips next to the primary organization in the Users table.
**Anyone can book any space** (Booking rules) lifts the organization restriction for everyone.
**Priority:** members can book their organization's spaces as far ahead as the booking window allows; everyone
else (except admins) only within *Non-members can book up to N days ahead* (default 1 = the day before or the day).

## Configuration (docker-compose.yml, environment section)

| Variable | Default | Meaning |
|---|---|---|
| `OPEN_HOUR` / `CLOSE_HOUR` | 7 / 19 | Initial bookable hours (then edit in Admin) |
| `MAX_DAYS_AHEAD` | 60 | Initial booking window (then edit in Admin) |
| `TZ` | America/New_York | Server time zone (used for "today") |

Host port is **8686** (`ports:` in docker-compose.yml). Which spaces are bookable is managed in
Admin > Spaces; the floor-plan drawing is `PLAN_SPACES` / `drawPlan()` in `app/static/app.js`.

## Notes

No dependencies outside the Python standard library. Passwords are stored as salted PBKDF2-SHA256
hashes. Serve it over HTTPS (for example behind a reverse proxy) if people sign in across a network.

## API

- `GET  /api/config` (signed out: only what the sign-in page needs) · `GET /api/reservations?date=YYYY-MM-DD` (signed in)
- `POST /api/auth/register` · `POST /api/auth/login` · `POST /api/auth/logout` · `GET /api/auth/me` · `POST /api/auth/password`
- `POST /api/reservations` `{seat_id,date,start,end,department?,notes?}` · `GET /api/reservations/mine` · `DELETE /api/reservations/{id}` (signed in; header `X-Session-Token`)
- `/api/admin/...` (signed-in admin)

### Booking for someone without an account

Admins, booking agents and group admins can pick **Someone without an account…** under *Book for*, type the person's name, and choose their organization (it starts as your own and can be changed; group admins can only choose the organizations they manage). The organization decides which cubes the guest can use, and per-person limits apply to the guest's name. Guest bookings are marked *guest* on the plan, roster, reservations and CSV export, with who booked them. If the person signs up later, an admin can use **Link guest bookings** in Admin › Users to move them onto the new account.

### Floor plan files (import / export)

In the floor plan editor, **Export** downloads the floor as a `.floorplan.json` file (layout, building outline and tracing image), and **Import…** loads one onto any floor that isn't the original drawing. Cubes with the same number as existing ones keep their bookings; nothing changes until you click **Save floor plan**. Wide floors get larger room and cube labels so they stay readable when the whole floor is shown.

### Built-in First Floor

On first start of this version, the traced First Floor plan (`app/seed/`) is added to the building that has the original drawing: it fills that building's empty "Floor 1" (or adds one) with 25 bookable cubicles (001–024, 131-001), the rooms, and a tracing image. It runs once and never touches a floor that already has a plan.

### Full Second Floor

On first start of this version, Floor 2's original drawing (14 spaces) is replaced by the full traced plan (`app/seed/second_floor.json`): cubes 001–048, offices 049 and 050, all rooms and corridors. Spaces already on the floor are matched by number and keep their bookings, organization, status and assignment. Desks can now sit on the left or right wall (Floor 2 style) as well as the top or bottom; the floor plan editor offers all four.

### Conference rooms

Rooms can be made reservable (Admin › Spaces › Edit floor plan › select a room › *People can reserve this room*). T130, T209 and T216 are set up as conference rooms on first start of this version. A reservable room is booked like a cube — open to everyone, or assigned to an organization or person, or out of service — but room bookings don't count toward a person's cube limits and aren't part of "own organization first". The **Rooms** tab shows the day's room bookings side by side for the building; click an empty time to book it, print all rooms or one, or export the day as .ics or CSV.
