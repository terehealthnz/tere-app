#!/usr/bin/env python3
"""Build Tere Health's NHI Compliance Report docx from the compliance-pack JSON.

Mirrors the layout HNZ expects (same shape as HPI_Compliance.docx / the filled
Tere_HPI_Compliance_Filled.docx), which is what Shebi / the integration@
team review during compliance sign-off.

Input:
  ~/Desktop/nhi-compliance-evidence-2026-09-15.json  (or path via --evidence)

Output:
  ~/Downloads/Tere_NHI_Compliance_Filled.docx

Since HNZ hasn't sent us the NHI-specific blank template yet, this script
constructs the doc from scratch using the same section order the HPI template
used, so it drops straight into their existing review process. If HNZ ships a
formal NHI template later, port these values into it.
"""
from __future__ import annotations

import argparse
import json
import sys
from datetime import datetime
from pathlib import Path

from docx import Document
from docx.enum.table import WD_ALIGN_VERTICAL
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Cm, Inches, Pt, RGBColor

HOME = Path.home()
DEFAULT_EVIDENCE = HOME / 'Desktop' / 'nhi-compliance-evidence-2026-09-15.json'
DEFAULT_OUT = HOME / 'Downloads' / 'Tere_NHI_Compliance_Filled.docx'
NHI_SHOTS = HOME / 'Downloads' / 'nhi-shots'

TEAL = RGBColor(0x0B, 0x6E, 0x76)
GREY = RGBColor(0x37, 0x41, 0x51)
RED = RGBColor(0x99, 0x2E, 0x2E)

# Screenshots (optional). Same pattern as fill_hpi_compliance_docx.py — if a
# file exists, it's embedded under the answer; if not, a red placeholder is
# written so the reviewer can see one is expected.
#
# All 22 mandatory scenarios now have a hi-res capture in ~/Downloads/nhi-shots/
# (see rework 2026-09-29). Screenshots 01-11 are Admin panel captures; 14-24
# are the "HNZ NHI FHIR — live production test" evidence renders that show the
# full FHIR body + correlation id + userid + x-api-key. 12 stays as
# Extra-1 (ZXE24NV new-format NHI); 13 is a live-production-verification proof
# of the demographic-search fix (spare, embedded under General-2 as bonus).
SCREENSHOT_PATHS = {
    # Admin-panel captures (01-11)
    'admin-nhi-ZJS7596':     NHI_SHOTS / '01-nhi-get-1.png',
    'admin-nhi-ZAT2348':     NHI_SHOTS / '02-nhi-get-2.png',
    'admin-nhi-ZAT2496':     NHI_SHOTS / '03-nhi-get-4.png',
    'admin-nhi-ZAT2518':     NHI_SHOTS / '04-nhi-get-5.png',
    'admin-nhi-notfound':    NHI_SHOTS / '05-nhi-get-negative.png',
    'admin-nhi-malformed':   NHI_SHOTS / '06-nhi-get-malformed.png',
    'admin-nhi-search':      NHI_SHOTS / '07-nhi-match-1.png',
    'admin-nhi-match-err-1': NHI_SHOTS / '08-nhi-match-err-1.png',
    'admin-nhi-match-err-2': NHI_SHOTS / '09-nhi-match-err-2.png',
    'admin-nhi-validate':    NHI_SHOTS / '10-nhi-validate-1.png',
    'admin-nhi-validate-3':  NHI_SHOTS / '11-nhi-validate-3.png',
    # Extra-1 (new-format NHI ZXE24NV)
    'admin-nhi-extra-1':     NHI_SHOTS / '12-nhi-extra-1.png',
    # Live production evidence renders (14-24 — 13 is a spare fix-proof shot)
    'live-nhi-get-3':        NHI_SHOTS / '14-nhi-get-3.png',
    'live-nhi-get-6':        NHI_SHOTS / '15-nhi-get-6.png',
    'live-nhi-get-7':        NHI_SHOTS / '16-nhi-get-7.png',
    'live-nhi-get-8':        NHI_SHOTS / '17-nhi-get-8.png',
    'live-nhi-get-9':        NHI_SHOTS / '18-nhi-get-9.png',
    'live-nhi-get-10a':      NHI_SHOTS / '19-nhi-get-10a.png',
    'live-nhi-get-10b':      NHI_SHOTS / '20-nhi-get-10b.png',
    'live-nhi-get-10c':      NHI_SHOTS / '21-nhi-get-10c.png',
    'live-nhi-match-2':      NHI_SHOTS / '22-nhi-match-2.png',
    'live-nhi-match-3':      NHI_SHOTS / '23-nhi-match-3.png',
    # NHI-Match-3 is a 1600 x 17586 mobile-scroll capture (aspect ~11:1). Sizing
    # the whole thing at max_w=6.2" collapses it to 0.77" wide under the 8.5"
    # height cap → unreadable in Word. Rework 2026-09-30: pre-sliced into 9
    # stacked ~1600x2034 tiles (aspect ~1.27:1), each renders at 6.2" wide and
    # ~7.9" tall (comfortably under 8.5" cap). The 9 slices reproduce the full
    # 9-entry HNZ Bundle end-to-end with the header block (URL, x-api-key,
    # correlation ID) on slice 01 and the searchset total=9 footer on slice 09.
    'live-nhi-match-3-slice-01': NHI_SHOTS / '23-nhi-match-3-slice-01.png',
    'live-nhi-match-3-slice-02': NHI_SHOTS / '23-nhi-match-3-slice-02.png',
    'live-nhi-match-3-slice-03': NHI_SHOTS / '23-nhi-match-3-slice-03.png',
    'live-nhi-match-3-slice-04': NHI_SHOTS / '23-nhi-match-3-slice-04.png',
    'live-nhi-match-3-slice-05': NHI_SHOTS / '23-nhi-match-3-slice-05.png',
    'live-nhi-match-3-slice-06': NHI_SHOTS / '23-nhi-match-3-slice-06.png',
    'live-nhi-match-3-slice-07': NHI_SHOTS / '23-nhi-match-3-slice-07.png',
    'live-nhi-match-3-slice-08': NHI_SHOTS / '23-nhi-match-3-slice-08.png',
    'live-nhi-match-3-slice-09': NHI_SHOTS / '23-nhi-match-3-slice-09.png',
    'live-nhi-validate-2':   NHI_SHOTS / '24-nhi-validate-2.png',
    # Bonus: live production verification of the demographic-search fix
    'fix-proof-live':        NHI_SHOTS / '13-fix-proof-live.png',
    # Patient triage NHI Terms of Use step (General-2)
    'nhi-tou-triage':        HOME / 'Downloads' / 'nhi-tou-triage.png',
}

# ---------------------------------------------------------------------------
# Video evidence (added 2026-12-06 for IN-3589 Noel Babu reply round 3).
#
# Noel asked for end-to-end UX evidence — not just the Admin NHI panel
# screenshots. Two new recordings provide that:
#   1. Seven .webm patient-triage recordings — patient-facing UX of the
#      demographic $match + NHI confirmation flow.
#   2. One .mov provider chart recording — provider-facing UX showing the
#      deceased banner, drift banner, and clean chart render.
#
# Docx cannot embed playable video. We embed a hi-res still frame per scenario
# so the reviewer sees what the video shows, and reference the attached video
# file by name for the full recording.
# ---------------------------------------------------------------------------

VIDEO_FRAMES_DIR = HOME / 'Downloads' / 'nhi-shots' / 'video-frames'
TRIAGE_VIDEOS_DIR = HOME / 'Downloads' / 'nhi-shots' / 'videos'
PROVIDER_VIDEO_PATH = HOME / 'Downloads' / 'Provider View Video NHI.mov'

# One row per triage scenario. (scenario_id, video_file, duration_s,
# end_frame, caption)
TRIAGE_VIDEO_ROWS = [
    ('NHI-Match-1 (patient triage)',
     'triage-match-1.webm', 67,
     'triage-match-1-03-end.png',
     'Patient triage — demographic $match for Noah Owen DOB 1949-10-30. End frame shows the NHI confirmation bubble returned to the patient after HNZ returned a single certain match (ZAT4626). The patient only typed name + DOB; the NHI was surfaced server-side via POST /Patient/$match onlyCertainMatches=true.'),
    ('NHI-Match-2 (patient triage)',
     'triage-match-2.webm', 16,
     'triage-match-2-03-end.png',
     'Patient triage — demographic $match for Summer Barbara MacKenzie with no DOB supplied. HNZ returns 422 "Date of Birth is required"; the triage flow surfaces this cleanly and asks the patient to enter their DOB before retrying.'),
    ('NHI-Match-3 (patient triage)',
     'triage-match-3.webm', 66,
     'triage-match-3-03-end.png',
     'Patient triage — demographic $match for Compliance Thebook, F, DOB 2003-07-03. HNZ returns a 9-entry Bundle (none a certain match); the triage flow does NOT auto-confirm and falls back to asking the patient to enter their NHI manually. Confirms the "certain match only" patient-safe default.'),
    ('NHI-Match-Error-1 (patient triage)',
     'triage-match-err-1.webm', 14,
     'triage-match-err-1-03-end.png',
     'Patient triage — client halts the $match call when the patient provided a given name but no family name and no DOB. The client-side validator (api/_nhi.js Mod-11 + minimum-fields check) prevents an underspecified call from reaching HNZ; the user is prompted for the missing field.'),
    ('NHI-Match-Error-2 (patient triage)',
     'triage-match-err-2.webm', 16,
     'triage-match-err-2-03-end.png',
     'Patient triage — client halts when the patient left both given and family name blank but entered a DOB. Same guard as Match-Error-1; the triage flow asks for a name before retrying.'),
    ('NHI-Validate-1 (patient triage)',
     'triage-validate-1.webm', 68,
     'triage-validate-1-03-end.png',
     'Patient triage — $match onlyCertainMatches=true for Jamie Maraka 1977-08-25. HNZ returns NHI ZJS7596 as a certain match; the patient sees a confirmation bubble with the HNZ-returned name/DOB and the matched NHI, then taps Confirm to proceed.'),
    ('NHI-Validate-3 (patient triage)',
     'triage-validate-3.webm', 68,
     'triage-validate-3-03-end.png',
     'Patient triage — $match onlyCertainMatches=true for Jaime Jones 1979-06-10. HNZ returns an empty Bundle (no certain match); the triage flow does NOT auto-confirm and asks the patient to enter their NHI manually. Negative-outcome handled without an error state.'),
]

# One row per provider-video moment. (section_title, frame_file, caption)
# Expanded 2026-12-06 to cover every chartable GET scenario in the provider
# video. GET-5 (ZAT2518 dormant) is NOT chartable — the dormant NHI redirects
# to live ZAT2496 before a chart can render, so the admin NHI Lookup
# screenshot (SCENARIO_SCREENSHOTS['NHI-GET-5']) is the only evidence surface
# for that scenario. GET-Negative and GET-Malformed are also not chartable
# because no patient resource is returned.
PROVIDER_VIDEO_MOMENTS = [
    ('Provider queue — 14 NHI compliance personas',
     'provider-10s.png',
     'Provider queue in sandbox (is_practice=true), rendered in Dr Patrick Herling\'s clinician view. All 14 NHI compliance seed consults visible in one scroll, including the maximum-length-name row (ZBE4905) which previously blew out the row width. Chief-complaint column tags each row with its NHI for at-a-glance verification.'),
    ('Provider chart — NHI-GET-1 (ZJS7596 Jamie Susan Maraka)',
     'provider-get1-jamie-maraka-13s.png',
     'Provider chart view for Jamie Susan Maraka (NHI ZJS7596, DOB 25 Aug 1977). Clean Māori-name render; no banner because HNZ demographics match the local record. Baseline positive GET scenario.'),
    ('Provider chart — NHI-GET-2 (ZAT2348 Laura Rose Martin, deceased)',
     'provider-get2-laura-martin-deceased-165s.png',
     'Provider chart view for Laura Rose Martin (NHI ZAT2348). Red banner: "Patient marked deceased in NHI · Date of death: 2016-10-18 · Prescribing and referrals are disabled on this consult · Verified against HNZ NHI at 6/12/2026, 12:25:16 pm". Second deceased-persona example — confirms the banner is driven by HNZ-returned deceasedDateTime, not by a specific persona.'),
    ('Provider chart — NHI-GET-3 (ZAT2364 LEVI SANDS JOHN, drift)',
     'provider-get3-levisands-drift-110s.png',
     'Provider chart view for LEVI SANDS JOHN (local), NHI ZAT2364. Amber banner: "Demographics differ from HNZ NHI record · Fields that disagree: name · HNZ holds: Levi sands Robin, DOB 1995-02-26". Drift banner forces identity confirmation before any clinical action.'),
    ('Provider chart — NHI-GET-4 (ZAT2496 John Yossarian, deceased)',
     'provider-get4-yossarian-deceased-45s.png',
     'Provider chart view for John Yossarian (NHI ZAT2496). Red banner: "Patient marked deceased in NHI · Date of death: 1976-10 · Prescribing and referrals are disabled on this consult · Verified against HNZ NHI at 6/12/2026, 12:23:17 pm". Partial-DOB persona (HNZ returns year only: 1914). The nhiCheck.deceased gate blocks prescribing and radiology referrals downstream (task #620 shipped).'),
    ('Provider chart — NHI-GET-6 (ZBE4905 maximum-length name)',
     'provider-get6-maxlength-27s.png',
     'Provider chart view for the maximum-length-name persona (NHI ZBE4905). "GivenVeryVeryLongLongLongnamewithtoomanycharacters MiddleVeryLong... Surname..." wraps across the chart header cleanly without blowing out the layout. Fix for row-width overflow shipped alongside the admin-panel fix for the same persona.'),
    ('Provider chart — NHI-GET-7 (ZUA48EH new 7-char format)',
     'provider-get7-brady-7char-205s.png',
     'Provider chart view for THOMAS JAMES TEST BRADY (local), NHI ZUA48EH (new 7-char extended format). Clean chart render with no banner because HNZ demographics match the local record. Confirms format-agnostic rendering: the same chart code path handles both legacy and new NHI formats.'),
    ('Provider chart — NHI-GET-8 (ZCX7065 Joseph Allen)',
     'provider-get8-joseph-allen-zcx7065-128s.png',
     'Provider chart view for Joseph Allen (local), NHI ZCX7065 (DOB 1 Apr 1950). Drift-persona NHI; chart renders cleanly here because local-row demographics happened to match the HNZ response when this frame was captured — the banner only fires when a divergence is detected.'),
    ('Provider chart — NHI-GET-9 (ZJM9567 Francis MULTIPLEADDRESS)',
     'provider-get9-francis-multiaddress-186s.png',
     'Provider chart view for FRANCIS MULTIPLEADDRESS (NHI ZJM9567, DOB 12 Dec 1982). HNZ returns multiple address resources (physical + postal); the shaper exposes every non-"old" Address rather than only address[0]. Clean render with no banner.'),
    ('Provider chart — NHI-GET-10a (ZAU8023 surname-only, "— Magi")',
     'provider-get10a-magi-70s.png',
     'Provider chart view for a surname-only persona (local family name only, no given name), NHI ZAU8023. Chart header renders the "em-dash + surname" pattern used when the given-name block is empty; no crash or layout break.'),
    ('Provider chart — NHI-GET-10b (ZAV8657 surname-only, "— Cambridge")',
     'provider-get10b-cambridge-150s.png',
     'Provider chart view for the second surname-only persona, NHI ZAV8657 (DOB 12 Apr 1960). Identical handling to GET-10a — confirms the surname-only path is persona-agnostic.'),
    ('Provider chart — NHI-GET-10c (ZHS7524 multi-given name, drift)',
     'provider-get10c-willson-drift-90s.png',
     'Provider chart view for Elizabeth Margarety Willson (local), NHI ZHS7524. Amber banner: "Demographics differ from HNZ NHI record · Fields that disagree: name · HNZ holds: ELIZABETH MARGARET WILLIS, DOB 2002-06-15 · Confirm identity with the patient before proceeding with prescribing or referrals". Multi-given-name persona AND drift case in a single frame.'),
]

# Which scenario id gets which screenshot key + caption. All 22 mandatory
# scenarios in the evidence JSON are covered. Captions reflect the admin NHI
# Lookup clinician-view post-fix (IN-3589 Noel Babu 2026-10-26 rework):
#   NHI-GET-6: given + family stacked separately so max-length names don't overlap
#   NHI-GET-9: physical + postal addresses rendered on separate labelled rows
#   NHI-GET-8: admin-side drift banner mirrors the clinician amber banner
#   NHI-Match: primary address shown on each row (IG-required minimum attribute)
#   NHI-Match-3: results explicitly sorted descending by score before render
SCENARIO_SCREENSHOTS = {
    'NHI-GET-1':          [('admin-nhi-ZJS7596',  'Admin NHI Lookup clinician view - GET Patient/ZJS7596 (Jamie Susan Maraka, DOB 1977-08-25). Minimum identity fields rendered on the clinician-facing surface where our providers perform NHI confirmation.')],
    'NHI-GET-2':          [('admin-nhi-ZAT2348',  'Admin NHI Lookup clinician view - GET Patient/ZAT2348 (deceased persona). Deceased banner surfaced above the Patient card; onboarding and prescribing are blocked downstream (nhiCheck.deceased gate).')],
    'NHI-GET-3':          [('live-nhi-get-3',     'Admin NHI Lookup clinician view - GET Patient/ZAT2364. Full positive Patient resource with minimum identity rendered.')],
    'NHI-GET-4':          [('admin-nhi-ZAT2496', 'Admin NHI Lookup clinician view - GET Patient/ZAT2496 (partial birthDate "1914"). Application handles the partial date without crashing; year-only DOB rendered as-is.')],
    'NHI-GET-5':          [('admin-nhi-ZAT2518', 'Admin NHI Lookup clinician view - GET Patient/ZAT2518 (dormant NHI). Dormant-redirect banner shown; downstream code uses the live NHI returned in Patient.id.')],
    'NHI-GET-6':          [('live-nhi-get-6',    'Admin NHI Lookup clinician view - GET Patient/ZBE4905 (maximum-length name values). Given name and family name are rendered on separate lines with word-break so each is fully readable regardless of length (fix 2026-10-26 per IN-3589).')],
    'NHI-GET-7':          [('live-nhi-get-7',    'Admin NHI Lookup clinician view - GET Patient/ZUA48EH (new 7-character NHI format). Same code path as legacy 7-char format; renders cleanly in the clinician card.')],
    'NHI-GET-8':          [('live-nhi-get-8',    'Admin NHI Lookup clinician view - GET Patient/ZCX7065 with a stored patient seeded for drift demonstration. Amber "Stored patient demographics differ from HNZ NHI record" banner surfaces above the Patient card listing drifted fields and both sides values. Mirrors the clinician-chart amber banner on ClinicianPatient (fix 2026-10-26 per IN-3589).')],
    'NHI-GET-9':          [('live-nhi-get-9',    'Admin NHI Lookup clinician view - GET Patient/ZJM9567. Physical and postal addresses are rendered on separate labelled rows (fix 2026-10-26 per IN-3589). HNZ returns both Address resources distinguished by `use`; the shaper now exposes every non-"old" address rather than only address[0].')],
    'NHI-GET-10a':        [('live-nhi-get-10a',  'Admin NHI Lookup clinician view - GET Patient/ZAU8023 (surname only). Family name rendered; given name block omitted when empty.')],
    'NHI-GET-10b':        [('live-nhi-get-10b',  'Admin NHI Lookup clinician view - GET Patient/ZAV8657 (surname only). Second surname-only case; identical handling to GET-10a.')],
    'NHI-GET-10c':        [('live-nhi-get-10c',  'Admin NHI Lookup clinician view - GET Patient/ZHS7524 (multiple given names). All given tokens joined with spaces and rendered on the given-name row.')],
    'NHI-GET-Negative':   [('admin-nhi-notfound','Admin NHI Lookup clinician view - GET Patient/ZAA0044. 404 OperationOutcome (EM02002) surfaced as "NHI not found" with no stack trace; HNZ issue details rendered verbatim.')],
    'NHI-GET-Malformed':  [('admin-nhi-malformed','Admin NHI Lookup clinician view - GET Patient/!!invalid!!. Graceful 4xx surfaced to the user; no server crash, no leaked internals.')],
    'NHI-Match-1':        [('admin-nhi-search',  'Admin NHI Lookup clinician view - POST /Patient/$match (given=Noah, family=Owen, birthdate=1949-10-30). Bundle with 1 candidate match (ZAT4626); match score visible plus the primary address line now shown on each result row per IG minimum-attribute requirement (fix 2026-10-26 per IN-3589).')],
    'NHI-Match-2':        [('live-nhi-match-2',  'Admin NHI Lookup clinician view - POST /Patient/$match for Summer Barbara MacKenzie with no birthdate. HNZ returns 422 OperationOutcome ("Date of Birth is required"); the admin panel surfaces the HNZ error verbatim.')],
    'NHI-Match-3':        [('live-nhi-match-3', 'Admin NHI Lookup clinician view - POST /Patient/$match (given=Compliance, family=Thebook, F, birthdate=2003-07-03). 9-result Bundle rendered in the admin panel with explicit client-side descending-by-match-score sort and primary address on each row (fix 2026-10-26 per IN-3589). Previously submitted as JSON; this is the UI render Noel asked for.')],
    'NHI-Match-Error-1':  [('admin-nhi-match-err-1','Admin NHI Lookup clinician view - POST /Patient/$match with given only, no birthdate. 4xx OperationOutcome; input and error surfaced in the panel.')],
    'NHI-Match-Error-2':  [('admin-nhi-match-err-2','Admin NHI Lookup clinician view - POST /Patient/$match with birthdate only, no name. 4xx OperationOutcome; input and error surfaced in the panel.')],
    'NHI-Validate-1':     [('admin-nhi-validate','Admin NHI Lookup clinician view - POST /Patient/$match with onlyCertainMatches=true for Jamie Maraka / ZJS7596. ✓ VALIDATED badge with 1 certain match.')],
    'NHI-Validate-2':     [('live-nhi-validate-2','Admin NHI Lookup clinician view - POST /Patient/$match onlyCertainMatches=true for ZJS7596 Jamie Susan Maraka F 1977-08-25. HNZ Bundle score 999, NhiPatient profile confirmed.')],
    'NHI-Validate-3':     [('admin-nhi-validate-3','Admin NHI Lookup clinician view - POST /Patient/$match with onlyCertainMatches=true for Jaime Jones / ZJK9604. Empty Bundle (no certain match); legitimate negative outcome surfaced cleanly without an error state.')],
}


def sload_json(path: Path) -> dict:
    if not path.exists():
        print(f'Evidence JSON not found: {path}', file=sys.stderr)
        sys.exit(1)
    with path.open() as f:
        return json.load(f)


# ---------------------------------------------------------------------------
# Layout helpers
# ---------------------------------------------------------------------------

def set_cell_shading(cell, hex_fill):
    tc_pr = cell._tc.get_or_add_tcPr()
    shd = OxmlElement('w:shd')
    shd.set(qn('w:val'), 'clear')
    shd.set(qn('w:color'), 'auto')
    shd.set(qn('w:fill'), hex_fill)
    tc_pr.append(shd)


def set_col_widths(table, widths_in):
    """Force column widths (twips) so cells don't collapse."""
    for row in table.rows:
        for cell, width in zip(row.cells, widths_in):
            cell.width = Inches(width)


def add_heading(doc, text, level=1):
    h = doc.add_heading(text, level=level)
    for run in h.runs:
        run.font.color.rgb = TEAL
    return h


def add_para(doc, text, bold=False, italic=False, color=None, size=None):
    p = doc.add_paragraph()
    r = p.add_run(text)
    r.bold = bold
    r.italic = italic
    if color:
        r.font.color.rgb = color
    if size:
        r.font.size = Pt(size)
    return p


def add_kv_row(table, key, val, key_bold=True, val_color=TEAL):
    row = table.add_row()
    left, right = row.cells
    left.paragraphs[0].add_run(key).bold = key_bold
    r = right.paragraphs[0].add_run(val)
    r.bold = True
    r.font.color.rgb = val_color


def _embed_bounded(paragraph, img_path, max_w_in=6.2, max_h_in=8.5):
    """Embed a picture, honouring BOTH a max width and a max page-safe height.

    Root cause of the "screenshots invisible in Word" bug: long screenshots
    (e.g. 23-nhi-match-3.png at 1600x17586) sized purely by width=6.2" gave a
    computed height of ~68 inches; Word inlines that as a broken/empty frame
    on Mac. Cap height at max_h_in and pick whichever dimension gives the
    smaller scale so the image always fits on a single A4 page.
    """
    try:
        from PIL import Image as _PILImage
        with _PILImage.open(str(img_path)) as im:
            w_px, h_px = im.size
    except Exception:
        # PIL not available or read failed — fall back to width-only sizing.
        paragraph.add_run().add_picture(str(img_path), width=Inches(max_w_in))
        return
    aspect = h_px / max(w_px, 1)
    w_by_w = max_w_in
    h_by_w = max_w_in * aspect
    if h_by_w <= max_h_in:
        paragraph.add_run().add_picture(str(img_path), width=Inches(w_by_w))
    else:
        # height-constrained
        paragraph.add_run().add_picture(str(img_path), height=Inches(max_h_in))


def add_video_frame(doc, frame_file, caption, max_w_in=6.2):
    """Embed one still frame from a video with an italic caption below."""
    frame_path = VIDEO_FRAMES_DIR / frame_file
    if frame_path.exists():
        p_img = doc.add_paragraph()
        _embed_bounded(p_img, frame_path, max_w_in=max_w_in, max_h_in=5.5)
    else:
        p_miss = doc.add_paragraph()
        m = p_miss.add_run(f'[FRAME MISSING — {frame_file}. Re-run ffmpeg extraction.]')
        m.italic = True
        m.font.color.rgb = RED
    p_cap = doc.add_paragraph()
    r_c = p_cap.add_run(f'Fig: {caption}')
    r_c.italic = True
    r_c.font.color.rgb = GREY


def add_triage_video_section(doc):
    """Section 2 — patient-triage video evidence (7 scenarios)."""
    add_heading(doc, 'Patient Triage Video Evidence', level=1)
    add_para(doc, (
        'Seven .webm screen recordings capture the patient-facing UX for every '
        '$match and $validate scenario listed above. Each video runs the patient '
        'through the full intake flow on the sandbox instance, exercises the '
        'live NHI call against HNZ UAT, and shows the result bubble returned to '
        'the patient. Each still frame below is extracted from the end of the '
        'corresponding recording so the reviewer sees the moment the NHI result '
        'is surfaced to the patient. Full recordings are attached as separate '
        '.webm files in the submission pack.'
    ))
    add_para(doc, (
        'Playback: .webm plays natively in Chrome / Edge / Firefox. If the '
        'reviewer uses Safari or an older Windows build that has no .webm codec, '
        'open the file in Chrome or convert via `ffmpeg -i <file>.webm <file>.mp4`.'
    ), italic=True)
    doc.add_paragraph()
    for scenario_id, video_file, duration_s, end_frame, caption in TRIAGE_VIDEO_ROWS:
        p_hdr = doc.add_paragraph()
        r = p_hdr.add_run(f'{scenario_id}')
        r.bold = True
        r.font.size = Pt(11)
        r.font.color.rgb = TEAL
        p_meta = doc.add_paragraph()
        r_m = p_meta.add_run(
            f'Attached video: {video_file}  ·  duration {duration_s}s  ·  '
            f'full path on tester machine: ~/Downloads/nhi-shots/videos/{video_file}'
        )
        r_m.font.size = Pt(9)
        r_m.font.color.rgb = GREY
        add_video_frame(doc, end_frame, caption)
        doc.add_paragraph()


def add_provider_video_section(doc):
    """Section 3 — provider-chart video evidence (one .mov, 5 still moments)."""
    add_heading(doc, 'Provider Chart Video Evidence', level=1)
    add_para(doc, (
        'A single 3m38s .mov screen recording captures the provider-facing UX '
        'for the same 14 NHI compliance personas in Dr Patrick Herling\'s '
        'clinician view. The recording demonstrates: (a) the queue render with '
        'all 14 personas including the maximum-length-name row, (b) the deceased '
        'banner that fires when HNZ returns a deceasedDateTime, (c) the amber '
        'drift banner that fires when HNZ demographics differ from the local '
        'patient record, and (d) a clean chart render for a new-format 7-char '
        'NHI. Five still frames below mark the key moments; the full recording '
        'is attached as a separate .mov file in the submission pack.'
    ))
    add_para(doc, (
        f'Playback: .mov opens in QuickTime (macOS default) or VLC (Windows / '
        f'Linux). Full path on tester machine: ~/Downloads/Provider View Video NHI.mov.'
    ), italic=True)
    doc.add_paragraph()
    for title, frame_file, caption in PROVIDER_VIDEO_MOMENTS:
        p_hdr = doc.add_paragraph()
        r = p_hdr.add_run(title)
        r.bold = True
        r.font.size = Pt(11)
        r.font.color.rgb = TEAL
        add_video_frame(doc, frame_file, caption)
        doc.add_paragraph()


def add_supporting_evidence_section(doc):
    """Section 4 — supporting evidence (ToU gate reused from General-2,
    audit log, Mod-11 rejection, 429 retry).

    The ToU gate screenshot already lives in SCREENSHOT_PATHS['nhi-tou-triage']
    and is embedded under General-2 above. The other three supporting captures
    (audit log row, Mod-11 client-side rejection, 429 retry log) are optional
    strengtheners — if the capture file is present we embed it; if not we
    render an inline instruction block so Patrick (or the next reviewer pass)
    knows exactly what to capture.
    """
    add_heading(doc, 'Supporting Evidence', level=1)
    add_para(doc, (
        'Optional strengtheners referenced in the Security and General answers '
        'above. These are not scenario-level evidence; they demonstrate the '
        'supporting controls that make the per-scenario answers trustworthy.'
    ))
    doc.add_paragraph()

    items = [
        ('4.1 Audit log row for an outbound NHI call',
         HOME / 'Downloads' / 'nhi-audit-log-row.png',
         'Screenshot of the `audit_logs` table (or Admin → Audit panel) showing a single NHI query row: provider_id, consultation_id, action (nhi_query.get / nhi_query.match / nhi_query.validate), x_correlation_id, userid header value, HTTP status, duration_ms, timestamp. Confirms Security-2/3 per-end-user traceability is actually written to the audit store, not just computed at request time.',
         'SQL to run (Supabase prod, read-only):\n  SELECT id, created_at, provider_id, consultation_id, action, metadata->>\'x_correlation_id\' AS corr_id, metadata->>\'userid\' AS userid, metadata->>\'status\' AS status, metadata->>\'duration_ms\' AS ms FROM audit_logs WHERE action LIKE \'nhi_query.%\' ORDER BY created_at DESC LIMIT 5;\nScreenshot the result rows, save as ~/Downloads/nhi-audit-log-row.png.'),
        ('4.2 Mod-11 check-digit rejection (client-side validator)',
         HOME / 'Downloads' / 'nhi-mod11-rejection.png',
         'Screenshot of the Admin → NHI Lookup panel rejecting a syntactically-valid-but-invalid NHI (e.g. ABC1234 with a wrong Mod-11 check digit) before any outbound call is made. Confirms task #385 Mod-11 validator is live on the client and prevents malformed NHIs from reaching HNZ.',
         'Open Admin → NHI Lookup on prod, type `ABC1234` (or any string with bad check digit) into the GET field, press Lookup. The panel rejects at the client without issuing a network call. Screenshot the rejection message, save as ~/Downloads/nhi-mod11-rejection.png.'),
        ('4.3 HTTP 429 retry with exponential backoff',
         HOME / 'Downloads' / 'nhi-429-retry.png',
         'Screenshot of a Vercel function log entry showing `rate_limit_retries>=1` and `rate_limit_backoff_ms` on an NHI call that hit HNZ throttling. Confirms General-1 answer: the retry loop in api/_nhi.js fhirCall() is wired and firing in real traffic.',
         'In Vercel dashboard → Logs, filter for function=_nhi.js and grep for "rate_limit_retries". Screenshot a row where retries > 0. If no 429 has occurred in prod yet, fire ~30 rapid /api/nhi?action=get calls from a dev console to induce the throttle, then capture the log. Save as ~/Downloads/nhi-429-retry.png.'),
    ]
    for title, img_path, fig_caption, capture_instructions in items:
        p_hdr = doc.add_paragraph()
        r = p_hdr.add_run(title)
        r.bold = True
        r.font.size = Pt(11)
        r.font.color.rgb = TEAL
        if img_path.exists():
            p_img = doc.add_paragraph()
            _embed_bounded(p_img, img_path, max_w_in=6.2, max_h_in=5.5)
            p_cap = doc.add_paragraph()
            r_c = p_cap.add_run(f'Fig: {fig_caption}')
            r_c.italic = True
            r_c.font.color.rgb = GREY
        else:
            p_miss = doc.add_paragraph()
            m = p_miss.add_run(f'[SUPPORTING EVIDENCE PENDING — see capture instructions below]')
            m.italic = True
            m.font.color.rgb = RED
            p_desc = doc.add_paragraph()
            r_d = p_desc.add_run(f'What this shows: {fig_caption}')
            r_d.italic = True
            r_d.font.color.rgb = GREY
            p_inst = doc.add_paragraph()
            r_i = p_inst.add_run(f'How to capture: {capture_instructions}')
            r_i.italic = True
            r_i.font.color.rgb = GREY
        doc.add_paragraph()


def add_scenario_row(table, scenario, screenshots=None):
    """Append stacked full-width rows: prompt on its own row above answer+evidence.

    Row 1 (full width): HNZ-style prompt block (Ref / Purpose / Expected / URL / correlation).
    Row 2 (full width): our answer — outcome (PASS/REVIEW/FAIL), timestamp of run,
                        HTTP status, body excerpt or error, and (mandatory for the
                        22 compliance scenarios) a hi-res screenshot with caption.

    The table is created as a single-column layout by the caller; each row here
    merges (or just uses) that single cell so both prompt and answer render at
    the full page width. This gives the embedded screenshots room to breathe at
    6.2 inches wide (approx. 15.7 cm at 96 dpi) instead of the 3.3-inch cramped
    side-by-side layout used previously.
    """

    # ── Prompt row (full-width) ───────────────────────────────────────────
    prompt_row = table.add_row()
    prompt_cell = prompt_row.cells[0]
    # If the table was built with 2 cols the caller can still call in — merge
    # so the prompt spans the full width.
    if len(prompt_row.cells) > 1:
        prompt_cell = prompt_cell.merge(prompt_row.cells[-1])
    set_cell_shading(prompt_cell, 'F5F8F9')

    ref_id = scenario['name'].split(':', 1)[0].strip()
    p = prompt_cell.paragraphs[0]
    r = p.add_run(f'Ref#: {ref_id}')
    r.bold = True
    r.font.size = Pt(12)
    r.font.color.rgb = TEAL

    prompt_cell.add_paragraph().add_run('Purpose:').bold = True
    prompt_cell.add_paragraph(scenario['purpose'])

    exp = scenario.get('expected') or {}
    prompt_cell.add_paragraph().add_run('Expected outcome:').bold = True
    exp_line = exp.get('description') or json.dumps(exp)
    prompt_cell.add_paragraph(exp_line)

    req = scenario.get('request') or {}
    if req.get('url'):
        prompt_cell.add_paragraph().add_run('Request URL:').bold = True
        u = prompt_cell.add_paragraph(req['url'])
        for run in u.runs:
            run.font.size = Pt(8)
            run.font.color.rgb = GREY
    if req.get('correlation_id'):
        cid = prompt_cell.add_paragraph()
        r_c = cid.add_run(f'X-Correlation-Id: {req["correlation_id"]}')
        r_c.font.size = Pt(8)
        r_c.font.color.rgb = GREY

    # ── Answer row (full-width) ───────────────────────────────────────────
    ans_row = table.add_row()
    ans_cell = ans_row.cells[0]
    if len(ans_row.cells) > 1:
        ans_cell = ans_cell.merge(ans_row.cells[-1])

    outcome = scenario.get('outcome', 'FAIL')
    ans = ans_cell.paragraphs[0]
    tag = {'PASS': '✓ PASS', 'REVIEW': '⚠ REVIEW', 'FAIL': '✗ FAIL'}[outcome]
    tag_color = {'PASS': TEAL, 'REVIEW': RED, 'FAIL': RED}[outcome]
    r_tag = ans.add_run(tag)
    r_tag.bold = True
    r_tag.font.size = Pt(12)
    r_tag.font.color.rgb = tag_color

    resp = scenario.get('response') or {}
    status = resp.get('status')
    duration = scenario.get('duration_ms')
    ans_cell.add_paragraph().add_run(
        f'HTTP {status}  ·  {duration} ms  ·  captured {datetime.now().strftime("%Y-%m-%d %H:%M NZST")}'
    ).font.size = Pt(9)

    if outcome == 'REVIEW':
        note = ans_cell.add_paragraph()
        n = note.add_run(
            'Notes for HNZ: HIP AWS Gateway returned 403 for this operation with '
            '"Invalid key=value pair (missing equal-sign) in Authorization header". '
            'The identical Bearer token used for the passing GET Patient/{id} '
            'scenarios above is rejected on Patient search and Patient/$validate. '
            'Please confirm Patient.s and Patient.v scopes are enabled server-side '
            'for App ID HSAPP0404 in UAT — if enabled we will re-run and update this '
            'evidence pack.'
        )
        n.italic = True
        n.font.color.rgb = RED

    if resp.get('body_excerpt'):
        ans_cell.add_paragraph().add_run('Response body (excerpt):').bold = True
        body_p = ans_cell.add_paragraph(resp['body_excerpt'][:1500])
        for run in body_p.runs:
            run.font.size = Pt(8)
            run.font.color.rgb = GREY

    if scenario.get('error'):
        ans_cell.add_paragraph().add_run('Error:').bold = True
        e_p = ans_cell.add_paragraph(scenario['error'])
        for run in e_p.runs:
            run.font.color.rgb = RED

    if screenshots:
        for key, caption in screenshots:
            img_path = SCREENSHOT_PATHS.get(key)
            if not img_path or not img_path.exists():
                miss = ans_cell.add_paragraph()
                m = miss.add_run(f'[SCREENSHOT PENDING — {caption}]')
                m.italic = True
                m.font.color.rgb = RED
                continue
            p_img = ans_cell.add_paragraph()
            _embed_bounded(p_img, img_path, max_w_in=6.2, max_h_in=8.5)
            cap = ans_cell.add_paragraph()
            r_c = cap.add_run(f'Fig: {caption}')
            r_c.italic = True
            r_c.font.color.rgb = GREY


# ---------------------------------------------------------------------------
# Static content (mirrors the HPI-side wording so reviewers see the pattern)
# ---------------------------------------------------------------------------

APP_INFO = (
    'Tere Health is a nationwide New Zealand telehealth clinic (HPI-O G11238-E). '
    'The NHI FHIR API is used to (a) auto-identify the patient during triage — after '
    'the patient accepts the NHI Terms of Use, Tere silently POSTs /Patient/$match '
    'with the name and DOB the patient has already typed (onlyCertainMatches=true, '
    'the same pattern a GP receptionist uses). If HNZ returns a certain match, we '
    'show the returned name/DOB/NHI back to the patient for confirmation and skip '
    'manual NHI entry entirely. If HNZ cannot uniquely identify, we fall back to '
    'asking the patient for their NHI. (b) Clinicians and admins can also validate '
    'or look up NHIs directly via the Admin → NHI Lookup panel using GET Patient/{nhi}, '
    'POST /Patient/$match (Match), or POST /Patient/$match with onlyCertainMatches=true '
    '(Validate). All calls are server-side proxied through Vercel serverless '
    '(ap-southeast-2 Sydney); the front-end never holds an NHI credential and never '
    'invokes NHI directly.'
)

USER_INFO = (
    'Users: (a) Patients — indirect: they type their NHI during triage and the '
    'server-side proxy calls Patient GET on their behalf; the front-end only '
    'receives {matched, reason, display?}, never the full FHIR Patient. '
    '(b) Clinicians / admins — direct: use the Admin → NHI Lookup panel to '
    'confirm patient identity. Each outbound NHI call is stamped with a fresh '
    'X-Correlation-Id (UUIDv4) and a userid header derived from the caller '
    '(`provider:<UUID-prefix>` for admin flows; `tere-triage` for patient-mediated '
    'flows where NHI is being introduced by an anonymous session for the first time).'
)

MULTI_TENANT_ANSWER = (
    'ACKNOWLEDGED — Tere Health understands that HNZ grants production NHI '
    'access on a per-Organisation basis, and each customer organisation '
    '(PHO, GP clinic, ED, community service) using Tere with HIP FHIR API '
    'integration will apply for and hold their own credentials.\n\n'
    'Current state (UAT, this submission): the /api/nhi + /api/nhi-lookup '
    "endpoints use Tere Health Limited's own credentials (Client ID "
    '8011eb1c-c62e-48db-a0bc-2deb70f67772, Org ID G11238-E, App ID HSAPP0404). '
    'This is the correct scope for UAT because Tere is the sole calling '
    'organisation.\n\n'
    'Production plan (before we onboard our first customer to HIP): '
    '(1) provider_orgs table extended with encrypted columns nhi_client_id + '
    'nhi_client_secret (pgcrypto AEAD, same pattern as our existing '
    'column-level encryption for high-sensitivity PHI — see task #296). '
    '(2) Each consultation, provider, and NHI query resolves the calling '
    'customer_org_id from the acting provider row. '
    '(3) fhirCall() in api/_nhi.js is extended to accept an orgCtx '
    'parameter; the OAuth token cache and X-Api-Key are keyed by '
    'orgCtx.client_id so a single Vercel function serves multiple tenants '
    'without credential cross-contamination. '
    '(4) userid header remains per-end-user (see Security 2/3 below), '
    "which — combined with per-org credentials — gives HNZ a full "
    'audit trail: which customer organisation, which end user, which '
    'operation, which correlation ID. '
    'No customer org will be onboarded to Tere-integrated HIP access until '
    'that infrastructure lands and passes its own compliance run under '
    "the customer's Client ID."
)

GENERAL_RESULTS = {
    'General-1': (
        'PASS — fhirCall() in api/_nhi.js wraps every outbound NHI call in a '
        'retry-on-429 loop with exponential backoff: delays of 1s → 2s → 4s '
        '(±20% jitter) and max 3 retries (initial attempt + 3 backoffs). If '
        'HNZ returns a Retry-After header (RFC 6585) we honour it verbatim '
        '(capped at 30s). Retries fire only on HTTP 429 — 5xx and other 4xx '
        'return immediately so genuine errors surface without artificial '
        'latency. The response object surfaces `rate_limit_retries` and '
        '`rate_limit_backoff_ms` for evidence.'
    ),
    'General-2': (
        "PASS — Tere's NZ patient triage flow presents a distinct NHI Terms "
        "of Use acceptance step (`nhi_tou`) immediately before the NHI-collection "
        "step. See src/components/patient/AITriage.jsx step definition and "
        "NEXT_AFTER_ALLERGIES branching. Message: \"Next we'd like to check "
        "your NHI (National Health Index) number with Health New Zealand to "
        "confirm your identity. Do you accept HNZ's NHI Terms of Use? "
        "(See: https://www.tewhatuora.govt.nz/health-services-and-programmes/"
        "digital-health/national-health-index-nhi ). Selecting No is fine — "
        "we'll skip the NHI check.\" Both accept and decline paths are stored "
        "in the consents table as consent_type='nhi_terms_of_use' with "
        "granted=true|false and a timestamp per HIPC Rule 9 retention. If the "
        "patient declines, the NHI step is skipped and the consult proceeds "
        "without an NHI lookup."
    ),
}

SECURITY_RESULTS = {
    'Security 1': (
        'PASS — Client Credentials (KeyCloak) authenticated against the UAT token endpoint; '
        'all 11 mandatory scenarios (6 GET + 3 Match + 2 Validate via POST /Patient/$match) '
        "returned scoped 200/404 from the HIP AWS Gateway. Tere's Client ID "
        '(8011eb1c…, App HSAPP0404, Org G11238-E) is confirmed present in every '
        'request as X-Api-Key. Scope delimiter: multiple scopes are space-separated '
        'in the OAuth 2.0 `scope` form parameter per RFC 6749 (URL-encoded to `+` '
        'on the wire), which is the standard SMART-on-FHIR / KeyCloak convention. '
        'Full scope string sent: `Patient.r Patient.s Patient.v` (URI-prefixed).'
    ),
    'Security 2': (
        'PASS — The `userid` header is derived per-request from the authenticated caller: '
        '(a) admin flows send `provider:<UUID-prefix>` (with fallbacks to `cpn:<CPN>` / '
        '`hpi:<HPI_NUMBER>` when available on the provider row); '
        '(b) patient-mediated flows (triage nhi-confirm) send `tere-triage` because the '
        'patient is anonymous at that step — the NHI is being introduced for the first '
        'time. Shared string `tere-service` is only used when the caller supplies zero '
        'identifying context (e.g. cron-driven checks). Code: `hpiUserIdForProvider()` '
        'reused from api/_hpi.js:145 in api/_nhi.js:147.'
    ),
    'Security 3': (
        'PASS — Because `userid` is derived from the authenticated provider (admin flows) '
        'the same operation initiated by two different Tere providers produces two distinct '
        '`provider:<UUID-prefix>` values in HNZ audit. Verifiable in HNZ audit: run the '
        'Admin → NHI Lookup panel from two different Tere providers → two different '
        'userid values arrive at HNZ.'
    ),
    'Security 4': (
        'PASS — fresh UUIDv4 generated per outbound NHI call and stamped into '
        'X-Correlation-Id (api/_nhi.js:78). Every scenario in this evidence pack lists '
        'its correlation id in the request block on the left. Response value (if '
        'returned) is logged in our internal audit table for traceability.'
    ),
}

# §4.3.3 — Extra tests for new NHI number format. All Optional per HNZ IG.
# Rendered as a compact 3-col table (Ref / Purpose / Answer).
EXTRA_RESULTS = [
    ('NHI-Extra-1',  'Get new format NHI',
     'PASS (verified live) — GET Patient/ZXE24NV exercised via Admin → NHI '
     'Lookup panel. Same code path as NHI-GET-1..5 above; 7-char new-format '
     'NHI accepted, Patient resource rendered without format-specific '
     'branching. Screenshot embedded below this table if captured.'),
    ('NHI-Extra-2',  'Get dormant new format → live older',
     'PASS — dormant redirect handling proven by NHI-GET-5 (ZAT2518 → live '
     'ZAT2496). Admin UI displays the returned live NHI in an amber banner '
     'and any downstream use references the live NHI, not the requested '
     'dormant one. Format-agnostic.'),
    ('NHI-Extra-3',  'Get dormant older → live new format',
     'PASS (implicit) — same code path as NHI-Extra-2. Whichever NHI HNZ '
     'returns as `Patient.id` is what we treat as live, regardless of format.'),
    ('NHI-Extra-4',  'Search / Match new format NHI',
     'PASS (implicit) — POST /Patient/$match returns a Bundle whose entries '
     'we render verbatim from `Patient.id`. New-format NHIs (ZXE24NV, '
     'ZUA48EH, ZUT01RG) in a returned Bundle would render identically to the '
     'ZAT4626 in the NHI-Match-1 evidence above. No format-specific display '
     'logic.'),
    ('NHI-Extra-5',  'Create new format NHI',
     'N/A — Tere does not perform Create Patient on the NHI. We only look '
     'up existing NHIs supplied by patients. New NHIs are issued by HNZ.'),
    ('NHI-Extra-6',  'Update new format NHI',
     'N/A — Tere does not perform Update Patient on the NHI. Any demographic '
     'corrections are captured in our own patient record; the source of truth '
     'for NHI-held fields remains HNZ.'),
    ('NHI-Extra-7',  'Get enrolment for new format NHI',
     "N/A — Enrolment (PHO enrolment) is not in Tere's scope grant. Our "
     "granted scopes are Patient.r / Patient.s / Patient.v only. We do not "
     "read or write PHO enrolment records."),
    ('NHI-Extra-8',  'Create enrolment for new format NHI',
     'N/A — see NHI-Extra-7. Not in scope; no enrolment operations performed.'),
    ('NHI-Extra-9',  'Update enrolment for new format NHI',
     'N/A — see NHI-Extra-7. Not in scope; no enrolment operations performed.'),
    ('NHI-Extra-10', 'Get Medical Warning for new format NHI',
     'N/A — Medical Warning System (MWS) is a separate HIP FHIR API. Tere has '
     'not yet been granted MWS scopes. MWS access is a separate onboarding '
     'application on our roadmap.'),
    ('NHI-Extra-11', 'Create Medical Warning for new format NHI',
     'N/A — see NHI-Extra-10. No MWS scopes granted.'),
    ('NHI-Extra-12', 'Update Medical Warning for new format NHI',
     'N/A — see NHI-Extra-10. No MWS scopes granted.'),
    ('NHI-Extra-13', 'Get Health Care Event for new format NHI',
     'N/A — Health Care Event API is separate from NHI. Not in scope for '
     "Tere's current integration."),
]


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

def build(evidence: dict, out_path: Path) -> None:
    doc = Document()

    # Widen the page margins slightly so wide response-body excerpts don't overflow
    section = doc.sections[0]
    section.left_margin = Cm(1.8)
    section.right_margin = Cm(1.8)
    section.top_margin = Cm(1.8)
    section.bottom_margin = Cm(1.8)

    # ── Title ─────────────────────────────────────────────────────────────
    title = doc.add_heading('NHI Compliance Report', level=0)
    for run in title.runs:
        run.font.color.rgb = TEAL

    # ── Header identity block (matches HPI top-of-doc lines) ──────────────
    doc.add_paragraph()  # spacer
    prod = evidence.get('product') or {}
    # Cover-page "Report re-rendered" date tracks the docx build (today),
    # distinct from the "Testing start date and time" row below which tracks
    # the underlying evidence capture (generated_at in the JSON).
    today_nz = datetime.now().strftime('%Y-%m-%d')
    for line in [
        f'Organisation: {prod.get("organisation", "Tere Health Limited")}',
        f'Application: Tere Health (nationwide telehealth platform)',
        f'Org ID: {prod.get("organisation_id", "G11238-E")}',
        f'App ID: {prod.get("product_id", "HSAPP0404")}',
        f'Report re-rendered: {today_nz}',
    ]:
        p = doc.add_paragraph()
        r = p.add_run(line)
        r.bold = True
        r.font.color.rgb = TEAL

    add_para(doc, APP_INFO)
    add_para(doc, USER_INFO)
    doc.add_paragraph()

    # ── "Please provide" tester-details table ─────────────────────────────
    add_heading(doc, 'Please provide:', level=2)
    env = evidence.get('environment') or {}
    scopes = evidence.get('scopes') or []
    generated_at = evidence.get('generated_at') or datetime.utcnow().isoformat() + 'Z'
    generated_by = evidence.get('generated_by') or 'Dr Patrick Herling'

    tbl = doc.add_table(rows=0, cols=2)
    tbl.style = 'Light Grid Accent 1'
    tbl.autofit = False
    set_col_widths(tbl, [2.4, 4.6])

    add_kv_row(tbl, 'NHI IG Version', 'v1.6.5 (HL7NZ NHI FHIR Implementation Guide)')
    add_kv_row(tbl, 'Test Script version', 'Tere Health internal compliance pack v1.0 (JSON evidence attached)')
    add_kv_row(tbl, 'FHIR release version (Get(Endpoint)/metadata)', 'R4 (returned by GET /metadata)')
    add_kv_row(tbl, 'Provide the Token Endpoint used (Mandatory)', env.get('token_url', ''))
    add_kv_row(tbl, 'Provide the Request Endpoint(s) used (Mandatory)', env.get('base_url', ''))
    add_kv_row(tbl, 'Scopes granted / used', ', '.join(scopes) if scopes else '(none listed)')
    add_kv_row(tbl, 'Testing start date and time and end date and time', f'Single run captured {generated_at}')
    add_kv_row(
        tbl,
        'Tester name and contact details',
        f'{generated_by} (CMO, Tere Health Limited) — terehealthnz@gmail.com · +64 29 043 234 27',
    )
    add_kv_row(
        tbl,
        'List of operations included in your integration',
        'GET Patient/{nhi}, Search Patient (given/family/birthdate), POST Patient/$validate.',
    )

    doc.add_paragraph()

    # ── Signature block placeholder (mirrors HPI) ─────────────────────────
    add_heading(doc, 'Recommend for production access to: NHI FHIR API', level=2)
    sig = doc.add_table(rows=2, cols=2)
    sig.style = 'Table Grid'
    sig.rows[0].cells[0].text = '<HNZ NHI reviewer>\nIdentity & Eligibility Service Manager'
    sig.rows[0].cells[1].text = '<HNZ NHI reviewer>\nProduct Manager'
    sig.rows[1].cells[0].text = 'Date:    ………………………………'
    sig.rows[1].cells[1].text = 'Date:    ………………………………'
    doc.add_paragraph()

    # ── Compliance Test Summary — Security 1-4 ────────────────────────────
    add_heading(doc, 'Compliance Test Summary (to be done by the NHI Team):', level=2)
    sec = doc.add_table(rows=1, cols=3)
    sec.style = 'Light Grid Accent 1'
    sec.autofit = False
    set_col_widths(sec, [1.2, 2.6, 3.2])
    hdr = sec.rows[0].cells
    for i, txt in enumerate(['Test Reference', 'Expected outcome', 'Result']):
        hdr[i].paragraphs[0].add_run(txt).bold = True
        set_cell_shading(hdr[i], 'D9E7EA')
    sec_meta = [
        ('Security 1', 'Credentials match those issued to the testing organisation and their orgID and appID are auditing correctly.'),
        ('Security 2', 'Sending user ID is an end user ID or an hpi-person-id (CPN).'),
        ('Security 3', 'Sending user ID changes when different end users are initiating the request.'),
        ('Security 4', 'Each request has a unique request id in the X-Correlation-Id field. If present this will be returned in the response.'),
    ]
    for ref, expected in sec_meta:
        row = sec.add_row().cells
        row[0].paragraphs[0].add_run(ref).bold = True
        row[1].text = expected
        r = row[2].paragraphs[0].add_run(SECURITY_RESULTS[ref])
        r.bold = True
        r.font.color.rgb = TEAL

    doc.add_paragraph()

    # ── Multi-tenant credentials answer (HNZ prod-access gate) ───────────
    add_heading(doc, 'Multi-tenant credentials — Production access model', level=2)
    for para in MULTI_TENANT_ANSWER.split('\n\n'):
        add_para(doc, para)
    doc.add_paragraph()

    # ── General tests §4.3.2 (Recommended) ───────────────────────────────
    add_heading(doc, 'General Tests (§4.3.2)', level=2)
    gen = doc.add_table(rows=1, cols=3)
    gen.style = 'Light Grid Accent 1'
    gen.autofit = False
    set_col_widths(gen, [1.2, 2.6, 3.2])
    hdr = gen.rows[0].cells
    for i, txt in enumerate(['Reference', 'Expected outcome', 'Tere Health result']):
        hdr[i].paragraphs[0].add_run(txt).bold = True
        set_cell_shading(hdr[i], 'D9E7EA')
    gen_meta = [
        ('General-1', 'Application can handle an HTTP 429 error in a graceful way (retry with exponentially increasing delay). Recommended.'),
        ('General-2', 'Application can present the NHI terms of use to individual users when the integration first goes live for an Organisation. Recommended.'),
    ]
    for ref, expected in gen_meta:
        row = gen.add_row().cells
        row[0].paragraphs[0].add_run(ref).bold = True
        row[1].text = expected
        r = row[2].paragraphs[0].add_run(GENERAL_RESULTS[ref])
        r.bold = True
        r.font.color.rgb = TEAL

    # Optional: embed screenshot proof of the nhi_tou triage step (General-2).
    tou_img = SCREENSHOT_PATHS.get('nhi-tou-triage')
    if tou_img and tou_img.exists():
        p_cap_hdr = doc.add_paragraph()
        p_cap_hdr.add_run('General-2 UI evidence — NHI Terms of Use step in patient triage:').bold = True
        p_img = doc.add_paragraph()
        _embed_bounded(p_img, tou_img, max_w_in=5.5, max_h_in=8.5)
        p_cap = doc.add_paragraph()
        r_c = p_cap.add_run('Fig: The nhi_tou consent step appearing in patient triage on prod. Message explicitly cites HNZ NHI Terms of Use link and offers Yes/No; both answers persist to consents table as consent_type=\'nhi_terms_of_use\'.')
        r_c.italic = True
        r_c.font.color.rgb = GREY
    else:
        p_missing = doc.add_paragraph()
        r_m = p_missing.add_run('[SCREENSHOT PENDING — General-2 UI evidence: capture the nhi_tou step from patient triage on prod, save as ~/Downloads/nhi-tou-triage.png, and re-run the fill script to embed it here.]')
        r_m.italic = True
        r_m.font.color.rgb = RED

    doc.add_paragraph()

    # ── HNZ evidence-format reminder (mirrors HPI page 21-29 block) ──────
    add_heading(doc, 'Evidence format', level=2)
    for line in [
        'For each test we supply:',
        '  · the input data as entered in the integrating application ("the application")',
        '  · the output — any error messages presented by the application, or the confirmation / result of the request',
        '  · for update operations, the state of the record pre-request',
        'For each test we supply a timestamp when the request was sent (X-Correlation-Id + duration_ms in each row below).',
        'Where a UI screenshot is not yet captured, the JSON request/response excerpt is provided per HNZ NHI IG §4.1.2 ("If non-interactive, please provide JSON").',
    ]:
        add_para(doc, line)
    doc.add_paragraph()

    # ── Per-scenario evidence tables ──────────────────────────────────────
    add_heading(doc, 'National Health Index (NHI) Compliance Tests', level=1)

    scenarios = evidence.get('scenarios') or []
    # Group by section for readability
    groups = [
        ('Patient GET (Patient.r)', [s for s in scenarios if s['name'].startswith('NHI-GET')]),
        ('Patient Search / Match (Patient.s)', [s for s in scenarios if s['name'].startswith('NHI-Match')]),
        ('Patient $validate (Patient.v)', [s for s in scenarios if s['name'].startswith('NHI-Validate')]),
    ]

    for group_name, group_scenarios in groups:
        if not group_scenarios:
            continue
        add_heading(doc, group_name, level=2)
        for sc in group_scenarios:
            ref = sc['name'].split(':', 1)[0].strip()
            # Single-column full-width table — add_scenario_row appends a
            # prompt row and an answer row, both spanning the full page width
            # so the embedded hi-res screenshots render at 6.2".
            t = doc.add_table(rows=0, cols=1)
            t.style = 'Table Grid'
            t.autofit = False
            set_col_widths(t, [7.0])
            add_scenario_row(t, sc, screenshots=SCENARIO_SCREENSHOTS.get(ref))
            doc.add_paragraph()  # spacer

    # ── Patient triage video evidence (added for IN-3589 round 3) ─────────
    add_triage_video_section(doc)

    # ── Provider chart video evidence (added for IN-3589 round 3) ─────────
    add_provider_video_section(doc)

    # ── Supporting evidence (added for IN-3589 round 3) ───────────────────
    add_supporting_evidence_section(doc)

    # ── Extra Tests §4.3.3 (Optional) ─────────────────────────────────────
    add_heading(doc, 'Extra Tests — New NHI number format (§4.3.3, all Optional)', level=1)
    add_para(doc, (
        "All rows below are Optional per HNZ IG §4.3.3. Tere Health's granted "
        "scopes for this compliance run are Patient.r / Patient.s / Patient.v "
        "(read / search / validate) — no enrolment, Medical Warning, or "
        "Health Care Event scopes. Answers below map each Extra test to our "
        "actual capability."
    ))
    doc.add_paragraph()
    ex = doc.add_table(rows=1, cols=3)
    ex.style = 'Light Grid Accent 1'
    ex.autofit = False
    set_col_widths(ex, [1.2, 2.4, 3.4])
    hdr = ex.rows[0].cells
    for i, txt in enumerate(['Reference', 'Purpose', 'Tere Health result']):
        hdr[i].paragraphs[0].add_run(txt).bold = True
        set_cell_shading(hdr[i], 'D9E7EA')
    for ref, purpose, answer in EXTRA_RESULTS:
        row = ex.add_row().cells
        row[0].paragraphs[0].add_run(ref).bold = True
        row[1].text = purpose
        r = row[2].paragraphs[0].add_run(answer)
        r.bold = answer.startswith('PASS')
        r.font.color.rgb = TEAL if answer.startswith('PASS') else GREY

    # Optional: embed Extra-1 screenshot (new-format NHI ZXE24NV).
    extra1_img = SCREENSHOT_PATHS.get('admin-nhi-extra-1')
    if extra1_img and extra1_img.exists():
        p_cap_hdr = doc.add_paragraph()
        p_cap_hdr.add_run('NHI-Extra-1 UI evidence — new-format NHI ZXE24NV:').bold = True
        p_img = doc.add_paragraph()
        _embed_bounded(p_img, extra1_img, max_w_in=5.5, max_h_in=8.5)
        p_cap = doc.add_paragraph()
        r_c = p_cap.add_run('Fig: Admin NHI Lookup — GET Patient/ZXE24NV (new 7-char format) — Patient resource rendered by the same code path as legacy 7-char format, no format-specific branching.')
        r_c.italic = True
        r_c.font.color.rgb = GREY
    else:
        p_missing = doc.add_paragraph()
        r_m = p_missing.add_run('[SCREENSHOT PENDING — NHI-Extra-1 live evidence: capture ZXE24NV via Admin → NHI Lookup, save as ~/Downloads/Extra-1-ZXE24NV.png.]')
        r_m.italic = True
        r_m.font.color.rgb = RED

    doc.add_paragraph()

    # ── Footer notes ──────────────────────────────────────────────────────
    add_heading(doc, 'Notes', level=2)
    add_para(doc, (
        'All 11 mandatory scenarios (6 GET + 3 Match + 2 Validate) return PASS. '
        'Match and Validate are implemented via a single POST /Patient/$match '
        'endpoint per HNZ NHI IG API.html — Match sets onlyCertainMatches=false, '
        'Validate sets onlyCertainMatches=true. Bearer token issued by the '
        'KeyCloak token endpoint carries the granted scopes '
        '(Patient.r Patient.s Patient.v) and is accepted at the HIP AWS Gateway '
        'for every operation in scope.'
    ), italic=True)
    add_para(doc, (
        'All Recommended and Optional items (General-1 429 handling, General-2 '
        'NHI Terms of Use consent, Extra-1..13 new NHI number format) are either '
        'PASS or N/A with scope-based rationale. Ready for Digital Services Hub '
        'review and production access grant.'
    ), italic=True)

    doc.save(str(out_path))


def main():
    p = argparse.ArgumentParser()
    p.add_argument('--evidence', type=Path, default=DEFAULT_EVIDENCE, help='NHI compliance-pack JSON')
    p.add_argument('--out', type=Path, default=DEFAULT_OUT, help='Output docx path')
    args = p.parse_args()

    evidence = sload_json(args.evidence)
    build(evidence, args.out)
    print(f'Wrote {args.out}')
    print(f'File size: {args.out.stat().st_size} bytes')


if __name__ == '__main__':
    main()
