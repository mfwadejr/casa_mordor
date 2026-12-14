"""Monthly fuel and mileage report as an Excel workbook (openpyxl), for any reporting period.

Sheet 1 "Summary": one row per vehicle with mileage, fuel, other costs, MPG and cost per mile, then a fleet total
and the vehicle custodian. Figures on the summary are live formulas over sheet 2, so a corrected number
recalculates. Sheet 2 "Fuel and expenses": every purchase. Sheet 3 "Trips": every trip, for backup.
"""
import io
import json
import sqlite3
from datetime import datetime

from openpyxl import Workbook
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils import get_column_letter

KINDS = {"fuel": "Fuel", "oil": "Oil", "wash": "Car wash", "tolls": "Tolls", "parking": "Parking", "other": "Other"}
L_PER_GAL = 3.78541
NAVY, MAROON, GREY = "1F2A44", "6B1E2A", "F2F4F7"
thin = Side(style="thin", color="B8C0CC")
BOX = Border(left=thin, right=thin, top=thin, bottom=thin)
HEAD = Font(bold=True, color="FFFFFF")
HEAD_FILL = PatternFill("solid", fgColor=NAVY)
TOT_FILL = PatternFill("solid", fgColor=GREY)
WRAP = Alignment(wrap_text=True, vertical="center")
CENTER = Alignment(horizontal="center", vertical="center", wrap_text=True)
MONEY, MILES, GAL, PRICE, RATIO = '"$"#,##0.00', "#,##0", "#,##0.00", '"$"#,##0.000', "0.0"


def _mdy(d):
    return datetime.strptime(d, "%Y-%m-%d") if isinstance(d, str) else d


def _hdr(ws, row, labels, widths=None):
    for i, lab in enumerate(labels, 1):
        c = ws.cell(row=row, column=i, value=lab)
        c.font, c.fill, c.alignment, c.border = HEAD, HEAD_FILL, CENTER, BOX
        if widths:
            ws.column_dimensions[get_column_letter(i)].width = widths[i - 1]
    ws.row_dimensions[row].height = 32


def _title(ws, text, sub, ncols):
    ws.merge_cells(start_row=1, start_column=1, end_row=1, end_column=ncols)
    ws.merge_cells(start_row=2, start_column=1, end_row=2, end_column=ncols)
    ws["A1"] = text
    ws["A1"].font = Font(bold=True, size=15, color=NAVY)
    ws["A1"].alignment = Alignment(horizontal="center")
    ws["A2"] = sub
    ws["A2"].font = Font(size=11, color="555555")
    ws["A2"].alignment = Alignment(horizontal="center")


def _page(ws, header_row):
    ws.page_setup.orientation = "landscape"
    ws.page_setup.fitToWidth, ws.page_setup.fitToHeight = 1, 0
    ws.sheet_properties.pageSetUpPr.fitToPage = True
    ws.print_title_rows = f"{header_row}:{header_row}"
    ws.freeze_panes = ws.cell(row=header_row + 1, column=1)
    ws.page_margins.left = ws.page_margins.right = 0.4


def build(db_path, start, end):
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    s, e = start.isoformat(), end.isoformat()
    vehicles = conn.execute("SELECT * FROM vehicles ORDER BY sort, name").fetchall()
    exps = conn.execute("SELECT * FROM vexpenses WHERE day BETWEEN ? AND ? ORDER BY day, created", (s, e)).fetchall()
    trips = conn.execute("SELECT * FROM vtrips WHERE day BETWEEN ? AND ? AND picked_up<>'' ORDER BY day, picked_up", (s, e)).fetchall()
    conn.close()
    vname = {v["id"]: v for v in vehicles}
    period = f"{start:%m/%d/%Y} – {end:%m/%d/%Y}"

    wb = Workbook()
    sm = wb.active
    sm.title = "Summary"
    ex = wb.create_sheet("Fuel and expenses")
    tr = wb.create_sheet("Trips")

    # ----- Fuel and expenses (one row per purchase) -----
    ecols = ["Date", "Vehicle", "Plate", "Type", "Quantity", "Unit", "Gallons", "Price per unit", "Cost",
             "Fuel type", "Mileage at fill-up", "Location", "Recorded by", "Note"]
    _title(ex, "Fuel and Expenses", period, len(ecols))
    _hdr(ex, 4, ecols, [11, 16, 11, 10, 9, 6, 9, 10, 10, 10, 11, 32, 16, 24])
    r = 5
    for x in exps:
        v = vname.get(x["vehicle_id"])
        qty = x["quantity"]
        gal = (qty / L_PER_GAL if x["unit"] == "ltr" else qty) if (x["kind"] == "fuel" and qty is not None) else None
        row = [_mdy(x["day"]), v["name"] if v else "(deleted)", v["plate"] if v else "", KINDS.get(x["kind"], x["kind"]),
               qty, x["unit"], gal, x["price"], None, x["fuel_type"], x["odometer"], x["location"], x["recorded_by"], x["note"]]
        for c, val in enumerate(row, 1):
            cell = ex.cell(row=r, column=c, value=val)
            cell.border = BOX
        ex.cell(row=r, column=1).number_format = "mm/dd/yyyy"
        # cost: the amount paid; when only quantity x price is known it's a formula
        cost = ex.cell(row=r, column=9)
        if x["cost"] is not None:
            cost.value = x["cost"]
        elif qty is not None and x["price"] is not None:
            cost.value = f"=E{r}*H{r}"
        cost.number_format = MONEY
        ex.cell(row=r, column=7).number_format = GAL
        ex.cell(row=r, column=8).number_format = PRICE
        ex.cell(row=r, column=11).number_format = MILES
        ex.cell(row=r, column=12).alignment = WRAP
        r += 1
    last_ex = max(r - 1, 5)
    if exps:
        ex.cell(row=r, column=1, value="Total").font = Font(bold=True)
        for c, fmt in ((7, GAL), (9, MONEY)):
            col = get_column_letter(c)
            cell = ex.cell(row=r, column=c, value=f"=SUM({col}5:{col}{r - 1})")
            cell.number_format, cell.font = fmt, Font(bold=True)
        for c in range(1, len(ecols) + 1):
            ex.cell(row=r, column=c).fill = TOT_FILL
            ex.cell(row=r, column=c).border = BOX
    else:
        ex.cell(row=5, column=1, value="No fuel or expenses recorded in this period.")
    _page(ex, 4)

    # ----- Trips -----
    tcols = ["Date", "Vehicle", "Driver", "Title", "From", "To", "Purpose", "Use", "Home-to-work authorized by",
             "Time out", "Time in", "Odometer out", "Odometer in", "Miles"]
    _title(tr, "Vehicle Trips", period, len(tcols))
    _hdr(tr, 4, tcols, [11, 16, 18, 16, 20, 20, 28, 12, 22, 9, 9, 11, 11, 8])
    r = 5
    for t in trips:
        v = vname.get(t["vehicle_id"])
        row = [_mdy(t["day"]), v["name"] if v else "(deleted)", t["name"], t["driver_title"], t["departure"], t["destination"],
               t["purpose"], "Other authorized" if t["use_type"] == "other" else "Official",
               f"{t['h2w_official']}, {t['h2w_title']}" if t["home_to_work"] else "",
               t["picked_up"][11:16], t["returned"][11:16] if t["returned"] else "", t["miles_out"], t["miles_in"],
               f"=IF(AND(ISNUMBER(L{r}),ISNUMBER(M{r})),M{r}-L{r},\"\")"]
        for c, val in enumerate(row, 1):
            cell = tr.cell(row=r, column=c, value=val)
            cell.border = BOX
        tr.cell(row=r, column=1).number_format = "mm/dd/yyyy"
        for c in (12, 13, 14):
            tr.cell(row=r, column=c).number_format = MILES
        for c in (5, 6, 7, 9):
            tr.cell(row=r, column=c).alignment = WRAP
        r += 1
    if not trips:
        tr.cell(row=5, column=1, value="No trips in this period.")
    _page(tr, 4)

    # ----- Summary: one row per vehicle -----
    scols = ["Vehicle", "Year, make, model", "Plate", "Unit no.", "Fuel type", "Mileage start", "Mileage end", "Miles driven",
             "Gallons", "Fuel cost", "Car wash", "Other costs", "Total cost", "MPG", "Cost per mile", "Fill-ups", "Vehicle custodian"]
    _title(sm, "Monthly Fuel and Mileage Report", f"Reporting period {period}", len(scols))
    _hdr(sm, 4, scols, [14, 24, 11, 10, 10, 11, 11, 10, 9, 11, 10, 10, 11, 7, 10, 8, 26])
    r = 5
    rng = f"'Fuel and expenses'!$B$5:$B${last_ex}"
    kind = f"'Fuel and expenses'!$D$5:$D${last_ex}"
    for v in vehicles:
        # mileage for the period: lowest reading at its start, highest at its end, from trips and fill-ups
        reads = [t["miles_out"] for t in trips if t["vehicle_id"] == v["id"] and t["miles_out"] is not None]
        reads += [t["miles_in"] for t in trips if t["vehicle_id"] == v["id"] and t["miles_in"] is not None]
        reads += [x["odometer"] for x in exps if x["vehicle_id"] == v["id"] and x["odometer"] is not None]
        name = f'"{v["name"]}"'
        sumif = lambda col, k=None: (f"SUMIFS('Fuel and expenses'!${col}$5:${col}${last_ex},{rng},{name}"
                                     + (f",{kind},\"{k}\"" if k else "") + ")") if exps else "0"
        row = [v["name"], " ".join(x for x in (v["year"], v["make"], v["model"]) if x), v["plate"], v["unit_no"], v["fuel_type"],
               min(reads) if reads else None, max(reads) if reads else None,
               f"=IF(AND(ISNUMBER(F{r}),ISNUMBER(G{r})),G{r}-F{r},0)",
               f"={sumif('G', 'Fuel')}", f"={sumif('I', 'Fuel')}", f"={sumif('I', 'Car wash')}",
               f"={sumif('I')}-J{r}-K{r}", f"=J{r}+K{r}+L{r}",
               f"=IF(I{r}>0,H{r}/I{r},\"\")", f"=IF(H{r}>0,M{r}/H{r},\"\")",
               (f"=COUNTIFS({rng},{name},{kind},\"Fuel\")" if exps else 0),
               "\n".join(x for x in (v["custodian"], v["custodian_phone"]) if x)]
        for c, val in enumerate(row, 1):
            cell = sm.cell(row=r, column=c, value=val)
            cell.border = BOX
            cell.alignment = Alignment(vertical="center", wrap_text=c in (1, 2, 17))
        for c, fmt in ((6, MILES), (7, MILES), (8, MILES), (9, GAL), (10, MONEY), (11, MONEY), (12, MONEY), (13, MONEY), (14, RATIO), (15, MONEY)):
            sm.cell(row=r, column=c).number_format = fmt
        sm.cell(row=r, column=1).font = Font(bold=True)
        r += 1
    first, last = 5, r - 1
    sm.cell(row=r, column=1, value="All vehicles").font = Font(bold=True)
    for c in (8, 9, 10, 11, 12, 13, 16):
        col = get_column_letter(c)
        sm.cell(row=r, column=c, value=f"=SUM({col}{first}:{col}{last})" if vehicles else 0)
    sm.cell(row=r, column=14, value=f'=IF(I{r}>0,H{r}/I{r},"")')
    sm.cell(row=r, column=15, value=f'=IF(H{r}>0,M{r}/H{r},"")')
    for c, fmt in ((8, MILES), (9, GAL), (10, MONEY), (11, MONEY), (12, MONEY), (13, MONEY), (14, RATIO), (15, MONEY)):
        sm.cell(row=r, column=c).number_format = fmt
    for c in range(1, len(scols) + 1):
        cell = sm.cell(row=r, column=c)
        cell.fill, cell.border, cell.font = TOT_FILL, BOX, Font(bold=True)
    r += 2
    sm.cell(row=r, column=1, value="Mileage start and end are the lowest and highest odometer readings recorded in the period "
                                       "(trips and fill-ups). Gallons include liters converted. MPG = miles driven ÷ gallons.").font = Font(italic=True, size=9, color="666666")
    _page(sm, 4)

    out = io.BytesIO()
    wb.save(out)
    return out.getvalue()
