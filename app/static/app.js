/* Cubicle Hotel – front end (vanilla JS, no build step) */
(() => {
  "use strict";
  const NS = "http://www.w3.org/2000/svg";
  const $ = (id) => document.getElementById(id);

  // ------------------------------------------------------------------
  // Floor plan geometry (redrawn from the CAD screenshot, squared up)
  // Rows (y): two cross corridors split the left wing into three blocks.
  // ------------------------------------------------------------------
  const COLS = [60, 210, 360];
  const CW = 150;
  const ROW = { r1: 50, c1: 180, r2: 230, r3: 360, c2: 490, r4: 540 };
  const PLAN_H = 760;
  const cell = (id, col, y, h, desk = "top") => ({ id, x: COLS[col], y, w: CW, h, kind: "ws", desk });

  const PLAN_SPACES = [
    // desk: which wall the work surface is on (matches the CAD drawing)
    cell("T027", 0, ROW.r1, 130, "top"), cell("T026", 1, ROW.r1, 130, "top"), cell("T025", 2, ROW.r1, 130, "top"),
    // ── corridor ──
    cell("T028", 0, ROW.r2, 130, "bottom"), cell("T029", 1, ROW.r2, 130, "bottom"), cell("T030", 2, ROW.r2, 130, "bottom"),
    cell("T033", 0, ROW.r3, 130, "top"), cell("T032", 1, ROW.r3, 130, "top"), cell("T031", 2, ROW.r3, 130, "top"),
    // ── corridor ──
    cell("T034", 0, ROW.r4, 130, "bottom"), cell("T035", 1, ROW.r4, 130, "bottom"), cell("T036", 2, ROW.r4, 130, "bottom"),
    { id: "T049", x: 712, y: 345, w: CW, h: 130, kind: "office", desk: "top", ret: "left" },
    { id: "T050", x: 1135 - 20 - CW, y: 345, w: CW, h: 130, kind: "office", desk: "top", ret: "right" },
  ];

  // ------------------------------------------------------------------
  // State
  // ------------------------------------------------------------------
  const state = {
    cfg: null, seats: {}, bookable: new Set(), closures: {},
    date: null, winStart: null, winEnd: null,
    reservations: [], selected: null, view: "book",
    rosterDays: 5, rangeRes: [],
    token: null, user: null, adminSec: "spaces", upcomingBySeat: {}, sel: new Set(), users: [],
    orgs: [], orgById: {}, orgFilter: "",
    locations: [], floorId: null,
  };

  // ------------------------------------------------------------------
  // Utilities
  // ------------------------------------------------------------------
  const toMin = (t) => { const [h, m] = t.split(":").map(Number); return h * 60 + m; };
  const toHHMM = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  const fmt12 = (t) => { let [h, m] = t.split(":").map(Number); if (h === 24) return "Midnight"; const ap = h >= 12 ? "PM" : "AM"; h = h % 12 || 12; return `${h}:${String(m).padStart(2, "0")} ${ap}`; };
  const fmtHour = (t) => fmt12(t).replace(":00", "");
  const fmtDate = (iso, opts = { weekday: "long", month: "long", day: "numeric" }) =>
    new Date(iso + "T12:00:00").toLocaleDateString(undefined, opts);
  const dow = (iso) => new Date(iso + "T12:00:00").getDay();
  const addDays = (iso, n) => { const d = new Date(iso + "T12:00:00"); d.setDate(d.getDate() + n); return d.toISOString().slice(0, 10); };
  // cubicle numbers are shown without the leading "T" (T027 -> 027); IDs stay the same internally
  // a cube's number as people see it (unique per floor; the same number can exist on other floors/sites)
  const dn = (id) => state.seats?.[id]?.number || String(id || "").replace(/^T/, "");
  const isRoom = (id) => state.seats?.[id]?.type === "room";
  const typeLabel = (id) => (isRoom(id) ? "Conference room" : officeDesk(id) ? "Office desk" : "Workstation");
  // seat ids of desks inside offices (cubes linked to a room), rebuilt when the floors change
  let _odKey = null, _od = new Set();
  function officeDesk(id) {
    if (_odKey !== state.locations) {
      _odKey = state.locations; _od = new Set();
      for (const l of state.locations || []) for (const f of l.floors || []) for (const i of f.layout?.items || []) if (i.type === "cube" && i.room && i.seat_id) _od.add(i.seat_id);
    }
    return _od.has(id);
  }
  // ----- locations & floors -----
  const allFloors = () => state.locations.flatMap((l) => l.floors.map((f) => ({ ...f, location: l })));
  const floorById = (id) => allFloors().find((f) => f.id === id);
  const curFloor = () => floorById(state.floorId) || allFloors()[0] || null;
  const isDrawn = (f = curFloor()) => f?.plan === "builtin" || f?.plan === "drawn";
  const whereOf = (sid) => { const f = floorById(state.seats[sid]?.floor_id); return f ? (state.locations.length > 1 ? `${f.location.name} · ${f.name}` : f.name) : ""; };
  function chooseFloor() {
    const floors = allFloors();
    if (floorById(state.floorId)) return state.floorId;
    const saved = store.get("ch_floor");
    if (floorById(saved)) return saved;
    // home floor: where the person's division has cubes, else the drawn floor, else the first
    const org = state.orgs.find((o) => o.name.toLowerCase() === (state.user?.org || "").toLowerCase());
    const home = org && Object.values(state.seats).find((x) => x.org_id === org.id)?.floor_id;
    return (floorById(home) && home) || floors.find((f) => f.plan === "builtin")?.id || floors[0]?.id || null;
  }
  function renderWhere() {
    const f = curFloor(); if (!f) { $("whereGroup").hidden = $("floorGroup").hidden = true; return; }
    $("whereGroup").hidden = $("floorGroup").hidden = false;
    const many = state.locations.length > 1;
    $("locSel").hidden = !many; $("locName").hidden = many;
    const wrap = $("locSel").closest(".csel"); if (wrap) wrap.hidden = !many;   // the themed dropdown wrapper
    $("locSel").innerHTML = state.locations.map((l) => `<option value="${l.id}">${esc(l.name)}</option>`).join("");
    $("locSel").value = f.location.id;
    $("locName").textContent = f.location.name;
    // a few floors: tabs; more than 4: a dropdown like the building's
    const useSel = f.location.floors.length > 4;
    $("floorTabs").hidden = useSel; $("floorSel").hidden = !useSel;
    const fw = $("floorSel").closest(".csel"); if (fw) fw.hidden = !useSel;
    $("floorSel").innerHTML = f.location.floors.map((x) => `<option value="${x.id}">${esc(x.name)}${x.plan ? "" : " (no plan yet)"}</option>`).join("");
    $("floorSel").value = f.id;
    $("floorTabs").innerHTML = f.location.floors.map((x) => `<button type="button" role="tab" data-floor="${x.id}" aria-selected="${x.id === f.id}" class="${x.id === f.id ? "on" : ""}${x.bookable || x.plan ? "" : " empty"}" title="${x.plan ? `${x.bookable} bookable cube${x.bookable === 1 ? "" : "s"}` : "No plan yet"}">${esc(x.name)}</button>`).join("");
    $("siteName").textContent = f.location.name;
    $("planTitle").textContent = `${f.location.name} · ${f.name}`;
  }
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const store = {
    get(k, s = localStorage) { try { return s.getItem(k); } catch { return null; } },
    set(k, v, s = localStorage) { try { v == null ? s.removeItem(k) : s.setItem(k, v); } catch { /* ignore */ } },
  };
  const S = () => state.cfg.settings;
  function closedReason(iso) {
    if (state.closures[iso] !== undefined) return state.closures[iso] || "Office closed";
    if (!S().weekends_open && (dow(iso) === 0 || dow(iso) === 6)) return "Closed on weekends";
    return null;
  }
  function el(tag, attrs = {}, parent) {
    const n = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
    if (parent) parent.appendChild(n);
    return n;
  }
  class HttpError extends Error { constructor(msg, status, data) { super(msg); this.status = status; this.data = data; } }
  async function api(path, opts = {}) {
    const headers = { "Content-Type": "application/json" };
    if (state.token) headers["X-Session-Token"] = state.token;
    const res = await fetch(path, { ...opts, headers });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (res.status === 401 && data.signin && state.started) { store.set("ch_token", null); location.reload(); }
      if (res.status === 403 && data.must_change) openPwModal(true);
      throw new HttpError(data.error || `Request failed (${res.status})`, res.status, data);
    }
    return data;
  }
  let toastTimer;
  function toast(msg, ok = true, ms = 3400) {
    const t = $("toast"); t.textContent = msg; t.className = "toast" + (ok ? " ok" : ""); t.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.hidden = true), ms);
  }
  function confirmBox(title, body, yes = "Confirm", no = "Keep") {
    return new Promise((resolve) => {
      $("modalTitle").textContent = title; $("modalBody").textContent = body;
      $("modalYes").textContent = yes; $("modalNo").textContent = no;
      $("modal").hidden = false;
      const done = (v) => { $("modal").hidden = true; $("modalYes").onclick = $("modalNo").onclick = null; resolve(v); };
      $("modalYes").onclick = () => done(true);
      $("modalNo").onclick = () => done(false);
    });
  }

  // ------------------------------------------------------------------
  // Draw floor plan (reused for main plan and admin mini plan)
  // ------------------------------------------------------------------
  function drawPlan(svg, P) {
    svg.dataset.wide = "";
    svg.innerHTML = "";
    svg.setAttribute("viewBox", `34 34 1112 ${PLAN_H - 28}`);
    const defs = el("defs", {}, svg);
    const g = el("linearGradient", { id: P + "fade", x1: 0, y1: 0, x2: 0, y2: 1 }, defs);
    el("stop", { offset: 0, "stop-color": "#fff", "stop-opacity": 0 }, g);
    el("stop", { offset: 1, "stop-color": "#fff", "stop-opacity": 1 }, g);
    const hatch = el("pattern", { id: P + "hatch", width: 8, height: 8, patternUnits: "userSpaceOnUse", patternTransform: "rotate(45)" }, defs);
    el("line", { x1: 0, y1: 0, x2: 0, y2: 8, stroke: "#dde2e9", "stroke-width": 3 }, hatch);
    const oos = el("pattern", { id: P + "oos", width: 10, height: 10, patternUnits: "userSpaceOnUse", patternTransform: "rotate(45)" }, defs);
    el("rect", { width: 10, height: 10, fill: "#f3f5f8" }, oos);
    el("line", { x1: 0, y1: 0, x2: 0, y2: 10, stroke: "#d3d9e1", "stroke-width": 4 }, oos);

    const room = (x, y, w, h, id, sub, furnish, lx, ly, fill) => {
      const gr = el("g", {}, svg);
      el("rect", { class: "p-room", x, y, width: w, height: h, ...(fill ? { fill } : {}) }, gr);
      if (furnish) furnish(gr);
      lbl(lx ?? x + w / 2, ly ?? y + h / 2, id, sub, gr);
    };
    const lbl = (x, y, id, sub, parent = svg) => {
      if (id) { const t = el("text", { class: "p-room-label", x, y, "text-anchor": "middle" }, parent); t.textContent = id; }
      if (sub) { const t = el("text", { class: "p-room-sub", x, y: id ? y + 15 : y, "text-anchor": "middle" }, parent); t.textContent = sub; }
    };

    // Shell
    el("rect", { class: "p-building", x: 40, y: 40, width: 1100, height: PLAN_H - 40, style: "stroke:none" }, svg); // floor fill; wall drawn last

    // Corridors: main N–S spine + two E–W cross corridors in the left wing
    el("rect", { class: "p-corridor", x: 520, y: 43, width: 90, height: PLAN_H - 46 }, svg);
    for (const cy of [ROW.c1, ROW.c2]) {
      el("rect", { class: "p-corridor", x: 43, y: cy, width: 477, height: 50 }, svg);
      const t = el("text", { class: "p-corr-label", x: 285, y: cy + 30, "text-anchor": "middle" }, svg); t.textContent = "CORRIDOR";
    }
    const cv = el("text", { class: "p-corr-label", x: 565, y: 640, "text-anchor": "middle", transform: "rotate(-90 565 640)" }, svg);
    cv.textContent = "CORRIDOR";

    // Right wing support rooms
    room(620, 50, 230, 160, "T214", "Restroom");
    // Elevator lobby spans the full width to the east wall (no stair)
    room(850, 50, 285, 160, "ELEV-01", "Elevator lobby", (gr) => {
      el("rect", { class: "p-fixture", x: 942, y: 66, width: 100, height: 70 }, gr);
      el("path", { class: "p-fixture", d: "M942 66 L1042 136 M1042 66 L942 136" }, gr);
    }, 992, 170);

    el("rect", { class: "p-room", x: 620, y: 210, width: 515, height: 270, fill: "#fbfcfd" }, svg);
    lbl(880, 250, "T201", "Open collaboration");

    room(620, 340, 72, 140, "T225", "Storage", null, 656, 415, `url(#${P}hatch)`);

    room(620, 480, 300, PLAN_H - 480, "T215", "Break room", (gr) => {
      el("rect", { class: "p-fixture-fill", x: 850, y: 498, width: 54, height: 204, rx: 3 }, gr);
      for (let i = 0; i < 4; i++) el("rect", { class: "p-fixture", x: 856, y: 506 + i * 48, width: 42, height: 40, rx: 3 }, gr);
      for (const [cx, cy] of [[690, 540], [780, 620], [690, 700]]) {
        el("circle", { class: "p-fixture-fill", cx, cy, r: 22 }, gr);
        for (const a of [0, 90, 180, 270]) {
          const r = (a * Math.PI) / 180;
          el("circle", { class: "p-fixture", cx: cx + Math.cos(r) * 34, cy: cy + Math.sin(r) * 34, r: 8 }, gr);
        }
      }
    }, 780, 728);
    el("rect", { class: "p-room", x: 920, y: 480, width: 215, height: PLAN_H - 480, fill: "#fbfcfd" }, svg);

    const layer = el("g", { class: "seatLayer" }, svg);
    for (const s of PLAN_SPACES) drawSpace(layer, s);


    // exterior wall on top of everything so rooms never cover it
    el("rect", { class: "p-building", x: 40, y: 40, width: 1100, height: PLAN_H - 40, style: "fill:none;pointer-events:none" }, svg);
    const na = el("g", { transform: "translate(1105 245)" }, svg);
    el("circle", { r: 16, fill: "#fff", stroke: "#c3cad5" }, na);
    el("path", { d: "M0 -11 L6 6 L0 2 L-6 6 Z", fill: "#1f3a5f" }, na);
    const nt = el("text", { y: 30, "text-anchor": "middle", "font-size": 10, fill: "#7a8596", "font-weight": 700 }, na); nt.textContent = "N";
    svg.dataset.prefix = P;
  }

  // ----- floors drawn in the editor: same look as the original drawing -----
  function planSpacesFor(f) {
    if (!f) return [];
    if (f.plan === "builtin") return PLAN_SPACES;
    return (f.layout?.items || []).filter((i) => (i.type === "cube" || (i.type === "room" && i.bookable)) && i.seat_id)
      .map((i) => ({ id: i.seat_id, x: i.x, y: i.y, w: i.w, h: i.h, desk: i.desk, ret: i.ret, kind: i.type === "room" ? "room" : "cube", name: i.label, sub: i.sub,
                     ...(i.room && /-\d+$/.test(i.number || "") ? { label: deskShort(i.number, true) } : {}) }));
  }
  // the floor shown in a user's "what they can book" preview: the floor in view, else any floor with a plan
  const previewFloor = () => (isDrawn() ? curFloor() : allFloors().find((f) => isDrawn(f))) || null;
  function drawFloor(svg, P, f) {
    if (f?.plan === "builtin") return drawPlan(svg, P);
    drawLayout(svg, P, f?.layout || { width: 1200, height: 800, items: [] });
  }
  function drawLayout(svg, P, L, { image = null, cubeLayer = true } = {}) {
    svg.innerHTML = "";
    const W = L.width || 1200, H = L.height || 800;
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    svg.dataset.wide = W > 1800 ? "1" : "";   // long floors: bigger text so it stays readable when the whole floor is shown
    const defs = el("defs", {}, svg);
    const hatch = el("pattern", { id: P + "hatch", width: 8, height: 8, patternUnits: "userSpaceOnUse", patternTransform: "rotate(45)" }, defs);
    el("line", { x1: 0, y1: 0, x2: 0, y2: 8, stroke: "#dde2e9", "stroke-width": 3 }, hatch);
    const oos = el("pattern", { id: P + "oos", width: 10, height: 10, patternUnits: "userSpaceOnUse", patternTransform: "rotate(45)" }, defs);
    el("rect", { width: 10, height: 10, fill: "#f3f5f8" }, oos);
    el("line", { x1: 0, y1: 0, x2: 0, y2: 10, stroke: "#d3d9e1", "stroke-width": 4 }, oos);
    // the building's own shape when the layout has one (bump-outs for stairs, lifts…), else a plain rectangle
    const ol = (L.outline || []).length > 2 ? L.outline.map((p) => p.join(",")).join(" ") : null;
    const shell = (style) => ol ? el("polygon", { class: "p-building", points: ol, style }, svg)
                                : el("rect", { class: "p-building", x: 6, y: 6, width: W - 12, height: H - 12, style }, svg);
    shell("stroke:none");
    if (image) el("image", { href: image, x: 0, y: 0, width: W, height: H, preserveAspectRatio: "xMinYMin meet", opacity: L.image_opacity ?? 0.35, class: "trace-img" }, svg);
    const ctx = el("g", { class: "ctxLayer" }, svg);
    // bookable rooms are drawn with the spaces (coloured by availability, clickable) rather than as plain rooms
    for (const it of L.items || []) if (!(cubeLayer && it.type === "room" && it.bookable && it.seat_id)) drawContext(ctx, it);
    const layer = el("g", { class: "seatLayer" }, svg);
    if (cubeLayer) for (const it of (L.items || []).filter((i) => i.type === "cube" || (i.type === "room" && i.bookable && i.seat_id)))
      drawSpace(layer, { id: it.seat_id || it._tmp, x: it.x, y: it.y, w: it.w, h: it.h, desk: it.desk, ret: it.ret, label: it.seat_id ? (it.room && /-\d+$/.test(it.number || "") ? deskShort(it.number, true) : undefined) : it.number,
                         kind: it.type === "room" ? "room" : "cube", name: it.label, sub: it.sub });
    shell("fill:none;pointer-events:none");
    svg.dataset.prefix = P;
  }
  // rooms, corridors and labels
  function drawContext(parent, it) {
    if (it.type === "cube") return null;
    const g = el("g", { class: "ctx-item" }, parent);
    if (it.type === "room") {
      // a room can have its own outline (an L-shaped or offset room): points relative to its top-left corner
      if (Array.isArray(it.poly) && it.poly.length > 2)
        el("polygon", { class: "p-room" + (it.bookable ? " bookable" : ""), points: it.poly.map(([px, py]) => `${it.x + px},${it.y + py}`).join(" ") }, g);
      else el("rect", { class: "p-room" + (it.bookable ? " bookable" : ""), x: it.x, y: it.y, width: it.w, height: it.h }, g);
      if (it.label) +it.desks ? officeLabel(g, it) : roomLabel(g, it);
      if (it.bookable) { const t = el("text", { class: "p-room-tag", x: it.x + it.w - 10, y: it.y + 20, "text-anchor": "end" }, g); t.textContent = "BOOKABLE"; }
    } else if (it.type === "corridor") {
      el("rect", { class: "p-corridor", x: it.x, y: it.y, width: it.w, height: it.h }, g);
      const cx = it.x + it.w / 2, cy = it.y + it.h / 2, vert = it.h > it.w;
      const t = el("text", { class: "p-corr-label", x: cx, y: cy + 4, "text-anchor": "middle", ...(vert ? { transform: `rotate(-90 ${cx} ${cy})` } : {}) }, g);
      t.textContent = (it.label ?? "Corridor").toUpperCase();
    } else if (it.type === "label") {
      roomLabel(g, it);
    }
    return g;
  }
  // an office's name and description on one line along its top, above the desks
  function officeLabel(g, it) {
    const base = g.ownerSVGElement?.dataset.wide === "1" ? 18 : 12;
    const t = el("text", { class: "p-room-label office-lbl", x: it.x + 8, y: it.y + 18, style: `font-size:${base}px` }, g);
    t.textContent = it.label + (it.sub ? ` · ${it.sub}` : "");
  }
  // a room's name, shrunk to fit small rooms (lifts, closets)
  function roomLabel(g, it) {
    const base = g.ownerSVGElement?.dataset.wide === "1" ? 24 : 13, len = (it.label || "").length || 1;
    const fs = Math.max(8, Math.min(base, (it.w - 8) / (0.66 * len), it.h * 0.6));
    const sub = it.type === "room" && it.sub ? it.sub : "", ss = Math.min(fs * 0.8, (it.w - 8) / (0.6 * (sub.length || 1)));
    const y = it.y + it.h / 2 + fs * 0.36 - (sub ? ss * 0.7 : 0);
    const t = el("text", { class: "p-room-label", x: it.x + it.w / 2, y, "text-anchor": "middle",
      ...(fs < base ? { style: `font-size:${fs.toFixed(1)}px` } : {}) }, g);
    t.textContent = it.label || "";
    // a description under the name, like "Conference room"
    if (sub) { const d = el("text", { class: "p-room-sub", x: it.x + it.w / 2, y: y + ss * 1.35, "text-anchor": "middle", style: `font-size:${Math.max(7, ss).toFixed(1)}px` }, g); d.textContent = sub; }
  }
  function drawSpace(layer, s) {
    const g = el("g", { class: s.id ? "seat na" : "seat ctx", ...(s.id ? { "data-id": s.id } : {}) }, layer);
    const { x, y, w, h } = s;
    el("rect", { class: "cell", x: x + 2, y: y + 2, width: w - 4, height: h - 4, rx: 7 }, g);
    el("rect", { class: "ring", x: x + 7, y: y + 7, width: w - 14, height: h - 14, rx: 5 }, g); // selection ring, above the fill
    // One desk style for every space: work surface on the top/bottom wall,
    // 64-unit return on the left/right side, monitor bar, chair facing the desk.
    // ret: which side the return is on; "both" makes a U-shaped desk
    if (s.kind === "room") return drawRoomSpace(g, s);
    const desk = s.desk || "top", ret = s.ret || "right";
    if (desk === "left" || desk === "right") return drawSideDesk(g, s);
    const rxs = ret === "both" ? [x + 12, x + w - 28] : [ret === "right" ? x + w - 28 : x + 12];
    const cx = x + w / 2 + (ret === "right" ? -6 : ret === "left" ? 6 : 0);
    // a U-shape has a return on both sides of the number, so its returns are shorter to keep the number clear
    const rl = ret === "both" ? Math.min(64, Math.round(h * 0.38)) : 64;
    if (desk === "bottom") {
      el("rect", { class: "desk", x: x + 12, y: y + h - 28, width: w - 24, height: 16, rx: 2 }, g);
      for (const rx of rxs) el("rect", { class: "desk", x: rx, y: y + h - 12 - rl, width: 16, height: rl, rx: 2 }, g);
      el("rect", { class: "desk", x: x + w / 2 - 18, y: y + h - 19, width: 36, height: 4, rx: 1 }, g);
      chair(g, cx, y + h - 44, true);
    } else {
      el("rect", { class: "desk", x: x + 12, y: y + 12, width: w - 24, height: 16, rx: 2 }, g);
      for (const rx of rxs) el("rect", { class: "desk", x: rx, y: y + 12, width: 16, height: rl, rx: 2 }, g);
      el("rect", { class: "desk", x: x + w / 2 - 18, y: y + 15, width: 36, height: 4, rx: 1 }, g);
      chair(g, cx, y + 44);
    }
    seatLabels(g, s, cx, desk === "bottom" ? y + 30 : ret === "both" ? Math.min(y + h - 10, Math.max(y + h - 30, y + 78)) : y + h - 30,
      desk === "bottom" ? y + 28 : y + h - 44);
  }
  // Desk on the left or right wall (as in Floor 2's drawing): return along the top or bottom ("both" = U-shape),
  // chair facing the desk, number on the open side below the chair.
  function drawSideDesk(g, s) {
    const { x, y, w, h } = s, left = s.desk === "left";
    const ret = ["top", "bottom", "both"].includes(s.ret) ? s.ret : "top";
    const dx = left ? x + 12 : x + w - 28;                 // work surface along the wall
    el("rect", { class: "desk", x: dx, y: y + 12, width: 16, height: h - 24, rx: 2 }, g);
    const rl = Math.min(64, w - 30), rx = left ? x + 12 : x + w - 12 - rl;
    for (const ry of ret === "both" ? [y + 12, y + h - 28] : [ret === "bottom" ? y + h - 28 : y + 12])
      el("rect", { class: "desk", x: rx, y: ry, width: rl, height: 16, rx: 2 }, g);
    el("rect", { class: "desk", x: left ? x + 15 : x + w - 19, y: y + h / 2 - 18, width: 4, height: 36, rx: 1 }, g);   // monitor
    const ccx = left ? x + 44 : x + w - 44, ccy = ret === "bottom" ? y + 40 : y + 48;
    el("rect", { class: "chair", x: ccx - 10, y: ccy - 11, width: 20, height: 22, rx: 6 }, g);
    el("rect", { class: "chair", x: left ? ccx + 10 : ccx - 15, y: ccy - 13, width: 5, height: 26, rx: 2.5 }, g);
    const cx = x + w / 2 + (left ? 8 : -8);
    // the number is always at the bottom; above the return when the return runs along the bottom
    seatLabels(g, s, cx, ret === "bottom" || ret === "both" ? y + h - 34 : y + h - 12, y + h - 36);
  }
  // a reservable meeting room: the whole room is the space; name in the middle, "Conference room" under it
  function drawRoomSpace(g, s) {
    const { x, y, w, h } = s;
    g.dataset.kind = "room";
    // a meeting table with chairs along both long sides, so it reads as a conference room
    const ty = y + h * 0.38;   // name a little above the middle, table below the "Conference room" line
    const tw = Math.min(w * 0.55, 240), th = Math.min(h * 0.16, 34), tx = x + w / 2 - tw / 2, tyT = ty + 46;
    const n = Math.max(2, Math.floor(tw / 34)), gap = tw / n;
    for (let i = 0; i < n; i++) {
      const cx = tx + gap * (i + 0.5);
      el("rect", { class: "room-chair", x: cx - 8, y: tyT - 15, width: 16, height: 12, rx: 4 }, g);
      el("rect", { class: "room-chair", x: cx - 8, y: tyT + th + 3, width: 16, height: 12, rx: 4 }, g);
    }
    el("rect", { class: "room-table", x: tx, y: tyT, width: tw, height: th, rx: 6 }, g);
    seatLabels(g, s, x + w / 2, ty, ty - 14);
  }
  function seatLabels(g, s, cx, ty, tyB) {
    const { w } = s;
    if (!s.id) return;
    // labels sit on the open side; they move up a little when an division badge is shown
    // U-shape: the number sits below the chair, on the open floor of the cube
    g.dataset.ty = ty; g.dataset.tyb = tyB; g.dataset.cx = cx; g.dataset.maxw = w - 28;
    const t1 = el("text", { class: "sid", x: cx, y: ty, "text-anchor": "middle" }, g); t1.textContent = s.label ?? dn(s.id);
    // 🔒 = not bookable for them; sits just right of the number
    const mk = el("g", { class: "acc-mark", style: "display:none" }, g);
    el("circle", { r: 8.5 }, mk);
    el("text", { "text-anchor": "middle", y: 3.8 }, mk);
    el("text", { class: "stype", x: cx, y: ty + (s.kind === "room" ? 19 : 13), "text-anchor": "middle" }, g);
    // division: a coloured dot just left of the number (the legend chips say which colour is which)
    el("circle", { class: "org-dot", r: 6, cy: ty - 6, style: "display:none" }, g);
    el("rect", { class: "org-sq", width: 11, height: 11, rx: 2, y: ty - 11.5, style: "display:none" }, g);
  }
  // chair facing the desk: backrest away from the work surface
  function chair(g, cx, cy, facingDown = false) {
    el("rect", { class: "chair", x: cx - 11, y: cy - 10, width: 22, height: 20, rx: 6 }, g);
    el("rect", { class: "chair", x: cx - 13, y: facingDown ? cy - 15 : cy + 10, width: 26, height: 5, rx: 2.5 }, g);
  }
  const trunc = (s, n) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

  // ------------------------------------------------------------------
  // Availability rendering
  // ------------------------------------------------------------------
  const seatBookings = (id, list = state.reservations) => list.filter((r) => r.seat_id === id);

  // free gaps [startMin, endMin] for a seat on the viewed day (back-to-back bookings allowed)
  function freeGaps(id) {
    const open = toMin(state.cfg.open), close = toMin(state.cfg.close), out = [];
    let cur = open;
    for (const r of seatBookings(id).slice().sort((a, b) => toMin(a.start) - toMin(b.start))) {
      if (toMin(r.start) > cur) out.push([cur, toMin(r.start)]);
      cur = Math.max(cur, toMin(r.end));
    }
    if (cur < close) out.push([cur, close]);
    return out;
  }
  // best default for the form: free time inside the toolbar window, else the first free gap
  function suggestSlot(id) {
    const ws = toMin(state.winStart), we = toMin(state.winEnd), gaps = freeGaps(id);
    for (const [a, b] of gaps) { const s = Math.max(a, ws), e = Math.min(b, we); if (e > s) return [s, e]; }
    return gaps[0] || null;
  }

  // the plan's colours are judged against the toolbar's time window, so the legend says which window
  function paintLegendWindow() {
    if (!state.winStart || !state.winEnd) return;
    const t = ` ${fmt12(state.winStart)}–${fmt12(state.winEnd)}`;
    document.querySelectorAll(".lg-win").forEach((e) => { e.textContent = t; });
  }
  function seatStatus(id) { return rangeStatus(id, toMin(state.winStart), toMin(state.winEnd)); }
  // free / partial / booked for a time range on the viewed day
  function rangeStatus(id, ws, we) {
    const segs = seatBookings(id).map((r) => [Math.max(ws, toMin(r.start)), Math.min(we, toMin(r.end))]).filter(([a, b]) => b > a);
    if (!segs.length) return "free";
    return segs.reduce((acc, [a, b]) => acc + (b - a), 0) >= we - ws ? "booked" : "partial";
  }

  // show/hide the division badge and shift the labels to make room
  function paintOrg(g, seat) {
    const dot = g.querySelector(".org-dot");
    if (!dot) return;
    const org = state.orgById[seat?.org_id], cx = +g.dataset.cx, ty = +g.dataset.ty, sid = g.querySelector(".sid");
    // the number never moves; with an division it shifts right a little to make room for the dot
    let half = 0;
    try { half = sid.getComputedTextLength() / 2; } catch { half = (sid.textContent || "").length * 5.5; }
    if (!half) half = (sid.textContent || "").length * 5.5;
    sid.setAttribute("x", org ? cx + 8 : cx);
    g.querySelector(".acc-mark")?.setAttribute("transform", `translate(${cx + (org ? 8 : 0) + half + 13} ${ty - 5})`);
    const sq = g.querySelector(".org-sq"), square = isDivOrg(org) && sq;
    dot.style.display = org && !square ? "" : "none";
    if (sq) sq.style.display = square ? "" : "none";
    if (!org) return;
    dot.setAttribute("cx", cx + 8 - half - 11);
    dot.style.fill = org.color;
    if (square) { sq.setAttribute("x", cx + 8 - half - 11 - 5.5); sq.style.fill = org.color; }
    g.dataset.org = org.name;
  }
  // white text on dark colours, dark text on light ones (e.g. yellow)
  function readableOn(hex) {
    const n = parseInt(hex.slice(1), 16), r = n >> 16, gr = (n >> 8) & 255, b = n & 255;
    return (0.299 * r + 0.587 * gr + 0.114 * b) > 170 ? "#1b2430" : "#ffffff";
  }
  function paintStatic(g, seat, s) {
    const stype = g.querySelector(".stype");
    const P = g.ownerSVGElement.dataset.prefix;
    const cellRect = g.querySelector(".cell");
    cellRect.style.fill = "";
    if (seat.status === "assigned") {
      g.setAttribute("class", "seat assigned"); stype.textContent = trunc(seat.assigned_to || "Assigned", 18);
    } else {
      g.setAttribute("class", "seat oos"); stype.textContent = "Out of service";
      cellRect.style.fill = `url(#${P}oos)`;
    }
  }

  // ----- who can book what (mirrors the server's rules, so the plan never disagrees with Reserve) -----
  const daysBetween = (a, b) => Math.round((new Date(b + "T12:00:00") - new Date(a + "T12:00:00")) / 864e5);
  // returns { k: yours | open | locked, head: short verdict, detail: one plain sentence, why: both }
  const inUnit = (unit, path) => { const u = (unit || "").toLowerCase(), p = (path || "").toLowerCase(); return !!u && (p === u || p.startsWith(u + "/")); };
  const fullBookerOf = (x) => x && (x.is_admin || x.books_for_all);
  function access(p, id, date = state.date, viewer = state.user) {
    const seat = state.seats[id];
    if (!p || !seat || seat.status !== "shared") return null;
    const org = state.orgById[seat.org_id], booker = viewer || {};
    const you = p.id === booker.id, name = p.first_name || p.name || "They";   // plain text; escaped where shown
    const they = you ? "you" : name, They = you ? "You" : name;
    const out = (k, head, detail) => ({ k, head, detail, why: detail ? `${head}. ${detail}` : head });
    const own = state.orgs.find((o) => o.name.toLowerCase() === (p.org || "").toLowerCase());
    // a plain division's cube (NO) belongs to everyone in it, whatever their tag (NO · Tools)
    const primary = org && own && (own.id === org.id || (!org.tag && own.org.toLowerCase() === org.org.toLowerCase()));
    if (primary) return out("yours", you ? "Your division's cube" : `${name}'s division's cube`, `${org.label} members get priority here.`);
    if (org && (p.extra_orgs || []).includes(org.id)) return out("yours", `${They} can book for ${org.label}`, `An administrator gave ${you ? "you" : "them"} member access, so ${you ? "you get" : "they get"} priority.`);
    // divisions an administrator lets book this cube too, when their own are taken
    const mineIds = new Set([...(p.extra_orgs || []), ...(own ? [own.id, ...state.orgs.filter((o) => !o.tag && o.org.toLowerCase() === own.org.toLowerCase()).map((o) => o.id)] : [])]);
    const via = org && (seat.also_orgs || []).map((x) => state.orgById[x]).find((o) => o && mineIds.has(o.id));
    if (via) return out("open", you ? "You can book this cube too" : `${name} can book this cube too`, `It belongs to ${org.label}; ${via.label} can book it as well.`);
    // nothing set on Admin › Spaces: not set up yet, so administrators only
    if (!org && (seat.unit === "*" || (!seat.unit && seat.type === "room"))) return out("open", you ? "You can book this space" : `${name} can book this space`, "It's open to everyone.");
    if (!org && !seat.unit) {
      const adminish = (x) => x && (x.is_admin || x.books_for_all || x.can_book_any);
      if (adminish(p) || (!you && adminish(booker))) return out("open", you ? "You can book this space" : `You can book this for ${name}`, "It isn't set up yet, so only administrators can book it.");
      return out("locked", "Not set up yet", "An administrator hasn't given this space to a division or office, or opened it to everyone.");
    }
    if (!org && seat.unit === "*") return out("open", you ? "You can book this space" : `${name} can book this space`, "It's open to everyone.");
    // handed to a bureau / directorate / office but no division yet: everyone under it gets priority
    if (!org && seat.unit) {
      const mine = own && inUnit(seat.unit, `${own.office}/${own.org}`);
      if (mine) return out("yours", you ? "Your office's cube" : `${name}'s office's cube`, `${seat.unit} people get priority here.`);
      if (fullBookerOf(p) || (!you && fullBookerOf(booker))) return out("open", you ? "You can book this cube" : `You can book this for ${name}`, `It belongs to ${seat.unit}.`);
      if (S().restrict_org_spaces && !p.can_book_any) return out("locked", you ? "Not available to you" : `Not available to ${name}`, `Only ${seat.unit} people can book this cube.`);
      const n = +S().outsider_days_ahead, ahead = daysBetween(state.cfg.today, date);
      if (ahead > n) return out("locked", "Not available yet", `${seat.unit} people get first pick. ${They} can book it from ${fmtDate(addDays(date, -n), { weekday: "short", month: "short", day: "numeric" })}.`);
      return out("open", you ? "You can book this cube" : `${name} can book this cube`, `It belongs to ${seat.unit}, but it's open to others this close to the day.`);
    }
    if (!org) return out("open", you ? "You can book this cube" : `${name} can book this cube`, "");
    const fullBooker = (x) => x && (x.is_admin || x.books_for_all);
    if (fullBooker(p) || (!you && fullBooker(booker))) {
      const role = (fullBooker(p) ? p : booker).is_admin ? "an admin" : "a booking agent";
      return out("open", you ? "You can book this cube" : `You can book this for ${name}`, `It belongs to ${org.name}; as ${role}, ${fullBooker(p) && !you ? name : "you"} can book it any time.`);
    }
    if (S().restrict_org_spaces && !p.can_book_any) return out("locked", you ? "Not available to you" : `Not available to ${name}`, `Only ${org.name} members can book this cube.`);
    const n = +S().outsider_days_ahead, ahead = daysBetween(state.cfg.today, date);
    if (ahead > n) return out("locked", "Not available yet", `${org.name} members get first pick. ${They} can book it from ${fmtDate(addDays(date, -n), { weekday: "short", month: "short", day: "numeric" })}.`);
    return out("open", you ? "You can book this cube" : `${name} can book this cube`, `It belongs to ${org.name}, but it's open to others this close to the day.`);
  }
  // paint 🔒 and the hover reason on one plan's seats
  function paintAccess(svg, person, date, viewer = state.user) {
    for (const g of svg.querySelectorAll(".seat[data-id]")) {
      const s = { id: g.dataset.id };
      const a = access(person, s.id, date, viewer), mk = g.querySelector(".acc-mark");
      g.classList.remove("acc-yours", "acc-open", "acc-locked", "acc-na", "acc-mine", "acc-yours-desk");
      // assigned / out-of-service cubes can't be booked either: fade them, except a cube assigned to this person
      const seat = state.seats[s.id], mine = person && seat?.status === "assigned" && seat.assigned_user_id === person.id;
      if (a) g.classList.add("acc-" + a.k);
      else if (person && seat) g.classList.add(mine ? "acc-mine" : "acc-na");
      if (mk) { mk.style.display = a?.k === "locked" ? "" : "none"; mk.querySelector("text").textContent = a?.k === "locked" ? "🔒" : ""; }
      if (mine) g.classList.add("acc-yours-desk");
      g.dataset.acc = a ? a.why : "";
    }
  }
  const showAccessFor = () => (state.user ? bookingFor() : null);
  // no "can book" item: an unmarked cube is bookable, and green already means Available
  const accessLegendHtml = (who) => `<li class="acc-k"><span class="acc-sw locked">🔒</span>Faded = can't book</li>${who.id !== state.user.id ? `<li class="acc-for">Showing for <b>${esc(who.name)}</b></li>` : ""}`;

  function renderPlan() {
    paintLegendWindow();
    const f = curFloor(), drawn = isDrawn(f);
    $("plan").style.display = drawn ? "" : "none"; $("zoomCtl").hidden = !drawn; $("planEmpty").hidden = drawn;
    document.querySelector("#view-book .legends").hidden = !drawn;
    if (!drawn) {
      $("planEmptyTitle").textContent = `No plan for ${f ? f.name : "this floor"} yet`;
      $("planEmptyText").textContent = state.user?.is_admin
        ? "Send a screenshot or CAD export of this floor and it'll be drawn in the same style. Its cubes then appear here."
        : "This floor doesn't have a plan yet. Pick another floor above.";
      $("stats").innerHTML = `<div class="stat"><b>—</b><span>No plan yet</span></div>`;
      $("planSubtitle").textContent = `${fmtDate(state.date)} · ${f ? f.location.name + " · " + f.name : ""}`;
      return;
    }
    const key = f.id + ":" + (f.plan === "builtin" ? "b" : JSON.stringify(f.layout || {}).length);
    if (state.drawnKey !== key) { drawFloor($("plan"), "p", f); state.drawnKey = key; pz.base = null; zoomFit(); }
    const open = toMin(state.cfg.open), close = toMin(state.cfg.close), span = close - open;
    const closed = closedReason(state.date);
    $("closedBanner").hidden = !closed;
    $("closedBanner").textContent = closed ? `${closed}. Pick another day to reserve.` : "";
    let free = 0, partial = 0, booked = 0;

    for (const s of planSpacesFor(f)) {
      if (!s.id) continue;
      const g = $("plan").querySelector(`.seat[data-id="${s.id}"]`); if (!g) continue;
      const seat = state.seats[s.id] || { status: "assigned", assigned_to: "" };
      paintOrg(g, seat);
      const dim = orgDim(s.id);
      queueMicrotask(() => g.classList.toggle("dim", !!dim));
      if (seat.status !== "shared") { paintStatic(g, seat, s); g.removeAttribute("tabindex"); continue; }
      g.querySelector(".cell").style.fill = "";
      const st = closed ? "na" : seatStatus(s.id);
      if (st === "free") free++; else if (st === "partial") partial++; else if (st === "booked") booked++;
      g.setAttribute("class", `seat ${st}${state.selected === s.id ? " selected" : ""}${state.pulse?.has(s.id) ? " pulse" : ""}`);
      g.setAttribute("tabindex", "0"); g.setAttribute("role", "button");
      g.setAttribute("aria-label", `${dn(s.id)}, ${st}`);
      g.querySelector(".stype").textContent = closed ? "Closed" : typeLabel(s.id);
    }
    $("stats").innerHTML = closed
      ? `<div class="stat"><b>—</b><span>Closed</span></div>`
      : `<div class="stat"><b>${free}</b><span>Available</span></div>
         <div class="stat"><b>${partial}</b><span>Partly booked</span></div>
         <div class="stat"><b>${booked}</b><span>Booked</span></div>
         <div class="stat"><b>${state.reservations.length}</b><span>Reservations</span></div>`;
    const who = showAccessFor();
    queueMicrotask(() => paintAccess($("plan"), who, state.date));
    if (who) $("accessLegend").innerHTML = accessLegendHtml(who);
    $("planSubtitle").textContent = `${fmtDate(state.date)} · showing ${fmt12(state.winStart)}–${fmt12(state.winEnd)} · ${state.bookable.size} reservable spaces`;
  }

  function renderSide() {
    if (state.selected && !state.bookable.has(state.selected)) state.selected = null;
    const id = state.selected;
    $("sideEmpty").hidden = !!id; $("sideDetail").hidden = !id;
    if (!id) return;
    const seat = state.seats[id];
    $("sdId").textContent = dn(id);
    $("sdType").textContent = seat.label;
    const closed = closedReason(state.date);
    $("sdFeatures").innerHTML = seat.features.map((f) => `<li>${esc(f)}</li>`).join("") + (seat.note ? `<li>${esc(seat.note)}</li>` : "");
    $("sdDate").textContent = fmtDate(state.date, { weekday: "short", month: "short", day: "numeric" });

    const open = toMin(state.cfg.open), close = toMin(state.cfg.close), span = close - open;
    const tl = $("sdTimeline");
    tl.style.setProperty("--hours", span / 60);
    const list = seatBookings(id);
    tl.innerHTML = `<div class="prop" id="sdProp"></div>` +
      list.map((r) => {
        const a = (toMin(r.start) - open) / span * 100, b = (toMin(r.end) - open) / span * 100;
        return `<div class="blk" style="left:${a}%;width:${b - a}%" title="${esc(r.name)} ${r.start}–${r.end}"></div>`;
      }).join("");
    let ticks = tl.nextElementSibling;
    if (!ticks || !ticks.classList.contains("tl-ticks")) { ticks = document.createElement("div"); ticks.className = "tl-ticks"; tl.after(ticks); }
    const step = span > 720 ? 180 : 120, labels = [];
    for (let m = open; m <= close; m += step) labels.push(`<span>${fmtHour(toHHMM(m))}</span>`);
    ticks.innerHTML = labels.join("");
    $("sdBookings").innerHTML = closed
      ? `<li class="empty">${esc(closed)}.</li>`
      : list.length
        ? list.map((r) => `<li><span>${esc(r.name)}${GTAG(r)}${r.department ? ` <span class="muted">· ${esc(r.department)}</span>` : ""}</span><span class="time">${fmt12(r.start)} – ${fmt12(r.end)}</span></li>`).join("")
        : `<li class="empty">No reservations yet for this day.</li>`;
    const gaps = closed ? [] : freeGaps(id);
    $("sdFree").innerHTML = closed ? "" : gaps.length
      ? `<span class="free-lbl">Free:</span>` + gaps.map(([a, b]) => `<button type="button" class="free-chip" data-s="${toHHMM(a)}" data-e="${toHHMM(b)}">${fmt12(toHHMM(a))} – ${fmt12(toHHMM(b))}</button>`).join("")
      : `<span class="free-lbl">Fully booked this day.</span>`;
    $("submitBtn").disabled = !!closed || !gaps.length;
    renderProposal();
  }

  // Proposed booking (form From/To) drawn on the side-panel timeline, coloured by status
  // ----- own division first: free cubes in their PRIMARY division for the chosen window -----
  function ownOrgFree() {
    const p = showAccessFor(), id = state.selected, mode = +(S().own_org_first ?? 1);
    if (isRoom(id)) return null;   // meeting rooms aren't part of "own division first"
    if (!p || !id || !mode || p.is_admin || p.books_for_all || closedReason(state.date)) return null;
    const own = state.orgs.find((o) => o.name.toLowerCase() === (p.org || "").trim().toLowerCase());
    if (!own || state.seats[id]?.org_id === own.id) return null;
    const s = toMin($("fStart").value), e = Math.min(endMin($("fEnd").value), toMin(state.cfg.close));
    if (!(e > s)) return null;
    const free = [...state.bookable].filter((x) => !isRoom(x) && state.seats[x].org_id === own.id && rangeStatus(x, s, e) === "free").sort();
    if (!free.length) return null;
    const booker = state.user, overridable = mode === 1 || (booker.id !== p.id && (booker.is_admin || booker.books_for_all));
    return { own, free, overridable, you: p.id === booker.id, p };
  }
  function updateOwnNote() {
    const box = $("ownNote"), o = ownOrgFree();
    state.pulse = new Set(o ? o.free : []);
    $("plan").querySelectorAll(".seat[data-id]").forEach((g) => g.classList.toggle("pulse", state.pulse.has(g.dataset.id)));
    const btn = $("submitBtn");
    if ($("bookForm").classList.contains("locked")) {   // can't book this cube: offer the cubes they can
      box.hidden = !o; if (o) box.innerHTML = `<div><b>Free in ${esc(o.own.name)}</b> for this time: ${o.free.map(dn).join(", ")}</div><div class="own-actions">${o.free.slice(0, 4).map((x) => `<button type="button" class="sm-btn" data-own="${x}">Switch to ${dn(x)}</button>`).join("")}</div>`;
      if (o) box.className = "own-note";
      btn.disabled = false; btn.textContent = "Show cubes I can book"; return;
    }
    if (!o) { box.hidden = true; btn.disabled = false; btn.textContent = "Reserve space"; return; }
    const when = `${fmt12($("fStart").value)}–${fmtEnd($("fEnd").value)}`, n = o.free.length;
    const whose = o.you ? "Your" : `${esc(o.p.first_name)}'s`;
    box.hidden = false;
    box.className = "own-note" + (o.overridable ? "" : " hard");
    box.innerHTML = `<div><b>${whose} division (${esc(o.own.name)}) has ${n} cube${n === 1 ? "" : "s"} free</b> for ${when}: ${o.free.map(dn).join(", ")}.
      ${o.overridable ? `${o.you ? "Please" : "Ideally"} book one of those first.` : "Book one of those first; other cubes open up when they're full."}</div>
      <div class="own-actions">${o.free.slice(0, 4).map((x) => `<button type="button" class="sm-btn" data-own="${x}">Switch to ${dn(x)}</button>`).join("")}</div>`;
    btn.disabled = !o.overridable; btn.textContent = o.overridable ? "Reserve space" : `Book ${esc(o.own.name)} first`;
  }
  function renderProposal() {
    const id = state.selected, prop = $("sdProp");
    queueMicrotask(updateOwnNote);
    if (!id || !prop) return;
    const closed = closedReason(state.date);
    const s = toMin($("fStart").value), e = Math.min(endMin($("fEnd").value), toMin(state.cfg.close));   // overnight: tonight's part
    const open = toMin(state.cfg.open), span = toMin(state.cfg.close) - open;
    const st = closed ? "closed" : e > s ? rangeStatus(id, s, e) : "invalid";
    const pill = $("sdStatus");
    pill.className = "pill " + (st === "invalid" ? "closed" : st);
    pill.textContent = { free: "Available", partial: "Partly booked", booked: "Booked", closed: "Closed", invalid: "Check times" }[st];
    pill.title = st === "closed" || st === "invalid" ? "" : `For ${fmt12(toHHMM(s))} – ${fmtEnd($("fEnd").value)}`;
    if ($("bookForm").classList.contains("locked")) { pill.className = "pill locked"; pill.textContent = "🔒 Not for you"; pill.title = ""; prop.hidden = true; return; }
    if (closed || e <= s) { prop.hidden = true; return; }
    prop.hidden = false;
    prop.className = "prop " + st;
    prop.style.left = ((s - open) / span * 100) + "%";
    prop.style.width = ((e - s) / span * 100) + "%";
    prop.title = `Your selection: ${fmt12(toHHMM(s))} – ${fmtEnd($("fEnd").value)}`;
  }

  // ------------------------------------------------------------------
  // Roster: single-day timeline or multi-day matrix
  // ------------------------------------------------------------------
  // multi-day roster starts on the configured first day of the week (on or before the selected date)
  function rosterStart() {
    const ws = +(S().week_start ?? 1);
    if (ws < 0) return state.date;
    let d = state.date, g = 0;
    while (dow(d) !== ws && g++ < 7) d = addDays(d, -1);
    return d;
  }
  function rosterDates() {
    const out = []; let d = rosterStart(), guard = 0;
    while (out.length < state.rosterDays && guard++ < 62) {
      const wk = dow(d) === 0 || dow(d) === 6;
      if (S().weekends_open || !wk) out.push(d);
      d = addDays(d, 1);
    }
    return out;
  }

  // ---- shared helpers for both roster views ----
  const rosterIds = () => Object.values(state.seats).filter((x) => x.floor_id === state.floorId).map((x) => x.id).sort((a, b) => dn(a).localeCompare(dn(b), undefined, { numeric: true }));
  const initials = (name) => name.split(/\s+/).filter(Boolean).map((w) => w[0]).join("").slice(0, 3).toUpperCase();
  // free / partial / booked for one seat on one day, judged inside the toolbar's time window
  function dayStatus(list) {
    const ws = toMin(state.winStart), we = toMin(state.winEnd);
    const segs = list.map((r) => [Math.max(ws, toMin(r.start)), Math.min(we, toMin(r.end))]).filter(([a, b]) => b > a);
    if (!segs.length) return list.length ? "partial" : "free";   // booked only outside the window still counts as partly booked
    return segs.reduce((n, [a, b]) => n + (b - a), 0) >= we - ws ? "booked" : "partial";
  }
  // division filter (toolbar or legend): rows of other divisions are faded
  // directorate › division › tags, in order: [{ office, orgs: [{ org, base, tags: [] }] }]
  function orgTree() {
    const offices = [], byOffice = new Map();
    for (const o of state.orgs) {
      let off = byOffice.get(o.office);
      if (!off) { off = { office: o.office, orgs: [], byOrg: new Map() }; byOffice.set(o.office, off); offices.push(off); }
      let g = off.byOrg.get(o.org.toLowerCase());
      if (!g) { g = { org: o.org, base: null, tags: [] }; off.byOrg.set(o.org.toLowerCase(), g); off.orgs.push(g); }
      if (o.tag) g.tags.push(o); else g.base = o;
    }
    return offices;
  }
  // directorate first: "DT/EI/NT/NO · Tools", "DT/EI/NT/NPA"
  const orgPath = (o) => (o ? (o.office ? `${o.office}/` : "") + o.org + (o.tag ? ` · ${o.tag}` : "") : "");
  const orgFullName = orgPath;
  // a division (no team) is drawn square, a team round: in the legend and beside cube numbers
  const isDivOrg = (o) => !!o && !o.tag;
  function orgLegendHtml() {
    const f = state.orgFilter || "";
    const sw = (o, sq) => `<span class="sw${sq ? " sq" : ""}" style="background:${o.color};border-color:${o.color}"></span>`;
    const chip = (o, label, cls = "") => `<button type="button" class="org-chip ${cls} ${f === o.id ? "on" : ""}" data-org="${o.id}" title="${esc(orgFullName(o))}">${sw(o, cls.includes("div"))}${esc(label)}</button>`;
    return orgTree().map((off) => {
      // divisions on their own first, then divisions broken into teams
      const gs = [...off.orgs].sort((x, y) => (x.tags.length > 0) - (y.tags.length > 0));
      const tops = gs.map((g) => {
        if (!g.tags.length) return g.base ? chip(g.base, g.org, "div") : "";
        const open = state.legendOpen?.has(g.org) || f === "org:" + g.org || g.tags.some((t) => t.id === f);
        return `<span class="div-grp${open ? " open" : ""}"><button type="button" class="org-chip div${f === "org:" + g.org ? " on" : ""}" data-org="org:${esc(g.org)}" title="Show all of ${esc(g.org)} and its teams">${g.base ? sw(g.base, true) : ""}${esc(g.org)}</button><button type="button" class="div-open" data-open="${esc(g.org)}" aria-expanded="${open}" title="${open ? "Hide" : "Show"} ${esc(g.org)}'s teams">${open ? "▴" : "▾"} ${g.tags.length} team${g.tags.length === 1 ? "" : "s"}</button></span>`;
      }).join("");
      const teams = gs.filter((g) => g.tags.length && (state.legendOpen?.has(g.org) || f === "org:" + g.org || g.tags.some((t) => t.id === f)))
        .map((g) => `<div class="team-row"><span class="team-of">${esc(g.org)}</span>${g.tags.map((t) => chip(t, t.tag, "team")).join("")}</div>`).join("");
      return `<li class="org-office">${off.office ? `<span class="org-office-lbl">${esc(off.office)}</span>` : ""}<div class="org-office-row">${tops}</div>${teams}</li>`;
    }).join("");
  }
  const orgDim = (id) => {
    const f = state.orgFilter, oid = state.seats[id]?.org_id;
    if (f.startsWith?.("org:")) return (state.orgById[oid]?.org || "").toLowerCase() !== f.slice(4).toLowerCase();   // a whole division, all its tags
    if (f === "__mine") { const a = access(showAccessFor(), id); return !a || a.k === "locked"; }   // "My spaces": only what they can book
    return !!f && (f === "__none" ? !!oid : oid !== f);
  };
  function rowHead(id, cls = "rowh") {
    const seat = state.seats[id] || {}, org = state.orgById[seat.org_id];
    const sub = seat.status === "assigned" ? "Assigned" : seat.status === "out_of_service" ? "Out of service" : org ? esc(org.label) : typeLabel(id);
    return `<td class="${cls} st-${seat.status}">${org ? `<i class="org-dot${isDivOrg(org) ? " sq" : ""}" style="background:${org.color}"></i>` : ""}${dn(id)}<small>${sub}</small></td>`;
  }
  // a booking bar: full name, shortened to username / initials after layout if it doesn't fit
  function barHtml(r, open, span, st) {
    const a = (toMin(r.start) - open) / span * 100, b = (toMin(r.end) - open) / span * 100;
    return `<i class="rbar ${st}" style="left:${a}%;width:${Math.max(b - a, 1.5)}%" data-full="${esc(r.name)}" data-user="${esc(r.username || "")}" data-init="${esc(initials(r.name))}" title="${esc(r.name)}${r.username ? ` (${esc(r.username)})` : r.guest ? " (guest)" : ""} · ${fmt12(r.start)}–${fmt12(r.end)}"><span>${esc(r.name)}</span></i>`;
  }
  function fitBarLabels(root) {
    root.querySelectorAll(".mlabel.fit").forEach((sp) => {
      for (const label of [sp.dataset.full, sp.dataset.init].filter(Boolean).concat("")) {
        sp.textContent = label;
        if (!label || sp.scrollWidth <= sp.clientWidth) break;
      }
    });
    root.querySelectorAll(".rbar").forEach((bar) => {
      const sp = bar.firstElementChild;
      const options = [bar.dataset.full, bar.dataset.user, bar.dataset.init].filter(Boolean).concat("");
      for (const label of options) {
        sp.textContent = label;
        if (!label || sp.scrollWidth <= bar.clientWidth - 6) break;
      }
    });
  }

  async function renderRoster() {
    const who = showAccessFor(); $("rosterAccessLegend").innerHTML = who ? accessLegendHtml(who) : "";
    document.querySelectorAll("#rosterRange button").forEach((b) => b.classList.toggle("on", +b.dataset.days === state.rosterDays));
    if (state.rosterDays === 1) return renderDayRoster();
    const days = rosterDates();
    const { reservations } = await api(`/api/reservations?from=${days[0]}&to=${days[days.length - 1]}`);
    state.rangeRes = reservations;
    const open = toMin(state.cfg.open), span = toMin(state.cfg.close) - open;
    $("rosterSubtitle").textContent = `${fmtDate(days[0], { month: "short", day: "numeric" })} – ${fmtDate(days[days.length - 1], { month: "short", day: "numeric", year: "numeric" })} · ${reservations.length} reservation${reservations.length === 1 ? "" : "s"} · colours use ${fmt12(state.winStart)}–${fmt12(state.winEnd)} · click a cell to book`;
    let html = `<table><thead><tr><th></th>`;
    for (const d of days) {
      const c = closedReason(d);
      html += `<th class="${d === state.cfg.today ? "today" : ""} ${d < state.cfg.today ? "past" : ""} ${c ? "closed" : ""}" title="${esc(c || "")}"><button data-goto="${d}">${fmtDate(d, { weekday: "short" })}<br>${fmtDate(d, { month: "numeric", day: "numeric" })}</button></th>`;
    }
    html += `</tr></thead><tbody>`;
    for (const id of rosterIds()) {
      const seat = state.seats[id] || { status: "assigned" };
      html += `<tr class="${orgDim(id) ? "dim" : ""}">${rowHead(id)}`;
      for (const d of days) {
        const c = closedReason(d);
        if (c) { html += `<td class="closed" title="${esc(c)}"></td>`; continue; }
        if (seat.status === "assigned") {
          const nm = seat.assigned_to || "Assigned";
          html += `<td><div class="mcell assigned" title="${seat.assigned_to ? `Assigned to ${esc(seat.assigned_to)}` : "Assigned · person not named yet"}"><span class="mlabel fit" data-full="${esc(nm)}" data-init="${esc(seat.assigned_to ? initials(nm) : "")}">${esc(nm)}</span></div></td>`;
          continue;
        }
        if (seat.status === "out_of_service") {
          html += `<td><div class="mcell oos" title="Out of service${seat.note ? ": " + esc(seat.note) : ""}"><span class="mlabel fit" data-full="${esc(seat.note || "")}">${esc(seat.note || "")}</span></div></td>`;
          continue;
        }
        const list = reservations.filter((r) => r.date === d && r.seat_id === id);
        const st = dayStatus(list);
        const chips = list.slice().sort((a, b) => toMin(a.start) - toMin(b.start)).map((r) => barHtml(r, open, span, st)).join("");
        const past = d < state.cfg.today;   // earlier days of the week: view only
        const acc = past ? null : access(showAccessFor(), id, d), locked = acc?.k === "locked";
        const tip = past ? "Past day" : locked ? `🔒 ${acc.why}` : list.length ? "" : "Free · click to book";
        html += `<td><div class="mcell ${st} ${past ? "past" : locked ? "locked" : "bookable"} chips" data-seat="${id}" data-day="${d}" title="${esc(tip)}">${chips}${locked && !list.length ? `<span class="lock-ic" aria-hidden="true">🔒</span>` : ""}</div></td>`;
      }
      html += `</tr>`;
    }
    html += `</tbody></table>`;
    const box = $("gantt"); box.className = "matrix"; box.innerHTML = html;
    fitBarLabels(box);
  }

  function renderDayRoster() {
    const open = toMin(state.cfg.open), close = toMin(state.cfg.close), span = close - open;
    const box = $("gantt"); box.className = "gantt";
    const c = closedReason(state.date);
    $("rosterSubtitle").textContent = `${fmtDate(state.date)} · ${c ? c : `${state.reservations.length} reservation${state.reservations.length === 1 ? "" : "s"} · colours use ${fmt12(state.winStart)}–${fmt12(state.winEnd)}`}`;
    const hours = span / 60;
    let ticks = ""; for (let m = open; m <= close; m += 60) ticks += `<span style="left:${(m - open) / span * 100}%">${fmtHour(toHHMM(m))}</span>`;
    let html = `<div class="g-row head"><div></div><div class="g-ticks">${ticks}</div></div>`;
    for (const id of rosterIds()) {
      const seat = state.seats[id] || { status: "assigned" };
      const org = state.orgById[seat.org_id];
      const sub = seat.status === "assigned" ? "Assigned" : seat.status === "out_of_service" ? "Out of service" : org ? esc(org.label) : typeLabel(id);
      let track;
      if (c) track = `<div class="g-track closed" title="${esc(c)}"></div>`;
      else if (seat.status === "assigned") track = `<div class="g-track assigned"><span class="mlabel">${esc(seat.assigned_to || "Assigned")}</span></div>`;
      else if (seat.status === "out_of_service") track = `<div class="g-track oos"><span class="mlabel">${esc(seat.note || "Out of service")}</span></div>`;
      else {
        const list = seatBookings(id), st = dayStatus(list), acc = access(showAccessFor(), id), locked = acc?.k === "locked";
        track = `<div class="g-track ${st}${locked ? " locked" : ""}" style="--hours:${hours}" ${locked ? `title="${esc("🔒 " + acc.why)}"` : ""}>${list.map((r) => barHtml(r, open, span, st)).join("")}${locked && !list.length ? `<span class="mlabel lock-lbl">🔒 ${esc(acc.head)}</span>` : ""}</div>`;
      }
      html += `<div class="g-row ${orgDim(id) ? "dim" : ""}"><div class="g-name">${org ? `<i class="org-dot${isDivOrg(org) ? " sq" : ""}" style="background:${org.color}"></i>` : ""}${dn(id)}<small>${sub}</small></div>${track}</div>`;
    }
    box.innerHTML = html;
    fitBarLabels(box);
  }

  // ------------------------------------------------------------------
  // My reservations
  // ------------------------------------------------------------------
  async function loadMine() {
    const box = $("mineList");
    if (!state.user) {
      $("mineSub").textContent = "Sign in to see and cancel your bookings.";
      box.innerHTML = `<div class="signin-prompt"><p>Sign in to see your reservations.</p><button class="primary-btn" type="button" data-signin>Sign in</button></div>`;
      box.querySelector("[data-signin]").onclick = () => openAuth("in");
      return;
    }
    $("mineSub").textContent = `Upcoming bookings for ${state.user.name} (${state.user.username})` + (state.people?.length ? ", plus any you made for others." : ".");
    try {
      const { reservations } = await api("/api/reservations/mine");
      if (!reservations.length) { box.innerHTML = `<p class="muted">You have no upcoming reservations.</p>`; return; }
      box.innerHTML = reservations.map((r) => `
        <div class="mine-item">
          <div class="mi-seat">${dn(r.seat_id)}<small>${esc(whereOf(r.seat_id))}</small></div>
          <div class="mi-body"><b>${fmtDate(r.date)}</b>${r.for_other ? ` <span class="for-tag">For ${esc(r.name)}${r.guest ? " (guest)" : ""}</span>` : r.booked_by ? ` <span class="for-tag by">Booked by ${esc(r.booked_by)}</span>` : ""}<br><small>${fmt12(r.start)} – ${fmt12(r.end)} · ${esc(state.seats[r.seat_id]?.label || "")}${r.department ? " · " + esc(r.department) : ""}${r.notes ? " · " + esc(r.notes) : ""}</small></div>
          <button class="danger-btn" data-cancel="${r.id}">Cancel</button>
        </div>`).join("");
      box.querySelectorAll("[data-cancel]").forEach((b) => b.addEventListener("click", async () => {
        if (!(await confirmBox("Cancel reservation?", "This frees the space for others.", "Cancel reservation", "Keep it"))) return;
        try {
          await api(`/api/reservations/${b.dataset.cancel}`, { method: "DELETE" });
          toast("Reservation cancelled");
          await loadMine(); await refresh();
        } catch (e) { toast(e.message, false); }
      }));
    } catch (e) { box.innerHTML = `<p class="form-msg err">${esc(e.message)}</p>`; }
  }

  // ------------------------------------------------------------------
  // Accounts: sign in, create account, change password
  // ------------------------------------------------------------------
  function setUser(user, token) {
    state.user = user;
    if (token !== undefined) { state.token = token; store.set("ch_token", token); }
    $("signinBtn").hidden = !!user; $("userMenu").hidden = !user;
    document.querySelector(".tab-admin").hidden = !user?.is_admin;
    showVehTab();
    if (user) {
      $("userName").textContent = user.username;
      $("userAvatar").textContent = (user.first_name[0] + user.last_name[0]).toUpperCase();
      $("upName").textContent = user.name; $("upUser").textContent = user.username + (user.is_admin ? " · Admin" : "");
      $("fDept").value = user.org || "";
    }
    if (!user?.is_admin && state.view === "admin") switchView("book");
    renderBookingAs();
    if (state.view === "mine") loadMine();
  }
  // who the booking is for: yourself, or (admins and group admins) someone you may book for
  const GUEST = "__guest";
  const isGuestPick = () => $("fFor").value === GUEST;
  // a stand-in person for "Someone without an account", shaped like the people list so access() works on it
  function guestPerson() {
    const name = $("gName").value.trim().replace(/\s+/g, " ");
    const org = (state.guestOrgs || []).find((o) => o.id === $("gOrg").value);
    return { id: GUEST, guest: true, name: name || "Guest", first_name: name || "Guest", last_name: "", username: "guest",
             org: org ? org.name : "", extra_orgs: [], is_admin: false, can_book_any: false, books_for_all: false };
  }
  const bookingFor = () => isGuestPick() ? guestPerson() : (state.people || []).find((p) => p.id === $("fFor").value) || state.user;
  const initialsOf = (who) => (who.guest ? who.name.split(" ").filter(Boolean).map((w) => w[0]).slice(0, 2).join("") || "G"
                                         : who.first_name[0] + who.last_name[0]).toUpperCase();
  function renderBookingAs() {
    const u = state.user, who = u && bookingFor();
    $("signinPrompt").hidden = !!u; $("bookForm").hidden = !u;
    if (!u) { $("bookingAs").innerHTML = ""; return; }
    const other = who.id !== u.id;
    $("guestBox").hidden = !who.guest;
    $("bookingAs").innerHTML = `<span class="avatar sm${other ? " other" : ""}${who.guest ? " guest" : ""}">${esc(initialsOf(who))}</span><span>${other ? "Booking for" : "Booking as"} <b>${esc(who.guest && !$("gName").value.trim() ? "someone without an account" : who.name)}</b> <span class="muted">${who.guest ? `(guest${who.org ? " · " + esc(who.org) : ""})` : `(${esc(who.username)})`}</span>${other ? `<br><small class="muted">Booked by you, ${esc(u.username)}</small>` : ""}</span>`;
  }
  async function loadBookFor() {
    const u = state.user;
    state.people = []; state.guestOrgs = []; state.guests = [];
    if (u && (u.is_admin || u.books_for_all || (u.manages_orgs || []).length)) {
      try { ({ people: state.people, guest_orgs: state.guestOrgs = [], guests: state.guests = [] } = await api("/api/book-for")); }
      catch { state.people = []; state.guestOrgs = []; state.guests = []; }
    }
    const keep = $("fFor").value;
    const canGuest = state.guestOrgs.length > 0;
    $("forRow").hidden = !state.people.length && !canGuest;
    $("fFor").innerHTML = u ? `<option value="">Myself (${esc(u.name)})</option>` + state.people.map((p) =>
      `<option value="${p.id}">${esc(p.name)} · ${esc(p.username)}${p.org ? " · " + esc(p.org) : ""}</option>`).join("")
      + (canGuest ? `<option value="${GUEST}">Someone without an account…</option>` : "") : "";
    $("fFor").value = state.people.some((p) => p.id === keep) || (keep === GUEST && canGuest) ? keep : "";
    fillGuestOrgs();
    $("gNames").innerHTML = state.guests.map((g) => `<option value="${esc(g.name)}">${esc(g.org)}</option>`).join("");
    renderBookingAs();
  }
  // division for a guest: required, starts as the booker's own division when they may use it
  function fillGuestOrgs() {
    const sel = $("gOrg"), keep = sel.value, orgs = state.guestOrgs || [];
    const mine = orgs.find((o) => o.name.toLowerCase() === (state.user?.org || "").toLowerCase());
    sel.innerHTML = (mine ? "" : `<option value="">Choose…</option>`) + orgs.map((o) => `<option value="${o.id}">${esc(o.name)}</option>`).join("");
    sel.value = orgs.some((o) => o.id === keep) ? keep : mine ? mine.id : "";
  }
  const suggestUsername = (first, last) => {
    const f = (first || "").replace(/[^A-Za-z]/g, ""), l = (last || "").replace(/[^A-Za-z]/g, "");
    return f && l ? f[0].toUpperCase() + f.slice(1).toLowerCase() + l[0].toUpperCase() : "";
  };
  function openAuth(tab = "in", note = "") {
    const allowSignup = !!S().allow_self_registration;
    $("authTabs").hidden = !allowSignup; $("noSignup").hidden = allowSignup;
    authTab(allowSignup ? tab : "in");
    $("siMsg").className = note ? "form-msg err" : "form-msg"; $("siMsg").textContent = note;
    $("suMsg").textContent = ""; $("suMsg").className = "form-msg";
    $("suOrg").innerHTML = `<option value="">— None —</option>` + state.orgs.map((o) => `<option value="${esc(o.name)}">${esc(orgPath(o))}</option>`).join("");
    $("authModal").hidden = false;
    $("authClose").hidden = document.body.classList.contains("locked");
    setTimeout(() => (tab === "up" && allowSignup ? $("suFirst") : $("siUser")).focus(), 30);
  }
  function authTab(t) {
    document.querySelectorAll("#authTabs button").forEach((b) => b.classList.toggle("on", b.dataset.t === t));
    $("signinForm").hidden = t !== "in"; $("signupForm").hidden = t !== "up";
    $("authTitle").textContent = t === "in" ? "Sign in" : "Create your account";
  }
  function openPwModal(forced = false) {
    $("pwModal").hidden = false; $("pwModal").dataset.forced = forced ? "1" : "";
    $("pwClose").hidden = forced; $("pwCurWrap").hidden = forced;
    $("pwCancel").hidden = forced; $("pwSignout").hidden = !forced;
    $("pwTitle").textContent = forced ? "Choose a new password" : "Change password";
    $("pwIntro").textContent = forced ? "Your password was reset by an administrator. Choose a new one to continue." : "";
    $("pwIntro").hidden = !forced;
    for (const i of ["pwCur", "pwNew", "pwNew2"]) $(i).value = "";
    $("pwMsg").textContent = ""; $("pwMsg").className = "form-msg";
    setTimeout(() => (forced ? $("pwNew") : $("pwCur")).focus(), 30);
  }
  // One dialog for messages and small forms. Closes with OK, Cancel, the × button or Esc.
  // onOk may throw to keep the dialog open (e.g. to show a validation message).
  let dialogClose = null;
  function openDialog({ title, html, ok = "Done", cancel = null, onOk = null, isForm = false, wide = false }) {
    $("infoModal").querySelector(".modal").classList.toggle("wide", wide);
    $("infoTitle").textContent = title; $("infoBody").innerHTML = html;
    $("infoOk").textContent = ok; $("infoOk").disabled = false;
    $("infoCancel").hidden = !cancel; if (cancel) $("infoCancel").textContent = cancel;
    $("infoModal").dataset.form = isForm ? "1" : "";
    $("infoModal").hidden = false;
    return new Promise((res) => {
      const close = (v) => { $("infoModal").hidden = true; dialogClose = null; res(v); };
      dialogClose = () => close(false);
      $("infoOk").onclick = async () => {
        if (!onOk) return close(true);
        $("infoOk").disabled = true;
        try { await onOk(); close(true); } catch { /* onOk shows its own message */ } finally { $("infoOk").disabled = false; }
      };
      $("infoCancel").onclick = $("infoClose").onclick = () => close(false);
      const form = $("infoBody").querySelector("form");
      if (form) form.addEventListener("submit", (e) => { e.preventDefault(); $("infoOk").click(); });
    });
  }
  const showInfo = (title, html) => openDialog({ title, html });
  async function afterSignIn(r) {
    setUser(r.user, r.token);
    $("authModal").hidden = true;
    if (r.user.must_change) openPwModal(true);   // stays on the sign-in screen until a new password is set
    else { await enterApp(); toast(`Signed in as ${r.user.username}`); }
  }
  async function signOut() {
    try { await api("/api/auth/logout", { method: "POST" }); } catch { /* ignore */ }
    store.set("ch_token", null); location.reload();   // back to the sign-in screen, nothing left on the page
  }
  // ----- sign-in gate: nothing of the app is shown or loaded until someone is signed in -----
  function showGate(pub) {
    document.body.classList.add("locked");
    state.cfg = pub; state.orgs = pub.organizations || [];
    $("siteName").textContent = pub.settings.site_name;
    document.body.classList.toggle("setup", !!pub.needs_setup);
    if (pub.needs_setup) { store.set("ch_token", null); $("setupModal").hidden = false; setTimeout(() => $("stFirst").focus(), 50); }
    else if (!state.user?.must_change) openAuth("in");
  }
  async function enterApp() {
    const cfg = await api("/api/config");
    if (cfg.public) return showGate(cfg);
    applyConfig(cfg);
    setUser(state.user);   // re-apply now that divisions are loaded
    await loadBookFor();
    if (!state.started) {
      state.started = true;
      state.rosterDays = +S().roster_days || 5;
      // the plan is drawn by renderPlan for the current floor
      let d = state.cfg.today, guard = 0;
      while (closedReason(d) && guard++ < 14) d = addDays(d, 1);
      setDate(d);
    }
    document.body.classList.remove("locked");
    for (const m of ["authModal", "setupModal"]) $(m).hidden = true;
    if (vehicleLinkId() && !state.cfg.vehicle_qr) history.replaceState(null, "", location.pathname + location.search);
    else if (vehicleLinkId()) { if (state.user) openVehicleLink().catch((e) => toast(e.message, false)); else openAuth("in", "Sign in to start or end a trip, or to book the vehicle."); }
  }

  // ------------------------------------------------------------------
  // Admin
  // ------------------------------------------------------------------
  function openAdmin() {
    const ok = !!state.user?.is_admin;
    $("adminLogin").hidden = ok; $("adminPanel").hidden = !ok;
    if (ok) showAdminSec(state.adminSec);
  }
  // what's been edited in Admin but not saved yet
  function unsavedAdmin() {
    if (state.view !== "admin") return "";
    const rows = document.querySelectorAll("#spacesTbl tr.dirty, #orgTbl tr.dirty").length;
    const parts = [];
    if (rows) parts.push(`${rows} row${rows === 1 ? "" : "s"} with unsaved changes`);
    if ($("settingsForm").classList.contains("dirty") && !$("sec-settings").hidden) parts.push("unsaved booking rules");
    if (!$("ed").hidden && ED.dirty) parts.push("an unsaved floor plan");
    return parts.join(" and ");
  }
  async function okToLeaveAdmin() {
    const what = unsavedAdmin();
    return !what || confirmBox("Discard unsaved changes?", `You have ${what}. Leaving now will lose them.`, "Discard changes", "Keep editing");
  }
  function showAdminSec(sec) {
    state.adminSec = sec;
    document.querySelectorAll("#adminNav button").forEach((b) => b.classList.toggle("on", b.dataset.sec === sec));
    for (const s of ["locations", "spaces", "orgs", "users", "reservations", "settings", "closures", "usage", "vehicles"]) $("sec-" + s).hidden = s !== sec;
    ({ locations: renderLocations, spaces: loadSpaces, orgs: renderOrgs, users: loadUsers, reservations: loadAdminRes, settings: fillSettings, closures: renderClosures, usage: loadUsage, vehicles: loadVehAdmin })[sec]();
  }

  // ----- slide and zoom the floor plan inside its frame -----
  // Ctrl/⌘ + scroll or pinch to zoom at the pointer; drag (or scroll) to slide once zoomed; buttons for +, −, fit.
  const pz = { s: 1, x: 0, y: 0, base: null, dragged: false, max: 4 };
  function pzBase() {
    if (!pz.base) { const [x, y, w, h] = $("plan").getAttribute("viewBox").split(/\s+/).map(Number); pz.base = { x, y, w, h }; }
    return pz.base;
  }
  function pzApply() {
    const b = pzBase(), w = b.w / pz.s, h = b.h / pz.s;
    pz.x = Math.min(Math.max(pz.x, b.x), b.x + b.w - w); pz.y = Math.min(Math.max(pz.y, b.y), b.y + b.h - h);
    $("plan").setAttribute("viewBox", `${pz.x} ${pz.y} ${w} ${h}`);
    const zoomed = pz.s > 1.001;
    $("planViewport").classList.toggle("zoomed", zoomed);
    $("zoomOut").disabled = !zoomed; $("zoomFit").disabled = !zoomed; $("zoomIn").disabled = pz.s >= pz.max - 0.001;
    $("tooltip").hidden = true;
  }
  // zoom by factor around a point given as fractions (0..1) of the visible frame
  function pzZoom(f, fx = 0.5, fy = 0.5) {
    const b = pzBase(), oldW = b.w / pz.s, oldH = b.h / pz.s;
    const s2 = Math.min(pz.max, Math.max(1, pz.s * f));
    const w = b.w / s2, h = b.h / s2;
    pz.x += (oldW - w) * fx; pz.y += (oldH - h) * fy; pz.s = s2; pzApply();
  }
  function zoomFit() { const b = pzBase(); pz.s = 1; pz.x = b.x; pz.y = b.y; pzApply(); }
  function initPanZoom() {
    const svg = $("plan"), vp = $("planViewport");
    const frac = (e) => { const r = svg.getBoundingClientRect(); return [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height]; };
    $("zoomIn").addEventListener("click", () => pzZoom(1.4));
    $("zoomOut").addEventListener("click", () => pzZoom(1 / 1.4));
    $("zoomFit").addEventListener("click", zoomFit);
    vp.addEventListener("wheel", (e) => {
      if (e.ctrlKey || e.metaKey) { e.preventDefault(); const [fx, fy] = frac(e); pzZoom(Math.exp(-e.deltaY * 0.01), fx, fy); return; }
      if (pz.s > 1.001) {   // zoomed in: scrolling slides the plan instead of the page
        e.preventDefault(); const r = svg.getBoundingClientRect(), b = pzBase();
        pz.x += e.deltaX * (b.w / pz.s) / r.width; pz.y += e.deltaY * (b.h / pz.s) / r.height; pzApply();
      }
    }, { passive: false });
    // drag to slide (mouse, pen or one finger); two fingers pinch to zoom
    const pts = new Map(); let start = null, pinch = null;
    vp.addEventListener("pointerdown", (e) => {
      if (e.target.closest(".zoom-ctl")) return;
      pts.set(e.pointerId, e); pz.dragged = false;
      if (pts.size === 1) start = { x: e.clientX, y: e.clientY, px: pz.x, py: pz.y };
      if (pts.size === 2) { const [a, c] = [...pts.values()]; pinch = { d: Math.hypot(a.clientX - c.clientX, a.clientY - c.clientY), s: pz.s }; }
    });
    vp.addEventListener("pointermove", (e) => {
      if (!pts.has(e.pointerId)) return;
      pts.set(e.pointerId, e);
      if (pts.size === 2 && pinch) {
        const [a, c] = [...pts.values()], d = Math.hypot(a.clientX - c.clientX, a.clientY - c.clientY);
        const [fx, fy] = frac({ clientX: (a.clientX + c.clientX) / 2, clientY: (a.clientY + c.clientY) / 2 });
        pzZoom((pinch.s * d / pinch.d) / pz.s, fx, fy); pz.dragged = true; return;
      }
      if (!start || pz.s <= 1.001) return;
      const dx = e.clientX - start.x, dy = e.clientY - start.y;
      if (!pz.dragged && Math.hypot(dx, dy) < 5) return;   // a small wobble is still a click
      if (!pz.dragged) { pz.dragged = true; vp.setPointerCapture(e.pointerId); vp.classList.add("dragging"); }
      const r = svg.getBoundingClientRect(), b = pzBase();
      pz.x = start.px - dx * (b.w / pz.s) / r.width; pz.y = start.py - dy * (b.h / pz.s) / r.height; pzApply();
    });
    const end = (e) => {
      pts.delete(e.pointerId); if (pts.size < 2) pinch = null;
      if (!pts.size) { start = null; vp.classList.remove("dragging"); setTimeout(() => (pz.dragged = false), 0); }
    };
    vp.addEventListener("pointerup", end); vp.addEventListener("pointercancel", end);
    pzApply();
  }

  // =====================================================================
  // Floor plan editor (Admin › Spaces): trace an uploaded image, place cubes,
  // corridors, rooms and labels; everything snaps and can be aligned/spaced.
  // =====================================================================
  const ED = { L: null, sel: new Set(), undo: [], zoom: 1, img: null, fid: null, k: 0, drag: null, dirty: false };
  const edKey = () => "k" + (++ED.k);
  const edItems = () => ED.L.items;
  const edGet = (k) => ED.L.items.find((i) => i._k === k);
  const edSnap = (v) => { const g = +$("edSnap").value || 1; return Math.round(v / g) * g; };
  function edPush() { ED.undo.push(JSON.stringify(ED.L)); if (ED.undo.length > 60) ED.undo.shift(); ED.dirty = true; }
  async function edOpenFor(fid) {
    const f = floorById(fid); if (!f || f.plan === "builtin") return;
    ED.fid = fid; ED.sel.clear(); ED.undo = []; ED.zoom = 1; ED.dirty = false;
    const L = JSON.parse(JSON.stringify(f.layout || { width: 1200, height: 800, items: [], show_image: true, image_opacity: 0.35 }));
    L.items.forEach((i) => (i._k = edKey()));
    ED.L = L;
    if (ED.img) { URL.revokeObjectURL(ED.img); ED.img = null; }
    if (f.has_image) {
      try { const r = await fetch(`/api/plan-image/${fid}`, { headers: { "X-Session-Token": state.token } }); if (r.ok) ED.img = URL.createObjectURL(await r.blob()); } catch { /* no image */ }
    }
    $("ed").hidden = false; document.querySelector("#sec-spaces .admin-split").hidden = true; $("bulkBar").hidden = true;
    $("edOpen").hidden = true; $("spBld").disabled = $("spFlr").disabled = true;
    $("edShowImg").checked = L.show_image !== false; $("edOpacity").value = Math.round((L.image_opacity ?? 0.35) * 100);
    $("edMsg").textContent = ""; $("edMsg").className = "form-msg";
    ED.wall = null; ED.tracing = false; $("edTrace").classList.remove("on");
    edRender();
    if (ED.img) setTimeout(edWallMap, 50);   // read the walls in the background so snapping is ready
  }
  function edClose() {
    $("ed").hidden = true; document.querySelector("#sec-spaces .admin-split").hidden = false; $("bulkBar").hidden = false;
    $("edOpen").hidden = false; $("spBld").disabled = $("spFlr").disabled = false; ED.dirty = false;
  }
  function edRender() {
    const svg = $("edSvg"), L = ED.L;
    drawLayout(svg, "ed", { ...L, items: [] }, { image: L.show_image !== false ? ED.img : null });
    const ctx = svg.querySelector(".ctxLayer"), seats = svg.querySelector(".seatLayer");
    for (const it of L.items) {
      if (it.type === "cube") {
        drawSpace(seats, { id: it._k, x: it.x, y: it.y, w: it.w, h: it.h, desk: it.desk, ret: it.ret, label: deskShort(it.number, it.room) || "?" });
        const g = seats.lastChild; g.setAttribute("class", "seat free ed-item"); g.dataset.k = it._k; g.querySelector(".stype").textContent = "";
      } else { const g = drawContext(ctx, it); g.classList.add("ed-item"); g.dataset.k = it._k; el("rect", { class: "ed-hit", x: it.x, y: it.y, width: it.w, height: it.h }, g); }
    }
    // selection outlines + one resize handle when a single item is selected
    const ov = el("g", { class: "ed-ov" }, svg);
    for (const k of ED.sel) { const it = edGet(k); if (it) el("rect", { class: "ed-selbox", x: it.x - 3, y: it.y - 3, width: it.w + 6, height: it.h + 6, rx: 6 }, ov); }
    if (ED.sel.size === 1) { const it = edGet([...ED.sel][0]); if (it) el("rect", { class: "ed-handle", "data-handle": "1", x: it.x + it.w - 7, y: it.y + it.h - 7, width: 14, height: 14, rx: 3 }, ov); }
    svg.style.width = `${Math.round(100 * ED.zoom)}%`;
    edSide();
    const n = ED.sel.size, cubes = [...ED.sel].map(edGet).filter((i) => i?.type === "cube").length;
    $("edDistH").disabled = $("edDistV").disabled = n < 3; $("edAlign").disabled = $("edSame").disabled = n < 2;
    $("edFlip").disabled = $("edRet").disabled = !cubes; $("edDel").disabled = !n; $("edUndo").disabled = !ED.undo.length;
  }
  function edSide() {
    const box = $("edSide"), sel = [...ED.sel].map(edGet).filter(Boolean), L = ED.L;
    const cubes = L.items.filter((i) => i.type === "cube").length;
    if (!sel.length) {
      box.innerHTML = `<h4>Floor</h4>
        <div class="ed-2"><label>Width<input type="number" data-floor="width" value="${L.width}" min="400" max="6000" step="10"></label><label>Height<input type="number" data-floor="height" value="${L.height}" min="300" max="6000" step="10"></label></div>
        <p class="hint">${cubes} cube${cubes === 1 ? "" : "s"} on this floor.</p>
        <h4>How to</h4>
        <ul class="ed-tips"><li><b>Upload floor image</b> to trace over (a screenshot or CAD export).</li><li><b>+ Block of cubes</b> lays out rows evenly, numbered for you.</li><li>Drag to move; drag empty space to select several; <b>Shift</b>-click to add to a selection.</li><li>Arrow keys nudge; <b>Delete</b> removes; <b>Ctrl/⌘+D</b> duplicates; <b>Ctrl/⌘+Z</b> undoes.</li><li>Use <b>Align</b> and <b>Space ↔ / ↕</b> to tidy rows.</li></ul>`;
      return;
    }
    if (sel.length > 1) {
      const cs = sel.filter((i) => i.type === "cube");
      box.innerHTML = `<h4>${sel.length} selected</h4>${cs.length ? `<p class="hint">Renumber the ${cs.length} selected cube${cs.length === 1 ? "" : "s"} left to right, row by row.</p>
        <div class="ed-2"><label>Start at<input id="edRenStart" value="${esc(cs[0].number || "101")}"></label><label>Step<input id="edRenStep" type="number" value="1" min="1"></label></div>
        <button type="button" class="sm-btn" id="edRenumber">Renumber</button>` : ""}
        <div class="ed-2"><label>Width<input type="number" data-all="w" placeholder="mixed" step="10"></label><label>Height<input type="number" data-all="h" placeholder="mixed" step="10"></label></div>`;
      return;
    }
    const it = sel[0];
    box.innerHTML = `<h4>${{ cube: "Cube", room: "Room", corridor: "Corridor", label: "Label" }[it.type]}</h4>
      ${it.type === "cube" ? `<label>Number<input data-prop="number" value="${esc(it.number || "")}" maxlength="12"></label>
        <div class="ed-2"><label>Desk<select data-prop="desk">${[["top", "Top wall"], ["bottom", "Bottom wall"], ["left", "Left wall"], ["right", "Right wall"]].map(([v, t]) => `<option value="${v}" ${(it.desk || "top") === v ? "selected" : ""}>${t}</option>`).join("")}</select></label>
        <label>Return<select data-prop="ret">${(["left", "right"].includes(it.desk) ? [["top", "Top"], ["bottom", "Bottom"], ["both", "Both (U-shape)"]] : [["right", "Right"], ["left", "Left"], ["both", "Both sides (U-shape)"]])
          .map(([v, t]) => `<option value="${v}" ${edRet(it) === v ? "selected" : ""}>${t}</option>`).join("")}</select></label></div>
        ${it.seat_id ? `<p class="hint">Saved cube: renumbering keeps its bookings and settings.</p>` : `<p class="hint">New cube: it becomes bookable (shared) when you save.</p>`}`
      : `<label>Label<input data-prop="label" value="${esc(it.label || "")}" maxlength="40" placeholder="${it.type === "corridor" ? "Corridor" : it.type === "room" ? "e.g. T130" : "e.g. Break room"}"></label>`
        + (it.type === "room" ? `<label><span>Description <span class="opt">(optional)</span></span><input data-prop="sub" value="${esc(it.sub || "")}" maxlength="40" placeholder="e.g. Conference room"></label>
          ${it.bookable ? "" : `<label>Desks (occupants)<select data-prop="desks">${[0, 1, 2, 3, 4, 5, 6, 7, 8].map((n) => `<option value="${n}" ${(+it.desks || 0) === n ? "selected" : ""}>${n ? `${n} desk${n === 1 ? "" : "s"}` : "None"}</option>`).join("")}</select></label>`}
          ${+it.desks ? `<p class="hint">Each desk is its own space (${esc(deskNumber(it, 0, +it.desks))}${+it.desks > 1 ? `, ${esc(deskNumber(it, 1, +it.desks))}…` : ""}). Assign it to someone or leave it shared so it can be booked, like a cube. Click a desk to flip it. The office itself isn't booked.</p>`
            : `<label class="check"><input type="checkbox" data-prop="bookable" ${it.bookable ? "checked" : ""}> People can reserve this room</label>`}` : "")}
      ${it.type === "room" && ED.img ? `<button type="button" class="sm-btn" id="edFit" title="Reshape this room to the walls on the floor image">Fit to walls</button>` : ""}
      ${(ED.L.outline || []).length > 2 && it.type !== "label" && !edBoxInside(it.x, it.y, it.w, it.h) ? `<p class="ed-warn">This ${it.type} is outside the building outline. Drag it inside, or set X and Y.</p>` : ""}
      <div class="ed-2"><label>X<input type="number" data-prop="x" value="${it.x}" step="5"></label><label>Y<input type="number" data-prop="y" value="${it.y}" step="5"></label></div>
      <div class="ed-2"><label>Width<input type="number" data-prop="w" value="${it.w}" min="10" step="5"></label><label>Height<input type="number" data-prop="h" value="${it.h}" min="10" step="5"></label></div>`;
  }
  // is a point inside the building outline (no outline = the whole floor)?
  function edInBuilding(x, y) {
    const o = ED.L.outline || []; if (o.length < 3) return x >= 0 && y >= 0 && x <= ED.L.width && y <= ED.L.height;
    let inside = false;
    for (let a = 0, b = o.length - 1; a < o.length; b = a++) {
      const [xa, ya] = o[a], [xb, yb] = o[b];
      if ((ya > y) !== (yb > y) && x < ((xb - xa) * (y - ya)) / (yb - ya) + xa) inside = !inside;
    }
    return inside;
  }
  const edBoxInside = (x, y, w, h) => [[x, y], [x + w, y], [x, y + h], [x + w, y + h], [x + w / 2, y + h / 2]].every(([px, py]) => edInBuilding(px, py));
  // a free spot for new items: an empty patch inside the building first, then anywhere on the floor, else make the floor taller
  function edFreeSpot(w, h) {
    const L = ED.L, items = L.items;
    const clear = (x, y) => x >= 10 && y >= 10 && x + w <= L.width - 10 && y + h <= L.height - 10 &&
      !items.some((i) => x < i.x + i.w + 8 && x + w + 8 > i.x && y < i.y + i.h + 8 && y + h + 8 > i.y);
    if (!items.length) return { x: 30, y: 30 };
    for (let y = 20; y + h < L.height; y += 20) for (let x = 20; x + w < L.width; x += 20) if (clear(x, y) && edBoxInside(x, y, w, h)) return { x, y, inside: true };
    for (let y = 20; y + h < L.height; y += 20) for (let x = 20; x + w < L.width; x += 20) if (clear(x, y)) return { x, y };
    const bottom = Math.max(...items.map((i) => i.y + i.h));
    ED.L.height = Math.max(ED.L.height, bottom + h + 40);   // no room: make the floor taller
    return { x: 30, y: bottom + 20 };
  }
  // bring the selected item into view in the editor canvas
  function edReveal(it) {
    requestAnimationFrame(() => document.querySelector(`#edSvg [data-k="${it._k}"]`)?.scrollIntoView({ behavior: "smooth", block: "center", inline: "center" }));
  }
  // the return choices depend on the desk wall: left/right for top/bottom desks, top/bottom for side desks
  const edRet = (it) => ["left", "right"].includes(it.desk) ? (["top", "bottom", "both"].includes(it.ret) ? it.ret : "top")
                                                             : (["left", "right", "both"].includes(it.ret) ? it.ret : "right");
  // ----- offices: a room with desks. Each desk is a cube linked to the room (room = the room's rid),
  // so it can be assigned or booked on its own; the office itself is never booked.
  const edDesksOf = (room) => room.rid ? ED.L.items.filter((i) => i.type === "cube" && i.room === room.rid) : [];
  const deskNumber = (room, i, n) => (n === 1 ? room.label || "Office" : `${room.label || "Office"}-${i + 1}`);
  // on the plan a desk in a shared office shows just its desk number ("1", "2"); its full name is T223-1
  const deskShort = (num, inOffice) => (inOffice && /-\d+$/.test(num || "") ? num.split("-").pop() : num);
  function edLayoutDesks(room) {
    const n = Math.max(0, Math.min(8, +room.desks || 0));
    if (n && !room.rid) room.rid = "r" + Math.random().toString(36).slice(2, 9);
    const old = edDesksOf(room);
    // desks fill the room under its name: one row up to 3 desks, then two rows facing each other
    const rows = n <= 3 ? 1 : 2, cols = Math.ceil(n / rows), pad = 6, head = 26;
    const aw = room.w - pad * 2, ah = room.h - head - pad, cw = aw / cols, ch = ah / rows;
    const keep = [];
    for (let i = 0; i < n; i++) {
      const r = Math.floor(i / cols), c = i % cols, d = old[i] || { type: "cube", room: room.rid, desk: r ? "bottom" : "top", ret: "right", _k: edKey() };
      Object.assign(d, { x: Math.round(room.x + pad + c * cw), y: Math.round(room.y + head + r * ch), w: Math.round(cw), h: Math.round(ch), number: deskNumber(room, i, n) });
      if (!old[i]) ED.L.items.push(d);
      keep.push(d);
    }
    ED.L.items = ED.L.items.filter((i) => !(i.type === "cube" && i.room === room.rid) || keep.includes(i));
    if (!n) delete room.rid;
  }
  // renumber an office's desks after its name changes, without moving them
  function edRenumberDesks(room) { const ds = edDesksOf(room); ds.forEach((d, i) => (d.number = deskNumber(room, i, ds.length))); }
  function edAdd(type) {
    edPush();
    const size = { cube: [150, 130], corridor: [400, 50], room: [220, 160], label: [160, 30] }[type];
    const p = edFreeSpot(...size);
    const nums = ED.L.items.filter((i) => i.type === "cube").map((i) => parseInt(i.number, 10)).filter((n) => !isNaN(n));
    const it = { type, x: edSnap(p.x), y: edSnap(p.y), w: size[0], h: size[1], _k: edKey() };
    if (type === "cube") Object.assign(it, { number: String(nums.length ? Math.max(...nums) + 1 : 101), desk: "top", ret: "right" });
    if (type === "corridor") it.label = "Corridor";
    if (type === "room") it.label = "Room";
    if (type === "label") it.label = "Label";
    ED.L.items.push(it); ED.sel = new Set([it._k]); edRender(); edReveal(it);
    if (!p.inside) toast(`No empty space inside the building, so the new ${type} is outside it. Drag it into place.`, false, 6000);
  }
  async function edAddBlock() {
    const nums = ED.L.items.filter((i) => i.type === "cube").map((i) => parseInt(i.number, 10)).filter((n) => !isNaN(n));
    const html = `<form class="ed-block"><div class="ed-2"><label>Rows<input id="ebRows" type="number" value="2" min="1" max="20"></label><label>Cubes per row<input id="ebCols" type="number" value="3" min="1" max="30"></label></div>
      <div class="ed-2"><label>Cube width<input id="ebW" type="number" value="150" min="60" step="10"></label><label>Cube height<input id="ebH" type="number" value="130" min="60" step="10"></label></div>
      <div class="ed-2"><label>Gap between cubes<input id="ebGap" type="number" value="6" min="0" step="2"></label><label>First number<input id="ebStart" value="${nums.length ? Math.max(...nums) + 1 : 101}"></label></div>
      <label class="check"><input type="checkbox" id="ebPairs" checked> Back-to-back rows (desks alternate top / bottom)</label>
      <label class="check"><input type="checkbox" id="ebCorr" checked> Add a corridor after every second row</label>
      <div class="form-msg" id="ebMsg"></div><button type="submit" hidden></button></form>`;
    let spec = null;
    const ok = await openDialog({ title: "Add a block of cubes", html, ok: "Add cubes", cancel: "Cancel", isForm: true, onOk: async () => {
      const v = (id) => +$(id).value;
      if (!(v("ebRows") >= 1 && v("ebCols") >= 1 && v("ebW") >= 60 && v("ebH") >= 60)) { $("ebMsg").className = "form-msg err"; $("ebMsg").textContent = "Check the numbers."; throw new Error(); }
      spec = { rows: v("ebRows"), cols: v("ebCols"), w: v("ebW"), h: v("ebH"), gap: v("ebGap"), start: $("ebStart").value.trim() || "101", pairs: $("ebPairs").checked, corr: $("ebCorr").checked };
    } });
    if (!ok || !spec) return;
    edPush();
    const corrH = 50, totalH = spec.rows * spec.h + (spec.rows - 1) * spec.gap + (spec.corr ? Math.floor((spec.rows - 1) / 2) * (corrH - spec.gap) : 0);
    const p = edFreeSpot(spec.cols * (spec.w + spec.gap), totalH);
    const startNum = parseInt(spec.start, 10), prefix = isNaN(startNum) ? spec.start : "";
    const width = String(spec.start).length;
    let y = edSnap(p.y), n = 0; const added = [];
    for (let r = 0; r < spec.rows; r++) {
      for (let c = 0; c < spec.cols; c++) {
        const numStr = isNaN(startNum) ? `${prefix}${n + 1}` : String(startNum + n).padStart(width, "0");
        const it = { type: "cube", x: edSnap(p.x) + c * (spec.w + spec.gap), y, w: spec.w, h: spec.h, number: numStr,
          desk: spec.pairs && r % 2 === 1 ? "bottom" : "top", ret: "right", _k: edKey() };
        ED.L.items.push(it); added.push(it._k); n++;
      }
      y += spec.h + spec.gap;
      if (spec.corr && r % 2 === 1 && r < spec.rows - 1) {
        const cw = spec.cols * spec.w + (spec.cols - 1) * spec.gap;
        const it = { type: "corridor", label: "Corridor", x: edSnap(p.x), y: y - spec.gap + 4, w: cw, h: corrH - 8, _k: edKey() };
        ED.L.items.push(it); added.push(it._k); y += corrH - spec.gap;
      }
    }
    // grow the floor if the block doesn't fit
    ED.L.height = Math.max(ED.L.height, y + 20); ED.L.width = Math.max(ED.L.width, edSnap(p.x) + spec.cols * (spec.w + spec.gap) + 20);
    ED.sel = new Set(added); edRender();
  }
  function edAlign(how) {
    const sel = [...ED.sel].map(edGet).filter(Boolean); if (sel.length < 2) return;
    edPush();
    const L = Math.min(...sel.map((i) => i.x)), R = Math.max(...sel.map((i) => i.x + i.w)), T = Math.min(...sel.map((i) => i.y)), B = Math.max(...sel.map((i) => i.y + i.h));
    for (const i of sel) {
      if (how === "left") i.x = L; else if (how === "right") i.x = R - i.w; else if (how === "hcenter") i.x = Math.round((L + R) / 2 - i.w / 2);
      else if (how === "top") i.y = T; else if (how === "bottom") i.y = B - i.h; else if (how === "vcenter") i.y = Math.round((T + B) / 2 - i.h / 2);
    }
    edRender();
  }
  function edDistribute(axis) {
    const sel = [...ED.sel].map(edGet).filter(Boolean); if (sel.length < 3) return;
    edPush();
    const pos = axis === "x" ? "x" : "y", size = axis === "x" ? "w" : "h";
    sel.sort((a, b) => a[pos] - b[pos]);
    const start = sel[0][pos], end = sel[sel.length - 1][pos] + sel[sel.length - 1][size];
    const gap = (end - start - sel.reduce((s, i) => s + i[size], 0)) / (sel.length - 1);
    let cur = start; for (const i of sel) { i[pos] = Math.round(cur); cur += i[size] + gap; }
    edRender();
  }
  function edEach(fn) { const sel = [...ED.sel].map(edGet).filter(Boolean); if (!sel.length) return; edPush(); sel.forEach(fn); edRender(); }
  function edRenumber() {
    const cs = [...ED.sel].map(edGet).filter((i) => i?.type === "cube"); if (!cs.length) return;
    const start = $("edRenStart").value.trim(), step = Math.max(1, +$("edRenStep").value || 1), base = parseInt(start, 10);
    if (isNaN(base)) return toast("Start with a number, e.g. 101", false);
    edPush();
    // row by row (cubes whose tops are within half a cube are one row), then left to right
    cs.sort((a, b) => (Math.abs(a.y - b.y) < a.h / 2 ? a.x - b.x : a.y - b.y));
    cs.forEach((c, i) => (c.number = String(base + i * step).padStart(start.length, "0")));
    edRender();
  }
  // ----- reading the floor image: walls to snap to, and rooms found by their walls -----
  // The image is drawn at its own proportions from the top-left, so 1 image pixel = ED.wall.s floor units.
  async function edWallMap() {
    if (!ED.img) return null;
    if (ED.wall?.src === ED.img) { ED.wall.s = Math.min(ED.L.width / ED.wall.iw, ED.L.height / ED.wall.ih); return ED.wall; }
    const im = new Image(); im.src = ED.img;
    try { await im.decode(); } catch { return null; }
    const k = Math.min(1, 3000 / Math.max(im.naturalWidth, im.naturalHeight));   // big photos are read at up to 3000 px
    const iw = Math.round(im.naturalWidth * k), ih = Math.round(im.naturalHeight * k);
    const cv = document.createElement("canvas"); cv.width = iw; cv.height = ih;
    const cx = cv.getContext("2d", { willReadFrequently: true }); cx.fillStyle = "#fff"; cx.fillRect(0, 0, iw, ih); cx.drawImage(im, 0, 0, iw, ih);
    const px = cx.getImageData(0, 0, iw, ih).data, n = iw * ih;
    const lum = new Uint8Array(n); for (let i = 0; i < n; i++) lum[i] = (px[i * 4] * 299 + px[i * 4 + 1] * 587 + px[i * 4 + 2] * 114) / 1000;
    // anything darker than the paper is ink; blocked = ink grown by one pixel so hairline gaps close
    const ink = new Uint8Array(n); for (let i = 0; i < n; i++) ink[i] = lum[i] < 205 ? 1 : 0;
    const blk = new Uint8Array(n);
    for (let y = 0; y < ih; y++) for (let x = 0; x < iw; x++) if (ink[y * iw + x])
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const X = x + dx, Y = y + dy; if (X >= 0 && Y >= 0 && X < iw && Y < ih) blk[Y * iw + X] = 1; }
    // wall lines for snapping: long straight runs of darker ink, kept as the faces of each wall band
    const dark = (i) => lum[i] < 190, minRun = Math.max(14, Math.round(Math.min(iw, ih) * 0.03));
    const segs = { h: [], v: [] };
    const runs = (len, other, at) => { const out = []; let a = -1; for (let t = 0; t <= len; t++) { const on = t < len && dark(at(t)); if (on && a < 0) a = t; if (!on && a >= 0) { if (t - a >= minRun) out.push([a, t]); a = -1; } } return out; };
    for (let y = 0; y < ih; y++) for (const [a, b] of runs(iw, ih, (x) => y * iw + x)) segs.h.push({ at: y, a, b });
    for (let x = 0; x < iw; x++) for (const [a, b] of runs(ih, iw, (y) => y * iw + x)) segs.v.push({ at: x, a, b });
    // a wall several pixels thick gives a run on each row: keep only its two faces
    const faces = (list) => {
      const key = (r) => `${r.at}`; const by = new Map(); list.forEach((r) => (by.get(key(r)) || by.set(key(r), []).get(key(r))).push(r));
      const has = (at, r) => (by.get(`${at}`) || []).some((q) => q.a < r.b && q.b > r.a);
      return list.filter((r) => !has(r.at - 1, r) || !has(r.at + 1, r)).map((r) => ({ ...r, face: has(r.at - 1, r) ? 1 : 0 }));
    };
    const s = Math.min(ED.L.width / iw, ED.L.height / ih);
    ED.wall = { src: ED.img, iw, ih, blk, s, h: faces(segs.h), v: faces(segs.v) };
    return ED.wall;
  }
  // the enclosed area around a floor point, as an outline in floor units (null when it leaks into open space)
  function edFindRoom(Wm, fx, fy) {
    const { iw, ih, blk, s } = Wm, cap = Math.round(iw * ih * 0.12);
    const fill = (x0, y0) => {
      if (x0 < 0 || y0 < 0 || x0 >= iw || y0 >= ih || blk[y0 * iw + x0]) return null;
      const seen = new Uint8Array(iw * ih), q = new Int32Array(cap + 4); let h = 0, t = 0; q[t++] = y0 * iw + x0; seen[y0 * iw + x0] = 1;
      while (h < t) {
        const i = q[h++], x = i % iw, y = (i - x) / iw;
        for (const j of [x + 1 < iw ? i + 1 : -1, x > 0 ? i - 1 : -1, y + 1 < ih ? i + iw : -1, y > 0 ? i - iw : -1]) {
          if (j < 0 || seen[j] || blk[j]) continue;
          if (t >= cap) return null;   // too big: not closed off
          if ((j % iw) === 0 || (j % iw) === iw - 1 || j < iw || j >= iw * (ih - 1)) return null;   // reached the edge of the drawing
          seen[j] = 1; q[t++] = j;
        }
      }
      return t >= 300 ? seen : null;   // a few hundred pixels at least, so a click on a room's lettering doesn't pick the inside of a letter
    };
    const cx = Math.round(fx / s), cy = Math.round(fy / s);
    let reg = null;
    for (let rad = 0; rad < 40 && !reg; rad += 3) for (let k = 0; k < (rad ? 16 : 1) && !reg; k++) {
      const a = (2 * Math.PI * k) / 16; reg = fill(Math.round(cx + rad * Math.cos(a)), Math.round(cy + rad * Math.sin(a)));
    }
    if (!reg) return null;
    // grow back by the pixel the walls were grown by, so the room reaches the wall
    const g = new Uint8Array(iw * ih);
    for (let i = 0; i < reg.length; i++) if (reg[i]) { const x = i % iw, y = (i - x) / iw; for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const X = x + dx, Y = y + dy; if (X >= 0 && Y >= 0 && X < iw && Y < ih) g[Y * iw + X] = 1; } }
    return edOutline(g, iw, ih, s);
  }
  // outer edge of a pixel region -> a simplified outline (straight walls stay straight, angled walls stay angled)
  function edOutline(g, iw, ih, s) {
    const on = (x, y) => x >= 0 && y >= 0 && x < iw && y < ih && g[y * iw + x];
    // every pixel side between the region and the outside, as a clockwise edge from one corner to the next
    const W1 = iw + 1, next = new Map(); let start = -1;
    const add = (a, b) => { if (!next.has(a)) next.set(a, []); next.get(a).push(b); if (start < 0) start = a; };
    for (let y = 0; y < ih; y++) for (let x = 0; x < iw; x++) {
      if (!g[y * iw + x]) continue;
      if (!on(x, y - 1)) add(y * W1 + x, y * W1 + x + 1);
      if (!on(x + 1, y)) add(y * W1 + x + 1, (y + 1) * W1 + x + 1);
      if (!on(x, y + 1)) add((y + 1) * W1 + x + 1, (y + 1) * W1 + x);
      if (!on(x - 1, y)) add((y + 1) * W1 + x, y * W1 + x);
    }
    // the first edge found is on the top row of the region, so it's on the outer edge: follow it round
    const pts = []; let v = start;
    for (let guard = next.size * 2 + 4; guard > 0; guard--) {
      pts.push([v % W1, Math.floor(v / W1)]);
      const outs = next.get(v); if (!outs?.length) break;
      v = outs.length > 1 ? outs.splice(0, 1)[0] : outs.pop();
      if (v === start) break;
    }
    if (pts.length < 4) return null;
    const dp = (P, eps) => {   // Douglas–Peucker
      if (P.length < 3) return P; const [a, b] = [P[0], P[P.length - 1]]; let im = 0, dm = 0;
      for (let i = 1; i < P.length - 1; i++) { const [x0, y0] = P[i], L = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1; const dd = Math.abs((b[0] - a[0]) * (a[1] - y0) - (a[0] - x0) * (b[1] - a[1])) / L; if (dd > dm) { dm = dd; im = i; } }
      return dm > eps ? [...dp(P.slice(0, im + 1), eps).slice(0, -1), ...dp(P.slice(im), eps)] : [a, b];
    };
    const half = Math.floor(pts.length / 2);
    let poly = [...dp(pts.slice(0, half + 1), 1.6).slice(0, -1), ...dp([...pts.slice(half), pts[0]], 1.6).slice(0, -1)];
    // tidy: square up nearly-straight edges
    poly = poly.map(([px, py]) => [px * s, py * s]);
    for (let i = 0; i < poly.length; i++) { const a = poly[i], b = poly[(i + 1) % poly.length]; if (Math.abs(a[0] - b[0]) < 2 * s) b[0] = a[0]; if (Math.abs(a[1] - b[1]) < 2 * s) b[1] = a[1]; }
    const xs = poly.map((p) => p[0]), ys = poly.map((p) => p[1]);
    const x0 = Math.min(...xs), y0 = Math.min(...ys), x1 = Math.max(...xs), y1 = Math.max(...ys);
    const r1 = (v) => Math.round(v * 10) / 10;
    const rect = poly.length <= 4 && poly.every(([px, py]) => (Math.abs(px - x0) < 1 || Math.abs(px - x1) < 1) && (Math.abs(py - y0) < 1 || Math.abs(py - y1) < 1));
    return { x: r1(x0), y: r1(y0), w: r1(x1 - x0), h: r1(y1 - y0), poly: rect ? null : poly.map(([px, py]) => [r1(px - x0), r1(py - y0)]) };
  }
  // shape a room to the walls found around a point
  function edShapeRoom(it, f) {
    Object.assign(it, { x: f.x, y: f.y, w: f.w, h: f.h });
    if (f.poly && f.poly.length <= 40) it.poly = f.poly; else delete it.poly;
    if (+it.desks) edLayoutDesks(it);
  }
  async function edTraceAt(p, fitIt) {
    const Wm = await edWallMap();
    if (!Wm) return toast("Upload a floor image first: rooms are found from its walls.", false);
    const f = edFindRoom(Wm, p.x, p.y);
    if (!f) return toast("Couldn't find walls all the way around that spot. It may open onto a corridor. Draw it with + Room instead.", false, 6000);
    edPush();
    if (fitIt) { edShapeRoom(fitIt, f); ED.sel = new Set([fitIt._k]); }
    else { const it = { type: "room", label: "Room", _k: edKey() }; edShapeRoom(it, f); ED.L.items.push(it); ED.sel = new Set([it._k]); }
    edRender();
    const lab = $("edSide").querySelector('[data-prop="label"]'); if (lab && !fitIt) { lab.focus(); lab.select(); }
    toast(fitIt ? "Fitted to the walls" : "Room found. Give it a name.");
  }
  // ----- snapping while dragging: walls on the image, the building outline, other spaces -----
  function edSnapLines(exclude) {
    const v = [], h = [], L = ED.L;
    for (const it of L.items) {
      if (exclude.has(it)) continue;
      v.push({ at: it.x, a: it.y, b: it.y + it.h }, { at: it.x + it.w, a: it.y, b: it.y + it.h });
      h.push({ at: it.y, a: it.x, b: it.x + it.w }, { at: it.y + it.h, a: it.x, b: it.x + it.w });
    }
    const o = L.outline || [];
    for (let i = 0; i < o.length; i++) {
      const [x1, y1] = o[i], [x2, y2] = o[(i + 1) % o.length];
      if (Math.abs(x1 - x2) < 0.5) v.push({ at: x1, a: Math.min(y1, y2), b: Math.max(y1, y2) });
      if (Math.abs(y1 - y2) < 0.5) h.push({ at: y1, a: Math.min(x1, x2), b: Math.max(x1, x2) });
    }
    if (ED.wall && L.show_image !== false) {
      const s = ED.wall.s;
      for (const r of ED.wall.v) v.push({ at: (r.at + r.face) * s, a: r.a * s, b: r.b * s });
      for (const r of ED.wall.h) h.push({ at: (r.at + r.face) * s, a: r.a * s, b: r.b * s });
    }
    return { v, h };
  }
  // best line within reach for any of the given edges; returns the shift and the line
  function edSnapAxis(lines, edges, a, b, tol) {
    let best = null;
    for (const e of edges) for (const ln of lines) {
      if (ln.b < a - tol || ln.a > b + tol) continue;   // the line has to run alongside the edge
      const d = ln.at - e; if (Math.abs(d) <= tol && (!best || Math.abs(d) < Math.abs(best.d))) best = { d, ln };
    }
    return best;
  }
  function edGuides(gs) {
    const svg = $("edSvg"); svg.querySelectorAll(".ed-guide").forEach((n) => n.remove());
    for (const [axis, at, a, b] of gs) el("line", axis === "v" ? { class: "ed-guide", x1: at, x2: at, y1: a, y2: b } : { class: "ed-guide", y1: at, y2: at, x1: a, x2: b }, svg);
  }
  const edSnapOn = (e) => $("edWalls").checked && !e.altKey;
  // pointer interactions on the canvas (in drawing units)
  function edPt(e) { const svg = $("edSvg"), pt = svg.createSVGPoint(); pt.x = e.clientX; pt.y = e.clientY; return pt.matrixTransform(svg.getScreenCTM().inverse()); }
  function edWire() {
    const svg = $("edSvg");
    svg.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      if (ED.tracing) { ED.tracing = false; $("edTrace").classList.remove("on"); svg.classList.remove("tracing"); edTraceAt(edPt(e)); return; }
      const p = edPt(e), handle = e.target.closest("[data-handle]"), item = e.target.closest(".ed-item");
      if (handle) { const it = edGet([...ED.sel][0]); edPush(); ED.drag = { mode: "resize", it, p0: p, w0: it.w, h0: it.h, poly0: it.poly ? it.poly.map((q) => [...q]) : null }; }
      else if (item) {
        const k = item.dataset.k;
        if (e.shiftKey) { ED.sel.has(k) ? ED.sel.delete(k) : ED.sel.add(k); edRender(); return; }
        if (!ED.sel.has(k)) ED.sel = new Set([k]);
        edPush();
        const movers = new Set([...ED.sel].map(edGet).filter(Boolean));
        for (const it of [...movers]) if (it.type === "room") edDesksOf(it).forEach((d) => movers.add(d));   // an office's desks move with it
        ED.drag = { mode: "move", p0: p, start: [...movers].map((it) => [it, it.x, it.y]), moved: false };
      } else { ED.drag = { mode: "marquee", p0: p, add: e.shiftKey }; }
      svg.setPointerCapture(e.pointerId);
      if (ED.drag.mode !== "marquee") edRender();
    });
    svg.addEventListener("pointermove", (e) => {
      const d = ED.drag; if (!d) return;
      const p = edPt(e), dx = p.x - d.p0.x, dy = p.y - d.p0.y;
      if (d.mode === "move") {
        if (!d.moved && Math.hypot(dx, dy) < 3) return;
        d.moved = true;
        // keep the whole selection inside the floor
        const minX = Math.min(...d.start.map(([, x0]) => x0)), minY = Math.min(...d.start.map(([, , y0]) => y0));
        const maxX = Math.max(...d.start.map(([it, x0]) => x0 + it.w)), maxY = Math.max(...d.start.map(([it, , y0]) => y0 + it.h));
        let cdx = Math.max(-minX, Math.min(ED.L.width - maxX, dx)), cdy = Math.max(-minY, Math.min(ED.L.height - maxY, dy));
        // pull the selection's edges onto walls, the outline or neighbouring spaces within a few screen pixels
        let sx = null, sy = null;
        if (edSnapOn(e)) {
          d.lines ||= edSnapLines(new Set(d.start.map(([it]) => it)));
          const tol = 9 / ($("edSvg").getScreenCTM()?.a || 1);
          sx = edSnapAxis(d.lines.v, [minX + cdx, maxX + cdx], minY + cdy, maxY + cdy, tol);
          sy = edSnapAxis(d.lines.h, [minY + cdy, maxY + cdy], minX + cdx, maxX + cdx, tol);
          if (sx) cdx += sx.d; if (sy) cdy += sy.d;
        }
        const r1 = (v) => Math.round(v * 10) / 10;
        for (const [it, x0, y0] of d.start) { it.x = Math.max(0, sx ? r1(x0 + cdx) : edSnap(x0 + cdx)); it.y = Math.max(0, sy ? r1(y0 + cdy) : edSnap(y0 + cdy)); }
        edRender();
        edGuides([...(sx ? [["v", sx.ln.at, Math.min(sx.ln.a, minY + cdy), Math.max(sx.ln.b, maxY + cdy)]] : []), ...(sy ? [["h", sy.ln.at, Math.min(sy.ln.a, minX + cdx), Math.max(sy.ln.b, maxX + cdx)]] : [])]);
      } else if (d.mode === "resize") {
        let w = d.w0 + dx, h = d.h0 + dy, sx = null, sy = null;
        if (edSnapOn(e)) {
          d.lines ||= edSnapLines(new Set([d.it, ...(d.it.type === "room" ? edDesksOf(d.it) : [])]));
          const tol = 9 / ($("edSvg").getScreenCTM()?.a || 1), it = d.it;
          sx = edSnapAxis(d.lines.v, [it.x + w], it.y, it.y + h, tol); sy = edSnapAxis(d.lines.h, [it.y + h], it.x, it.x + w, tol);
          if (sx) w += sx.d; if (sy) h += sy.d;
        }
        d.it.w = Math.max(20, sx ? Math.round(w * 10) / 10 : edSnap(w)); d.it.h = Math.max(20, sy ? Math.round(h * 10) / 10 : edSnap(h));
        // an odd-shaped room keeps its shape: its outline stretches with it
        if (d.poly0) d.it.poly = d.poly0.map(([px, py]) => [Math.round((px * d.it.w / d.w0) * 10) / 10, Math.round((py * d.it.h / d.h0) * 10) / 10]);
        edRender();
        edGuides([...(sx ? [["v", sx.ln.at, Math.min(sx.ln.a, d.it.y), Math.max(sx.ln.b, d.it.y + d.it.h)]] : []), ...(sy ? [["h", sy.ln.at, Math.min(sy.ln.a, d.it.x), Math.max(sy.ln.b, d.it.x + d.it.w)]] : [])]);
      } else if (d.mode === "marquee") {
        let r = $("edSvg").querySelector(".ed-marquee");
        if (!r) r = el("rect", { class: "ed-marquee" }, $("edSvg"));
        const x = Math.min(p.x, d.p0.x), y = Math.min(p.y, d.p0.y);
        r.setAttribute("x", x); r.setAttribute("y", y); r.setAttribute("width", Math.abs(dx)); r.setAttribute("height", Math.abs(dy));
        d.box = { x, y, w: Math.abs(dx), h: Math.abs(dy) };
      }
    });
    const up = () => {
      const d = ED.drag; ED.drag = null; if (!d) return;
      edGuides([]);
      if (d.mode === "move" && !d.moved) ED.undo.pop();   // a plain click isn't a change
      if (d.mode === "resize" && d.it.type === "room" && +d.it.desks) edLayoutDesks(d.it);
      if (d.mode === "marquee") {
        if (!d.add) ED.sel.clear();
        if (d.box && d.box.w > 4) for (const it of ED.L.items) if (it.x < d.box.x + d.box.w && it.x + it.w > d.box.x && it.y < d.box.y + d.box.h && it.y + it.h > d.box.y) ED.sel.add(it._k);
      }
      edRender();
    };
    svg.addEventListener("pointerup", up); svg.addEventListener("pointercancel", up);
    // side panel edits
    $("edSide").addEventListener("change", (e) => {
      const t = e.target, sel = [...ED.sel].map(edGet).filter(Boolean);
      if (t.dataset.floor) { edPush(); ED.L[t.dataset.floor] = Math.max(+t.min, Math.min(+t.max, +t.value || 0)); return edRender(); }
      if (t.dataset.all && t.value) { edPush(); sel.forEach((i) => (i[t.dataset.all] = Math.max(20, +t.value))); return edRender(); }
      if (t.dataset.prop && sel.length === 1) {
        edPush(); const it = sel[0], k = t.dataset.prop, before = { w: it.w, h: it.h };
        it[k] = t.type === "checkbox" ? t.checked : ["x", "y", "w", "h"].includes(k) ? Math.max(k === "w" || k === "h" ? 10 : 0, +t.value || 0) : t.value.trim();
        if (k === "bookable" && t.checked && !it.sub) it.sub = "Conference room";
        if (k === "desk") it.ret = edRet(it);   // keep the return valid for the new wall
        it.x = Math.min(it.x, ED.L.width - it.w); it.y = Math.min(it.y, ED.L.height - it.h);
        if (it.type === "room" && it.poly && (k === "w" || k === "h") && before?.[k]) {
          const f = it[k] / before[k]; it.poly = it.poly.map(([px, py]) => (k === "w" ? [Math.round(px * f * 10) / 10, py] : [px, Math.round(py * f * 10) / 10]));
        }
        if (it.type === "room") {
          if (k === "desks") { it.desks = +t.value || 0; if (it.desks) it.bookable = false; edLayoutDesks(it); }
          else if (k === "label") edRenumberDesks(it);
          else if (["x", "y", "w", "h"].includes(k) && +it.desks) edLayoutDesks(it);
        }
        edRender();
      }
    });
    $("edSide").addEventListener("click", (e) => {
      if (e.target.id === "edRenumber") edRenumber();
      if (e.target.id === "edFit") {   // reshape the selected room to the walls around its middle
        const it = edGet([...ED.sel][0]); if (!it) return;
        const mid = it.poly ? (() => { const P = it.poly; let best = [it.w / 2, it.h / 2]; const inside = ([x, y]) => { let c = false; for (let a = 0, b = P.length - 1; a < P.length; b = a++) { const [xa, ya] = P[a], [xb, yb] = P[b]; if ((ya > y) !== (yb > y) && x < ((xb - xa) * (y - ya)) / (yb - ya) + xa) c = !c; } return c; }; if (!inside(best)) best = [P[0][0] + 6, P[0][1] + 6]; return best; })() : [it.w / 2, it.h / 2];
        edTraceAt({ x: it.x + mid[0], y: it.y + mid[1] }, it);
      }
    });
    $("edTrace").addEventListener("click", async () => {
      if (!ED.img) return toast("Upload a floor image first: rooms are found from its walls.", false);
      ED.tracing = !ED.tracing; $("edTrace").classList.toggle("on", ED.tracing); $("edSvg").classList.toggle("tracing", ED.tracing);
      if (ED.tracing) { toast("Click inside a room on the floor image."); edWallMap(); }
    });
    // keyboard while the editor is open (not while typing in a field)
    document.addEventListener("keydown", (e) => {
      if ($("ed").hidden || state.view !== "admin" || e.target.closest("input, select, textarea") || !$("infoModal").hidden || !$("modal").hidden) return;
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === "z") { e.preventDefault(); if (ED.undo.length) { ED.L = JSON.parse(ED.undo.pop()); ED.sel = new Set([...ED.sel].filter(edGet)); edRender(); } return; }
      if (mod && e.key.toLowerCase() === "d") {
        e.preventDefault(); const sel = [...ED.sel].map(edGet).filter(Boolean); if (!sel.length) return; edPush();
        const nums = ED.L.items.filter((i) => i.type === "cube").map((i) => parseInt(i.number, 10)).filter((n) => !isNaN(n)); let next = nums.length ? Math.max(...nums) + 1 : 101;
        ED.sel = new Set(sel.map((i) => { const c = { ...i, x: i.x + 20, y: i.y + 20, _k: edKey() }; delete c.seat_id; delete c.room; delete c.rid; if (c.type === "cube") c.number = String(next++); ED.L.items.push(c); if (c.type === "room" && +c.desks) edLayoutDesks(c); return c._k; }));
        return edRender();
      }
      if ((e.key === "Delete" || e.key === "Backspace") && ED.sel.size) { e.preventDefault(); $("edDel").click(); return; }
      const step = e.shiftKey ? 1 : (+$("edSnap").value || 1);
      const mv = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
      if (mv && ED.sel.size) {
        e.preventDefault();
        const sel = [...ED.sel].map(edGet).filter(Boolean), go = new Set(sel);
        sel.filter((i) => i.type === "room").forEach((r) => edDesksOf(r).forEach((d) => go.add(d)));   // an office's desks move with it
        edPush(); go.forEach((i) => { i.x += mv[0]; i.y += mv[1]; }); edRender();
      }
    });
    // toolbar
    document.querySelectorAll("[data-add]").forEach((b) => b.addEventListener("click", () => edAdd(b.dataset.add)));
    $("edBlock").addEventListener("click", edAddBlock);
    $("edAlign").addEventListener("change", (e) => { edAlign(e.target.value); e.target.value = ""; });
    $("edDistH").addEventListener("click", () => edDistribute("x"));
    $("edDistV").addEventListener("click", () => edDistribute("y"));
    $("edSame").addEventListener("click", () => { const first = edGet([...ED.sel][0]); edEach((i) => { i.w = first.w; i.h = first.h; }); });
    const FLIP = { top: "bottom", bottom: "top", left: "right", right: "left" };
    $("edFlip").addEventListener("click", () => edEach((i) => { if (i.type === "cube") i.desk = FLIP[i.desk || "top"]; }));
    $("edRet").addEventListener("click", () => edEach((i) => { if (i.type === "cube") { const r = edRet(i); i.ret = r === "both" ? r : FLIP[r]; } }));
    $("edDel").addEventListener("click", () => {
      if (!ED.sel.size) return; edPush();
      const rids = new Set([...ED.sel].map(edGet).filter((i) => i?.type === "room" && i.rid).map((i) => i.rid));
      ED.L.items = ED.L.items.filter((i) => !ED.sel.has(i._k) && !(i.type === "cube" && rids.has(i.room)));
      // a desk deleted on its own: the office has one fewer
      for (const r of ED.L.items.filter((i) => i.type === "room" && +i.desks)) { const n = edDesksOf(r).length; if (n !== +r.desks) { r.desks = n; edRenumberDesks(r); if (!n) delete r.rid; } }
      ED.sel.clear(); edRender();
    });
    $("edUndo").addEventListener("click", () => { if (!ED.undo.length) return; ED.L = JSON.parse(ED.undo.pop()); ED.sel = new Set([...ED.sel].filter(edGet)); edRender(); });
    $("edZoomIn").addEventListener("click", () => { ED.zoom = Math.min(4, ED.zoom * 1.25); edRender(); });
    $("edZoomOut").addEventListener("click", () => { ED.zoom = Math.max(0.5, ED.zoom / 1.25); edRender(); });
    $("edShowImg").addEventListener("change", (e) => { edPush(); ED.L.show_image = e.target.checked; edRender(); });
    $("edOpacity").addEventListener("input", (e) => { ED.L.image_opacity = +e.target.value / 100; ED.dirty = true; const im = $("edSvg").querySelector(".trace-img"); if (im) im.setAttribute("opacity", ED.L.image_opacity); });
    $("edFile").addEventListener("change", async (e) => {
      const file = e.target.files[0]; e.target.value = ""; if (!file) return;
      try {
        await edUploadImage(file);
        // match the drawing to the image's shape while the floor is still empty
        const im = new Image(); im.onload = () => { if (!ED.L.items.length && im.width) { ED.L.width = 1200; ED.L.height = Math.round(1200 * im.height / im.width / 10) * 10; } ED.L.show_image = true; $("edShowImg").checked = true; edRender(); };
        im.src = ED.img; toast("Floor image uploaded");
      } catch (er) { toast(er.message, false); }
    });
    $("edCancel").addEventListener("click", async () => {
      if (ED.dirty && !(await confirmBox("Discard your changes?", "The floor plan goes back to how it was last saved.", "Discard changes", "Keep editing"))) return;
      edClose();
    });
    $("edSave").addEventListener("click", () => edSave());
    $("edExport").addEventListener("click", () => edExport().catch((er) => toast(er.message, false)));
    $("edImport").addEventListener("change", (e) => { const f = e.target.files[0]; e.target.value = ""; if (f) edImport(f); });
    $("edOpen").addEventListener("click", () => edOpenFor(state.spFloor));
  }
  async function edUploadImage(blob) {
    const r = await fetch(`/api/admin/floors/${ED.fid}/image`, { method: "POST", headers: { "Content-Type": blob.type || "image/png", "X-Session-Token": state.token }, body: blob });
    const data = await r.json().catch(() => ({})); if (!r.ok) throw new Error(data.error || "Upload failed");
    state.cfg.locations = state.locations = data.locations;
    if (ED.img) URL.revokeObjectURL(ED.img);
    ED.img = URL.createObjectURL(blob);
  }
  // a floor plan file: the layout, plus the tracing image when there is one
  async function edExport() {
    const f = floorById(ED.fid), L = ED.L;
    const out = { format: "cubicle-hotel-floor", version: 1, name: f ? `${f.location.name} · ${f.name}` : "",
      layout: { width: L.width, height: L.height, outline: L.outline || [], show_image: L.show_image !== false, image_opacity: L.image_opacity ?? 0.35,
                items: L.items.map(({ _k, seat_id, ...rest }) => rest) } };
    if (ED.img) out.image = await new Promise(async (res) => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.readAsDataURL(await (await fetch(ED.img)).blob()); });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([JSON.stringify(out)], { type: "application/json" }));
    a.download = `${(out.name || "floor plan").replace(/[^\w\- ·]+/g, "").replace(" · ", " - ")}.floorplan.json`;
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }
  async function edImport(file) {
    let data;
    try { data = JSON.parse(await file.text()); } catch { return toast("That file isn't a floor plan file.", false); }
    const L = data.layout || data;
    if (!Array.isArray(L.items) || !L.width || !L.height) return toast("That file isn't a floor plan file.", false);
    if (ED.L.items.length && !(await confirmBox("Replace this floor plan?",
      `Everything currently drawn on this floor is replaced by “${data.name || file.name}” (${L.items.filter((i) => i.type === "cube").length} cubes). Cubes with the same number keep their bookings. Nothing is saved until you click Save floor plan.`,
      "Replace", "Cancel"))) return;
    edPush();
    // reuse existing spaces by number so their bookings carry over
    const byNum = new Map(ED.L.items.filter((i) => i.type === "cube" && i.seat_id).map((i) => [String(i.number).toLowerCase(), i.seat_id]));
    ED.L = { width: L.width, height: L.height, outline: L.outline || [], show_image: L.show_image !== false, image_opacity: L.image_opacity ?? 0.35,
      items: L.items.map(({ seat_id, ...i }) => ({ ...i, ...(i.type === "cube" && byNum.has(String(i.number).toLowerCase()) ? { seat_id: byNum.get(String(i.number).toLowerCase()) } : {}), _k: edKey() })) };
    ED.sel.clear(); ED.dirty = true;
    if (typeof data.image === "string" && data.image.startsWith("data:image/")) {
      try { await edUploadImage(await (await fetch(data.image)).blob()); } catch (er) { toast(er.message, false); }
    }
    $("edShowImg").checked = ED.L.show_image !== false; $("edOpacity").value = Math.round(ED.L.image_opacity * 100);
    edRender(); toast(`Loaded ${ED.L.items.filter((i) => i.type === "cube").length} cubes · check it, then Save floor plan`);
  }
  async function edSave(confirmRemove = false) {
    const L = ED.L;
    const body = { width: L.width, height: L.height, show_image: L.show_image !== false, image_opacity: L.image_opacity ?? 0.35, confirm_remove: confirmRemove,
      outline: L.outline || [],
      items: L.items.map(({ _k, ...rest }) => rest) };
    const msg = $("edMsg");
    try {
      const r = await api(`/api/admin/floors/${ED.fid}/layout`, { method: "PUT", body: JSON.stringify(body) });
      ED.dirty = false; toast(`Floor plan saved${r.removed ? ` · ${r.removed} cube(s) removed` : ""}`);
      edClose(); await reloadConfig(); renderSpaces(); refresh();
    } catch (err) {
      if (err.status === 409 && err.data?.conflicts && !confirmRemove) {
        if (await confirmBox("Cancel those bookings?", `${err.message} People aren't notified automatically.`, "Remove and cancel", "Go back")) return edSave(true);
        return;
      }
      msg.className = "form-msg err"; msg.textContent = err.message;
    }
  }

  // ----- Building / Floor filter used across Admin pages -----
  // all: offer "All buildings / All floors"; otherwise always a specific floor
  function whereFilter(prefix, { all = true, onChange } = {}) {
    const b = $(prefix + "Bld"), f = $(prefix + "Flr");
    const fill = () => {
      const keepB = b.value, keepF = f.value, one = state.locations.length < 2;
      b.innerHTML = (all ? `<option value="">All buildings</option>` : "") + state.locations.map((l) => `<option value="${l.id}">${esc(l.name)}</option>`).join("");
      b.value = state.locations.some((l) => l.id === keepB) ? keepB : (all && !one ? "" : (curFloor()?.location.id || state.locations[0]?.id || ""));
      const loc = state.locations.find((l) => l.id === b.value);
      f.innerHTML = (all ? `<option value="">All floors</option>` : "") + (loc ? loc.floors.map((x) => `<option value="${x.id}">${esc(x.name)}${x.plan ? "" : " (no plan yet)"}</option>`).join("") : "");
      f.value = loc && loc.floors.some((x) => x.id === keepF) ? keepF
        : (all ? "" : (loc?.floors.find((x) => x.id === state.floorId)?.id || loc?.floors.find((x) => x.plan)?.id || loc?.floors[0]?.id || ""));
      const bw = b.closest("label"), fw = f.closest("label");
      if (bw) bw.hidden = one; if (fw) fw.hidden = !loc;
    };
    if (!b.dataset.wired) {
      b.dataset.wired = "1";
      b.addEventListener("change", () => { f.value = ""; fill(); onChange?.(); });
      f.addEventListener("change", () => onChange?.());
    }
    fill();
    return { loc: () => b.value, floor: () => f.value };
  }
  // seats in a building/floor scope
  const seatsIn = (lid, fid) => Object.values(state.seats).filter((x) => fid ? x.floor_id === fid
    : lid ? floorById(x.floor_id)?.location.id === lid : true).map((x) => x.id).sort((a, b) => dn(a).localeCompare(dn(b), undefined, { numeric: true }));

  // ----- Admin › Locations -----
  function renderLocations() {
    const box = $("locList"), one = state.locations.length <= 1;
    box.innerHTML = state.locations.map((l, li) => `
      <div class="loc-card" data-loc="${l.id}">
        <div class="loc-head">
          <input data-lname value="${esc(l.name)}" maxlength="60" aria-label="Location name">
          <div class="row-actions">
            <button class="sm-btn" data-lmove="-1" ${li === 0 ? "disabled" : ""} title="Move up" aria-label="Move up">&uarr;</button>
            <button class="sm-btn" data-lmove="1" ${li === state.locations.length - 1 ? "disabled" : ""} title="Move down" aria-label="Move down">&darr;</button>
            <button class="sm-btn save" data-lsave disabled>Save</button>
            <button class="sm-btn danger" data-ldel ${one ? `disabled title="There must be at least one location"` : ""}>Delete</button>
          </div>
        </div>
        <table class="tbl floor-tbl"><thead><tr><th>Floor</th><th>Plan</th><th class="num">Cubes</th><th class="num">Bookable</th><th></th></tr></thead><tbody>
        ${l.floors.map((f, fi) => `<tr data-floor="${f.id}">
          <td><input data-fname value="${esc(f.name)}" maxlength="40" aria-label="Floor name"></td>
          <td>${f.plan ? `<span class="plan-tag drawn">Drawn</span>` : `<span class="plan-tag">No plan yet</span>`}</td>
          <td class="num">${f.spaces}</td><td class="num">${f.bookable}</td>
          <td><div class="row-actions">
            <button class="sm-btn" data-fmove="-1" ${fi === 0 ? "disabled" : ""} title="Move up" aria-label="Move up">&uarr;</button>
            <button class="sm-btn" data-fmove="1" ${fi === l.floors.length - 1 ? "disabled" : ""} title="Move down" aria-label="Move down">&darr;</button>
            <button class="sm-btn save" data-fsave disabled>Save</button>
            <button class="sm-btn danger" data-fdel ${f.spaces || f.plan ? `disabled title="Floors with a plan or cubes can't be deleted"` : ""}>Delete</button>
          </div></td></tr>`).join("")}
        </tbody></table>
        <form class="add-floor" data-addfloor><input maxlength="40" placeholder="e.g. Floor ${l.floors.length + 1}" aria-label="New floor name"><button class="sm-btn" type="submit">+ Add floor</button></form>
      </div>`).join("");
    const after = async (r, msg) => { toast(msg); state.cfg.locations = r.locations; state.locations = r.locations; renderWhere(); renderLocations(); };
    box.querySelectorAll(".loc-card").forEach((card) => {
      const lid = card.dataset.loc, name = card.querySelector("[data-lname]"), save = card.querySelector("[data-lsave]");
      name.addEventListener("input", () => { save.disabled = false; card.classList.add("dirty"); });
      name.addEventListener("keydown", (e) => { if (e.key === "Enter" && !save.disabled) save.click(); });
      save.addEventListener("click", async () => { try { await after(await api(`/api/admin/locations/${lid}`, { method: "PUT", body: JSON.stringify({ name: name.value }) }), "Location saved"); } catch (e) { toast(e.message, false); } });
      card.querySelectorAll("[data-lmove]").forEach((b) => b.addEventListener("click", async () => { try { await after(await api(`/api/admin/locations/${lid}`, { method: "PUT", body: JSON.stringify({ name: name.value, move: +b.dataset.lmove }) }), "Order saved"); } catch (e) { toast(e.message, false); } }));
      card.querySelector("[data-ldel]").addEventListener("click", async () => {
        if (!(await confirmBox(`Delete ${name.value}?`, "Its empty floors are removed too.", "Delete location", "Keep it"))) return;
        try { await after(await api(`/api/admin/locations/${lid}`, { method: "DELETE" }), "Location deleted"); } catch (e) { toast(e.message, false); }
      });
      card.querySelectorAll("tr[data-floor]").forEach((tr) => {
        const fid = tr.dataset.floor, fname = tr.querySelector("[data-fname]"), fsave = tr.querySelector("[data-fsave]");
        fname.addEventListener("input", () => { fsave.disabled = false; tr.classList.add("dirty"); });
        fname.addEventListener("keydown", (e) => { if (e.key === "Enter" && !fsave.disabled) fsave.click(); });
        fsave.addEventListener("click", async () => { try { await after(await api(`/api/admin/floors/${fid}`, { method: "PUT", body: JSON.stringify({ name: fname.value }) }), "Floor saved"); } catch (e) { toast(e.message, false); } });
        tr.querySelectorAll("[data-fmove]").forEach((b) => b.addEventListener("click", async () => { try { await after(await api(`/api/admin/floors/${fid}`, { method: "PUT", body: JSON.stringify({ name: fname.value, move: +b.dataset.fmove }) }), "Order saved"); } catch (e) { toast(e.message, false); } }));
        tr.querySelector("[data-fdel]").addEventListener("click", async () => {
          if (!(await confirmBox(`Delete ${fname.value}?`, "This floor has no cubes, so nothing else changes.", "Delete floor", "Keep it"))) return;
          try { await after(await api(`/api/admin/floors/${fid}`, { method: "DELETE" }), "Floor deleted"); } catch (e) { toast(e.message, false); }
        });
      });
      card.querySelector("[data-addfloor]").addEventListener("submit", async (e) => {
        e.preventDefault(); const inp = e.target.querySelector("input");
        try { await after(await api(`/api/admin/locations/${lid}/floors`, { method: "POST", body: JSON.stringify({ name: inp.value }) }), `${inp.value.trim()} added`); } catch (er) { toast(er.message, false); }
      });
    });
  }
  async function addLocation(e) {
    e.preventDefault();
    try {
      const r = await api("/api/admin/locations", { method: "POST", body: JSON.stringify({ name: $("locNew").value }) });
      toast(`${$("locNew").value.trim()} added with Floor 1`); $("locNew").value = "";
      state.cfg.locations = r.locations; state.locations = r.locations; renderWhere(); renderLocations();
    } catch (er) { toast(er.message, false); }
  }

  async function loadSpaces() {
    const to = addDays(state.cfg.today, S().max_days_ahead + 1);
    try {
      const { reservations } = await api(`/api/admin/reservations?from=${state.cfg.today}&to=${to}`);
      state.upcomingBySeat = {};
      for (const r of reservations) state.upcomingBySeat[r.seat_id] = (state.upcomingBySeat[r.seat_id] || 0) + 1;
      const u = await api("/api/admin/users"); state.users = u.users; state.me = u.me;
    } catch { return; }
    renderSpaces();
  }
  const orgOptions = (sel, none = "— None —") =>
    `<option value="">${none}</option>` + state.orgs.map((o) => `<option value="${o.id}" ${o.id === sel ? "selected" : ""}>${esc(orgPath(o))}</option>`).join("");

  // the bureau / directorate / office a space sits in: its own, else its division's
  const unitOf = (s) => s?.unit || state.orgById[s?.org_id]?.office || "";
  // open to everyone: set to Everyone, or a conference room nobody owns; not set up: anything else with nothing set
  const isEveryone = (s) => unitOf(s) === "*" || (!unitOf(s) && s?.type === "room");
  const isNotSetUp = (s) => !unitOf(s) && s?.type !== "room";
  // every bureau, directorate and office in the list, as paths: DT, DT/EI, DT/EI/NT
  function unitPaths() {
    const out = new Set();
    for (const p of state.offices || []) { const parts = p.split("/"); for (let i = 1; i <= parts.length; i++) out.add(parts.slice(0, i).join("/")); }
    return [...out].sort();
  }
  const unitLevel = (u) => ["Bureau", "Directorate", "Office"][Math.min(2, u.split("/").length - 1)];
  const unitOptions = (cur, room) => `<option value="">${room ? "— Not set (open to everyone) —" : "— Not set up (admins only) —"}</option><option value="*" ${cur === "*" ? "selected" : ""}>Everyone (anyone can book)</option>` + unitPaths().map((u) =>
    `<option value="${esc(u)}" ${u === cur ? "selected" : ""}>${esc(u)}${u.split("/").length < 3 ? ` (whole ${unitLevel(u).toLowerCase()})` : ""}</option>`).join("");
  function fillBulkUnit(changed) {
    const parts = (state.offices || []).map((p) => p.split("/"));
    const opts = (list, cur, any) => `<option value="">${any}</option>` + [...new Set(list)].sort().map((x) => `<option ${x === cur ? "selected" : ""}>${esc(x)}</option>`).join("");
    const b = changed ? $("bulkB").value : "", d = changed === "d" ? $("bulkD").value : "";
    if (!changed) $("bulkB").innerHTML = opts(parts.map((p) => p[0]), "", "Not set up (admins only)").replace("</option>", `</option><option value="*">Everyone</option>`);
    if (changed !== "d") $("bulkD").innerHTML = opts(parts.filter((p) => p[0] === b).map((p) => p[1]), "", b ? "Any directorate" : "—");
    $("bulkO").innerHTML = opts(parts.filter((p) => p[0] === b && p[1] === d).map((p) => p[2]), "", d ? "Any office" : "—");
    $("bulkD").disabled = !b || b === "*"; $("bulkO").disabled = !d;
    if (b === "*") $("bulkD").innerHTML = `<option value="">—</option>`;
  }
  function renderSpTree() {
    const all = allSpaceIds(), count = (u) => all.filter((id) => inUnit(u, unitOf(state.seats[id]))).length;
    const none = all.filter((id) => isNotSetUp(state.seats[id])).length, every = all.filter((id) => isEveryone(state.seats[id])).length, cur = state.spNode || "";
    const node = (u) => { const d = u.split("/").length - 1;
      return `<button type="button" class="spt-node lvl${d}${cur === u ? " on" : ""}" data-node="${esc(u)}" title="${unitLevel(u)} ${esc(u)}"><span>${esc(u.split("/").pop())}<small>${unitLevel(u)}</small></span><b>${count(u)}</b></button>`; };
    $("spTree").innerHTML = `<div class="spt-h">Spaces by office</div>
      <button type="button" class="spt-node lvl0${cur === "" ? " on" : ""}" data-node=""><span>This floor</span><b>${seatsIn(null, state.spFloor).length}</b></button>
      ${unitPaths().map(node).join("")}
      <button type="button" class="spt-node lvl0${cur === "*" ? " on" : ""}" data-node="*" title="Open to everyone"><span>Everyone<small>Anyone can book</small></span><b>${every}</b></button>
      <button type="button" class="spt-node lvl0 muted${cur === "__none" ? " on" : ""}" data-node="__none" title="Not set up yet: only administrators can book these"><span>Not set up<small>Admins only</small></span><b>${none}</b></button>`;
  }
  function renderSpaces() {
    const sw = whereFilter("sp", { all: false, onChange: () => { state.sel.clear(); renderSpaces(); paintMini(); } });
    state.spFloor = sw.floor();
    renderSpTree();
    // a level picked on the left: all of its spaces, on every floor; otherwise this floor's
    const node = state.spNode || "";
    const ids = !node ? seatsIn(null, sw.floor())
      : allSpaceIds().filter((id) => node === "__none" ? isNotSetUp(state.seats[id]) : node === "*" ? isEveryone(state.seats[id]) : inUnit(node, unitOf(state.seats[id])));
    const fl = floorById(sw.floor());
    $("spCount").textContent = node ? `${ids.length} space${ids.length === 1 ? "" : "s"} · ${node === "__none" ? "not set up (admins only)" : node === "*" ? "open to everyone" : node} · all floors`
      : fl ? `${ids.length} space${ids.length === 1 ? "" : "s"} on ${fl.name}` : "";
    $("edOpen").disabled = !fl || fl.plan === "builtin";
    $("edOpen").title = fl?.plan === "builtin" ? "This floor uses the original drawing" : "";
    $("edOpen").textContent = fl && fl.plan !== "builtin" && fl.layout?.items?.length ? "Edit floor plan" : "Set up floor plan";
    const tb = $("spacesTbl").querySelector("tbody");
    tb.innerHTML = ids.map(spaceRowHtml).join("");
    tb.querySelectorAll("tr").forEach(wireSpaceRow);
    syncPicks();
  }
  function spaceRowHtml(id) {
      const s = state.seats[id], org = state.orgById[s.org_id], f = floorById(s.floor_id);
      return `<tr data-id="${id}" class="${state.sel.has(id) ? "hl" : ""}">
        <td class="chk"><input type="checkbox" data-pick ${state.sel.has(id) ? "checked" : ""} aria-label="Select ${dn(id)}"></td>
        <td class="sid">${org ? `<i class="org-dot${isDivOrg(org) ? " sq" : ""}" style="background:${org.color}"></i>` : ""}${dn(id)}<small>${typeLabel(id)}${state.spNode && f ? ` · ${esc(floorLabel(f))}` : ""}</small></td>
        <td><select data-f="unit">${unitOptions(unitOf(s), s.type === "room")}</select>${org ? `<small class="unit-div" title="Set in Admin › Organization">${esc(org.label)}</small>` : ""}</td>
        <td><select class="st-sel ${s.status}" data-f="status">
          <option value="shared" ${s.status === "shared" ? "selected" : ""}>Shared (bookable)</option>
          <option value="assigned" ${s.status === "assigned" ? "selected" : ""}>Assigned</option>
          <option value="out_of_service" ${s.status === "out_of_service" ? "selected" : ""}>Out of service</option>
        </select></td>
        <td class="assign-cell">${assignPicker(s)}</td>
        <td><input data-f="note" value="${esc(s.note)}" placeholder="Optional note"></td>
        <td class="num">${state.upcomingBySeat[id] || 0}</td>
        <td><div class="row-actions"><button class="sm-btn" data-undo hidden title="Put this row back the way it was">Undo</button><button class="sm-btn save" data-save disabled>Save</button></div></td>
      </tr>`;
  }
  function wireSpaceRow(tr) {
      const mark = () => { tr.classList.add("dirty"); tr.querySelector("[data-save]").disabled = false; tr.querySelector("[data-undo]").hidden = false; };
      tr.querySelector("[data-undo]").addEventListener("click", () => {
        const box = document.createElement("tbody"); box.innerHTML = spaceRowHtml(tr.dataset.id);
        const fresh = box.firstElementChild; tr.replaceWith(fresh); wireSpaceRow(fresh); syncPicks();
      });
      tr.querySelectorAll("[data-f]").forEach((i) => { i.addEventListener("input", mark); i.addEventListener("change", mark); });
      const sel = tr.querySelector('[data-f="status"]'), pick = tr.querySelector("[data-assign]"), at = tr.querySelector('[data-f="assigned_to"]');
      const group = tr.querySelector(".other-group");
      const syncAssign = () => {
        const assigned = sel.value === "assigned";
        if (!assigned) pick.value = "";   // shared / out of service: nobody assigned
        else if (!pick.value) pick.value = "__tbd";   // assigned, person not chosen yet
        const other = assigned && pick.value === "__other";
        group.hidden = !other;
        // the cell decides which shows, so it holds even before the dropdown is restyled
        (pick.closest(".assign-cell") || pick.parentElement).classList.toggle("is-other", other);
      };
      tr.querySelector(".other-back").addEventListener("click", () => {
        pick.value = ""; at.value = ""; syncAssign(); mark();
        pick._cselBtn?.click();   // reopen the user list
      });
      sel.addEventListener("change", () => {
        sel.className = "st-sel " + sel.value;
        syncAssign();

      });
      pick.addEventListener("change", () => {
        mark();
        if (pick.value && sel.value !== "assigned") { sel.value = "assigned"; sel.className = "st-sel assigned"; }
        else if (!pick.value && sel.value === "assigned") { sel.value = "shared"; sel.className = "st-sel shared"; }   // "Not assigned"
        syncAssign();
        if (pick.value === "__other") at.focus();
      });
      syncAssign();
      tr.querySelector("[data-save]").addEventListener("click", () => saveSpace(tr));
      tr.querySelector("[data-pick]").addEventListener("change", (e) => togglePick(tr.dataset.id, e.target.checked));
      tr.querySelector(".sid").addEventListener("click", () => togglePick(tr.dataset.id));
  }

  // "Assigned to": pick a user account, or "Other" to type a name for someone without one
  function assignPicker(s) {
    const cur = s.assigned_user_id || (s.status === "assigned" ? (s.assigned_to ? "__other" : "__tbd") : "");
    const users = state.users.filter((u) => !u.disabled || u.id === s.assigned_user_id)
      .slice().sort((a, b) => a.name.localeCompare(b.name));
    // "Not named yet": assigned, but the person isn't known yet
    const opts = [`<option value="">— Not assigned —</option>`, `<option value="__tbd" ${cur === "__tbd" ? "selected" : ""}>Not named yet</option>`]
      .concat(users.map((u) => `<option value="${u.id}" ${u.id === cur ? "selected" : ""}>${esc(u.name)} (${esc(u.username)})</option>`))
      .concat(`<option value="__other" ${cur === "__other" ? "selected" : ""}>Other (no account)…</option>`);
    // "Other" swaps the dropdown for a text box in the same spot, so the row stays one line
    return `<select data-assign aria-label="Assigned to">${opts.join("")}</select>
      <div class="other-group" ${cur === "__other" ? "" : "hidden"}>
        <input data-f="assigned_to" value="${cur === "__other" ? esc(s.assigned_to) : ""}" placeholder="Type a name or team">
        <button type="button" class="other-back" title="Choose from the user list" aria-label="Choose from the user list"><svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true"><path d="M3 4.5 6 7.5 9 4.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg></button>
      </div>`;
  }

  // ----- bulk selection -----
  function togglePick(id, on) {
    const want = on ?? !state.sel.has(id);
    want ? state.sel.add(id) : state.sel.delete(id);
    syncPicks();
  }
  function syncPicks() {
    document.querySelectorAll("#spacesTbl tr[data-id]").forEach((tr) => {
      const on = state.sel.has(tr.dataset.id);
      tr.classList.toggle("hl", on); tr.querySelector("[data-pick]").checked = on;
    });
    const n = state.sel.size, total = seatsIn(null, state.spFloor).length;
    $("selAll").checked = n === total; $("selAll").indeterminate = n > 0 && n < total;
    $("bulkCount").textContent = n ? `${n} selected` : "Select spaces to change several at once";
    $("bulkBar").classList.toggle("active", n > 0);
    for (const b of ["bulkUnitApply", "bulkStatusApply", "bulkClear"]) $(b).disabled = !n;
    paintMini();
  }
  async function bulkApply(changes, cancel = false) {
    const ids = [...state.sel].sort();
    try {
      const r = await api("/api/admin/seats/bulk", { method: "PUT", body: JSON.stringify({ ids, ...changes, cancel_conflicts: cancel }) });
      toast(`${r.updated} space${r.updated === 1 ? "" : "s"} updated${r.cancelled ? ` · ${r.cancelled} reservation(s) cancelled` : ""}`);
      await reloadConfig(); await loadSpaces(); await refresh();
    } catch (e) {
      if (e.status === 409 && e.data.conflicts) {
        if (await confirmBox("Selected spaces have upcoming reservations",
          `${e.data.conflicts} upcoming reservation(s) on ${ids.map(dn).join(", ")} will be cancelled. People are not notified automatically.`,
          "Cancel them and apply", "Go back")) return bulkApply(changes, true);
      } else toast(e.message, false);
    }
  }

  async function saveSpace(tr, cancel = false) {
    const id = tr.dataset.id;
    const body = { cancel_conflicts: cancel };
    tr.querySelectorAll("[data-f]").forEach((i) => (body[i.dataset.f] = i.value));
    const pick = tr.querySelector("[data-assign]").value;
    body.assigned_user_id = pick && pick !== "__other" && pick !== "__tbd" ? pick : "";
    if (pick !== "__other") body.assigned_to = "";   // a user account's name is filled in by the server
    try {
      const res = await api(`/api/admin/seats/${id}`, { method: "PUT", body: JSON.stringify(body) });
      toast(`${dn(id)} saved${res.cancelled ? ` · ${res.cancelled} reservation(s) cancelled` : ""}`);
      await reloadConfig(); await loadSpaces(); await refresh();
    } catch (e) {
      if (e.status === 409 && e.data.conflicts) {
        const ok = await confirmBox(`${dn(id)} has upcoming reservations`,
          `${e.data.conflicts} upcoming reservation(s) will be cancelled if you make this space ${body.status === "assigned" ? "assigned" : "out of service"}. People are not notified automatically.`,
          "Cancel them and save", "Go back");
        if (ok) return saveSpace(tr, true);
      } else toast(e.message, false);
    }
  }
  function paintMini() {
    const svg = $("miniPlan"), drawn = isDrawn(floorById(state.spFloor));
    svg.style.display = drawn ? "" : "none"; $("miniEmpty").hidden = drawn;
    if (!drawn) return;
    const mf = floorById(state.spFloor), mkey = mf.id + ":" + (mf.plan === "builtin" ? "b" : JSON.stringify(mf.layout || {}).length);
    if (svg.dataset.key !== mkey) { drawFloor(svg, "m", mf); svg.dataset.key = mkey; }
    if (!svg.dataset.wired) {
      svg.dataset.wired = "1";
      svg.addEventListener("click", (e) => {
        const g = e.target.closest(".seat[data-id]"); if (!g) return;
        togglePick(g.dataset.id);
        document.querySelector(`#spacesTbl tr[data-id="${g.dataset.id}"]`)?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      });
    }
    const node = state.spNode || "";
    const inNode = (seat) => node === "__none" ? isNotSetUp(seat) : node === "*" ? isEveryone(seat) : inUnit(node, unitOf(seat));
    for (const s of planSpacesFor(mf)) {
      if (!s.id) continue;
      const g = svg.querySelector(`.seat[data-id="${s.id}"]`), seat = state.seats[s.id]; if (!g || !seat) continue;
      // a level picked on the left: its spaces stand out, the rest fade
      queueMicrotask(() => { g.classList.toggle("node-in", !!node && inNode(seat)); g.classList.toggle("node-out", !!node && !inNode(seat)); });
      if (seat.status === "shared") {
        g.querySelector(".cell").style.fill = "";
        g.setAttribute("class", "seat free"); g.querySelector(".stype").textContent = "Shared";
      } else paintStatic(g, seat, s);
      paintOrg(g, seat);
      if (state.sel.has(s.id)) g.classList.add("hl");
    }
  }

  // ----- divisions admin -----
  const allSpaceIds = () => seatsIn(null, null);
  const orgSpaceIds = (oid) => allSpaceIds().filter((id) => state.seats[id]?.org_id === oid);
  // cubes grouped by floor (in building / floor order)
  const byFloor = (ids) => allFloors().map((f) => ({ f, ids: ids.filter((id) => state.seats[id]?.floor_id === f.id) })).filter((g) => g.ids.length);
  const floorLabel = (f) => (state.locations.length > 1 ? `${f.location.name} · ${f.name}` : f.name);
  const orgSpaceChips = (oid) => {
    const groups = byFloor(orgSpaceIds(oid)), many = groups.length > 1 || state.locations.length > 1;
    return groups.length ? groups.map((g) => `<span class="sp-chips">${many ? `<span class="sp-where">${esc(floorLabel(g.f))}</span>` : ""}${g.ids.map((id) => `<span class="sp-chip">${dn(id)}</span>`).join("")}</span>`).join("")
      : `<span class="muted-sm">None</span>`;
  };
  // a floor plan inside a space picker: clicking a space on the plan ticks the same space in the list below
  function mountPickPlan(host, gridSel, color) {
    const floors = allFloors().filter((f) => isDrawn(f) && planSpacesFor(f).some((x) => x.id && state.seats[x.id]));
    if (!floors.length) { host.hidden = true; return; }
    const btn = (id) => document.querySelector(`${gridSel} .sp-pick[data-sid="${id}"]`);
    const onCount = (f) => planSpacesFor(f).filter((x) => btn(x.id)?.classList.contains("on")).length;
    host.innerHTML = `<div class="pp-tabs" role="tablist">${floors.map((f) => `<button type="button" class="pp-tab" role="tab" data-f="${f.id}">${esc(floorLabel(f))} <small></small></button>`).join("")}</div>
      <div class="pp-wrap"><svg class="pick-plan" aria-label="Floor plan: click spaces to pick them"></svg></div>
      <div class="pp-key"><span><i class="pp-sw on"></i>Picked</span><span><i class="pp-sw"></i>Not picked</span><span><i class="pp-sw own"></i>Can't pick</span><span class="muted-sm">The dot shows whose space it is.</span></div>`;
    const svg = host.querySelector("svg"); svg.style.setProperty("--pc", color);
    let cur = floors.find((f) => f.id === state.spFloor) || floors.find((f) => onCount(f)) || floors[0];
    const paint = () => {
      host.querySelectorAll(".pp-tab").forEach((t) => {
        const f = floorById(t.dataset.f), n = onCount(f);
        t.classList.toggle("on", f === cur); t.setAttribute("aria-selected", f === cur);
        t.querySelector("small").textContent = n ? `${n} picked` : "";
      });
      for (const x of planSpacesFor(cur)) {
        const g = svg.querySelector(`.seat[data-id="${x.id}"]`), seat = state.seats[x.id], b = btn(x.id);
        if (!g || !seat) continue;
        const on = !!b?.classList.contains("on"), off = !b || b.disabled;
        g.setAttribute("class", `seat free${on ? " pick-on" : ""}${off ? " pick-off" : ""}`);
        const st = g.querySelector(".stype"); if (st) st.textContent = on ? "Picked" : "";
        paintOrg(g, seat);
      }
    };
    const show = (f) => { cur = f; drawFloor(svg, "pp", f); paint(); };
    host.querySelector(".pp-tabs").addEventListener("click", (e) => { const t = e.target.closest(".pp-tab"); if (t) show(floorById(t.dataset.f)); });
    svg.addEventListener("click", (e) => {
      const g = e.target.closest(".seat[data-id]"); if (!g) return;
      const b = btn(g.dataset.id); if (b && !b.disabled) b.click();
    });
    // the list stays the record: anything that ticks or unticks it (quick add, Clear…) repaints the plan
    new MutationObserver(paint).observe(document.querySelector(gridSel), { subtree: true, attributes: true, attributeFilter: ["class"] });
    show(cur);
  }
  // pick one or many cubes for an division
  // also = pick the other spaces this division may book when its own are taken
  async function chooseOrgSpaces(oid, also = false) {
    const o = state.orgById[oid];
    if (also) return chooseOrgAlso(o);
    const teamIds = new Set(divTeams(o).map((t) => t.id));   // for a division, its teams' spaces are already its own
    const chip = (id) => {
      const cur = state.seats[id]?.org_id, inTeam = teamIds.has(cur), other = cur && cur !== oid && !inTeam ? state.orgById[cur] : null;
      const on = cur === oid || inTeam;
      return `<button type="button" class="opick sp-pick${on ? " on" : ""}" data-sid="${id}" aria-pressed="${on}" style="--c:${o.color}"
        title="${other ? `Now belongs to ${esc(other.label)}; choosing it moves it to ${esc(o.label)}` : inTeam ? `${esc(state.orgById[cur].label)} (part of ${esc(o.org)})` : dn(id)}">${dn(id)}${other || inTeam ? `<i class="org-dot" style="background:${state.orgById[cur].color}" aria-label="${esc(state.orgById[cur].label)}"></i>` : ""}<span class="tick">✓</span></button>`;
    };
    // the office's own spaces first (handed out on Admin › Spaces), then everything else folded away
    const gridOf = (ids) => { const groups = byFloor(ids);
      return groups.map((g) => `<div class="sp-group-h">${esc(floorLabel(g.f))}</div><div class="org-picker sp-grid">${g.ids.map(chip).join("")}</div>`).join(""); };
    const mine = o.office ? allSpaceIds().filter((id) => { const u = unitOf(state.seats[id]); return u && (inUnit(u, o.office) || inUnit(o.office, u)); }) : [];
    const rest = allSpaceIds().filter((id) => !mine.includes(id));
    const chips = !allSpaceIds().length ? `<p class="muted">No cubes yet. Floors get cubes when their plan is drawn.</p>`
      : (o.office ? `<div class="sp-sec-h">Spaces for ${esc(o.office)} <small>(${mine.length})</small></div>${gridOf(mine) || `<p class="muted-sm">None yet. Hand spaces to ${esc(o.office)} in Admin › Spaces.</p>`}
                    <details class="sp-more"${mine.length ? "" : " open"}><summary>Other spaces (${rest.length})</summary>${gridOf(rest)}</details>` : gridOf(allSpaceIds()));
    const html = `<form class="org-sp-form"><p class="hint" style="margin-top:0">Click the spaces that belong to <b>${esc(orgPath(o))}</b>. ${teamIds.size ? `Spaces with a team's dot are already ${esc(o.org)}'s and stay with that team; untick one to take it away from ${esc(o.org)} altogether. ` : ""}A dot on an unticked space means another division has it; choosing it moves it here.</p>
      <div id="ospPlan" class="pick-plan-host"></div>
      <details class="sp-list"><summary>List of spaces</summary><div id="ospGrid" class="sp-groups">${chips}</div></details>
      <div class="picker-tools"><button type="button" class="linkish" data-sp="free">Select all unassigned</button><button type="button" class="linkish" data-sp="none">Clear</button><span class="sp-count" id="ospCount"></span></div>
      <div class="form-msg" id="ospMsg" role="alert"></div><button type="submit" hidden></button></form>`;
    const picked = () => [...document.querySelectorAll("#ospGrid .sp-pick.on")].map((b) => b.dataset.sid);
    const done = openDialog({ title: `Spaces for ${o.label}`, html, ok: "Save spaces", cancel: "Cancel", isForm: true, wide: true, onOk: async () => {
      const before = new Set(spacesOf(o)), after = new Set(picked());
      const add = [...after].filter((id) => !before.has(id)), remove = [...before].filter((id) => !after.has(id));
      try {
        if (add.length) await api("/api/admin/seats/bulk", { method: "PUT", body: JSON.stringify({ ids: add, org_id: oid }) });
        if (remove.length) await api("/api/admin/seats/bulk", { method: "PUT", body: JSON.stringify({ ids: remove, org_id: "" }) });
      } catch (e) { $("ospMsg").className = "form-msg err"; $("ospMsg").textContent = e.message; throw e; }
    } });
    const grid = $("ospGrid"), count = () => ($("ospCount").textContent = `${picked().length} selected`);
    const set = (b, on) => { b.classList.toggle("on", on); b.setAttribute("aria-pressed", on); };
    grid.querySelectorAll(".sp-pick").forEach((b) => b.addEventListener("click", () => { set(b, !b.classList.contains("on")); count(); }));
    document.querySelectorAll("[data-sp]").forEach((a) => a.addEventListener("click", () => {
      grid.querySelectorAll(".sp-pick").forEach((b) => {
        if (a.dataset.sp === "none") set(b, false);
        else if (!state.seats[b.dataset.sid]?.org_id) set(b, true);
      }); count();
    }));
    count();
    mountPickPlan($("ospPlan"), "#ospGrid", o.color);
    if (await done) { toast(`${o.name} spaces saved`); await reloadConfig(); renderOrgs(); refresh(); }
  }
  async function chooseOrgAlso(o) {
    const oid = o.id;
    const chip = (id) => {
      const seat = state.seats[id], owner = state.orgById[seat?.org_id], own = seat?.org_id === oid;
      const on = (seat?.also_orgs || []).includes(oid);
      return `<button type="button" class="opick sp-pick${on ? " on" : ""}${own ? " own" : ""}" data-sid="${id}" aria-pressed="${on}" style="--c:${o.color}" ${own ? "disabled" : ""}
        title="${own ? `Already ${esc(o.label)}'s own space` : owner ? `Belongs to ${esc(orgPath(owner))}` : dn(id)}">${dn(id)}${owner ? `<i class="org-dot" style="background:${owner.color}" aria-label="${esc(owner.label)}"></i>` : ""}<span class="tick">✓</span></button>`;
    };
    const groups = byFloor(allSpaceIds());
    const chips = groups.map((g) => `${groups.length > 1 ? `<div class="sp-group-h">${esc(floorLabel(g.f))}</div>` : ""}<div class="org-picker sp-grid">${g.ids.map(chip).join("")}</div>`).join("");
    const owners = [...new Set(allSpaceIds().map((id) => state.seats[id]?.org_id).filter((x) => x && x !== oid))].map((x) => state.orgById[x]).filter(Boolean);
    const html = `<form class="org-sp-form"><p class="hint" style="margin-top:0">Pick other spaces <b>${esc(orgPath(o))}</b> can book, for example when its own are taken. The spaces keep their own division (the coloured dot), which still gets priority on them.</p>
      <div class="picker-tools" style="margin-bottom:8px">Quick add: ${owners.map((x) => `<button type="button" class="linkish" data-owner="${x.id}">all of ${esc(x.label)}</button>`).join(" · ") || "<span class=\"muted-sm\">no other divisions have spaces yet</span>"}</div>
      <div id="oaPlan" class="pick-plan-host"></div>
      <details class="sp-list"><summary>List of spaces</summary><div id="oaGrid" class="sp-groups">${chips}</div></details>
      <div class="picker-tools"><button type="button" class="linkish" data-sp="none">Clear</button><span class="sp-count" id="oaCount"></span></div>
      <div class="form-msg" id="oaMsg" role="alert"></div><button type="submit" hidden></button></form>`;
    const picked = () => [...document.querySelectorAll("#oaGrid .sp-pick.on")].map((b) => b.dataset.sid);
    const done = openDialog({ title: `Other spaces ${o.label} can book`, html, ok: "Save", cancel: "Cancel", isForm: true, wide: true, onOk: async () => {
      try { await api(`/api/admin/orgs/${oid}/also`, { method: "PUT", body: JSON.stringify({ seat_ids: picked() }) }); }
      catch (e) { $("oaMsg").className = "form-msg err"; $("oaMsg").textContent = e.message; throw e; }
    } });
    const grid = $("oaGrid"), count = () => ($("oaCount").textContent = `${picked().length} selected`);
    const set = (b, on) => { if (b.disabled) return; b.classList.toggle("on", on); b.setAttribute("aria-pressed", on); };
    grid.querySelectorAll(".sp-pick").forEach((b) => b.addEventListener("click", () => { set(b, !b.classList.contains("on")); count(); }));
    document.querySelectorAll("[data-owner]").forEach((a) => a.addEventListener("click", () => {
      grid.querySelectorAll(".sp-pick").forEach((b) => { if (state.seats[b.dataset.sid]?.org_id === a.dataset.owner) set(b, true); }); count();
    }));
    document.querySelector('[data-sp="none"]')?.addEventListener("click", () => { grid.querySelectorAll(".sp-pick").forEach((b) => set(b, false)); count(); });
    count();
    mountPickPlan($("oaPlan"), "#oaGrid", o.color);
    if (await done) { toast(`${o.label} can now book ${picked().length} other space${picked().length === 1 ? "" : "s"}`); await reloadConfig(); renderOrgs(); refresh(); }
  }
  // group admins: people who can book on behalf of an division's members
  async function chooseOrgManagers(oid) {
    const o = state.orgById[oid];
    let users;
    try { ({ users } = await api("/api/admin/users")); } catch (e) { return toast(e.message, false); }
    users = users.filter((u) => !u.disabled).sort((a, b) => a.name.localeCompare(b.name));
    const isMember = (u) => (u.org || "").toLowerCase() === o.name.toLowerCase() || (u.extra_orgs || []).includes(oid);
    const rows = users.map((u) => {
      const on = (u.manages_orgs || []).includes(oid);
      return `<label class="mgr-row" data-q="${esc((u.name + " " + u.username + " " + (u.org || "")).toLowerCase())}">
        <input type="checkbox" value="${u.id}" ${on ? "checked" : ""}>
        <span class="mgr-name"><b>${esc(u.name)}</b> <span class="muted">${esc(u.username)}</span></span>
        <span class="mgr-org">${isMember(u) ? `<i class="org-dot" style="background:${o.color}"></i>Member` : esc(u.org || "")}</span></label>`;
    }).join("");
    const html = `<form><p class="hint" style="margin-top:0">Group admins can book and cancel spaces <b>on behalf of ${esc(o.name)}'s members</b>. When they book, they pick the person from a <b>Book for</b> list. Each booking still follows that person's rules.</p>
      <input class="mgr-search" id="mgrSearch" type="search" placeholder="Search people" aria-label="Search people">
      <div class="mgr-list" id="mgrList">${rows || `<p class="muted">No accounts yet.</p>`}</div>
      <div class="form-msg" id="mgrMsg" role="alert"></div><button type="submit" hidden></button></form>`;
    const picked = () => [...document.querySelectorAll("#mgrList input:checked")].map((i) => i.value);
    const done = openDialog({ title: `Group admins for ${o.name}`, html, ok: "Save group admins", cancel: "Cancel", isForm: true, onOk: async () => {
      try { await api(`/api/admin/orgs/${oid}/managers`, { method: "PUT", body: JSON.stringify({ user_ids: picked() }) }); }
      catch (e) { $("mgrMsg").className = "form-msg err"; $("mgrMsg").textContent = e.message; throw e; }
    } });
    $("mgrSearch").addEventListener("input", () => {
      const q = $("mgrSearch").value.trim().toLowerCase();
      document.querySelectorAll("#mgrList .mgr-row").forEach((r) => (r.hidden = !!q && !r.dataset.q.includes(q)));
    });
    $("mgrSearch").addEventListener("keydown", (e) => { if (e.key === "Enter") e.preventDefault(); });
    setTimeout(() => $("mgrSearch").focus(), 30);
    if (await done) {
      toast(`${o.name} group admins saved`); await reloadConfig(); renderOrgs();
      const r = await api("/api/auth/me"); setUser(r.user); loadBookFor();
    }
  }
  // a division's spaces include its teams' (NO's are NO's own plus Hotel's, Tools'…)
  const divTeams = (o) => (o && !o.tag ? state.orgs.filter((t) => t.tag && t.org.toLowerCase() === o.org.toLowerCase()) : []);
  const divSpaceIds = (o) => { const ids = new Set([o.id, ...divTeams(o).map((t) => t.id)]); return allSpaceIds().filter((id) => ids.has(state.seats[id]?.org_id)); };
  const spacesOf = (o) => (o.tag ? orgSpaceIds(o.id) : divSpaceIds(o));
  const chipsFor = (ids) => {
    const groups = byFloor(ids);
    return groups.length ? groups.map((g) => `<div class="od-floor"><span class="od-where">${esc(floorLabel(g.f))}</span>${g.ids.map((id) => {
      const ow = state.orgById[state.seats[id]?.org_id];
      return `<span class="sp-chip" title="${ow ? esc(ow.label) : ""}">${ow ? `<i class="org-dot" style="background:${ow.color}"></i>` : ""}${dn(id)}</span>`; }).join("")}</div>`).join("")
      : `<p class="muted-sm">None yet.</p>`;
  };
  function renderOrgs() {
    if (!$("orgName").value) $("orgColor").value = nextOrgColor();
    const keep = $("orgOfficeSel").value;
    $("orgOfficeSel").innerHTML = officeOptions(keep || (state.offices || [])[0] || "");
    $("orgOrgList").innerHTML = [...new Set(state.orgs.map((o) => o.org))].sort().map((x) => `<option value="${esc(x)}">`).join("");
    if (!state.orgById[state.orgSel]) state.orgSel = (state.orgs.find((o) => !o.tag) || state.orgs[0])?.id;
    const node = (o, team) => `<button type="button" class="ot-node${team ? " team" : ""}${state.orgSel === o.id ? " on" : ""}" data-oid="${o.id}">
        <span><i class="org-dot" style="background:${o.color}"></i>${esc(team ? o.tag : o.org)}</span><b>${spacesOf(o).length}</b></button>`;
    $("orgTree").innerHTML = state.orgs.length ? orgTree().map((off) => `<div class="ot-office">${off.office ? esc(off.office) : "No office yet"}</div>`
        + off.orgs.map((g) => (g.base ? node(g.base, false) : `<div class="ot-node static"><span>${esc(g.org)}</span></div>`) + g.tags.map((t) => node(t, true)).join("")).join("")).join("")
      : `<p class="muted-sm" style="padding:8px">No divisions yet. Add one above.</p>`;
    renderOrgDetail();
  }
  function renderOrgDetail() {
    const box = $("orgDetail"), o = state.orgById[state.orgSel];
    if (!o) { box.innerHTML = ""; return; }
    const team = !!o.tag, teams = divTeams(o), mine = spacesOf(o);
    const alsoIds = allSpaceIds().filter((id) => (state.seats[id]?.also_orgs || []).includes(o.id));
    box.innerHTML = `
      <div class="od-head">
        <span class="color-field"><input type="color" data-of="color" value="${o.color}" aria-label="Color"></span>
        <div class="od-title"><div class="od-path">${esc(orgPath(o).replace(" · ", " / "))}</div>
          <div class="od-kind">${team ? `Team in ${esc(o.org)}` : `Division${teams.length ? ` · ${teams.length} team${teams.length === 1 ? "" : "s"}` : ""}`}</div></div>
        <div class="od-actions"><button class="sm-btn" data-oundo hidden>Undo</button><button class="sm-btn save" data-osave disabled>Save</button><button class="sm-btn danger" data-odel>Delete</button></div>
      </div>
      <div class="od-fields">
        <div class="od-field"><span class="od-lbl">Bureau / Directorate / Office</span>
          ${team ? `<span class="od-static">${esc(o.office || "—")}</span>`
                 : `<span class="od-static" data-ofc-show>${esc(o.office || "—")} <button type="button" class="link-btn" data-omove title="Move ${esc(o.org)} to a different office">Move…</button></span>
`}</div>
        ${team ? `<div class="od-field"><span class="od-lbl">Division</span><span class="od-static">${esc(o.org)}</span></div>` : ""}
        <label>${team ? "Team" : "Division"}<input data-of="${team ? "tag" : "org"}" value="${esc(team ? o.tag : o.org)}" maxlength="30"></label>
      </div>
      <div class="od-sec">
        <div class="od-sec-h"><b>${team ? `${esc(o.tag)}'s spaces` : `All ${esc(o.org)} spaces`}</b><span class="muted-sm">${mine.length}${!team && teams.length ? ` · ${mine.filter((id) => state.seats[id].org_id !== o.id).length} with a team` : ""}</span><button class="sm-btn" data-ospaces type="button">Choose spaces</button></div>
        ${chipsFor(mine)}
      </div>
      ${!team ? `<div class="od-sec"><div class="od-sec-h"><b>Teams</b><button class="sm-btn" data-oaddteam type="button">+ Add team</button></div>
        ${teams.length ? `<div class="od-teams">${teams.map((t) => `<button type="button" class="org-chip" data-goto="${t.id}"><span class="sw" style="background:${t.color};border-color:${t.color}"></span>${esc(t.tag)} <small>${orgSpaceIds(t.id).length}</small></button>`).join("")}</div>` : `<p class="muted-sm">No teams. ${esc(o.org)} works on its own.</p>`}</div>` : ""}
      <div class="od-sec"><div class="od-sec-h"><b>Can also book</b><span class="muted-sm">${alsoIds.length}</span><button class="sm-btn" data-oalso type="button">${alsoIds.length ? "Change" : "Add"}</button></div>
        ${alsoIds.length ? chipsFor(alsoIds) : `<p class="muted-sm">Other spaces ${esc(o.label)} may book when its own are taken.</p>`}</div>
      <div class="od-sec"><div class="od-sec-h"><b>Group admins</b><button class="sm-btn" data-omgr type="button">${(o.managers || []).length ? "Change" : "Choose"}</button></div>
        ${(o.managers || []).length ? `<span class="sp-chips">${o.managers.map((m) => `<span class="mgr-chip" title="${esc(m.name)}">${esc(m.username)}</span>`).join("")}</span>` : `<p class="muted-sm">Nobody books on behalf of ${esc(o.label)} yet.</p>`}</div>`;
    const btn = box.querySelector("[data-osave]"), undo = box.querySelector("[data-oundo]");
    const val = (k) => box.querySelector(`[data-of="${k}"]`)?.value;
    box.querySelectorAll("[data-of]").forEach((i) => ["input", "change"].forEach((ev) => i.addEventListener(ev, () => { btn.disabled = false; undo.hidden = false; })));
    undo.addEventListener("click", renderOrgDetail);
    box.querySelector("[data-omove]")?.addEventListener("click", () => {   // the office only changes when someone means to move the division
      const show = box.querySelector("[data-ofc-show]"), sel = document.createElement("select");
      sel.dataset.of = "office"; sel.innerHTML = officeOptions(o.office); show.replaceWith(sel); sel.focus();
      sel.addEventListener("change", () => { btn.disabled = false; undo.hidden = false; });
    });
    btn.addEventListener("click", async () => {
      const body = team ? { office: o.office, org: o.org, tag: val("tag"), color: val("color") } : { office: val("office") ?? o.office, org: val("org"), tag: "", color: val("color") };
      try { await api(`/api/admin/orgs/${o.id}`, { method: "PUT", body: JSON.stringify(body) }); toast("Saved"); await reloadConfig(); renderOrgs(); refresh(); }
      catch (e) { toast(e.message, false); }
    });
    box.querySelector("[data-ospaces]").addEventListener("click", () => chooseOrgSpaces(o.id));
    box.querySelector("[data-oalso]").addEventListener("click", () => chooseOrgSpaces(o.id, true));
    box.querySelector("[data-omgr]").addEventListener("click", () => chooseOrgManagers(o.id));
    box.querySelectorAll("[data-goto]").forEach((b) => b.addEventListener("click", () => { state.orgSel = b.dataset.goto; renderOrgs(); }));
    box.querySelector("[data-oaddteam]")?.addEventListener("click", () => {
      $("orgName").value = o.org; $("orgTag").value = ""; $("orgTag").focus();
      $("orgForm").scrollIntoView({ behavior: "smooth", block: "center" }); toast(`Type the team name and click Add to put it under ${o.org}`);
    });
    box.querySelector("[data-odel]").addEventListener("click", async () => {
      if (!(await confirmBox(`Delete ${o.label}?`, (orgSpaceIds(o.id).length ? `Its ${orgSpaceIds(o.id).length} space(s) will no longer belong to it. ` : "")
        + (teams.length ? `Its ${teams.length} team(s) stay and can be deleted separately. ` : "") + "Existing reservations are kept.", "Delete", "Keep it"))) return;
      try { await api(`/api/admin/orgs/${o.id}`, { method: "DELETE" }); toast(`${o.label} deleted`); state.orgSel = null; await reloadConfig(); renderOrgs(); refresh(); }
      catch (e) { toast(e.message, false); }
    });
  }
  // offices (bureau / directorate / office) come from a list, so levels can't be mixed by typing
  const officeOptions = (cur) => {
    const list = [...(state.offices || [])];
    if (cur && !list.some((x) => x.toLowerCase() === cur.toLowerCase())) list.push(cur);
    return `<option value="">— None —</option>` + list.map((x) => `<option value="${esc(x)}" ${x === cur ? "selected" : ""}>${esc(x)}</option>`).join("");
  };
  async function newOffice() {
    const offices = state.offices || [], split = offices.map((x) => x.split("/"));
    const bureaus = [...new Set(split.map((p) => p[0]))].sort();
    const html = `<form class="office-form">
      <p class="hint" style="margin-top:0">Pick the bureau and directorate from the list, or add a new one, then name the office. It's added to the list everyone picks from.</p>
      <label>Bureau<select id="noB">${bureaus.map((b) => `<option>${esc(b)}</option>`).join("")}<option value="__new">New bureau…</option></select></label>
      <input id="noBNew" maxlength="20" placeholder="New bureau, e.g. DT" hidden>
      <label>Directorate<select id="noD"></select></label>
      <input id="noDNew" maxlength="20" placeholder="New directorate, e.g. EI" hidden>
      <label>Office<input id="noO" maxlength="20" placeholder="e.g. IM" required></label>
      <p class="hint" id="noPreview"></p>
      <div class="form-msg" id="noMsg" role="alert"></div><button type="submit" hidden></button></form>`;
    let made = "";
    const val = (sel, inp) => ($(sel).value === "__new" ? $(inp).value.trim() : $(sel).value);
    const done = openDialog({ title: "New office", html, ok: "Add office", cancel: "Cancel", isForm: true, onOk: async () => {
      try {
        const r = await api("/api/admin/offices", { method: "POST", body: JSON.stringify({ bureau: val("noB", "noBNew"), directorate: val("noD", "noDNew"), office: $("noO").value }) });
        state.offices = r.offices; made = r.office;
      } catch (e) { $("noMsg").className = "form-msg err"; $("noMsg").textContent = e.message; throw e; }
    } });
    const fillDirs = () => {
      const b = $("noB").value, dirs = [...new Set(split.filter((p) => p[0] === b).map((p) => p[1]))].sort();
      $("noD").innerHTML = dirs.map((d) => `<option>${esc(d)}</option>`).join("") + `<option value="__new">New directorate…</option>`;
      if (!dirs.length) $("noD").value = "__new";
      sync();
    };
    const sync = () => {
      $("noBNew").hidden = $("noB").value !== "__new"; $("noDNew").hidden = $("noD").value !== "__new";
      const p = [val("noB", "noBNew"), val("noD", "noDNew"), $("noO").value.trim()];
      $("noPreview").textContent = p.every(Boolean) ? `Adds ${p.join("/")}` : "";
    };
    $("noB").addEventListener("change", fillDirs); $("noD").addEventListener("change", sync);
    ["noBNew", "noDNew", "noO"].forEach((x) => $(x).addEventListener("input", sync));
    if (!bureaus.length) $("noB").value = "__new";
    fillDirs();
    if (await done) { toast(`${made} added`); renderOrgs(); $("orgOfficeSel").value = made; }
  }
  async function addOrg(e) {
    e.preventDefault();
    try {
      const org = $("orgName").value.trim(), tag = $("orgTag").value.trim();
      // a team takes its division's office; a new division needs one from the list
      await api("/api/admin/orgs", { method: "POST", body: JSON.stringify({ office: $("orgOfficeSel").value, org, tag, color: $("orgColor").value }) });
      toast(`${tag ? `${org} · ${tag}` : org} added`);
      $("orgName").value = ""; $("orgTag").value = ""; $("orgColor").value = nextOrgColor();
      await reloadConfig(); renderOrgs();
    } catch (err) { toast(err.message, false); }
  }
  const ORG_PALETTE = ["#7c3aed", "#ea580c", "#0891b2", "#db2777", "#65a30d", "#ca8a04", "#4f46e5", "#0d9488", "#be123c", "#475569"];
  const nextOrgColor = () => ORG_PALETTE.find((c) => !state.orgs.some((o) => o.color.toLowerCase() === c)) || ORG_PALETTE[state.orgs.length % ORG_PALETTE.length];

  // ----- users admin -----
  const ROLE_LABELS = { user: "User", any_space: "Book any space", booking_agent: "Booking agent", admin: "Admin" };
  const roleOptions = (cur) => Object.entries(ROLE_LABELS).map(([v, l]) => `<option value="${v}" ${v === cur ? "selected" : ""}>${l}</option>`).join("");

  // additional divisions: a person books these as if they were a member
  const extraOrgs = (u) => (u.extra_orgs || []).map((id) => state.orgById[id]).filter((o) => o && o.name !== u.org);
  const extraChips = (u) => extraOrgs(u).map((o) => `<span class="xorg" title="Can also book ${esc(o.name)} spaces" style="--c:${o.color}">+ ${esc(o.name)}</span>`).join("");
  function orgPicker(selected, primary) {
    if (!state.orgs.length) return `<p class="hint">No divisions yet. Add them in Admin › Division.</p>`;
    return `<div class="org-picker" id="euExtra">` + state.orgs.map((o) => {
      const on = selected.includes(o.id) && o.name !== primary;
      return `<button type="button" class="opick${on ? " on" : ""}" data-oid="${o.id}" aria-pressed="${on}" style="--c:${o.color}" ${o.name === primary ? "hidden" : ""}><i class="org-dot" style="background:${o.color}"></i>${esc(o.name)}<span class="tick">✓</span></button>`;
    }).join("") + `</div>
      <div class="picker-tools"><button type="button" class="linkish" data-pick="all">Select all</button><button type="button" class="linkish" data-pick="none">Clear</button></div>`;
  }
  function wirePicker() {
    const box = $("euExtra"); if (!box) return;
    const set = (b, on) => { b.classList.toggle("on", on); b.setAttribute("aria-pressed", on); };
    box.querySelectorAll(".opick").forEach((b) => b.addEventListener("click", () => set(b, !b.classList.contains("on"))));
    document.querySelectorAll("[data-pick]").forEach((a) => a.addEventListener("click", () =>
      box.querySelectorAll(".opick:not([hidden])").forEach((b) => set(b, a.dataset.pick === "all"))));
    $("euOrg").addEventListener("change", () => box.querySelectorAll(".opick").forEach((b) => {
      const hide = state.orgById[b.dataset.oid]?.name === $("euOrg").value; b.hidden = hide; if (hide) set(b, false);
    }));
  }
  const pickedOrgs = () => [...document.querySelectorAll("#euExtra .opick.on:not([hidden])")].map((b) => b.dataset.oid);

  async function loadUsers() {
    $("nuOrg").innerHTML = `<option value="">— None —</option>` + state.orgs.map((o) => `<option value="${esc(o.name)}">${esc(orgPath(o))}</option>`).join("");
    try { const r = await api("/api/admin/users"); state.users = r.users; state.me = r.me; } catch (e) { toast(e.message, false); return; }
    renderUsers(); loadBookFor();
  }
  const fmtWhen = (iso) => iso ? new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "Never";
  const GTAG = (r) => (r.guest ? ` <span class="guest-tag" title="No account: booked by ${esc(r.booked_by || "someone")}">guest</span>` : "");
  function renderUsers() {
    const q = $("userQ").value.trim().toLowerCase();
    const list = state.users.filter((u) => !q || [u.username, u.name, u.org, ...extraOrgs(u).map((o) => o.name)].some((v) => (v || "").toLowerCase().includes(q)));
    const tb = $("usersTbl").querySelector("tbody");
    tb.innerHTML = list.length ? list.map((u) => {
      const me = u.id === state.me, org = state.orgs.find((o) => o.name === u.org);
      return `<tr data-uid="${u.id}" class="${u.disabled ? "muted-row" : ""}">
        <td class="sid">${esc(u.username)}${me ? ' <span class="you">you</span>' : ""}</td>
        <td>${esc(u.name)}${u.guest_bookings ? `<br><button class="link-guest" data-act="link" title="Bookings made for a guest named ${esc(u.name)}, without an account">🔗 Link ${u.guest_bookings} guest booking${u.guest_bookings === 1 ? "" : "s"}</button>` : ""}</td>
        <td><div class="org-cell"><span class="org-primary">${org ? `<i class="org-dot${isDivOrg(org) ? " sq" : ""}" style="background:${org.color}"></i>` : ""}${esc(u.org || "—")}</span>${extraChips(u)}${(u.manages_orgs || []).map((id) => state.orgById[id]).filter(Boolean).map((o) => `<span class="mgr-chip" title="Group admin: can book for ${esc(o.name)} members">★ ${esc(o.name)} admin</span>`).join("")}</div></td>
        <td class="role-cell"><select class="role-sel ${u.role}" data-role ${me ? "disabled title=\"You can't change your own role\"" : ""}>${roleOptions(u.role)}</select></td>
        <td>${u.disabled ? '<span class="state off">Disabled</span>' : u.must_change ? '<span class="state warn">Must reset password</span>' : '<span class="state on">Active</span>'}</td>
        <td class="nowrap">${fmtWhen(u.last_login)}</td>
        <td class="num">${u.upcoming}</td>
        <td><div class="row-actions">
          <button class="sm-btn" data-act="edit">Edit</button>
          <button class="sm-btn" data-act="reset">Reset password</button>
          <button class="sm-btn" data-act="toggle" ${me ? "disabled" : ""}>${u.disabled ? "Enable" : "Disable"}</button>
          <button class="sm-btn danger" data-act="delete" ${me ? "disabled" : ""}>Delete</button>
        </div></td></tr>`;
    }).join("") : `<tr class="empty"><td colspan="8">${state.users.length ? "No users match." : "No accounts yet."}</td></tr>`;
  }
  async function userAction(uid, act) {
    const u = state.users.find((x) => x.id === uid); if (!u) return;
    try {
      if (act === "link") {
        if (!(await confirmBox(`Link guest bookings to ${u.username}?`,
          `${u.guest_bookings} booking${u.guest_bookings === 1 ? " was" : "s were"} made for a guest named “${u.name}”, without an account${u.guest_upcoming ? ` (${u.guest_upcoming} upcoming)` : ""}. Linking moves them to ${u.username}, so they appear in their reservations and count toward their limits. Only link if this is the same person.`,
          "Link bookings", "Cancel"))) return;
        const r = await api(`/api/admin/users/${uid}/link-guests`, { method: "POST", body: "{}" });
        toast(`${r.linked} booking${r.linked === 1 ? "" : "s"} linked to ${u.username}`);
        return loadUsers();
      }
      if (act === "edit") {
        const orgs = `<option value="">— None —</option>` + state.orgs.map((o) => `<option value="${esc(o.name)}" ${o.name === u.org ? "selected" : ""}>${esc(orgPath(o))}</option>`).join("");
        const html = `<form class="edit-user has-preview" id="editUserForm"><div class="eu-fields">
            <div class="row two"><label>First name<input id="euFirst" value="${esc(u.first_name)}" maxlength="40"></label><label>Last name<input id="euLast" value="${esc(u.last_name)}" maxlength="40"></label></div>
            <label>Job title <span class="opt">(shows as "Operator/Title" on vehicle reports)</span><input id="euTitle" value="${esc(u.title || "")}" maxlength="60"></label>
            <label>Primary division<select id="euOrg">${orgs}</select></label>
            <div class="extra-orgs"><div class="lbl">Can also book for <span class="opt">(pick one or many)</span></div>
              ${orgPicker(u.extra_orgs || [], u.org)}
              <p class="hint">They'll be treated as a member of these divisions: they can book their spaces even when spaces are restricted, and they get members' priority.</p></div>
            <div class="form-msg" id="euMsg" role="alert"></div></div>
            <div class="eu-preview">
              <div class="lbl">What ${esc(u.first_name)} can book${(() => { const f = previewFloor(); return f ? ` · ${esc(floorLabel(f))}` : ""; })()} <span class="opt">(updates as you change things)</span></div>
              <div class="seg sm" id="euWhen"><button type="button" data-d="0" class="on">Today</button><button type="button" data-d="1">Tomorrow</button><button type="button" data-d="7">In a week</button></div>
              <svg id="euPlan" class="eu-plan" role="img" aria-label="Floor plan preview"></svg>
              <ul class="legend eu-legend"><li><span class="acc-sw locked">🔒</span>Faded = can't book</li></ul>
              <p class="hint" id="euPrevNote"></p>
            </div>
            <button type="submit" hidden></button></form>`;
        const saved = openDialog({ title: `Edit ${u.username}`, html, ok: "Save changes", cancel: "Cancel", isForm: true, wide: true, onOk: async () => {
          try {
            await api(`/api/admin/users/${uid}`, { method: "PUT", body: JSON.stringify({ first_name: $("euFirst").value, last_name: $("euLast").value, title: $("euTitle").value, org: $("euOrg").value, extra_orgs: pickedOrgs() }) });
          } catch (e) { $("euMsg").className = "form-msg err"; $("euMsg").textContent = e.message; throw e; }
        } });
        wirePicker();
        // live preview: redraw on any change to division, extra divisions or the date
        let previewDays = 0;
        const preview = () => {
          const svg = $("euPlan"); if (!svg) return;
          const pf = previewFloor();
          if (!svg.firstChild) drawFloor(svg, "e", pf);
          const person = { ...u, first_name: $("euFirst").value || u.first_name, org: $("euOrg").value, extra_orgs: pickedOrgs() };
          const date = addDays(state.cfg.today, previewDays);
          for (const sp of planSpacesFor(pf)) {
            if (!sp.id) continue;
            const g = svg.querySelector(`.seat[data-id="${sp.id}"]`), seat = state.seats[sp.id];
            if (!g || !seat) continue;
            if (seat.status === "shared") { g.querySelector(".cell").style.fill = ""; g.setAttribute("class", "seat free"); g.querySelector(".stype").textContent = ""; }
            else paintStatic(g, seat, sp);
            paintOrg(g, seat);
          }
          paintAccess(svg, person, date, person);   // as if they were booking for themselves
          svg.querySelectorAll(".seat[data-id]").forEach((g) => {   // hover reason in the preview
            let t = g.querySelector("title"); if (!t) { t = document.createElementNS("http://www.w3.org/2000/svg", "title"); g.prepend(t); }
            const seat = state.seats[g.dataset.id];
            t.textContent = `${dn(g.dataset.id)} · ` + (g.dataset.acc || (seat.status === "assigned" ? (seat.assigned_to ? `Assigned to ${seat.assigned_to}` : "Assigned · person not named yet") : "Out of service"));
          });
          const n = { yours: 0, open: 0, locked: 0 };
          svg.querySelectorAll(".seat.acc-yours, .seat.acc-open, .seat.acc-locked").forEach((g) => n[g.classList.contains("acc-yours") ? "yours" : g.classList.contains("acc-open") ? "open" : "locked"]++);
          const role = u.is_admin ? "As an admin" : u.books_for_all ? "As a booking agent" : u.can_book_any ? "With Book any space" : "";
          $("euPrevNote").textContent = `${fmtDate(date, { weekday: "short", month: "short", day: "numeric" })}: ${n.yours + n.open} of ${n.yours + n.open + n.locked} shared spaces bookable` +
            (n.yours ? `, ${n.yours} with priority` : "") + (role ? `. ${role}, division limits don't apply.` : ".") + " Hover a cube to see why.";
        };
        $("euOrg").addEventListener("change", preview);
        $("euExtra")?.addEventListener("click", () => setTimeout(preview));
        document.querySelectorAll("[data-pick]").forEach((a) => a.addEventListener("click", () => setTimeout(preview)));
        $("euWhen").addEventListener("click", (e) => {
          const b = e.target.closest("button"); if (!b) return;
          previewDays = +b.dataset.d; $("euWhen").querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b)); preview();
        });
        preview();
        setTimeout(() => $("euFirst").focus(), 30);
        if (await saved) {
          toast(`${u.username} updated`); await loadUsers();
          if (uid === state.user?.id) { const r = await api("/api/auth/me"); setUser(r.user); }
        }
        return;
      }
      if (act === "reset") {
        if (!(await confirmBox(`Reset ${u.username}'s password?`, "They'll be signed out everywhere and must choose a new password the next time they sign in with the temporary one.", "Reset password", "Cancel"))) return;
        const r = await api(`/api/admin/users/${uid}/reset`, { method: "POST", body: "{}" });
        await showInfo("Temporary password", `<p>Give this to <b>${esc(r.username)}</b>. They'll choose a new password when they sign in.</p><div class="temp-pw"><code>${esc(r.temp_password)}</code><button class="sm-btn" type="button" data-copy="${esc(r.temp_password)}">Copy</button></div>`);
      } else if (act.startsWith("role:")) {
        const role = act.slice(5);
        const msg = { admin: "Admins can manage spaces, users, divisions, booking rules and all reservations, and book any space at any time.",
          any_space: "They can book any shared space, including other divisions' spaces (within the priority window), and aren't held to the per-person limits.",
          booking_agent: "They can book any space for anyone (a Book for list with everyone), skipping division rules, the priority window and per-person limits, and cancel those bookings. They don't get the Admin area.",
          user: "Normal booking rules apply: their own division's spaces and unassigned ones." }[role];
        if (!(await confirmBox(`Change ${u.username} to ${ROLE_LABELS[role]}?`, msg, "Change role", "Cancel"))) { renderUsers(); return; }
        await api(`/api/admin/users/${uid}`, { method: "PUT", body: JSON.stringify({ role }) });
        toast(`${u.username} is now: ${ROLE_LABELS[role]}`);
      } else if (act === "toggle") {
        await api(`/api/admin/users/${uid}`, { method: "PUT", body: JSON.stringify({ disabled: !u.disabled }) });
        toast(u.disabled ? `${u.username} enabled` : `${u.username} disabled`);
      } else if (act === "delete") {
        if (!(await confirmBox(`Delete ${u.username}?`, `This removes the account${u.upcoming ? ` and cancels ${u.upcoming} upcoming reservation(s)` : ""}. Past bookings stay in reports.`, "Delete account", "Keep it"))) return;
        const r = await api(`/api/admin/users/${uid}`, { method: "DELETE" });
        toast(`${u.username} deleted${r.cancelled ? ` · ${r.cancelled} reservation(s) cancelled` : ""}`);
        refresh();
      }
      await loadUsers();
    } catch (e) { toast(e.message, false); }
  }
  async function createUser(e) {
    e.preventDefault();
    const body = { first_name: $("nuFirst").value, last_name: $("nuLast").value, title: $("nuTitle").value, username: $("nuUser").value.trim(),
      org: $("nuOrg").value, password: $("nuPw").value, role: $("nuRole").value };
    try {
      const r = await api("/api/admin/users", { method: "POST", body: JSON.stringify(body) });
      for (const i of ["nuFirst", "nuLast", "nuTitle", "nuUser", "nuPw"]) $(i).value = ""; $("nuRole").value = "user"; delete $("nuUser").dataset.edited;
      await loadUsers();
      await showInfo("Account created", `<p><b>${esc(r.username)}</b> can now sign in with this temporary password, then choose their own.</p><div class="temp-pw"><code>${esc(r.temp_password)}</code><button class="sm-btn" type="button" data-copy="${esc(r.temp_password)}">Copy</button></div>`);
    } catch (err) { toast(err.message, false); }
  }

  function resQuery() {
    const p = new URLSearchParams({ from: $("rfFrom").value, to: $("rfTo").value });
    if ($("rfFlr").value) p.set("floor_id", $("rfFlr").value); else if ($("rfBld").value) p.set("location_id", $("rfBld").value);
    if ($("rfSeat").value) p.set("seat", $("rfSeat").value);
    if ($("rfQ").value.trim()) p.set("q", $("rfQ").value.trim());
    return p.toString();
  }
  async function loadAdminRes() {
    if (!$("rfFrom").value) { $("rfFrom").value = state.cfg.today; $("rfTo").value = addDays(state.cfg.today, 30); }
    const rw = whereFilter("rf", { onChange: () => { $("rfSeat").value = ""; loadAdminRes(); } });
    const keepSeat = $("rfSeat").value, inScope = seatsIn(rw.loc(), rw.floor());
    $("rfSeat").innerHTML = `<option value="">All spaces</option>` + inScope.map((id) => `<option value="${id}">${dn(id)}${rw.floor() ? "" : ` · ${esc(whereOf(id))}`}</option>`).join("");
    $("rfSeat").value = inScope.includes(keepSeat) ? keepSeat : "";
    let data;
    try { data = await api("/api/admin/reservations?" + resQuery()); } catch (e) { if (e.status !== 401) toast(e.message, false); return; }
    const tb = $("resTbl").querySelector("tbody");
    tb.innerHTML = data.reservations.length ? data.reservations.map((r) => `
      <tr><td>${fmtDate(r.date, { weekday: "short", month: "short", day: "numeric" })}</td><td class="sid">${dn(r.seat_id)}<small class="where-sm">${esc(whereOf(r.seat_id))}</small></td>
      <td>${fmt12(r.start)}–${fmt12(r.end)}</td><td>${esc(r.name)}${GTAG(r)}${r.booked_by ? `<br><small class="muted">booked by ${esc(r.booked_by)}</small>` : ""}</td><td>${r.guest ? `<span class="muted">${esc(r.email || "—")}</span>` : esc(r.username || r.email)}</td><td>${esc(r.department)}</td>
      <td>${esc(r.notes)}</td><td><button class="sm-btn danger" data-cancel="${r.id}" data-label="${esc(r.name)} · ${dn(r.seat_id)} · ${r.date}">Cancel</button></td></tr>`).join("")
      : `<tr class="empty"><td colspan="8">No reservations match.</td></tr>`;
    $("resCount").textContent = `${data.reservations.length} reservation(s), ${data.from} to ${data.to}`;
    tb.querySelectorAll("[data-cancel]").forEach((b) => b.addEventListener("click", async () => {
      if (!(await confirmBox("Cancel this reservation?", b.dataset.label + ". The person is not notified automatically.", "Cancel reservation", "Keep it"))) return;
      try { await api(`/api/admin/reservations/${b.dataset.cancel}`, { method: "DELETE" }); toast("Reservation cancelled"); loadAdminRes(); refresh(); }
      catch (e) { toast(e.message, false); }
    }));
  }
  async function exportCsv() {
    try {
      const res = await fetch("/api/admin/export.csv?" + resQuery(), { headers: { "X-Session-Token": state.token } });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || "Export failed");
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement("a"); a.href = url; a.download = `reservations_${$("rfFrom").value}_${$("rfTo").value}.csv`;
      document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e) { toast(e.message, false); }
  }

  // ----- time zone -----
  const TZ_COMMON = [
    ["America/New_York", "Eastern (New York)"], ["America/Chicago", "Central (Chicago)"],
    ["America/Denver", "Mountain (Denver)"], ["America/Phoenix", "Arizona (Phoenix, no DST)"],
    ["America/Los_Angeles", "Pacific (Los Angeles)"], ["America/Anchorage", "Alaska (Anchorage)"],
    ["Pacific/Honolulu", "Hawaii (Honolulu)"], ["America/Puerto_Rico", "Atlantic (Puerto Rico)"],
    ["Europe/London", "UK (London)"], ["Europe/Berlin", "Central Europe (Berlin)"],
    ["Asia/Tokyo", "Japan (Tokyo)"], ["UTC", "UTC"],
  ];
  const tzTime = (tz) => { try { return new Date().toLocaleTimeString("en-US", { timeZone: tz, hour: "numeric", minute: "2-digit" }); } catch { return ""; } };
  function tzOptions(current) {
    let all = [];
    try { all = Intl.supportedValuesOf("timeZone"); } catch { /* older browsers: common list only */ }
    const common = new Set(TZ_COMMON.map(([z]) => z));
    const rest = all.filter((z) => !common.has(z));
    if (current && !common.has(current) && !rest.includes(current)) rest.unshift(current);
    return TZ_COMMON.map(([z, label]) => `<option value="${z}">${esc(label)} · ${tzTime(z)}</option>`).join("")
      + rest.map((z) => `<option value="${esc(z)}">${esc(z.replace(/_/g, " "))}</option>`).join("");
  }
  function updateTzHint() {
    const f = $("settingsForm"), tz = f.timezone.value, saved = rulesValues().timezone;
    // live, from this computer's clock (it used to show the time the page was loaded)
    $("tzHint").innerHTML = `It's <b>${tzTime(tz)}</b> there now.` + (saved && saved !== tz ? ` Bookings switch to this zone when you save.` : "");
  }
  // ----- shift editor (Booking rules) -----
  function shiftTimeOpts(v, isEnd) {
    let h = "";
    for (let m = 0; m < 1440; m += 30) { const t = toHHMM(m); h += `<option value="${t}" ${t === v ? "selected" : ""}>${fmt12(t)}</option>`; }
    if (isEnd) h += `<option value="24:00" ${v === "24:00" ? "selected" : ""}>Midnight</option>`;
    return h;
  }
  function shiftRowHtml(sh) {
    return `<div class="shift-row">
      <input data-sh="name" value="${esc(sh.name || "")}" maxlength="20" placeholder="Name" aria-label="Shift name">
      <select data-sh="start" aria-label="Starts">${shiftTimeOpts(sh.start || "07:00")}</select>
      <span class="to">to</span>
      <select data-sh="end" aria-label="Ends">${shiftTimeOpts(sh.end || "15:00", true)}</select>
      <span class="night off">overnight</span>
      <button type="button" class="sm-btn danger" data-sh-del aria-label="Remove shift" title="Remove shift">&times;</button></div>`;
  }
  function syncShiftRows() {
    document.querySelectorAll("#shiftList .shift-row").forEach((r) => {
      const st = toMin(r.querySelector("[data-sh=start]").value), en = toMin(r.querySelector("[data-sh=end]").value);
      r.querySelector(".night").classList.toggle("off", !(en <= st));
    });
    $("addShift").disabled = document.querySelectorAll("#shiftList .shift-row").length >= 8;
  }
  function renderShiftEditor(list) {
    $("shiftList").innerHTML = list.map(shiftRowHtml).join("");
    syncShiftRows();
  }
  // ----- Booking rules: defaults for all buildings, or one building's overrides -----
  const RULE_KEYS = ["timezone", "open_hour", "close_hour", "slot_minutes", "weekends_open", "allow_past_times", "shifts",
    "max_days_ahead", "max_hours_per_booking", "max_upcoming_per_person", "allow_multiple_per_person",
    "restrict_org_spaces", "outsider_days_ahead", "own_org_first"];
  const CHECKS = { weekends_open: "weekends_open", allow_past_times: "allow_past_times", allow_multiple_per_person: "allow_multiple_per_person" };
  const rulesLoc = () => state.locations.find((l) => l.id === state.rulesScope) || null;
  const rulesValues = () => rulesLoc()?.settings || state.cfg._global.settings;
  function setRule(k, v) {
    const f = $("settingsForm");
    if (k === "shifts") renderShiftEditor(v || []);
    else if (k === "restrict_org_spaces") f.anyone_any_space.checked = !v;
    else if (CHECKS[k]) f[k].checked = !!v;
    else if (k === "timezone") { f.timezone.innerHTML = tzOptions(v); f.timezone.value = v; updateTzHint(); }
    else f[k].value = String(v ?? "");
  }
  function readRule(k) {
    const f = $("settingsForm");
    if (k === "shifts") return [...document.querySelectorAll("#shiftList .shift-row")].map((r) => ({
      name: r.querySelector("[data-sh=name]").value.trim(), start: r.querySelector("[data-sh=start]").value, end: r.querySelector("[data-sh=end]").value }));
    if (k === "restrict_org_spaces") return f.anyone_any_space.checked ? 0 : 1;
    if (CHECKS[k]) return f[k].checked ? 1 : 0;
    return f[k].value;
  }
  // "Custom for this building" badge + "Use default" on fields that override the defaults
  function paintCustom() {
    const loc = rulesLoc();
    document.querySelectorAll("#settingsForm .rf[data-key]").forEach((rf) => {
      const k = rf.dataset.key, on = !!loc && state.rulesCustom.has(k);
      rf.classList.toggle("custom", on);
      rf.querySelector(".rf-badge")?.remove();
      if (on) rf.insertAdjacentHTML("beforeend", `<div class="rf-badge"><span>Custom for ${esc(loc.name)}</span><button type="button" class="linkish" data-usedefault="${k}">Use default</button></div>`);
    });
  }
  function fillSettings() {
    const f = $("settingsForm");
    $("rulesScope").innerHTML = `<option value="">All buildings (defaults)</option>` + state.locations.map((l) => `<option value="${l.id}">${esc(l.name)}${l.custom?.length ? ` · ${l.custom.length} custom` : ""}</option>`).join("");
    if (state.rulesScope && !rulesLoc()) state.rulesScope = "";
    $("rulesScope").value = state.rulesScope || "";
    const loc = rulesLoc(), s = rulesValues(), g = state.cfg._global.settings;
    state.rulesCustom = new Set(loc?.custom || []);
    $("rulesScopeHint").innerHTML = loc
      ? `${esc(loc.name)} follows the defaults except for fields marked <b>Custom</b>. Change a field to set it for this building only.`
      : (state.locations.length > 1 ? "These apply to every building unless a building sets its own value." : "These apply to the whole site.");
    document.querySelector("#settingsForm .global-only").hidden = !!loc;
    const hourOpts = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i).map((h) => `<option value="${h}">${fmt12(toHHMM(h * 60))}</option>`).join("");
    f.open_hour.innerHTML = hourOpts(0, 23); f.close_hour.innerHTML = hourOpts(1, 24);
    for (const k of RULE_KEYS) setRule(k, s[k]);
    for (const k of ["site_name", "roster_days", "week_start"]) f[k].value = g[k];
    f.allow_self_registration.checked = !!g.allow_self_registration;
    $("settingsSave").textContent = loc ? `Save rules for ${loc.name}` : "Save booking rules";
    paintCustom();
    $("settingsMsg").textContent = ""; $("settingsMsg").className = "form-msg";
    f.classList.remove("dirty"); $("settingsReset").hidden = true;
  }
  async function saveSettings(e) {
    e.preventDefault();
    const f = e.target, body = {}, loc = rulesLoc();
    for (const k of RULE_KEYS) body[k] = readRule(k);
    if (loc) { body.location_id = loc.id; body.custom = [...state.rulesCustom]; }
    else {
      for (const k of ["site_name", "roster_days", "week_start"]) body[k] = f[k].value;
      body.allow_self_registration = f.allow_self_registration.checked ? 1 : 0;
    }
    const msg = $("settingsMsg");
    try {
      await api("/api/admin/settings", { method: "PUT", body: JSON.stringify(body) });
      await reloadConfig(); state.rosterDays = +state.cfg._global.settings.roster_days; await refresh();
      fillSettings(); msg.className = "form-msg ok"; msg.textContent = "Saved.";
      toast(loc ? `Rules saved for ${loc.name}` : "Booking rules updated");
    } catch (err) { msg.className = "form-msg err"; msg.textContent = err.message; }
  }

  function renderClosures() {
    $("clDate").min = state.cfg._global.today;
    const keep = $("clLoc").value;
    $("clLoc").innerHTML = `<option value="">All buildings</option>` + state.locations.map((l) => `<option value="${l.id}">${esc(l.name)}</option>`).join("");
    $("clLoc").value = state.locations.some((l) => l.id === keep) ? keep : "";
    $("clLoc").closest("label").hidden = state.locations.length < 2;
    const name = (lid) => (lid ? state.locations.find((l) => l.id === lid)?.name || "(removed building)" : "All buildings");
    const today = state.cfg._global.today;
    const list = (state.cfg._global.closures || []).slice().sort((a, b) => a.day.localeCompare(b.day) || (a.location_id || "").localeCompare(b.location_id || ""));
    const tb = $("closuresTbl").querySelector("tbody");
    tb.innerHTML = list.length ? list.map((c) => `<tr class="${c.day < today ? "past" : ""}"><td>${fmtDate(c.day, { weekday: "short", month: "short", day: "numeric", year: "numeric" })}${c.day < today ? ' <span class="muted small">(past)</span>' : ""}</td>
      <td>${c.location_id ? esc(name(c.location_id)) : `<span class="all-bld">All buildings</span>`}</td><td>${esc(c.reason)}</td>
      <td><button class="sm-btn danger" data-del="${c.day}" data-loc="${c.location_id || ""}">Remove</button></td></tr>`).join("")
      : `<tr class="empty"><td colspan="4">No closures scheduled.</td></tr>`;
    tb.querySelectorAll("[data-del]").forEach((b) => b.addEventListener("click", async () => {
      try { await api(`/api/admin/closures/${b.dataset.del}?location_id=${encodeURIComponent(b.dataset.loc)}`, { method: "DELETE" }); toast("Closure removed"); await reloadConfig(); renderClosures(); refresh(); }
      catch (e) { toast(e.message, false); }
    }));
  }
  async function addClosure(e, cancel = false) {
    e?.preventDefault?.();
    const body = { date: $("clDate").value, reason: $("clReason").value, location_id: $("clLoc").value, cancel_conflicts: cancel };
    const where = body.location_id ? state.locations.find((l) => l.id === body.location_id)?.name : (state.locations.length > 1 ? "all buildings" : "");
    try {
      const r = await api("/api/admin/closures", { method: "POST", body: JSON.stringify(body) });
      toast(`Closed ${fmtDate(body.date, { month: "short", day: "numeric" })}${where ? ` · ${where}` : ""}${r.cancelled ? ` · ${r.cancelled} reservation(s) cancelled` : ""}`);
      $("clDate").value = ""; $("clReason").value = "";
      await reloadConfig(); renderClosures(); refresh();
    } catch (err) {
      if (err.status === 409 && err.data.conflicts) {
        if (await confirmBox("Reservations exist that day", `${err.data.conflicts} reservation(s) on ${body.date}${where ? ` in ${where}` : ""} will be cancelled. People are not notified automatically.`, "Close day and cancel", "Go back")) return addClosure(null, true);
      } else toast(err.message, false);
    }
  }

  async function loadUsage(e) {
    e?.preventDefault?.();
    if (!$("uTo").value) { $("uTo").value = state.cfg.today; $("uFrom").value = addDays(state.cfg.today, -29); }
    let u;
    const uw = whereFilter("u", { onChange: () => loadUsage() });
    const scope = uw.floor() ? `&floor_id=${uw.floor()}` : uw.loc() ? `&location_id=${uw.loc()}` : "";
    try { u = await api(`/api/admin/usage?from=${$("uFrom").value}&to=${$("uTo").value}&include_assigned=${$("uAssigned").checked ? 1 : 0}${scope}`); } catch (err) { if (err.status !== 401) toast(err.message, false); return; }
    const busiest = [...u.by_weekday].sort((a, b) => b.hours - a.hours)[0];
    $("usageKpis").innerHTML = `
      <div class="kpi"><b>${u.overall_utilization}%</b><span>Avg utilization</span></div>
      <div class="kpi"><b>${u.total_reservations}</b><span>Reservations</span></div>
      ${(() => {
        // with assigned spaces included, the hours total adds their full open hours too
        const asg = u.seats.filter((x) => x.assigned).reduce((n, x) => n + x.hours, 0);
        return u.include_assigned && asg
          ? `<div class="kpi"><b>${Math.round((u.total_hours + asg) * 10) / 10}</b><span>Hours used</span><small>${u.total_hours} booked + ${Math.round(asg * 10) / 10} assigned</small></div>`
          : `<div class="kpi"><b>${u.total_hours}</b><span>Hours booked</span></div>`;
      })()}
      <div class="kpi"><b>${u.unique_people}</b><span>Unique people</span></div>
      <div class="kpi"><b>${busiest ? busiest.day : "—"}</b><span>Busiest weekday</span></div>
      <div class="kpi"><b>${u.open_days}</b><span>Open days</span></div>
      ${u.include_assigned ? `<div class="kpi"><b>${u.assigned_spaces}</b><span>Assigned spaces</span></div>` : ""}`;
    const rows = u.seats.slice().sort((a, b) => dn(a.seat_id).localeCompare(dn(b.seat_id), undefined, { numeric: true }));
    $("usageTbl").querySelector("tbody").innerHTML = rows.length ? rows.map((s) => `
      <tr class="${s.assigned ? "assigned-row" : ""}"><td class="sid">${dn(s.seat_id)}${s.assigned ? `<small>Assigned${s.assigned_to ? " · " + esc(s.assigned_to) : ""}</small>` : ""}</td>
      <td class="num">${s.assigned ? "—" : s.reservations}</td><td class="num">${s.hours}</td><td class="num">${s.assigned ? "—" : s.people}</td>
      <td><div class="ubar ${s.assigned ? "assigned" : ""}"><div class="track"><div class="fill" style="width:${Math.min(100, s.utilization)}%"></div></div><span>${s.utilization}%</span></div></td></tr>`).join("")
      : `<tr class="empty"><td colspan="5">No spaces to report.</td></tr>`;
  }

  // ------------------------------------------------------------------
  // Data loading
  // ------------------------------------------------------------------
  function applyConfig(cfg) {
    // keep the all-buildings values; the current building's rules are layered on below
    if (!cfg._global) cfg._global = { settings: cfg.settings, open: cfg.open, close: cfg.close, today: cfg.today, now: cfg.now,
      timezone: cfg.timezone, slot_minutes: cfg.slot_minutes, max_days_ahead: cfg.max_days_ahead, closures: cfg.closures, loadedAt: Date.now() };
    state.cfg = cfg; state.seats = {}; state.bookable = new Set(); state.closures = {};
    setTimeout(showVehTab);
    state.locations = cfg.locations || [];
    for (const s of cfg.seats) state.seats[s.id] = s;
    state.floorId = chooseFloor();
    // only the current floor's cubes are on screen and bookable from the plan
    for (const s of cfg.seats) if (s.status === "shared" && s.floor_id === state.floorId) state.bookable.add(s.id);
    // this building's rules (hours, time zone, shifts, limits) and closures
    const loc = curFloor()?.location, g = cfg._global;
    const ls = loc?.settings;
    Object.assign(cfg, ls ? { settings: ls, open: loc.open, close: loc.close, today: loc.today, now: loc.now, timezone: ls.timezone,
      slot_minutes: ls.slot_minutes, max_days_ahead: ls.max_days_ahead } : { settings: g.settings, open: g.open, close: g.close,
      today: g.today, now: g.now, timezone: g.timezone, slot_minutes: g.slot_minutes, max_days_ahead: g.max_days_ahead });
    for (const c of g.closures || []) if (!c.location_id || c.location_id === loc?.id) {
      if (c.location_id || !(c.day in state.closures)) state.closures[c.day] = c.reason || "";
    }

    state.orgs = cfg.organizations || []; state.orgById = Object.fromEntries(state.orgs.map((o) => [o.id, o]));
    if (cfg.offices) state.offices = cfg.offices;
    if (state.orgFilter && !["__none", "__mine"].includes(state.orgFilter) && !state.orgById[state.orgFilter]
        && !(state.orgFilter.startsWith("org:") && state.orgs.some((o) => "org:" + o.org === state.orgFilter))) state.orgFilter = "";
    // booking-form division list (keep the current choice)
    // toolbar filter + legend
    $("orgFilterGroup").hidden = !state.orgs.length;
    $("orgFilter").innerHTML = `<option value="">All divisions</option><option value="__mine">★ My spaces (can book)</option>`
      + orgTree().flatMap((off) => off.orgs).map((g) => !g.tags.length ? (g.base ? `<option value="${g.base.id}">${esc(orgPath(g.base))}</option>` : "")
          : `<option value="org:${esc(g.org)}">All of ${esc(orgPath(g.base || g.tags[0]).split(" · ")[0])}</option>` + (g.base ? `<option value="${g.base.id}">\u00a0\u00a0${esc(g.org)} (no team)</option>` : "")
            + g.tags.map((t) => `<option value="${t.id}">\u00a0\u00a0${esc(g.org)} · ${esc(t.tag)}</option>`).join("")).join("")
      + `<option value="__none">No division</option>`;
    $("orgFilter").value = state.orgFilter;
    $("orgLegend").innerHTML = $("rosterOrgLegend").innerHTML = orgLegendHtml();
    fillBulkUnit();
    renderWhere();
    const open = toMin(cfg.open), close = toMin(cfg.close), slot = cfg.slot_minutes;
    const clamp = (v, lo, hi) => toHHMM(Math.min(hi, Math.max(lo, Math.round(toMin(v) / slot) * slot)));
    const ws = clamp(state.winStart || "09:00", open, close - slot);
    let we = clamp(state.winEnd || "17:00", open + slot, close); if (toMin(we) <= toMin(ws)) we = toHHMM(toMin(ws) + slot);
    timeOptions($("winStart"), open, close - slot, ws); timeOptions($("winEnd"), open + slot, close, we);
    timeOptions($("fStart"), open, close - slot, ws); fillEndOptions(we); renderShifts();
    state.winStart = ws; state.winEnd = we;
    $("fSeat").innerHTML = [...state.bookable].map((id) => `<option value="${id}">${dn(id)} · ${typeLabel(id)}</option>`).join("");
    if (state.selected && state.bookable.has(state.selected)) $("fSeat").value = state.selected;
    const max = addDays(cfg.today, cfg.max_days_ahead);
    for (const inp of [$("viewDate"), $("fDate")]) { inp.min = cfg.today; inp.max = max; }
    // roster range buttons
    const opts = [...new Set([1, 5, 10, 20, +S().roster_days])].sort((a, b) => a - b);
    $("rosterRange").innerHTML = opts.map((n) => `<button data-days="${n}">${n === 1 ? "Day" : n + " days"}</button>`).join("");
  }
  async function reloadConfig() { applyConfig(await api("/api/config")); }

  // ----- keep the page current without a manual reload -----
  // Every minute while the tab is visible: new bookings from other people. When the tab comes back
  // (another tab, the Mac woke up, the network came back): settings and spaces too, and a new day
  // moves "today" forward. Nothing refreshes while someone is typing, a dialog is open or there are unsaved edits.
  const sync = { last: Date.now(), full: Date.now(), busy: false };
  const midEdit = () => !$("modal").hidden || !$("infoModal").hidden || !$("ed").hidden
    || !!document.querySelector("#spacesTbl tr.dirty, #orgTbl tr.dirty")
    || !!document.activeElement?.closest?.("input:not([type=checkbox]):not([type=radio]), textarea, select");
  async function liveSync(full = false) {
    if (sync.busy || !state.user || document.hidden || midEdit()) return;
    sync.busy = true;
    try {
      const wasToday = state.date === state.cfg?.today;
      if (full) { await reloadConfig(); sync.full = Date.now(); }
      // the day changed while the page was open: follow today forward instead of showing yesterday
      if (wasToday && state.cfg.today !== state.date) { state.date = state.cfg.today; $("viewDate").value = $("fDate").value = state.date; }
      else if (state.date < state.cfg.today) { state.date = state.cfg.today; $("viewDate").value = $("fDate").value = state.date; }
      await refresh();
      if (full && state.view === "admin" && state.adminSec === "spaces") renderSpaces();
      sync.last = Date.now();
      // a newer version was published: offer a reload (the page keeps working meanwhile)
      const h = await fetch("/api/health").then((r) => r.json()).catch(() => null);
      if (h?.version && state.bootVer && h.version !== state.bootVer && h.version !== "dev") $("newVer").hidden = false;
    } catch { /* offline or signed out: try again next time */ }
    finally { sync.busy = false; }
  }
  function wireLiveSync() {
    setInterval(() => liveSync(Date.now() - sync.full > 10 * 60000), 60000);
    const back = () => { if (Date.now() - sync.last > 20000) liveSync(Date.now() - sync.full > 60000); };
    document.addEventListener("visibilitychange", () => { if (!document.hidden) back(); });
    window.addEventListener("focus", back);
    window.addEventListener("online", () => liveSync(true));
    window.addEventListener("pageshow", (e) => { if (e.persisted) liveSync(true); });   // back/forward cache
    $("newVerReload").addEventListener("click", () => location.reload());
  }

  async function refresh() {
    const { reservations } = await api(`/api/reservations?date=${state.date}`);
    state.reservations = reservations;
    if (state.selected && state.bookable.has(state.selected)) applySeatOrg(state.selected);   // the priority window depends on the date
    renderPlan(); renderSide();
    if (state.view === "roster") await renderRoster();
    if (state.view === "rooms") renderRooms();
    if (state.view === "vehicles") await loadVehicles();
  }
  function setDate(iso) {
    state.date = iso; $("viewDate").value = iso; $("fDate").value = iso;
    refresh().catch((e) => toast(e.message, false));
  }
  function timeOptions(sel, from, to, value) {
    sel.innerHTML = "";
    for (let m = from; m <= to; m += state.cfg.slot_minutes) {
      const o = document.createElement("option"); o.value = toHHMM(m); o.textContent = fmt12(toHHMM(m)); sel.appendChild(o);
    }
    if (value) sel.value = value;
  }
  // ----- overnight: an end value "07:00+1" means 7 AM the next day -----
  const is247 = () => toMin(state.cfg.open) === 0 && toMin(state.cfg.close) === 1440;
  const endMin = (v) => (v || "").endsWith("+1") ? 1440 + toMin(v.slice(0, -2)) : toMin(v);
  const fmtEnd = (v) => (v || "").endsWith("+1") ? `${fmt12(v.slice(0, -2))} (next day)` : fmt12(v);
  function fillEndOptions(value) {
    const sel = $("fEnd"), slot = state.cfg.slot_minutes;
    timeOptions(sel, toMin(state.cfg.open) + slot, toMin(state.cfg.close), null);
    if (is247()) {   // the floor never closes: allow ending the next morning
      for (let m = slot; m <= 12 * 60; m += slot) {
        const o = document.createElement("option"); o.value = toHHMM(m) + "+1"; o.textContent = `${fmt12(toHHMM(m))} (next day)`; sel.appendChild(o);
      }
    }
    if (value) sel.value = value;
  }
  function renderShifts() {
    const box = $("quickShifts"); if (!box) return;
    const open = toMin(state.cfg.open), close = toMin(state.cfg.close);
    box.innerHTML = (S().shifts || []).map((sh, i) => {
      const s = toMin(sh.start), e = toMin(sh.end), night = e <= s;
      const ok = night ? is247() : s >= open && e <= close;
      const short = (t) => fmt12(t).replace(":00", "").replace(" AM", "a").replace(" PM", "p");
      return `<button type="button" data-shift="${i}" ${ok ? "" : `disabled title="Outside the bookable hours${night ? " (overnight shifts need the floor open 24 hours)" : ""}"`}>
        <b>${esc(sh.name)}</b><small>${short(sh.start)}–${short(sh.end)}</small></button>`;
    }).join("");
  }
  // booking form: if the space belongs to an division, preselect it and explain
  // booking panel: who can book this cube, and lock the form when the person can't
  function applySeatOrg(id) {
    const u = bookingFor() || {}, note = $("orgNote"), org = state.orgById[state.seats[id]?.org_id];
    $("fDept").value = u.org || "";   // bookings record the person's own division
    const a = access(u, id);
    const locked = a?.k === "locked";
    $("bookForm").classList.toggle("locked", locked);
    $("bookForm").querySelectorAll("#fDate, #fSeat, #fStart, #fEnd, #fNotes, #quickShifts button").forEach((x) => (x.disabled = locked || (x.dataset.shift !== undefined && x.hasAttribute("data-off"))));
    if (!locked) renderShifts();   // restores the shifts' own enabled/disabled state
    if (!a || (!org && a.k === "open")) { note.hidden = true; return; }
    note.hidden = false;
    note.className = "org-note acc-" + a.k;
    const dot = org ? `<i class="org-dot${isDivOrg(org) ? " sq" : ""}" style="background:${org.color}"></i>` : "";
    note.innerHTML = `<b>${a.k === "locked" ? "🔒" : "✓"} ${esc(a.head)}</b>${a.detail ? `<span>${dot}${esc(a.detail)}</span>` : ""}`;
  }
  function selectSeat(id) {
    if (!state.bookable.has(id)) return;
    state.selected = id;
    $("fSeat").value = id;
    const slot = suggestSlot(id);
    $("fStart").value = slot ? toHHMM(slot[0]) : state.winStart;
    $("fEnd").value = slot ? toHHMM(slot[1]) : state.winEnd;
    $("formMsg").textContent = ""; $("formMsg").className = "form-msg";
    applySeatOrg(id);
    renderPlan(); renderSide();
    if (window.matchMedia("(max-width: 1100px)").matches) $("side").scrollIntoView({ behavior: "smooth" });
  }
  function closeSeat() {
    if (!state.selected) return;
    const id = state.selected; state.selected = null;
    $("formMsg").textContent = ""; $("formMsg").className = "form-msg";
    renderPlan(); renderSide();
    $("plan").querySelector(`.seat[data-id="${id}"]`)?.focus();
  }
  // ------------------------------------------------------------------
  // Rooms: the day's meeting-room bookings side by side, printable and exportable
  // ------------------------------------------------------------------
  const ROOM_HOUR = 46;   // pixels per hour in the calendar
  function roomsHere() {
    const loc = curFloor()?.location;
    return Object.values(state.seats).filter((s) => s.type === "room" && floorById(s.floor_id)?.location.id === loc?.id)
      .map((s) => ({ ...s, floor: floorById(s.floor_id) }))
      .sort((a, b) => (a.floor.sort - b.floor.sort) || String(a.number).localeCompare(String(b.number), undefined, { numeric: true }));
  }
  function roomsShown() {
    const all = roomsHere(), pick = $("roomsPick").value;
    return pick ? all.filter((r) => r.id === pick) : all;
  }
  // hours to draw: the building's open hours; a 24-hour building shows 6 AM–8 PM, widened to fit any booking
  function roomsHours(list) {
    let a = toMin(state.cfg.open), b = toMin(state.cfg.close);
    if (b - a >= 20 * 60) { a = 6 * 60; b = 20 * 60; }
    for (const r of list) { a = Math.min(a, Math.floor(toMin(r.start) / 60) * 60); b = Math.max(b, Math.ceil(toMin(r.end) / 60) * 60); }
    return [a, b];
  }
  function renderRooms() {
    const all = roomsHere(), pick = $("roomsPick"), keep = pick.value;
    pick.innerHTML = `<option value="">All rooms (${all.length})</option>` + all.map((r) => `<option value="${r.id}">${esc(r.number)} · ${esc(r.floor.name)}</option>`).join("");
    pick.value = all.some((r) => r.id === keep) ? keep : "";
    const rooms = roomsShown(), loc = curFloor()?.location;
    const day = fmtDate(state.date, { weekday: "long", month: "long", day: "numeric", year: "numeric" });
    $("roomsSub").textContent = `${loc ? loc.name + " · " : ""}${day}`;
    $("roomsPrintHead").innerHTML = `<b>${esc(rooms.length === 1 ? `${rooms[0].number} · ${rooms[0].floor.name}` : "Conference rooms")}</b><span>${esc(loc?.name || "")} · ${esc(day)}</span>`;
    $("roomsEmpty").hidden = all.length > 0;
    const cal = $("roomsCal"); cal.hidden = !all.length;
    if (!all.length) { cal.innerHTML = ""; return; }
    const res = state.reservations.filter((r) => rooms.some((x) => x.id === r.seat_id));
    const [h0, h1] = roomsHours(res), H = (h1 - h0) / 60 * ROOM_HOUR, closed = closedReason(state.date);
    const hours = []; for (let m = h0; m <= h1; m += 60) hours.push(m);
    const y = (m) => (m - h0) / 60 * ROOM_HOUR;
    const nowLine = state.date === state.cfg.today && state.cfg.now ? toMin(String(state.cfg.now).slice(11, 16)) : null;
    cal.style.setProperty("--cols", rooms.length);
    cal.innerHTML = `
      <div class="rc-corner"></div>
      ${rooms.map((r) => {
        const org = state.orgById[r.org_id], a = access(showAccessFor(), r.id);
        const note = r.status === "out_of_service" ? "Out of service" : r.status === "assigned" ? `Assigned · ${esc(r.assigned_to || "")}` : org ? esc(orgPath(org)) : "Open to everyone";
        return `<div class="rc-head${r.status !== "shared" ? " off" : ""}"><b>${esc(r.number)}</b><small>${esc(r.floor.name)} · ${note}${a?.k === "locked" && r.status === "shared" ? " · 🔒" : ""}</small></div>`;
      }).join("")}
      <div class="rc-times" style="height:${H}px">${hours.map((m) => `<span style="top:${y(m)}px">${m % 1440 === 0 && m ? "Midnight" : fmt12(toHHMM(m % 1440)).replace(":00", "")}</span>`).join("")}</div>
      ${rooms.map((r) => `<div class="rc-col${r.status !== "shared" || closed ? " off" : ""}" data-room="${r.id}" style="height:${H}px">
          ${hours.slice(0, -1).map((m) => `<i class="rc-hour" style="top:${y(m)}px"></i>`).join("")}
          ${res.filter((b) => b.seat_id === r.id).map((b) => {
            const top = y(toMin(b.start)), hh = Math.max(18, y(toMin(b.end)) - top);
            return `<div class="rc-bk${b.user_id === state.user?.id ? " mine" : ""}" style="top:${top}px;height:${hh}px" title="${esc(`${fmt12(b.start)}–${fmt12(b.end)} · ${b.name}${b.department ? " · " + b.department : ""}${b.notes ? " · " + b.notes : ""}`)}">
              <b>${esc(b.name)}${b.guest ? " (guest)" : ""}</b><span>${fmt12(b.start)}–${fmt12(b.end)}</span>${b.notes && hh > 44 ? `<em>${esc(b.notes)}</em>` : ""}</div>`;
          }).join("")}
          ${nowLine != null && nowLine >= h0 && nowLine <= h1 ? `<i class="rc-now" style="top:${y(nowLine)}px"></i>` : ""}
        </div>`).join("")}`;
    cal.classList.toggle("closed", !!closed);
    cal.title = closed ? `Closed: ${closed}` : "";
  }
  // click an empty time: go to the floor plan with that room and hour ready to reserve
  async function roomClick(e) {
    const col = e.target.closest(".rc-col"); if (!col || e.target.closest(".rc-bk") || col.classList.contains("off")) return;
    const id = col.dataset.room, seat = state.seats[id]; if (!seat) return;
    const res = state.reservations.filter((r) => r.seat_id === id);
    const [h0] = roomsHours(state.reservations.filter((r) => roomsShown().some((x) => x.id === r.seat_id)));
    const slot = state.cfg.slot_minutes, rect = col.getBoundingClientRect();
    let s = h0 + Math.floor((e.clientY - rect.top) / ROOM_HOUR * 60 / slot) * slot;
    s = Math.max(toMin(state.cfg.open), Math.min(s, toMin(state.cfg.close) - slot));
    let en = Math.min(s + 60, toMin(state.cfg.close));
    for (const r of res) if (toMin(r.start) >= s && toMin(r.start) < en) en = toMin(r.start);   // stop at the next booking
    if (seat.floor_id !== state.floorId) await state.setFloor(seat.floor_id);
    switchView("book");
    if (!state.bookable.has(id)) return toast(`${dn(id)} can't be reserved right now.`, false);
    selectSeat(id);
    $("fStart").value = toHHMM(s); fillEndOptions(toHHMM(en)); $("fEnd").value = toHHMM(en);
    $("fStart").dispatchEvent(new Event("change"));
  }
  function roomsExport(kind) {
    const rooms = roomsShown(), loc = curFloor()?.location;
    const list = state.reservations.filter((r) => rooms.some((x) => x.id === r.seat_id))
      .sort((a, b) => a.start.localeCompare(b.start));
    const room = (id) => rooms.find((x) => x.id === id);
    const stamp = state.date.replaceAll("-", "");
    let body, type, ext;
    if (kind === "csv") {
      const q = (v) => `"${String(v ?? "").replaceAll('"', '""')}"`;
      body = "\ufeff" + [["Room", "Floor", "Date", "Start", "End", "Name", "Division", "Booked by", "Notes"].map(q).join(","),
        ...list.map((r) => [room(r.seat_id).number, room(r.seat_id).floor.name, r.date, r.start, r.end, r.name, r.department, r.booked_by || "", r.notes].map(q).join(","))].join("\r\n");
      type = "text/csv"; ext = "csv";
    } else {
      const tz = state.cfg.timezone || "America/New_York";
      const t = (hhmm) => `${stamp}T${hhmm.replace(":", "")}00`;
      const ics = (v) => String(v ?? "").replace(/[\\;,]/g, (c) => "\\" + c).replace(/\n/g, "\\n");
      const now = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15) + "Z";
      body = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Cubicle Hotel//Rooms//EN", "CALSCALE:GREGORIAN",
        ...list.flatMap((r) => ["BEGIN:VEVENT", `UID:${r.id}@cubicle-hotel`, `DTSTAMP:${now}`,
          `DTSTART;TZID=${tz}:${t(r.start)}`, `DTEND;TZID=${tz}:${t(r.end === "24:00" ? "23:59" : r.end)}`,
          `SUMMARY:${ics(`${room(r.seat_id).number} · ${r.name}`)}`, `LOCATION:${ics(`${room(r.seat_id).number}, ${room(r.seat_id).floor.name}, ${loc?.name || ""}`)}`,
          ...(r.notes ? [`DESCRIPTION:${ics(r.notes)}`] : []), "END:VEVENT"]), "END:VCALENDAR"].join("\r\n");
      type = "text/calendar"; ext = "ics";
    }
    if (!list.length) toast("No room bookings that day — the file is empty.", false);
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([body], { type }));
    a.download = `${rooms.length === 1 ? rooms[0].number : "Rooms"} ${state.date}.${ext}`;
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }
  function wireRooms() {
    $("roomsPick").addEventListener("change", renderRooms);
    $("roomsCal").addEventListener("click", (e) => roomClick(e).catch((er) => toast(er.message, false)));
    $("roomsPrint").addEventListener("click", () => { document.body.classList.add("print-rooms"); window.print(); });
    window.addEventListener("afterprint", () => document.body.classList.remove("print-rooms"));
    $("roomsIcs").addEventListener("click", () => roomsExport("ics"));
    $("roomsCsv").addEventListener("click", () => roomsExport("csv"));
  }
  // ------------------------------------------------------------------
  // Vehicles: a day calendar per vehicle, booking, pick-up and return (Form 108 Daily Vehicle Use Record)
  // ------------------------------------------------------------------
  const vehTab = () => document.querySelector('.tab[data-view="vehicles"]');
  const showVehTab = () => { const t = vehTab(); if (t) t.hidden = !(state.cfg?.vehicles || state.user?.is_admin) || !state.user; };
  const hm = (mins) => `${Math.floor(mins / 60)}h ${String(Math.round(mins % 60)).padStart(2, "0")}m`;
  const veh = { list: [], trips: [], mine: [], check: { daily: [], weekly: [] } };
  // Form 108 Part II rows: checked / action taken / mechanic required (not offered where the form's box is shaded)
  const checkRows = (items, req) => items.map((c) => `<tr><td>${esc(c.label)}</td>
    ${["checked", "action", "mechanic"].map((m) => `<td class="c">${m === "mechanic" && !c.mechanic ? `<span class="shade"></span>` : `<input type="radio" name="ck_${c.key}" value="${m}" aria-label="${esc(c.label)}: ${m}" ${req ? "required" : ""}>`}</td>`).join("")}</tr>`).join("");
  const checkTable = (title, items, req) => `<table class="ck-tbl"><thead><tr><th>${title}</th><th>Checked</th><th>Action taken</th><th>Mechanic required</th></tr></thead><tbody>${checkRows(items, req)}</tbody></table>`;
  async function loadVehicles() {
    if (!state.user) return;
    const [d, m] = await Promise.all([api(`/api/vehicles?date=${state.date}`), api("/api/vehicles/mine")]);
    veh.list = d.vehicles; veh.trips = d.trips; veh.mine = m.trips; veh.check = d.checklist;
    renderVehicles();
  }
  function renderVehicles() {
    const day = fmtDate(state.date, { weekday: "long", month: "long", day: "numeric", year: "numeric" });
    $("vehSub").textContent = day;
    $("vehEmpty").hidden = veh.list.length > 0; $("vehNew").hidden = !veh.list.length;
    $("vehHint").hidden = !veh.list.length;   // nothing to click until there are vehicles
    // your trips: what to do next on each
    const open = veh.mine.filter((t) => !t.returned && t.date >= state.cfg.today || (t.picked_up && !t.returned));
    $("vehMine").hidden = !open.length;
    $("vehMine").innerHTML = open.length ? `<h3>Your trips</h3>` + open.map((t) => `
      <div class="vm-row">
        <div><b>${esc(t.vehicle)}</b> · ${esc(fmtDate(t.date, { weekday: "short", month: "short", day: "numeric" }))} · ${fmt12(t.start)}–${fmt12(t.end)}
          <small>${esc(t.departure || "")} → ${esc(t.destination)}${t.mine ? "" : ` · for ${esc(t.name)}`}</small></div>
        <div class="vm-act">${t.picked_up ? `<span class="vm-state">On a trip since ${fmt12(t.dep_time)}</span><button class="primary-btn sm" data-vret="${t.id}" title="Records arrival time, odometer, fuel and any defects">End trip</button>`
          : `${t.date === state.cfg.today ? `<button class="primary-btn sm" data-vpick="${t.id}" title="Records departure time, odometer and the daily check">Start trip</button>` : ""}<button class="ghost-btn sm" data-vcancel="${t.id}">Cancel</button>`}
          ${t.date === state.cfg.today ? `<button class="ghost-btn sm" data-vexp="${t.id}" title="Fuel, a car wash, tolls or parking for this vehicle today">Log fuel or expense</button>` : ""}
          <button class="ghost-btn sm" data-vview="${t.id}">Details</button></div>
      </div>`).join("") : "";
    const cal = $("vehCal"); cal.hidden = !veh.list.length;
    if (!veh.list.length) { cal.innerHTML = ""; return; }
    // 6 AM to 8 PM, stretched to fit any booking outside that
    let h0 = 6 * 60, h1 = 20 * 60;
    for (const t of veh.trips) { h0 = Math.min(h0, Math.floor(toMin(t.start) / 60) * 60); h1 = Math.max(h1, Math.ceil(toMin(t.end) / 60) * 60); }
    const H = (h1 - h0) / 60 * ROOM_HOUR, y = (m) => (m - h0) / 60 * ROOM_HOUR, hours = [];
    for (let m = h0; m <= h1; m += 60) hours.push(m);
    const nowLine = state.date === state.cfg.today && state.cfg.now ? toMin(String(state.cfg.now).slice(11, 16)) : null;
    cal.style.setProperty("--cols", veh.list.length);
    cal.innerHTML = `<div class="rc-corner"></div>
      ${veh.list.map((v) => `<div class="rc-head${v.status !== "active" ? " off" : ""}"><b>${esc(v.name)}</b><small>${esc([v.kind, v.seats ? `${v.seats} seats` : "", v.plate].filter(Boolean).join(" · "))}${v.status !== "active" ? `<br><span class="veh-oos">Out of service${v.note ? ": " + esc(v.note) : ""}</span>` : ""}</small></div>`).join("")}
      <div class="rc-times" style="height:${H}px">${hours.map((m) => `<span style="top:${y(m)}px">${fmt12(toHHMM(m % 1440)).replace(":00", "")}</span>`).join("")}</div>
      ${veh.list.map((v) => `<div class="rc-col${v.status !== "active" ? " off" : ""}" data-veh="${v.id}" style="height:${H}px">
        ${hours.slice(0, -1).map((m) => `<i class="rc-hour" style="top:${y(m)}px"></i>`).join("")}
        ${veh.trips.filter((t) => t.vehicle_id === v.id).map((t) => {
          const top = y(toMin(t.start)), hh = Math.max(18, y(toMin(t.end)) - top);
          return `<div class="rc-bk${t.mine ? " mine" : ""}${t.picked_up && !t.returned ? " out" : ""}" data-vview="${t.id}" style="top:${top}px;height:${hh}px" title="${esc(`${fmt12(t.start)}–${fmt12(t.end)} · ${t.name} · to ${t.destination}`)}">
            <b>${esc(t.name)}</b><span>${fmt12(t.start)}–${fmt12(t.end)}</span>${hh > 44 ? `<em>→ ${esc(t.destination)}</em>` : ""}</div>`;
        }).join("")}
        ${nowLine != null && nowLine >= h0 && nowLine <= h1 ? `<i class="rc-now" style="top:${y(nowLine)}px"></i>` : ""}
      </div>`).join("")}`;
    cal.dataset.h0 = h0;
  }
  // a small form dialog: buttons run an async action; an error stays in the dialog
  function vDialog(title, html, buttons) {
    $("vmTitle").textContent = title; $("vmBody").innerHTML = html; $("vmMsg").hidden = true;
    const close = () => { $("vModal").hidden = true; };
    $("vmActions").innerHTML = "";
    for (const b of buttons) {
      const el2 = document.createElement("button"); el2.type = b.submit ? "submit" : "button"; el2.className = b.cls || "ghost-btn"; el2.textContent = b.label;
      el2.onclick = async (e) => {
        e.preventDefault();
        if (!b.act) return close();
        try { el2.disabled = true; if ((await b.act($("vmForm"))) !== false) close(); }
        catch (er) { $("vmMsg").textContent = er.message; $("vmMsg").hidden = false; $("vmMsg").scrollIntoView({ block: "nearest", behavior: "smooth" }); }
        finally { el2.disabled = false; }
      };
      $("vmActions").appendChild(el2);
    }
    $("vmClose").onclick = close;
    $("vModal").hidden = false;
    $("vmBody").querySelector("input:not([type=hidden]), select, textarea")?.focus();
  }
  const fv = (f, n) => f.querySelector(`[name="${n}"]`)?.value ?? "";
  function timeOpts(from, to, val) {
    let o = ""; for (let m = from; m <= to; m += state.cfg.slot_minutes) o += `<option value="${toHHMM(m)}" ${toHHMM(m) === val ? "selected" : ""}>${fmt12(toHHMM(m))}</option>`;
    return o;
  }
  let vehPeople = null;
  async function bookVehicle(vid, start) {
    const active = veh.list.filter((v) => v.status === "active");
    if (!active.length) return toast("No vehicles are in service.", false);
    if (vehPeople === null) vehPeople = (await api("/api/book-for").catch(() => ({ people: [] }))).people || [];
    const s = start ?? Math.max(8 * 60, Math.ceil((state.date === state.cfg.today && state.cfg.now ? toMin(String(state.cfg.now).slice(11, 16)) : 0) / state.cfg.slot_minutes) * state.cfg.slot_minutes);
    const last = veh.mine.filter((t) => t.departure).slice(-1)[0];
    vDialog("Book a vehicle", `
      <div class="vf-2"><label>Vehicle<select name="vehicle_id">${active.map((v) => `<option value="${v.id}" ${v.id === vid ? "selected" : ""}>${esc(v.name)}${v.kind ? " · " + esc(v.kind) : ""}${v.seats ? ` (${v.seats} seats)` : ""}</option>`).join("")}</select></label>
      <label>Date<input type="date" name="date" value="${state.date}" min="${state.cfg.today}"></label></div>
      ${vehPeople.length ? `<label>Driver<select name="for_user_id"><option value="">Me</option>${vehPeople.filter((p) => p.id !== state.user.id).map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join("")}</select></label>` : ""}
      <div class="vf-2"><label>Departure time<select name="start">${timeOpts(0, 1440 - state.cfg.slot_minutes, toHHMM(Math.min(s, 1440 - 60)))}</select></label>
      <label>Return time<select name="end">${timeOpts(state.cfg.slot_minutes, 1440, toHHMM(Math.min(s + 120, 1440)))}</select></label></div>
      <label>Point of departure<input name="departure" maxlength="120" value="${esc(last?.departure || "")}" placeholder="Building or address"></label>
      <label>Destination<input name="destination" maxlength="120" placeholder="Where you're going"></label>
      <label>Purpose of trip<input name="purpose" maxlength="300" placeholder="e.g. Equipment delivery to the regional office"></label>
      <div class="vf-radio"><label><input type="radio" name="use_type" value="official" checked> Official business</label><label><input type="radio" name="use_type" value="other"> Other authorized use</label></div>
      <div class="vf-2"><label>Authorized by<input name="authorized_by" maxlength="80" placeholder="Supervisor's name"></label>
      <label>Passengers<select name="pax_n"></select></label></div>
      <label class="check"><input type="checkbox" name="home_to_work"> Home-to-work trip <span class="opt">(needs the authorizing official's name and title)</span></label>
      <div class="vf-2" id="h2wFields" hidden><label>Authorizing official<input name="h2w_official" maxlength="80"></label><label>Official's title<input name="h2w_title" maxlength="80"></label></div>
      <div class="pax-names" id="paxNames"></div>`,
      [{ label: "Cancel" }, { label: "Book", cls: "primary-btn", submit: true, act: async (f) => {
        const body = Object.fromEntries(["vehicle_id", "date", "start", "end", "departure", "destination", "purpose", "authorized_by", "for_user_id"].map((k) => [k, fv(f, k)]));
        const pax = [...f.querySelectorAll("[data-pax]")].map((i) => i.value.trim());
        if (pax.some((x) => !x)) throw new Error("Enter a name for each passenger, or choose fewer passengers.");
        body.passengers = pax.join(", ");
        body.use_type = f.querySelector('[name="use_type"]:checked')?.value;
        body.home_to_work = f.querySelector('[name="home_to_work"]').checked;
        if (body.home_to_work) { body.h2w_official = fv(f, "h2w_official"); body.h2w_title = fv(f, "h2w_title"); }
        await api("/api/vehicles/trips", { method: "POST", body: JSON.stringify(body) });
        toast("Vehicle booked"); if (body.date !== state.date) setDate(body.date); else await loadVehicles();
      } }]);
    // box 8 on the form is a fixed 10 pt Arial box: warn when purpose and destination won't fit, so nothing is cut off
    $("vmForm").querySelector('[name="home_to_work"]').addEventListener("change", (e) => { $("h2wFields").hidden = !e.target.checked; if (e.target.checked) $("h2wFields").querySelector("input").focus(); });
    const fitCx = document.createElement("canvas").getContext("2d"); fitCx.font = "10px Arial";
    const pf = $("vmForm").querySelector('[name="purpose"]'), df = $("vmForm").querySelector('[name="destination"]');
    const fitNote = document.createElement("small"); fitNote.className = "fit-note"; pf.closest("label").appendChild(fitNote);
    const fitCheck = () => {
      const txt = pf.value.trim() + (df.value.trim() ? ` - ${df.value.trim()}` : ""), over = fitCx.measureText(txt).width > 112;
      fitNote.textContent = over ? "Too long for box 8 on the Daily Vehicle Use Record: the end of the purpose and destination will be cut off on the form. Try shortening it." : "";
    };
    pf.addEventListener("input", fitCheck); df.addEventListener("input", fitCheck);
    // passengers: how many (up to the vehicle's seats, less the driver), then a name box for each
    const form = $("vmForm"), nSel = form.querySelector('[name="pax_n"]'), vSel = form.querySelector('[name="vehicle_id"]'), box = $("paxNames");
    const fillN = () => {
      const v = veh.list.find((x) => x.id === vSel.value), max = Math.max(0, (v?.seats || 8) - 1), cur = Math.min(+nSel.value || 0, max);
      nSel.innerHTML = Array.from({ length: max + 1 }, (_, n) => `<option value="${n}" ${n === cur ? "selected" : ""}>${n ? n : "None"}</option>`).join("");
      fillNames();
    };
    const fillNames = () => {
      const keep = [...box.querySelectorAll("[data-pax]")].map((i) => i.value), n = +nSel.value || 0;
      box.innerHTML = Array.from({ length: n }, (_, i) => `<label>Passenger ${i + 1}<input data-pax maxlength="60" value="${esc(keep[i] || "")}" placeholder="Full name"></label>`).join("");
      box.hidden = !n;
    };
    vSel.addEventListener("change", fillN); nSel.addEventListener("change", () => { fillNames(); box.querySelector("[data-pax]:last-of-type")?.focus(); });
    fillN();
  }
  const tripById = (id) => veh.mine.find((t) => t.id === id) || veh.trips.find((t) => t.id === id);
  function viewTrip(id) {
    const t = tripById(id); if (!t) return;
    const v = veh.list.find((x) => x.id === t.vehicle_id), u = v?.units || "mi";
    const row = (k, val) => val ? `<div class="vd-row"><span>${k}</span><b>${esc(String(val))}</b></div>` : "";
    vDialog(`${t.vehicle} · ${fmtDate(t.date, { weekday: "short", month: "short", day: "numeric" })}`, `<div class="vd">
      ${row("Driver", t.name + (t.driver_title ? `, ${t.driver_title}` : ""))}${row("Other drivers", (t.codrivers || []).join(", "))}
      ${t.home_to_work ? row("Home-to-work", `Authorized by ${t.h2w_official}, ${t.h2w_title}`) : ""}${row("Booked", `${fmt12(t.start)}–${fmt12(t.end)}`)}${row("Departed", t.dep_time && fmt12(t.dep_time))}${row("Returned", t.arr_time && fmt12(t.arr_time))}
      ${row("From", t.departure)}${row("To", t.destination)}${row("Purpose", t.purpose)}
      ${t.use_type ? row("Use", t.use_type === "official" ? "Official business" : "Other authorized use") : ""}${row("Authorized by", t.authorized_by)}${row("Passengers", t.passengers)}
      ${t.miles_out != null ? row(`Odometer out (${u})`, t.miles_out.toLocaleString()) : ""}${t.miles_in != null ? row(`Odometer in (${u})`, t.miles_in.toLocaleString()) : ""}
      ${t.miles_in != null && t.miles_out != null ? row("Distance", `${(t.miles_in - t.miles_out).toLocaleString()} ${u}`) : ""}
      ${row("Fuel at return", t.fuel)}${row("Checklist", t.checklist && Object.keys(t.checklist).length ? (() => { const all = [...veh.check.daily, ...veh.check.weekly], f = (m) => all.filter((c) => t.checklist[c.key] === m).map((c) => c.label); return [f("mechanic").length ? `Mechanic required: ${f("mechanic").join(", ")}` : "", f("action").length ? `Action taken: ${f("action").join(", ")}` : "", !f("mechanic").length && !f("action").length ? "All checked" : ""].filter(Boolean).join(" · "); })() : "")}
      ${row("Comments", t.comments)}${row("Condition", t.condition)}${row("Defects / road repairs", t.defects)}
      ${row("Fuel added", t.fuel_added != null ? `${t.fuel_added} ${t.fuel_unit}${t.fuel_cost != null ? ` · $${t.fuel_cost.toFixed(2)}` : ""}` : "")}${row("Oil added", t.oil_added != null ? `${t.oil_added} ${t.oil_unit}${t.oil_cost != null ? ` · $${t.oil_cost.toFixed(2)}` : ""}` : "")}
      ${row(t.attention ? "Problem reported" : "Notes", t.notes)}${row("Booked by", t.booked_by)}</div>`,
      [...(t.can_manage && !t.picked_up ? [{ label: "Cancel booking", cls: "danger-solid", act: () => cancelTrip(t.id) }] : []),
       ...(t.can_manage && !t.picked_up && t.date === state.cfg.today ? [{ label: "Start trip", cls: "primary-btn", act: () => (pickupTrip(t.id), false) }] : []),
       ...(t.can_manage && t.picked_up && !t.returned ? [{ label: "End trip", cls: "primary-btn", act: () => (returnTrip(t.id), false) }] : []),
       ...(t.can_manage && t.picked_up ? [{ label: "Daily Vehicle Use Record", act: () => (openUseRecord(t.vehicle_id, t.date, t.mine ? "" : t.user_id).catch((er) => toast(er.message, false)), false) }] : []),
       { label: "Close" }]);
  }
  async function cancelTrip(id) {
    const t = tripById(id);
    if (!(await confirmBox("Cancel this booking?", `${t.vehicle} on ${fmtDate(t.date, { weekday: "long", month: "long", day: "numeric" })}, ${fmt12(t.start)}–${fmt12(t.end)}.`, "Cancel booking", "Keep"))) return false;
    await api(`/api/vehicles/trips/${id}`, { method: "DELETE" }); toast("Booking cancelled"); await loadVehicles();
  }
  function pickupTrip(id) {
    const t = tripById(id), v = veh.list.find((x) => x.id === t.vehicle_id), u = v?.units || "mi";
    const dailyDone = v?.daily_done, weeklyDue = v?.weekly_due !== false;
    vDialog(`Start trip · ${t.vehicle}`, `<p class="muted-sm vd-lead">Records the departure time and odometer, and the preventive maintenance check, before you drive off.</p>
      <div class="vf-2"><label>Odometer at departure (${u})<input name="miles_out" inputmode="numeric" value="${v?.odometer ?? ""}"></label>
      <label>Additional drivers<select name="co_n"><option value="0">None</option><option value="1">1</option><option value="2">2</option></select></label></div>
      <div class="pax-names" id="coNames" hidden></div>
      <div class="ck-head"><b>Preventive maintenance check</b> <button type="button" class="link-btn" id="ckAll">Mark all checked</button></div>
      ${dailyDone ? `<details class="ck-done"><summary>Today's daily check was done by ${esc(dailyDone.by)} at ${fmt12(dailyDone.at)}. Check again (optional)</summary>${checkTable("Daily", veh.check.daily, false)}</details>`
                  : checkTable("Daily", veh.check.daily, true)}
      ${weeklyDue ? checkTable(`Weekly${v?.weekly_last ? ` <small>(last ${esc(fmtDate(v.weekly_last, { month: "short", day: "numeric" }))})</small>` : " <small>(due)</small>"}`, veh.check.weekly, true) : ""}
      <label><span>Comments <span class="opt">(what action you took, or what the mechanic should look at)</span></span><textarea name="comments" rows="2" maxlength="500"></textarea></label>
      <label><span>Condition <span class="opt">(dents, scratches or anything irregular; optional)</span></span><input name="condition" maxlength="500"></label>`,
      [{ label: "Cancel" }, { label: "Start trip", cls: "primary-btn", submit: true, act: async (f) => {
        const checklist = {}; f.querySelectorAll('input[type=radio][name^="ck_"]:checked').forEach((r) => (checklist[r.name.slice(3)] = r.value));
        const codrivers = [...f.querySelectorAll("[data-co]")].map((i) => i.value.trim());
        await api(`/api/vehicles/trips/${id}/pickup`, { method: "POST", body: JSON.stringify({ miles_out: fv(f, "miles_out"), checklist, comments: fv(f, "comments"), condition: fv(f, "condition"), codrivers }) });
        toast(Object.values(checklist).includes("mechanic") ? `Trip started in ${t.vehicle}. A mechanic was requested, so it's out of service for new bookings until an administrator clears it.` : `Trip started in ${t.vehicle}. Drive safely.`, true, 6000);
        await loadVehicles();
      } }]);
    // drivers 2 and 3 for the record's box 2
    const coSel = $("vmForm").querySelector('[name="co_n"]'), coBox = $("coNames");
    coSel.onchange = () => {
      const keep = [...coBox.querySelectorAll("[data-co]")].map((i) => i.value), n = +coSel.value;
      coBox.innerHTML = Array.from({ length: n }, (_, i) => `<label>Driver ${i + 2}<input data-co maxlength="60" value="${esc(keep[i] || "")}" placeholder="Full name"></label>`).join("");
      coBox.hidden = !n; coBox.querySelector("[data-co]:last-of-type")?.focus();
    };
    $("ckAll").onclick = () => $("vmBody").querySelectorAll('.ck-tbl:not(details .ck-tbl) input[value="checked"]').forEach((r) => (r.checked = true));
  }
  function returnTrip(id) {
    const t = tripById(id), v = veh.list.find((x) => x.id === t.vehicle_id), u = v?.units || "mi";
    vDialog(`End trip · ${t.vehicle}`, `<p class="muted-sm vd-lead">Records the arrival time and odometer, the fuel level, and anything to report.</p>
      <label>Odometer at arrival (${u})<input name="miles_in" inputmode="numeric" placeholder="Out at ${t.miles_out?.toLocaleString() ?? "?"}"></label>
      <label>Fuel level<select name="fuel"><option value="">Choose…</option>${["Full", "3/4", "1/2", "1/4", "Empty"].map((x) => `<option>${x}</option>`).join("")}</select></label>
      <label><span>Defects noted while driving, or emergency road repairs <span class="opt">(optional)</span></span><textarea name="defects" rows="2" maxlength="500"></textarea></label>
      <div class="svc"><b>Service on this trip</b> <span class="opt">(optional)</span>
        <div class="svc-row"><span>Fuel added</span><input name="fuel_added" inputmode="decimal" placeholder="Amount"><select name="fuel_unit"><option value="gal">gal</option><option value="ltr">ltr</option></select><input name="fuel_cost" inputmode="decimal" placeholder="Total $"></div>
        <div class="svc-row svc-more" id="fuelMore" hidden><span></span><input name="fuel_price" inputmode="decimal" placeholder="Price per gal $"><input name="fuel_location" maxlength="120" placeholder="Station and address" style="grid-column: span 2"></div>
        <div class="svc-row"><span>Other expense</span><select name="other_kind"><option value="">None</option><option value="wash">Car wash</option><option value="tolls">Tolls</option><option value="parking">Parking</option><option value="other">Other</option></select><input name="other_cost" inputmode="decimal" placeholder="Cost $"><input name="other_note" maxlength="200" placeholder="Where / note"></div>
        <div class="svc-row"><span>Oil added</span><input name="oil_added" inputmode="decimal" placeholder="Amount"><select name="oil_unit"><option value="qt">qt</option><option value="gal">gal</option><option value="ltr">ltr</option></select><input name="oil_cost" inputmode="decimal" placeholder="Cost $"></div></div>
      <label><span>Other notes <span class="opt">(optional)</span></span><textarea name="notes" rows="2" maxlength="500" placeholder="Anything the next driver or the fleet manager should know"></textarea></label>
      <label class="check"><input type="checkbox" name="attention"> Report a problem: takes ${esc(t.vehicle)} out of service until an administrator checks it</label>`,
      [{ label: "Cancel" }, { label: "End trip", cls: "primary-btn", submit: true, act: async (f) => {
        await api(`/api/vehicles/trips/${id}/return`, { method: "POST", body: JSON.stringify({ miles_in: fv(f, "miles_in"), fuel: fv(f, "fuel"), notes: fv(f, "notes"), defects: fv(f, "defects"),
          fuel_added: fv(f, "fuel_added"), fuel_unit: fv(f, "fuel_unit"), fuel_cost: fv(f, "fuel_cost"), fuel_price: fv(f, "fuel_price"), fuel_location: fv(f, "fuel_location"),
          other_kind: fv(f, "other_kind"), other_cost: fv(f, "other_cost"), other_note: fv(f, "other_note"), oil_added: fv(f, "oil_added"), oil_unit: fv(f, "oil_unit"), oil_cost: fv(f, "oil_cost"),
          attention: f.querySelector('[name="attention"]').checked }) });
        toast(`Trip ended. ${t.vehicle} is back. Thanks!`); await loadVehicles();
      } }]);
  }
  document.addEventListener("input", (e) => {   // End trip: price and station appear once fuel is entered
    if (e.target.name === "fuel_added" && $("fuelMore")) $("fuelMore").hidden = !e.target.value.trim();
  });
  function wireVehicles() {
    $("vehNew").addEventListener("click", () => bookVehicle().catch((e) => toast(e.message, false)));
    $("vehCal").addEventListener("click", (e) => {
      const bk = e.target.closest("[data-vview]"); if (bk) return viewTrip(bk.dataset.vview);
      const col = e.target.closest(".rc-col"); if (!col || col.classList.contains("off")) return;
      const slot = state.cfg.slot_minutes, h0 = +$("vehCal").dataset.h0;
      const s = h0 + Math.floor((e.clientY - col.getBoundingClientRect().top) / ROOM_HOUR * 60 / slot) * slot;
      bookVehicle(col.dataset.veh, s).catch((er) => toast(er.message, false));
    });
    $("vehMine").addEventListener("click", (e) => {
      const b = e.target.closest("button"); if (!b) return;
      if (b.dataset.vpick) pickupTrip(b.dataset.vpick);
      if (b.dataset.vret) returnTrip(b.dataset.vret);
      if (b.dataset.vview) viewTrip(b.dataset.vview);
      if (b.dataset.vexp) logExpense(tripById(b.dataset.vexp));
      if (b.dataset.vcancel) cancelTrip(b.dataset.vcancel).catch((er) => toast(er.message, false));
    });
    $("vModal").addEventListener("keydown", (e) => { if (e.key === "Escape") $("vModal").hidden = true; });
    // admin
    $("vehAdd").addEventListener("click", () => editVehicle());
    $("vexpAdd").addEventListener("click", () => logExpense());
    $("vexpTbl").addEventListener("click", async (e) => {
      const id = e.target.dataset?.xdel; if (!id || !(await confirmBox("Delete this entry?", "It's removed from the fuel and mileage report.", "Delete", "Keep"))) return;
      try { await api(`/api/admin/vehicles/expenses/${id}`, { method: "DELETE" }); toast("Deleted"); loadVehExpenses(); } catch (er) { toast(er.message, false); }
    });
    $("vtXlsx").addEventListener("click", async () => {
      const r = await fetch(`/api/admin/vehicles/fuel-report.xlsx?from=${$("vtFrom").value}&to=${$("vtTo").value}`, { headers: { "X-Session-Token": state.token } });
      if (!r.ok) return toast((await r.json().catch(() => ({}))).error || "Couldn't build the report.", false);
      const a = document.createElement("a"); a.href = URL.createObjectURL(await r.blob());
      a.download = `Fuel and Mileage Report ${$("vtFrom").value} to ${$("vtTo").value}.xlsx`; document.body.appendChild(a); a.click(); a.remove();
    });
    $("vtripForm").addEventListener("submit", (e) => { e.preventDefault(); loadVehTrips(); });
    $("vtMonth").addEventListener("change", () => { if ($("vtMonth").value) { setVehMonth($("vtMonth").value); loadVehTrips(); } });
    ["vtFrom", "vtTo"].forEach((id) => $(id).addEventListener("change", () => { $("vtMonth").value = ""; }));
    $("vqrOn").addEventListener("change", async (e) => {
      try { await api("/api/admin/vehicles/qr", { method: "PUT", body: JSON.stringify({ on: e.target.checked }) }); await reloadConfig(); loadVehAdmin(); toast(e.target.checked ? "QR codes on" : "QR codes off"); }
      catch (er) { e.target.checked = !e.target.checked; toast(er.message, false); }
    });
    $("vtripTbl").addEventListener("click", (e) => {
      const r = e.target.closest("[data-vrec]"); if (!r) return;
      const [vid, day, uid] = r.dataset.vrec.split("|"); openUseRecord(vid, day, uid).catch((er) => toast(er.message, false));
    });
    $("vrecTbl").addEventListener("click", (e) => {
      const r = e.target.closest("[data-vrec]"); if (!r) return;
      const [vid, day, uid, part] = r.dataset.vrec.split("|"); openUseRecord(vid, day, uid, +part || 1);
    });
    $("vtripTbl").addEventListener("change", (e) => {
      if (e.target.id === "vtAll") $("vtripTbl").querySelectorAll("[data-vtsel]").forEach((c) => (c.checked = e.target.checked));
      vtSelSync();
    });
    $("vtSelNone").addEventListener("click", () => { $("vtripTbl").querySelectorAll("[data-vtsel], #vtAll").forEach((c) => (c.checked = false)); vtSelSync(); });
    $("vtDel").addEventListener("click", async () => {
      const ids = [...$("vtripTbl").querySelectorAll("[data-vtsel]:checked")].map((c) => c.dataset.vtsel);
      if (!ids.length || !(await confirmBox(`Delete ${ids.length} trip${ids.length === 1 ? "" : "s"}?`, "They're removed from the trip log, the reports and the forms for good. Use this for test records and mistakes. A vehicle's odometer isn't changed. Correct it in the fleet table if a test trip raised it.", "Delete", "Keep"))) return;
      try { const r = await api("/api/admin/vehicles/trips/delete", { method: "POST", body: JSON.stringify({ ids }) }); toast(`${r.deleted} trip${r.deleted === 1 ? "" : "s"} deleted`); loadVehTrips(); }
      catch (er) { toast(er.message, false); }
    });
    $("vqrAll").addEventListener("click", () => (veh.list.length ? printVehicleQR(veh.list) : toast("Add a vehicle first.", false)));
    $("vtReport").addEventListener("click", () => printMonthly().catch((e) => toast(e.message, false)));
    $("vtCsv").addEventListener("click", async () => {
      const r = await fetch(`/api/admin/vehicles/trips?format=csv&from=${$("vtFrom").value}&to=${$("vtTo").value}`, { headers: { "X-Session-Token": state.token } });
      if (!r.ok) return toast("Couldn't export the trip log.", false);
      const a = document.createElement("a"); a.href = URL.createObjectURL(await r.blob()); a.download = `Vehicle trips ${$("vtFrom").value} to ${$("vtTo").value}.csv`;
      document.body.appendChild(a); a.click(); a.remove();
    });
  }
  // one form for every detail the vehicle reports need
  function editVehicle(v) {
    v = v || { units: "mi", status: "active" };
    const f = (k, label, attrs = "") => `<label>${label}<input name="${k}" value="${esc(v[k] ?? "")}" ${attrs}></label>`;
    vDialog(v.id ? `Edit ${v.name}` : "Add vehicle", `
      <div class="vf-2">${f("name", "Name in Cubicle Hotel", 'maxlength="40" placeholder="Van 1"')}${f("kind", "Type", 'maxlength="40" placeholder="Minivan"')}</div>
      <div class="vf-2">${f("seats", "Seats", 'type="number" min="0" max="99"')}<label>Odometer<span class="odo-in"><input name="odometer" type="number" min="0" value="${v.odometer ?? ""}"><select name="units"><option ${v.units !== "km" ? "selected" : ""}>mi</option><option ${v.units === "km" ? "selected" : ""}>km</option></select></span></label></div>
      <div class="vf-sec">Identification</div>
      <div class="vf-2">${f("plate", "GSA license plate (tag number)", 'maxlength="20"')}${f("unit_no", "Bureau vehicle unit number", 'maxlength="30"')}</div>
      <div class="vf-2">${f("state", "State", 'maxlength="2" placeholder="VA" style="text-transform:uppercase"')}${f("state_plate", "State license plate number", 'maxlength="20"')}</div>
      <div class="vf-2">${f("vin", "VIN", 'maxlength="17" style="text-transform:uppercase"')}${f("inventory", "Inventory number", 'maxlength="30"')}</div>
      <div class="vf-3">${f("year", "Year", 'maxlength="4" inputmode="numeric" placeholder="2022"')}${f("make", "Make", 'maxlength="30" placeholder="Ford"')}${f("model", "Model", 'maxlength="30" placeholder="Transit Connect"')}</div>
      <div class="vf-2">${f("office", "Office", 'maxlength="80" placeholder="DT/EI/NT"')}${f("fuel_type", "Fuel type", 'maxlength="20" placeholder="Gasoline"')}</div>
      <div class="vf-2">${f("custodian", "Vehicle custodian", 'maxlength="80" placeholder="Name / title"')}${f("custodian_phone", "Custodian's phone", 'maxlength="30" placeholder="301-555-0100"')}</div>
      <div class="vf-sec">Status</div>
      <div class="vf-2"><label>Status<select name="status"><option value="active" ${v.status === "active" ? "selected" : ""}>In service</option><option value="maintenance" ${v.status !== "active" ? "selected" : ""}>Out of service</option></select></label>
      ${f("note", "Reason (when out of service)", 'maxlength="200"')}</div>`,
      [{ label: "Cancel" }, { label: v.id ? "Save" : "Add vehicle", cls: "primary-btn", submit: true, act: async (form) => {
        const body = Object.fromEntries([...form.querySelectorAll("[name]")].map((i) => [i.name, i.value]));
        await api(v.id ? `/api/admin/vehicles/${v.id}` : "/api/admin/vehicles", { method: v.id ? "PUT" : "POST", body: JSON.stringify(body) });
        toast(v.id ? "Saved" : "Vehicle added"); if (!v.id) { await reloadConfig(); showVehTab(); } loadVehAdmin();
      } }]);
  }
  // ----- Admin › Vehicles: the fleet, and the trip log measured the way Form 108 is -----
  async function loadVehAdmin() {
    const d = await api(`/api/vehicles?date=${state.cfg.today}`); veh.list = d.vehicles; veh.check = d.checklist;
    const t = $("vehTbl");
    t.innerHTML = `<thead><tr><th>Vehicle</th><th>GSA plate</th><th>Bureau unit no.</th><th>Year, make, model</th><th>Office</th><th>Custodian</th><th>Odometer</th><th>Status</th><th></th></tr></thead><tbody>${
      d.vehicles.map((v) => `<tr data-vid="${v.id}"><td><b>${esc(v.name)}</b><br><small class="muted">${esc([v.kind, v.seats ? `${v.seats} seats` : ""].filter(Boolean).join(" · "))}</small></td>
        <td>${esc(v.plate)}</td><td>${esc(v.unit_no || "")}</td><td>${esc([v.year, v.make, v.model].filter(Boolean).join(" "))}</td><td>${esc(v.office || "")}</td>
        <td>${esc(v.custodian || "")}${v.custodian_phone ? `<br><small class="muted">${esc(v.custodian_phone)}</small>` : ""}</td>
        <td>${Number(v.odometer).toLocaleString()} ${v.units}</td>
        <td>${v.status === "active" ? `<span class="ok-txt">In service</span>` : `<span class="veh-oos">Out of service</span>${v.note ? `<br><small class="muted">${esc(v.note)}</small>` : ""}`}</td>
        <td class="nowrap"><button class="sm-btn" data-vedit>Edit</button> ${state.cfg.vehicle_qr ? `<button class="sm-btn" data-vqr title="Print a QR code sticker for this vehicle">QR code</button> ` : ""}<button class="sm-btn danger" data-vdel>Delete</button></td></tr>`).join("")
      || `<tr><td colspan="9" class="muted">No vehicles yet. Click Add vehicle.</td></tr>`}</tbody>`;
    $("vqrOn").checked = !!state.cfg.vehicle_qr; $("vqrNote").hidden = !state.cfg.vehicle_qr;
    t.onclick = async (e) => {
      const tr = e.target.closest("tr[data-vid]"); if (!tr) return;
      const vid = tr.dataset.vid, v = d.vehicles.find((x) => x.id === vid);
      try {
        if (e.target.matches("[data-vedit]")) editVehicle(v);
        if (e.target.matches("[data-vdel]") && await confirmBox(`Delete ${v.name}?`, "Its past trips stay in the trip log.", "Delete", "Keep")) {
          await api(`/api/admin/vehicles/${vid}`, { method: "DELETE" }); toast("Deleted"); await reloadConfig(); showVehTab(); loadVehAdmin();
        }
        if (e.target.matches("[data-vqr]")) printVehicleQR([v]);
      } catch (er) { toast(er.message, false); }
    };
    if (!$("vtFrom").value) { $("vtMonth").value = state.cfg.today.slice(0, 7); setVehMonth($("vtMonth").value); }
    loadVehTrips();
  }
  const tripMinutes = (t) => (t.dep_time && t.arr_time ? toMin(t.arr_time) - toMin(t.dep_time) : 0);
  const tripDistance = (t) => (t.miles_in != null && t.miles_out != null ? t.miles_in - t.miles_out : 0);
  function vtSelSync() {
    const n = $("vtripTbl").querySelectorAll("[data-vtsel]:checked").length;
    $("vtSelBar").hidden = !n; $("vtSelN").textContent = `${n} trip${n === 1 ? "" : "s"} selected`;
  }
  async function loadVehRecords() {
    try {
      const d = await api(`/api/admin/vehicles/records?from=${$("vtFrom").value}&to=${$("vtTo").value}`);
      $("vrecTbl").innerHTML = !d.available ? `<tr><td class="muted">The form filler isn't installed on this server yet. Update to the latest image.</td></tr>`
        : `<thead><tr><th>Date</th><th>Vehicle</th><th>Driver</th><th>Trips</th><th>Saved</th><th></th></tr></thead><tbody>${d.records.map((r) => `<tr>
          <td>${esc(fmtDate(r.day, { weekday: "short", month: "short", day: "numeric", year: "numeric" }))}</td><td>${esc(r.vehicle)}</td><td>${esc(r.driver)}</td><td>${r.trips}${r.part > 1 ? ` <small class="muted">(page ${r.part})</small>` : ""}</td>
          <td class="muted">${esc(String(r.updated).slice(0, 16).replace("T", " "))}</td>
          <td><button type="button" class="sm-btn" data-vrec="${r.vehicle_id}|${r.day}|${r.user_id}|${r.part}">Open PDF</button></td></tr>`).join("")
          || `<tr><td colspan="6" class="muted">No saved records in these dates. A record is saved each time a trip ends.</td></tr>`}</tbody>`;
    } catch (e) { toast(e.message, false); }
  }
  async function loadVehExpenses() {
    try {
      const d = await api(`/api/admin/vehicles/expenses?from=${$("vtFrom").value}&to=${$("vtTo").value}`), money = (v) => (v == null ? "" : `$${Number(v).toFixed(2)}`);
      $("vexpTbl").innerHTML = `<thead><tr><th>Date</th><th>Vehicle</th><th>Type</th><th>Quantity</th><th>Price</th><th>Cost</th><th>Mileage</th><th>Location / note</th><th>Recorded by</th><th></th></tr></thead><tbody>${
        d.expenses.map((x) => `<tr><td>${esc(fmtDate(x.day, { month: "short", day: "numeric" }))}</td><td>${esc(x.vehicle)}</td><td>${esc(x.kind_label)}</td>
          <td>${x.quantity != null ? `${x.quantity} ${esc(x.unit)}` : ""}</td><td>${x.price != null ? `$${Number(x.price).toFixed(3)}` : ""}</td><td>${money(x.cost)}</td>
          <td>${x.odometer != null ? Number(x.odometer).toLocaleString() : ""}</td><td>${esc([x.location, x.note].filter(Boolean).join(" · "))}</td><td>${esc(x.recorded_by)}${x.trip_id ? ` <small class="muted">(trip)</small>` : ""}</td>
          <td><button type="button" class="sm-btn danger" data-xdel="${x.id}">Delete</button></td></tr>`).join("") || `<tr><td colspan="10" class="muted">No fuel or expenses in these dates.</td></tr>`}</tbody>`;
    } catch (e) { toast(e.message, false); }
  }
  // admins pick any vehicle and day; a driver logs for the vehicle and day of their booking
  function logExpense(trip) {
    if (!veh.list.length) return toast("Add a vehicle first.", false);
    const tv = trip && veh.list.find((v) => v.id === trip.vehicle_id);
    vDialog(trip ? `Log fuel or expense · ${trip.vehicle}` : "Log fuel or expense", `
      ${trip ? `<input type="hidden" name="vehicle_id" value="${trip.vehicle_id}"><input type="hidden" name="date" value="${trip.date}">
        <p class="muted-sm vd-lead">${esc(tv?.name || trip.vehicle)} · ${esc(fmtDate(trip.date, { weekday: "long", month: "long", day: "numeric" }))}. For fuel bought during a trip, you can also enter it when you end the trip.</p>`
      : `<div class="vf-2"><label>Vehicle<select name="vehicle_id">${veh.list.map((v) => `<option value="${v.id}">${esc(v.name)}${v.plate ? " · " + esc(v.plate) : ""}</option>`).join("")}</select></label>
      <label>Date<input type="date" name="date" value="${state.cfg.today}" max="${state.cfg.today}"></label></div>`}
      <div class="vf-2"><label>Type<select name="kind"><option value="fuel">Fuel</option><option value="wash">Car wash</option><option value="oil">Oil</option><option value="tolls">Tolls</option><option value="parking">Parking</option><option value="other">Other</option></select></label>
      <label>Mileage at the time <span class="opt">(optional)</span><input name="odometer" inputmode="numeric"></label></div>
      <div class="vf-3" id="xQty"><label>Amount<input name="quantity" inputmode="decimal"></label><label>Unit<select name="unit"><option value="gal">gal</option><option value="ltr">ltr</option></select></label><label>Price per unit $<input name="price" inputmode="decimal"></label></div>
      <div class="vf-2"><label>Total cost $<input name="cost" inputmode="decimal" placeholder="Worked out from amount × price if blank"></label><label>Location<input name="location" maxlength="120" placeholder="Station and address"></label></div>
      <label>Note <span class="opt">(optional)</span><input name="note" maxlength="200"></label>`,
      [{ label: "Cancel" }, { label: "Save", cls: "primary-btn", submit: true, act: async (f) => {
        const body = Object.fromEntries([...f.querySelectorAll("[name]")].map((i) => [i.name, i.value]));
        await api(trip ? "/api/vehicles/expenses" : "/api/admin/vehicles/expenses", { method: "POST", body: JSON.stringify(body) }); toast("Saved");
        if (!trip) loadVehExpenses();
      } }]);
    const kindSel = $("vmForm").querySelector('[name="kind"]'), unitSel = $("vmForm").querySelector('[name="unit"]');
    kindSel.onchange = () => {
      const k = kindSel.value; $("xQty").hidden = !(k === "fuel" || k === "oil");
      unitSel.innerHTML = k === "oil" ? `<option value="qt">qt</option><option value="gal">gal</option><option value="ltr">ltr</option>` : `<option value="gal">gal</option><option value="ltr">ltr</option>`;
    };
  }
  async function loadVehTrips() {
    $("vtSelBar").hidden = true;
    loadVehExpenses();
    loadVehRecords();
    try {
      const d = await api(`/api/admin/vehicles/trips?from=${$("vtFrom").value}&to=${$("vtTo").value}`), tr = d.trips.filter((t) => t.returned);
      // per vehicle, Form 108's totals: trips made (14), travel time (15), plus distance from the odometer (12) and the kind of use (8)
      const by = new Map();
      for (const t of tr) { const g = by.get(t.vehicle) || by.set(t.vehicle, { n: 0, min: 0, dist: 0, off: 0, oth: 0, prob: 0, units: veh.list.find((v) => v.id === t.vehicle_id)?.units || "mi" }).get(t.vehicle);
        g.n++; g.min += tripMinutes(t); g.dist += tripDistance(t); t.use_type === "other" ? g.oth++ : g.off++; if (t.attention) g.prob++; }
      const tot = [...by.values()].reduce((a, g) => ({ n: a.n + g.n, min: a.min + g.min, off: a.off + g.off, oth: a.oth + g.oth, prob: a.prob + g.prob }), { n: 0, min: 0, off: 0, oth: 0, prob: 0 });
      const upcoming = d.trips.length - tr.length;
      $("vtripTbl").innerHTML = `
        <thead><tr><th>Vehicle</th><th>Trips made</th><th>Travel time</th><th>Distance</th><th>Official business</th><th>Other authorized use</th><th>Problems reported</th></tr></thead>
        <tbody>${[...by].map(([n, g]) => `<tr><td><b>${esc(n)}</b></td><td>${g.n}</td><td>${hm(g.min)}</td><td>${g.dist.toLocaleString()} ${g.units}</td><td>${g.off}</td><td>${g.oth}</td><td>${g.prob || ""}</td></tr>`).join("")
          || `<tr><td colspan="7" class="muted">No completed trips in these dates.</td></tr>`}
          ${by.size > 1 ? `<tr class="tot"><td>All vehicles</td><td>${tot.n}</td><td>${hm(tot.min)}</td><td></td><td>${tot.off}</td><td>${tot.oth}</td><td>${tot.prob || ""}</td></tr>` : ""}</tbody>
        <tbody class="vt-trips"><tr><th colspan="7">${d.trips.length ? `<input type="checkbox" id="vtAll" aria-label="Select all trips"> ` : ""}Trips${upcoming ? ` <small class="muted">(${upcoming} booked or still out, not counted above)</small>` : ""}</th></tr>
          ${d.trips.map((t) => `<tr><td><label class="vt-pick"><input type="checkbox" data-vtsel="${t.id}"> ${esc(fmtDate(t.date, { month: "short", day: "numeric" }))} · ${esc(t.vehicle)}</label></td><td>${esc(t.name)}</td>
            <td>${t.dep_time ? `${fmt12(t.dep_time)}–${t.arr_time ? fmt12(t.arr_time) : "out"}` : `<span class="muted">booked ${fmt12(t.start)}–${fmt12(t.end)}</span>`}</td>
            <td>${t.returned ? `${tripDistance(t).toLocaleString()}` : ""}</td><td colspan="2">${esc(t.departure)} → ${esc(t.destination)}<br><small class="muted">${esc(t.purpose)} · ${t.use_type === "other" ? "Other authorized use" : "Official business"} · authorized by ${esc(t.authorized_by)}</small></td>
            <td>${t.attention ? `⚠ ${esc(t.notes)}` : esc(t.notes || "")}${t.picked_up ? `<br><button type="button" class="link-btn" data-vrec="${t.vehicle_id}|${t.date}|${t.user_id}" title="Daily Vehicle Use Record (OF 108) for ${esc(t.name)} on this day">Daily Vehicle Use Record</button>` : ""}</td></tr>`).join("")}</tbody>`;
    } catch (e) { toast(e.message, false); }
  }
  // first and last day of a "YYYY-MM" month
  function setVehMonth(ym) {
    const [y, m] = ym.split("-").map(Number), last = new Date(y, m, 0).getDate();
    $("vtFrom").value = `${ym}-01`; $("vtTo").value = `${ym}-${String(last).padStart(2, "0")}`;
  }
  const monthName = (ym) => new Date(ym + "-15T12:00").toLocaleDateString("en-US", { month: "long", year: "numeric" });
  const F108_CSS = `@page { size: letter landscape; margin: .35in; } body { font: 11px Arial, sans-serif; margin: 0; }
      table { border-collapse: collapse; width: 100%; } td, th { border: 1px solid #000; padding: 3px 5px; vertical-align: top; }
      th { font-weight: normal; font-size: 10px; text-align: center; } .t { font-weight: bold; font-size: 15px; text-align: center; vertical-align: middle; }
      .lbl { font-size: 9.5px; } .v { font-size: 12px; font-weight: bold; padding-top: 3px; min-height: 14px; } .sig { border-bottom: 1px solid #000; height: 14px; margin: 2px 0 1px; }
      .rows td { height: 21px; font-size: 10.5px; vertical-align: middle; } .c { text-align: center; } .box { display:inline-block; width:10px; height:10px; border:1px solid #000; vertical-align:-1px; text-align:center; line-height:10px; font-size:9px; }
      .ck { width: 100%; } .ck td, .ck th { font-size: 10px; padding: 3px 5px; } .ck td.c { text-align: center; width: 11%; } .shade { background: #c8c8c8; }
      .bk { border: 2px solid #000; } .back .lbl { margin-bottom: 2px; }
      .page { page-break-after: always; } .page:last-child { page-break-after: auto; }
      h1 { font-size: 17px; margin: 0 0 2px; } h2 { font-size: 13px; margin: 18px 0 6px; } .sub { color: #555; margin-bottom: 12px; }
      .rep td, .rep th { padding: 5px 7px; font-size: 11px; } .rep th { background: #eee; font-weight: bold; } .rep .n { text-align: right; } .rep tr.tot td { font-weight: bold; background: #f4f4f4; }`;
  function printWindow(title, body) {
    const w = window.open("", "_blank"); if (!w) { toast("Allow pop-ups to print.", false); return; }
    w.document.write(`<!DOCTYPE html><html><head><title>${esc(title)}</title><style>${F108_CSS}</style></head><body>${body}
      <script>window.onload = () => setTimeout(() => window.print(), 200);<\/script></body></html>`);
    w.document.close();
  }
  // Daily Vehicle Use Record (OF 108): GSA's form filled in by the server; one driver, one vehicle, one day
  async function openUseRecord(vehicleId, day, userId, part = 1) {
    const w = window.open("", "_blank");   // opened now, while the click still counts, so pop-up blockers allow it
    try {
      const r = await fetch(`/api/vehicles/record.pdf?vehicle_id=${vehicleId}&date=${day}&part=${part}${userId ? `&user_id=${userId}` : ""}`, { headers: { "X-Session-Token": state.token } });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || "Couldn't open the record.");
      const url = URL.createObjectURL(await r.blob());
      if (w) w.location = url; else location.assign(url);
    } catch (e) { w?.close(); toast(e.message, false); }
  }
  // monthly report: Form 108's totals per vehicle, day by day, and for the whole fleet
  async function printMonthly() {
    const from = $("vtFrom").value, to = $("vtTo").value, ym = $("vtMonth").value;
    const d = await api(`/api/admin/vehicles/trips?from=${from}&to=${to}`), done = d.trips.filter((t) => t.returned);
    const vs = (await api(`/api/vehicles?date=${state.cfg.today}`)).vehicles;
    const sum = (list) => ({ n: list.length, min: list.reduce((a, t) => a + tripMinutes(t), 0), dist: list.reduce((a, t) => a + tripDistance(t), 0),
      off: list.filter((t) => t.use_type !== "other").length, oth: list.filter((t) => t.use_type === "other").length, prob: list.filter((t) => t.attention).length,
      days: new Set(list.map((t) => t.date)).size, people: new Set(list.map((t) => t.name)).size,
      gal: list.reduce((a, t) => a + (t.fuel_added != null ? (t.fuel_unit === "ltr" ? t.fuel_added / 3.785 : t.fuel_added) : 0), 0),
      cost: list.reduce((a, t) => a + (t.fuel_cost || 0) + (t.oil_cost || 0), 0),
      mech: list.reduce((a, t) => a + Object.values(t.checklist || {}).filter((m) => m === "mechanic").length, 0) });
    const line = (label, g, u, cls = "") => `<tr class="${cls}"><td>${label}</td><td class="n">${g.n}</td><td class="n">${hm(g.min)}</td><td class="n">${u ? `${g.dist.toLocaleString()} ${u}` : ""}</td><td class="n">${g.off}</td><td class="n">${g.oth}</td><td class="n">${g.days}</td><td class="n">${g.people}</td><td class="n">${g.gal ? g.gal.toFixed(1) + " gal" : ""}</td><td class="n">${g.cost ? "$" + g.cost.toFixed(2) : ""}</td><td class="n">${g.mech || ""}</td><td class="n">${g.prob || ""}</td></tr>`;
    const head = `<tr><th></th><th>Trips made</th><th>Travel time</th><th>Distance</th><th>Official business</th><th>Other authorized use</th><th>Days used</th><th>Drivers</th><th>Fuel added</th><th>Fuel and oil cost</th><th>Mechanic required</th><th>Problems</th></tr>`;
    const period = ym ? monthName(ym) : `${fmtDate(from, { month: "short", day: "numeric", year: "numeric" })} – ${fmtDate(to, { month: "short", day: "numeric", year: "numeric" })}`;
    const units = new Set(vs.map((v) => v.units)), oneUnit = units.size === 1 ? [...units][0] : "";
    let body = `<div class="page"><h1>Vehicle use report · ${esc(period)}</h1><div class="sub">Completed trips from the Daily Vehicle Use Records (OF 108). Printed ${esc(fmtDate(state.cfg.today, { month: "long", day: "numeric", year: "numeric" }))}.</div>
      <table class="rep">${head}${vs.map((v) => line(`<b>${esc(v.name)}</b> <small>${esc(v.plate)}</small>`, sum(done.filter((t) => t.vehicle_id === v.id)), v.units)).join("")}
      ${line("All vehicles", sum(done), oneUnit, "tot")}</table>`;
    for (const v of vs) {
      const mine = done.filter((t) => t.vehicle_id === v.id); if (!mine.length) continue;
      const days = [...new Set(mine.map((t) => t.date))].sort();
      body += `<h2>${esc(v.name)} ${v.plate ? `· ${esc(v.plate)}` : ""}</h2><table class="rep">${head.replace("<th></th>", "<th>Date</th>")}
        ${days.map((day) => line(esc(fmtDate(day, { weekday: "short", month: "short", day: "numeric" })), sum(mine.filter((t) => t.date === day)), v.units)).join("")}
        ${line("Month total", sum(mine), v.units, "tot")}</table>`;
    }
    const probs = done.filter((t) => t.attention);
    if (probs.length) body += `<h2>Problems reported</h2><table class="rep"><tr><th>Date</th><th>Vehicle</th><th>Driver</th><th>Report</th></tr>${probs.map((t) => `<tr><td>${esc(t.date)}</td><td>${esc(t.vehicle)}</td><td>${esc(t.name)}</td><td>${esc(t.notes)}</td></tr>`).join("")}</table>`;
    printWindow(`Vehicle use report ${period}`, body + "</div>");
  }

  function switchView(view) {
    document.querySelectorAll(".tab").forEach((x) => x.classList.toggle("active", x.dataset.view === view));
    state.view = view;
    for (const v of ["book", "roster", "rooms", "vehicles", "mine", "admin"]) $("view-" + v).hidden = v !== view;
    document.body.classList.toggle("in-rooms", view === "rooms" || view === "vehicles");
    document.body.classList.toggle("in-veh", view === "vehicles");   // vehicles don't belong to a building   // the room calendar uses only the building and date
    $("side").hidden = view !== "book";
    $("toolbar").hidden = view === "admin" || view === "mine";   // date and availability only apply to the plan and roster
    document.querySelector(".layout").style.gridTemplateColumns = view === "book" ? "" : "1fr";
    if (view === "roster") renderRoster().catch((e) => toast(e.message, false));
    if (view === "rooms") renderRooms();
    if (view === "vehicles") loadVehicles().catch((e) => toast(e.message, false));
    if (view === "mine") loadMine();
    if (view === "admin") openAdmin();
  }

  // ------------------------------------------------------------------
  // Wire up
  // ------------------------------------------------------------------
  function bind() {
    const svg = $("plan"), tip = $("tooltip");
    initPanZoom();
    svg.addEventListener("click", (e) => { if (pz.dragged) return; const g = e.target.closest(".seat[data-id]"); if (g) selectSeat(g.dataset.id); });
    svg.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      const g = e.target.closest(".seat[data-id]"); if (g) { e.preventDefault(); selectSeat(g.dataset.id); }
    });
    svg.addEventListener("mousemove", (e) => {
      const g = e.target.closest(".seat[data-id]");
      if (!g) { tip.hidden = true; return; }
      const id = g.dataset.id, seat = state.seats[id];
      if (!seat || seat.status === "assigned") tip.innerHTML = seat?.assigned_user_id && seat.assigned_user_id === showAccessFor()?.id
        ? `<b>${dn(id)}</b><br><span class="tip-acc yours">Assigned to ${showAccessFor().id === state.user.id ? "you" : esc(seat.assigned_to)}</span>`
        : `<b>${dn(id)}</b><br>Assigned${seat?.assigned_to ? " to " + esc(seat.assigned_to) : " · person not named yet"} · not bookable`;
      else if (seat.status === "out_of_service") tip.innerHTML = `<b>${dn(id)}</b><br>Out of service${seat.note ? " · " + esc(seat.note) : ""}`;
      else {
        const list = seatBookings(id);
        const org = state.orgById[seat.org_id];
        const a = access(showAccessFor(), id);
        const sched = list.length ? list.map((r) => `${fmt12(r.start)}–${fmt12(r.end)} · ${esc(r.name)}${r.guest ? " (guest)" : ""}`).join("<br>") : "No bookings yet";
        tip.innerHTML = `<div class="tip-h"><b>${dn(id)}</b> · ${esc(seat.label)}${org ? ` <span class="tip-org" style="--c:${org.color}">${esc(orgPath(org))}</span>` : ""}</div>` +
          ((seat.also_orgs || []).length ? `<div class="tip-also">Also bookable by ${seat.also_orgs.map((x) => state.orgById[x]?.label).filter(Boolean).map(esc).join(", ")}</div>` : "") +
          (a ? `<div class="tip-acc ${a.k}"><b>${a.k === "locked" ? "🔒" : "✓"} ${esc(a.head)}</b>${a.detail ? `<span>${esc(a.detail)}</span>` : ""}</div>` : "") +
          `<div class="tip-sched${a?.k === "locked" ? " muted" : ""}"><span class="tip-lbl">${fmtDate(state.date, { weekday: "short", month: "short", day: "numeric" })}</span>${sched}</div>` +
          `<div class="tip-foot">${a?.k === "locked" ? "Click for details" : "Click to reserve"}</div>`;
      }
      const wrap = svg.parentElement.getBoundingClientRect();
      let x = e.clientX - wrap.left + 14; const y = e.clientY - wrap.top + 14;
      tip.hidden = false;
      if (x + tip.offsetWidth > wrap.width) x -= tip.offsetWidth + 28;
      tip.style.left = x + "px"; tip.style.top = y + "px";
    });
    svg.addEventListener("mouseleave", () => (tip.hidden = true));

    $("viewDate").addEventListener("change", (e) => e.target.value && setDate(e.target.value));
    $("prevDay").addEventListener("click", () => setDate(addDays(state.date, -1)));
    $("nextDay").addEventListener("click", () => setDate(addDays(state.date, 1)));
    $("todayBtn").addEventListener("click", () => setDate(state.cfg.today));
    const onWin = () => {
      if (toMin($("winEnd").value) <= toMin($("winStart").value)) $("winEnd").value = toHHMM(Math.min(toMin(state.cfg.close), toMin($("winStart").value) + 60));
      state.winStart = $("winStart").value; state.winEnd = $("winEnd").value;
      if (state.selected) { const sl = suggestSlot(state.selected); if (sl) { $("fStart").value = toHHMM(sl[0]); $("fEnd").value = toHHMM(sl[1]); } }
      else { $("fStart").value = state.winStart; $("fEnd").value = state.winEnd; }
      renderPlan(); renderSide();
      if (state.view === "roster") renderRoster().catch(() => {});
    };
    $("winStart").addEventListener("change", onWin);
    $("winEnd").addEventListener("change", onWin);

    const goView = async (v) => { if (state.view === "admin" && v !== "admin" && !(await okToLeaveAdmin())) return; switchView(v); };
    document.querySelectorAll(".tab").forEach((t) => t.addEventListener("click", () => goView(t.dataset.view)));
    $("rosterRange").addEventListener("click", (e) => {
      const b = e.target.closest("button"); if (!b) return;
      state.rosterDays = +b.dataset.days; renderRoster().catch((er) => toast(er.message, false));
    });
    $("gantt").addEventListener("click", (e) => {
      const go = e.target.closest("[data-goto]");
      if (go) { state.rosterDays = 1; setDate(go.dataset.goto); return; }
      const c = e.target.closest(".mcell.bookable");
      if (c) { switchView("book"); setDate(c.dataset.day); selectSeat(c.dataset.seat); }
    });

    $("sdFree").addEventListener("click", (e) => {
      const c = e.target.closest(".free-chip"); if (!c) return;
      $("fStart").value = c.dataset.s; $("fEnd").value = c.dataset.e; renderProposal();
    });
    $("fStart").addEventListener("change", () => {
      if (endMin($("fEnd").value) <= toMin($("fStart").value)) $("fEnd").value = toHHMM(Math.min(toMin(state.cfg.close), toMin($("fStart").value) + state.cfg.slot_minutes));
      renderProposal();
    });
    $("fEnd").addEventListener("change", renderProposal);
    $("fSeat").addEventListener("change", (e) => selectSeat(e.target.value));
    $("fDate").addEventListener("change", (e) => e.target.value && setDate(e.target.value));
    $("quickShifts").addEventListener("click", (e) => {
      const b = e.target.closest("[data-shift]"); if (!b || b.disabled) return;
      const sh = S().shifts[+b.dataset.shift];
      $("fStart").value = sh.start;
      $("fEnd").value = toMin(sh.end) <= toMin(sh.start) ? (sh.end === "00:00" ? "24:00" : sh.end + "+1") : sh.end;
      renderProposal();
    });
    $("bookForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      if ($("bookForm").classList.contains("locked")) {   // "Show cubes I can book"
        setOrgFilter("__mine"); toast(`Showing the cubes ${bookingFor().id === state.user.id ? "you" : bookingFor().first_name} can book`); return;
      }
      const msg = $("formMsg"); msg.className = "form-msg"; msg.textContent = "";
      const body = Object.fromEntries(new FormData(e.target).entries());
      if (body.for_user_id === GUEST) {
        if ($("gName").value.trim().length < 2) { msg.className = "form-msg err"; msg.textContent = "Enter the name of the person who will use the space."; $("gName").focus(); return; }
        if (!$("gOrg").value) { msg.className = "form-msg err"; msg.textContent = "Choose the division the person is with."; return; }
      } else { delete body.guest_name; delete body.guest_org; delete body.guest_contact; }
      const btn = $("submitBtn"); btn.disabled = true; btn.textContent = "Reserving…";
      const post = () => api("/api/reservations", { method: "POST", body: JSON.stringify(body) });
      try {
        let r;
        try { ({ reservation: r } = await post()); }
        catch (err) {
          if (!err.data?.own_org_free || !err.data.can_override) throw err;
          // primary division has free cubes: confirm before taking this one
          if (!(await confirmBox(`Book ${dn(body.seat_id)} anyway?`, err.message, "Book it anyway", `Pick a ${err.data.own_org} cube`))) {
            msg.className = "form-msg err"; msg.textContent = err.message; return;
          }
          body.confirm_outside = 1; ({ reservation: r } = await post());
        }
        const forOther = !!body.for_user_id;
        if (!forOther) { store.set("ch_dept", body.department || ""); if (state.user) state.user.org = body.department || state.user.org; }
        toast(`${dn(r.seat_id)} reserved${forOther ? ` for ${r.name}` : ""} · ${fmtDate(r.date, { weekday: "short", month: "short", day: "numeric" })}, ${fmt12(r.start)}–${fmt12(r.end)}${r.overnight ? " (next day)" : ""}`, true, 6000);
        $("fNotes").value = "";
        if (r.date !== state.date) setDate(r.date); else await refresh();
        // done: close the panel and point at the cube that was just booked
        closeSeat();
        const cell = $("plan").querySelector(`.seat[data-id="${r.seat_id}"]`);
        if (cell) { cell.classList.add("just-booked"); setTimeout(() => cell.classList.remove("just-booked"), 2400); }
      } catch (err) {
        // someone else got there first: show their booking now, then say what's still free
        if (err.status === 409 && /already reserved/.test(err.message)) await refresh().catch(() => {});
        msg.className = "form-msg err"; msg.textContent = err.message;
      }
      finally { btn.disabled = false; btn.textContent = "Reserve space"; renderSide(); if (state.selected) applySeatOrg(state.selected); renderProposal(); }
    });

    // admin
    // accounts
    $("signinBtn").addEventListener("click", () => openAuth("in"));
    $("promptSignin").addEventListener("click", () => openAuth("in"));
    $("authClose").addEventListener("click", () => ($("authModal").hidden = true));
    $("authTabs").addEventListener("click", (e) => { const b = e.target.closest("button"); if (b) authTab(b.dataset.t); });
    $("signinForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const msg = $("siMsg"); msg.className = "form-msg"; msg.textContent = "";
      try {
        const r = await api("/api/auth/login", { method: "POST", body: JSON.stringify({ username: $("siUser").value.trim(), password: $("siPw").value }) });
        $("siPw").value = ""; afterSignIn(r);
      } catch (err) { msg.className = "form-msg err"; msg.textContent = err.message; }
    });
    // username fills in from the person's own name; the hint shows THEIR username, not a fixed example
    const DEFAULT_HINT = "Your first name plus your last initial. It fills in as you type your name.";
    const syncUser = (first, last, user, hint) => {
      const sug = suggestUsername($(first).value, $(last).value);
      if (!$(user).dataset.edited) $(user).value = sug;
      if (!hint) return;
      const cur = $(user).value.trim();
      $(hint).innerHTML = !sug ? DEFAULT_HINT
        : cur === sug ? `Your username will be <b>${esc(sug)}</b>.`
        : `Usernames are first name plus last initial: yours is <b>${esc(sug)}</b>. Add a number only if it's taken, e.g. ${esc(sug)}2.`;
    };
    for (const [f, l, u, hnt] of [["suFirst", "suLast", "suUser", "suHint"], ["nuFirst", "nuLast", "nuUser", null], ["stFirst", "stLast", "stUser", "stHint"]]) {
      const run = () => syncUser(f, l, u, hnt);
      $(f).addEventListener("input", run); $(l).addEventListener("input", run);
      $(u).addEventListener("input", () => { $(u).dataset.edited = $(u).value ? "1" : ""; run(); });
    }
    $("signupForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const msg = $("suMsg"); msg.className = "form-msg"; msg.textContent = "";
      if ($("suPw").value !== $("suPw2").value) { msg.className = "form-msg err"; msg.textContent = "Passwords don't match."; return; }
      try {
        const r = await api("/api/auth/register", { method: "POST", body: JSON.stringify({
          first_name: $("suFirst").value, last_name: $("suLast").value, username: $("suUser").value.trim(),
          org: $("suOrg").value, password: $("suPw").value }) });
        for (const i of ["suFirst", "suLast", "suUser", "suPw", "suPw2"]) $(i).value = ""; delete $("suUser").dataset.edited;
        afterSignIn(r); toast(`Welcome, ${r.user.first_name}! Your username is ${r.user.username}.`);
      } catch (err) { msg.className = "form-msg err"; msg.textContent = err.message; }
    });
    $("setupForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const msg = $("stMsg"); msg.className = "form-msg"; msg.textContent = "";
      if ($("stPw").value !== $("stPw2").value) { msg.className = "form-msg err"; msg.textContent = "Passwords don't match."; return; }
      try {
        const r = await api("/api/setup", { method: "POST", body: JSON.stringify({
          first_name: $("stFirst").value, last_name: $("stLast").value, username: $("stUser").value.trim(), password: $("stPw").value }) });
        $("setupModal").hidden = true;
        setUser(r.user, r.token);
        await enterApp();
        await showInfo("You're all set", `<p>Your administrator account <b>${esc(r.user.username)}</b> is ready and you're signed in.</p><p>Next, open <b>⚙ Admin</b> to add divisions, choose which spaces are shared, and create accounts or let people register.</p>`);
      } catch (err) {
        if (err.status === 409) { $("setupModal").hidden = true; openAuth("in", err.message); return; }
        msg.className = "form-msg err"; msg.textContent = err.message;
      }
    });
    $("pwClose").addEventListener("click", () => ($("pwModal").hidden = true));
    $("pwCancel").addEventListener("click", () => ($("pwModal").hidden = true));
    $("pwSignout").addEventListener("click", () => signOut());
    $("pwForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const msg = $("pwMsg"); msg.className = "form-msg"; msg.textContent = "";
      if ($("pwNew").value !== $("pwNew2").value) { msg.className = "form-msg err"; msg.textContent = "Passwords don't match."; return; }
      try {
        const r = await api("/api/auth/password", { method: "POST", body: JSON.stringify({ current_password: $("pwCur").value, new_password: $("pwNew").value }) });
        $("pwModal").hidden = true; setUser(r.user); toast("Password updated");
        if (state.started) refresh(); else await enterApp();
      } catch (err) { msg.className = "form-msg err"; msg.textContent = err.message; }
    });
    const pop = (open) => { $("userPop").hidden = !open; $("userChip").setAttribute("aria-expanded", String(open)); };
    $("userChip").addEventListener("click", (e) => { e.stopPropagation(); pop($("userPop").hidden); });
    document.addEventListener("click", (e) => { if (!$("userMenu").contains(e.target)) pop(false); });
    $("upMine").addEventListener("click", () => { pop(false); goView("mine"); });
    $("upPw").addEventListener("click", () => { pop(false); openPwModal(false); });
    $("upOut").addEventListener("click", () => { pop(false); signOut(); });
    // which version of the app is running (shown at the bottom of the user menu)
    fetch("/api/health").then((r) => r.json()).then((h) => { state.bootVer = h.version; $("upVer").textContent = h.version && h.version !== "dev" ? `Version ${h.version}` : "Version: development copy"; }).catch(() => {});
    wireLiveSync();
    document.addEventListener("click", (e) => {
      const c = e.target.closest("[data-copy]"); if (!c) return;
      try { navigator.clipboard.writeText(c.dataset.copy); c.textContent = "Copied"; } catch { /* ignore */ }
    });
    // users admin
    $("userForm").addEventListener("submit", createUser);
    $("userQ").addEventListener("input", renderUsers);
    $("usersTbl").addEventListener("change", (e) => {
      const sel = e.target.closest("[data-role]"); if (!sel) return;
      userAction(sel.closest("tr").dataset.uid, "role:" + sel.value);
    });
    $("usersTbl").addEventListener("click", (e) => {
      const b = e.target.closest("[data-act]"); if (!b || b.disabled) return;
      userAction(b.closest("tr").dataset.uid, b.dataset.act);
    });
    $("orgForm").addEventListener("submit", addOrg);
    $("orgTree").addEventListener("click", (e) => { const b = e.target.closest("[data-oid]"); if (b) { state.orgSel = b.dataset.oid; renderOrgs(); } });
    $("orgNewOffice").addEventListener("click", () => newOffice().catch((er) => toast(er.message, false)));
    $("locForm").addEventListener("submit", addLocation);
    edWire();
    // location / floor picker
    const setFloor = state.setFloor = (fid) => {
      if (!fid || fid === state.floorId) return;
      state.floorId = fid; store.set("ch_floor", fid);
      state.selected = null; applyConfig(state.cfg); zoomFit(); renderSide();
      return refresh().catch(() => {});
    };
    wireRooms();
    wireVehicles();
    $("floorTabs").addEventListener("click", (e) => { const b = e.target.closest("[data-floor]"); if (b) setFloor(b.dataset.floor); });
    $("floorSel").addEventListener("change", (e) => setFloor(e.target.value));
    $("locSel").addEventListener("change", (e) => { const l = state.locations.find((x) => x.id === e.target.value); if (l?.floors[0]) setFloor((l.floors.find((f) => f.plan) || l.floors[0]).id); });
    $("selAll").addEventListener("change", (e) => {
      seatsIn(null, state.spFloor).forEach((id) => (e.target.checked ? state.sel.add(id) : state.sel.delete(id)));
      syncPicks();
    });
    $("bulkClear").addEventListener("click", () => { state.sel.clear(); syncPicks(); });
    // bureau › directorate › office, each with Any: the deepest one chosen is where the spaces go
    $("bulkB").addEventListener("change", () => fillBulkUnit("b"));
    $("bulkD").addEventListener("change", () => fillBulkUnit("d"));
    $("bulkUnitApply").addEventListener("click", () => bulkApply({ unit: [$("bulkB").value, $("bulkD").value, $("bulkO").value].filter(Boolean).join("/") }));
    $("spTree").addEventListener("click", (e) => {
      const b = e.target.closest("[data-node]"); if (!b) return;
      state.spNode = b.dataset.node; state.sel.clear(); renderSpaces(); paintMini();
    });
    $("bulkStatusApply").addEventListener("click", () => bulkApply({ status: $("bulkStatus").value }));
    const setOrgFilter = (v) => {
      state.orgFilter = v; $("orgFilter").value = v;
      $("orgLegend").innerHTML = $("rosterOrgLegend").innerHTML = orgLegendHtml();
      renderPlan();
      if (state.view === "roster") renderRoster().catch(() => {});
    };
    $("orgFilter").addEventListener("change", (e) => setOrgFilter(e.target.value));
    for (const lg of ["orgLegend", "rosterOrgLegend"])
      $(lg).addEventListener("click", (e) => {
        const t = e.target.closest("[data-open]");
        if (t) {
          const k = t.dataset.open, open = state.legendOpen || (state.legendOpen = new Set());
          if (t.getAttribute("aria-expanded") === "true") { open.delete(k); if (state.orgFilter === "org:" + k || state.orgById[state.orgFilter]?.org === k) return setOrgFilter(""); }
          else open.add(k);
          $("orgLegend").innerHTML = $("rosterOrgLegend").innerHTML = orgLegendHtml(); return;
        }
        const c = e.target.closest("[data-org]"); if (c) setOrgFilter(state.orgFilter === c.dataset.org ? "" : c.dataset.org);
      });
    $("adminNav").addEventListener("click", async (e) => {
      const b = e.target.closest("button"); if (!b || b.dataset.sec === state.adminSec) return;
      if (await okToLeaveAdmin()) showAdminSec(b.dataset.sec);
    });
    $("settingsForm").addEventListener("input", () => { $("settingsForm").classList.add("dirty"); $("settingsReset").hidden = false; $("settingsMsg").className = "form-msg"; $("settingsMsg").textContent = "Unsaved changes"; });
    $("settingsForm").addEventListener("change", () => { $("settingsForm").classList.add("dirty"); $("settingsReset").hidden = false; $("settingsMsg").className = "form-msg"; $("settingsMsg").textContent = "Unsaved changes"; });
    $("settingsReset").addEventListener("click", fillSettings);
    $("addShift").addEventListener("click", () => {
      $("shiftList").insertAdjacentHTML("beforeend", shiftRowHtml({ name: "", start: "07:00", end: "15:00" }));
      syncShiftRows(); $("settingsForm").dispatchEvent(new Event("input"));
      $("shiftList").lastElementChild.querySelector("input").focus();
    });
    $("shiftList").addEventListener("click", (e) => {
      if (!e.target.closest("[data-sh-del]")) return;
      e.target.closest(".shift-row").remove(); syncShiftRows(); $("settingsForm").dispatchEvent(new Event("input"));
    });
    $("shiftList").addEventListener("change", syncShiftRows);
    $("settingsForm").timezone.addEventListener("change", updateTzHint);
    const markCustom = (e) => {
      const rf = e.target.closest(".rf[data-key]"); if (!rf || !rulesLoc()) return;
      if (!state.rulesCustom.has(rf.dataset.key)) { state.rulesCustom.add(rf.dataset.key); paintCustom(); }
    };
    $("settingsForm").addEventListener("input", markCustom); $("settingsForm").addEventListener("change", markCustom);
    $("shiftList").addEventListener("click", markCustom);
    $("addShift").addEventListener("click", markCustom);
    $("settingsForm").addEventListener("click", (e) => {
      const b = e.target.closest("[data-usedefault]"); if (!b) return;
      const k = b.dataset.usedefault; state.rulesCustom.delete(k); setRule(k, state.cfg._global.settings[k]); paintCustom();
      $("settingsForm").dispatchEvent(new Event("input"));
    });
    $("rulesScope").addEventListener("change", async (e) => {
      const v = e.target.value;
      if ($("settingsForm").classList.contains("dirty") && !(await confirmBox("Discard unsaved changes?", "You have unsaved booking rules.", "Discard changes", "Keep editing"))) { e.target.value = state.rulesScope || ""; return; }
      state.rulesScope = v; fillSettings();
    });
    setInterval(() => { if (!$("sec-settings").hidden && state.view === "admin") updateTzHint(); }, 30000);
    const guestChanged = () => { renderBookingAs(); if (state.selected) applySeatOrg(state.selected); $("formMsg").textContent = ""; renderPlan(); renderProposal(); };
    $("gName").addEventListener("input", () => {
      // a name used before: fill in its division and contact
      const g = (state.guests || []).find((x) => x.name.toLowerCase() === $("gName").value.trim().toLowerCase());
      if (g) {
        const o = (state.guestOrgs || []).find((x) => x.name === g.org);
        if (o) $("gOrg").value = o.id;
        if (g.contact && !$("gContact").value) $("gContact").value = g.contact;
      }
      renderBookingAs();
    });
    $("gName").addEventListener("change", guestChanged);
    $("gOrg").addEventListener("change", guestChanged);
    $("fFor").addEventListener("change", () => { if (isGuestPick()) setTimeout(() => $("gName").focus(), 0); renderBookingAs(); if (state.selected) applySeatOrg(state.selected); $("formMsg").textContent = ""; renderPlan(); renderProposal(); });
    $("ownNote").addEventListener("click", (e) => {
      const b = e.target.closest("[data-own]"); if (!b) return;
      const s = $("fStart").value, en = $("fEnd").value;   // keep the chosen time, change only the cube
      selectSeat(b.dataset.own); $("fStart").value = s; $("fEnd").value = en; renderProposal();
    });
    window.addEventListener("beforeunload", (e) => { if (unsavedAdmin()) { e.preventDefault(); e.returnValue = ""; } });
    $("sdClose").addEventListener("click", closeSeat);
    $("resFilter").addEventListener("submit", (e) => { e.preventDefault(); loadAdminRes(); });
    $("rfExport").addEventListener("click", exportCsv);
    $("settingsForm").addEventListener("submit", saveSettings);
    $("closureForm").addEventListener("submit", addClosure);
    $("usageForm").addEventListener("submit", loadUsage);
    $("uAssigned").addEventListener("change", () => loadUsage());
    // ----- dialogs: Esc to cancel, click outside to dismiss messages, keep Tab inside, restore focus -----
    const MODALS = ["authModal", "setupModal", "pwModal", "infoModal", "modal"];   // later = on top
    const topModal = () => MODALS.map($).filter((m) => !m.hidden).pop();
    const FOCUSABLE = 'button:not([disabled]):not([hidden]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
    let returnFocus = null;
    const watch = new MutationObserver(() => {
      const open = topModal();
      document.body.classList.toggle("modal-open", !!open);
      if (open && !open.contains(document.activeElement)) {
        if (!returnFocus) returnFocus = document.activeElement;
        setTimeout(() => {   // dialogs that pick their own field keep it; otherwise the first control
          if (open.hidden || open.contains(document.activeElement)) return;
          const prefer = open === $("modal") ? $("modalNo") : [...open.querySelectorAll(FOCUSABLE)].find((n) => n.offsetParent && !n.classList.contains("modal-x"));
          prefer?.focus();
        }, 60);
      } else if (!open && returnFocus) {
        if (document.contains(returnFocus) && !document.body.classList.contains("locked")) returnFocus.focus?.();
        returnFocus = null;
      }
    });
    MODALS.forEach((id) => watch.observe($(id), { attributes: true, attributeFilter: ["hidden"] }));
    const dismiss = (m) => {
      if (m === $("modal")) $("modalNo").click();
      else if (m === $("infoModal")) ($("infoCancel").hidden ? $("infoOk") : $("infoCancel")).click();
      else if (m === $("authModal")) { if (!document.body.classList.contains("locked")) m.hidden = true; }
      else if (m === $("pwModal")) { if (!m.dataset.forced) m.hidden = true; }
    };
    for (const id of MODALS) {
      // click on the dimmed background: dismisses confirmations and messages, never a half-filled form
      let downOnBack = false;
      $(id).addEventListener("mousedown", (e) => (downOnBack = e.target === $(id)));
      $(id).addEventListener("click", (e) => {
        if (e.target !== $(id) || !downOnBack) return;
        if (id === "modal" || (id === "infoModal" && !$("infoModal").dataset.form)) dismiss($(id));
      });
    }
    document.addEventListener("keydown", (e) => {
      const m = topModal();
      if (e.key === "Tab" && m) {
        const items = [...m.querySelectorAll(FOCUSABLE)].filter((n) => n.offsetParent);
        if (!items.length) return;
        const first = items[0], last = items[items.length - 1];
        if (e.shiftKey && (document.activeElement === first || !m.contains(document.activeElement))) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && (document.activeElement === last || !m.contains(document.activeElement))) { e.preventDefault(); first.focus(); }
        return;
      }
      if (e.key !== "Escape") return;
      if (e.defaultPrevented || document.querySelector(".csel-list")) return;   // an open dropdown closes first
      if (m) { e.preventDefault(); dismiss(m); return; }
      if (!$("userPop").hidden) { pop(false); $("userChip").focus(); return; }
      if (state.view === "book" && state.selected && !$("bookForm").contains(document.activeElement)) closeSeat();
    });
  }

  async function init() {
    bind();
    state.token = store.get("ch_token");
    if (state.token) {
      try { const r = await api("/api/auth/me"); state.user = r.user; }
      catch { state.token = null; store.set("ch_token", null); }
    }
    setUser(state.user);
    const cfg = await api("/api/config");
    if (cfg.public) {
      showGate(cfg);
      if (state.user?.must_change) openPwModal(true);
      return;
    }
    await enterApp();
  }
  init().catch((e) => toast("Could not load: " + e.message, false));
})();
