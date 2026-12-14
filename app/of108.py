"""Fill GSA Optional Form 108, Daily Vehicle Use Record (Rev. 10-92), exactly as published.

Only the form's own fill-in fields are set. The pages, wording and layout are GSA's file untouched.
The signature fields are protected (read-only) on the form, so they're left for drivers and
passengers to sign, digitally or on paper.
"""
import io
import os

FORM = os.path.join(os.path.dirname(os.path.abspath(__file__)), "forms", "OF_108.pdf")
ROWS = 16   # trip rows on the form

# Part II checklist rows -> (checked, action taken, mechanic required) field names on page 2.
# None = the form's box is shaded (no mechanic option).
CHECK_FIELDS = {
    "plates": ("CHECKED1[0]", "ACTION1[0]", None),
    "lights": ("CHECKED2[0]", "TAKEN2[0]", "CheckBox1[1]"),
    "tools": ("CHECKED3[0]", "TAKEN3[0]", None),
    "clean": ("CHECKED4[0]", "TAKEN4[0]", None),
    "oil": ("CHECKED5[0]", "TAKEN5[0]", "CheckBox1[2]"),
    "coolant": ("CHECKED6[0]", "TAKEN6[0]", "CheckBox1[3]"),
    "tires": ("CheckBox1[0]", "TAKEN7[0]", "CheckBox1[4]"),
    "battery": ("CHECKED8[0]", "TAKEN8[0]", "CheckBox1[5]"),
    "steering": ("CHECKED9[0]", "TAKEN9[0]", "CheckBox1[6]"),
    "trans": ("CHECKED10[0]", "TAKEN10[0]", "CheckBox1[7]"),
    "gauges": ("CHECKED11[0]", "TAKEN11[0]", "CheckBox1[8]"),
    "fuel": ("CHECKED12[0]", "TAKEN12[0]", None),
    "belts": ("CHECKED14[0]", "TAKEN14[0]", "CheckBox1[9]"),
    "brake": ("CHECKED16[0]", "TAKEN15[0]", "CheckBox1[10]"),
    "battclean": ("CHECKED17[0]", "TAKEN17[0]", "CheckBox1[11]"),
    "leaks": ("CHECKED18[0]", "TAKEN18[0]", "CheckBox1[12]"),
}
RANK = {"checked": 0, "action": 1, "mechanic": 2}


def _t(hhmm):
    return hhmm or ""


def _num(v, dec=0):
    if v is None or v == "":
        return ""
    return f"{v:,.{dec}f}" if dec else f"{int(v):,}"


def available():
    try:
        import pypdf  # noqa: F401
        return os.path.exists(FORM)
    except ImportError:
        return False


def fill(vehicle, day, trips, units="mi"):
    """vehicle: dict (vin, plate, inventory, units). day: date. trips: list of dicts for ONE driver,
    in order, at most 16 (the caller splits longer days). Returns the filled PDF as bytes."""
    from pypdf import PdfReader, PdfWriter
    from pypdf.generic import NameObject, BooleanObject

    r = PdfReader(FORM)
    w = PdfWriter(clone_from=r)
    text, boxes = {}, set()

    # Part I header
    text["VINNO[0]"] = vehicle.get("vin") or ""
    text["TAGNO[0]"] = vehicle.get("plate") or ""
    text["Date[0]"] = day.strftime("%m/%d/%Y")
    text["INVENTORY[0]"] = vehicle.get("inventory") or ""
    boxes.add("KM[0]" if units == "km" else "MI[0]")
    first = next((t for t in trips if t.get("miles_out") is not None), None)
    text["MIREADING[0]"] = _num(first["miles_out"]) if first else ""

    # Part I trip rows (7-12); 13 (passenger signature) is a protected signature field
    total_min, made = 0, 0
    for i, t in enumerate(trips[:ROWS]):
        n = "" if i == 0 else str(i + 1)
        purpose = t["purpose"] + (f" - {t['destination']}" if t.get("destination") else "")
        text[f"DEPARTURE{n}[0]"] = t.get("departure") or ""
        text[f"BUSINESS{n}[0]"] = purpose if t.get("use_type") != "other" else ""
        text[f"AUTHORIZED{n}[0]"] = purpose if t.get("use_type") == "other" else ""
        text[f"AUTH{n}[0]"] = t.get("authorized_by") or ""
        text[f"DEPATURE{n}[0]"] = _t(t.get("dep_time"))
        text[f"ARRIVAL{n}[0]"] = _t(t.get("arr_time"))
        mins = t.get("minutes")
        if mins is not None:
            text[f"TRAVELTIME{n}[0]"] = f"{mins // 60}:{mins % 60:02d}"
            total_min += mins
        if t.get("returned"):
            made += 1
        # box 12's columns are narrow at the form's fixed 10 pt: readings go in without commas so they fit
        text[f"ODODEPATURE{n}[0]"] = "" if t.get("miles_out") is None else str(t["miles_out"])
        text[f"ODOARRIVAL{n}[0]"] = "" if t.get("miles_in") is None else str(t["miles_in"])
    text["TOTALNO[0]"] = str(made) if made else ""
    text["TextField1[0]"] = f"{total_min // 60}:{total_min % 60:02d}" if made else ""

    # Part II checklist: the day's checks combined, the most serious mark wins
    marks = {}
    for t in trips:
        for k, m in (t.get("checklist") or {}).items():
            if k in CHECK_FIELDS and m in RANK and (k not in marks or RANK[m] > RANK[marks[k]]):
                marks[k] = m
    for k, m in marks.items():
        f = CHECK_FIELDS[k][RANK[m]]
        if f:
            boxes.add(f)

    def lines(key):
        return "\n".join(t[key] for t in trips if t.get(key))
    text["CONDITION[0]"] = lines("condition")
    text["COMMENTS[0]"] = lines("comments")          # (19)
    text["REPORT21[0]"] = lines("defects")           # (21)
    text["COMMENTS27[0]"] = lines("notes")           # (27)

    # Part IV service (23-25), up to four entries
    svc = [t for t in trips if t.get("fuel_added") is not None or t.get("oil_added") is not None][:4]
    for i, t in enumerate(svc, 1):
        if t.get("fuel_added") is not None:
            text[f"{'ITRFUEL' if t.get('fuel_unit') == 'ltr' else 'GALLON'}{i}[0]"] = _num(t["fuel_added"], 1)
            text[f"FUELCOST{i}[0]"] = _num(t.get("fuel_cost"), 2)
        if t.get("oil_added") is not None:
            # the form's oil columns are liters and gallons; quarts go in gallons
            gal = t["oil_added"] / 4 if t.get("oil_unit") == "qt" else t["oil_added"]
            if t.get("oil_unit") == "ltr":
                text[f"LITTER{i}[0]"] = _num(t["oil_added"], 1)
            else:
                text[f"OILGALLON{i}[0]"] = _num(gal, 2)
            text[f"COST{i}[0]"] = _num(t.get("oil_cost"), 2)
        odo = t.get("miles_in")
        text[f"{'ODOLITTER' if units == 'km' else 'METERCOST'}{i}[0]"] = _num(odo)

    # set the values on the form's own fields, page by page
    for page in w.pages:
        names = set()
        for a in page.get("/Annots") or []:
            o = a.get_object()
            if o.get("/T") is not None:
                names.add(str(o["/T"]))
        w.update_page_form_field_values(page, {k: v for k, v in text.items() if k in names}, auto_regenerate=False)
        for a in page.get("/Annots") or []:
            o = a.get_object()
            if o.get("/FT") == "/Btn" and str(o.get("/T")) in boxes:
                o[NameObject("/V")] = NameObject("/1")
                o[NameObject("/AS")] = NameObject("/1")
    af = w._root_object["/AcroForm"]
    # The form also carries an Adobe XFA copy of itself that Acrobat would show instead of these fields
    # (and it would show blank). Dropping it makes every viewer show the values; the pages are unchanged.
    if "/XFA" in af:
        del af["/XFA"]
    af[NameObject("/NeedAppearances")] = BooleanObject(True)
    out = io.BytesIO()
    w.write(out)
    return out.getvalue()
