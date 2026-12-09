#!/usr/bin/env python3
"""On-demand deterministic local extractor for PDF, DOCX, XLSX, PPTX, and image optimization.
Invoked only when reading binary Office/PDF/large image files; zero resident process.
"""
import base64
import io
import json
import re
import sys
import zipfile
import xml.etree.ElementTree as ET
from pathlib import Path

MAX_ZIP_UNCOMPRESSED = 48 * 1024 * 1024
MAX_FILE_BYTES = 25 * 1024 * 1024


def check_zip_safe(raw: bytes):
    with zipfile.ZipFile(io.BytesIO(raw)) as zf:
        total = sum(info.file_size for info in zf.infolist())
        if total > MAX_ZIP_UNCOMPRESSED:
            raise ValueError("压缩文档解压体积超过 48 MB 上限")


def extract_pdf(path: Path, start_page: int, max_pages: int):
    from pypdf import PdfReader
    raw = path.read_bytes()
    if len(raw) > MAX_FILE_BYTES:
        raise ValueError("PDF 文件超过 25 MB 上限")
    reader = PdfReader(io.BytesIO(raw))
    if reader.is_encrypted:
        raise ValueError("暂不支持加密 PDF，请先解密或改用原文件下载")
    total_pages = len(reader.pages)
    if total_pages == 0:
        return {"format": "pdf", "total_pages": 0, "start_page": 1, "end_page": 0, "text": "", "likely_scanned": False}
    s = max(1, min(start_page, total_pages))
    e = min(total_pages, s + max(1, min(max_pages, 30)) - 1)
    chunks = []
    non_ws = 0
    for idx in range(s - 1, e):
        txt = (reader.pages[idx].extract_text() or "").strip()
        non_ws += len(re.sub(r"\s+", "", txt))
        chunks.append(f"--- Page {idx + 1} / {total_pages} ---\n{txt}")
    pages_read = e - s + 1
    avg_chars = non_ws / max(1, pages_read)
    return {
        "format": "pdf",
        "total_pages": total_pages,
        "start_page": s,
        "end_page": e,
        "next_start_page": e + 1 if e < total_pages else None,
        "likely_scanned": avg_chars < 35,
        "text": "\n\n".join(chunks),
    }


def extract_docx(path: Path):
    from docx import Document
    raw = path.read_bytes()
    if len(raw) > MAX_FILE_BYTES:
        raise ValueError("DOCX 文件超过 25 MB 上限")
    check_zip_safe(raw)
    doc = Document(io.BytesIO(raw))
    lines = []
    for p in doc.paragraphs:
        t = p.text.strip()
        if not t:
            continue
        style = (p.style.name if p.style else "") or ""
        if style.startswith("Heading "):
            lvl = re.sub(r"[^0-9]", "", style)
            prefix = "#" * max(1, min(6, int(lvl) if lvl else 2))
            lines.append(f"{prefix} {t}")
        else:
            lines.append(t)
    for tbl in doc.tables:
        rows = []
        for row in tbl.rows:
            cells = [re.sub(r"\s+", " ", c.text.strip()).replace("|", "\\|") for c in row.cells]
            rows.append("| " + " | ".join(cells) + " |")
        if rows:
            sep = "| " + " | ".join(["---"] * len(tbl.rows[0].cells)) + " |"
            lines.append("\n".join([rows[0], sep, *rows[1:]]))
    return {"format": "docx", "text": "\n\n".join(lines)}


def col_index(cell_ref: str) -> int:
    letters = re.sub(r"[^A-Za-z]", "", cell_ref or "")
    idx = 0
    for ch in letters.upper():
        idx = idx * 26 + (ord(ch) - ord("A") + 1)
    return max(0, idx - 1)


def extract_xlsx(path: Path, max_rows: int = 120):
    raw = path.read_bytes()
    if len(raw) > MAX_FILE_BYTES:
        raise ValueError("XLSX 文件超过 25 MB 上限")
    check_zip_safe(raw)
    with zipfile.ZipFile(io.BytesIO(raw)) as zf:
        names = set(zf.namelist())
        shared = []
        if "xl/sharedStrings.xml" in names:
            root = ET.fromstring(zf.read("xl/sharedStrings.xml"))
            shared = ["".join(si.itertext()) for si in root.findall("{*}si")]
        sheet_names = []
        if "xl/workbook.xml" in names:
            wb = ET.fromstring(zf.read("xl/workbook.xml"))
            sheet_names = [s.attrib.get("name", f"Sheet{i+1}") for i, s in enumerate(wb.findall(".//{*}sheet"))]
        sheet_files = sorted(
            [n for n in names if re.match(r"^xl/worksheets/sheet\d+\.xml$", n)],
            key=lambda n: int(re.search(r"(\d+)", n).group(1)),
        )
        sections = []
        for idx, sf in enumerate(sheet_files[:12]):
            title = sheet_names[idx] if idx < len(sheet_names) else f"Sheet{idx + 1}"
            ws = ET.fromstring(zf.read(sf))
            all_rows = ws.findall(".//{*}sheetData/{*}row")
            md_rows = []
            max_cols = 0
            parsed_rows = []
            for row in all_rows[:max_rows]:
                row_map = {}
                for c in row.findall("{*}c"):
                    ci = col_index(c.attrib.get("r", ""))
                    t_attr = c.attrib.get("t", "")
                    val = ""
                    if t_attr == "inlineStr":
                        val = "".join(c.itertext())
                    else:
                        v = c.find("{*}v")
                        if v is not None and v.text is not None:
                            if t_attr == "s":
                                si = int(v.text)
                                val = shared[si] if 0 <= si < len(shared) else v.text
                            else:
                                val = v.text
                    row_map[ci] = re.sub(r"\s+", " ", val.strip()).replace("|", "\\|")
                    max_cols = max(max_cols, ci + 1)
                parsed_rows.append(row_map)
            max_cols = min(max_cols, 30)
            for row_map in parsed_rows:
                vals = [row_map.get(c, "") for c in range(max_cols)]
                if any(vals):
                    md_rows.append("| " + " | ".join(vals) + " |")
            if md_rows:
                sep = "| " + " | ".join(["---"] * max_cols) + " |"
                body = "\n".join([md_rows[0], sep, *md_rows[1:]])
                note = f"\n\n*(仅展示前 {max_rows} 行，共 {len(all_rows)} 行)*" if len(all_rows) > max_rows else ""
                sections.append(f"## {title}\n\n{body}{note}")
        return {"format": "xlsx", "sheets": len(sheet_files), "text": "\n\n".join(sections)}


def extract_pptx(path: Path):
    raw = path.read_bytes()
    if len(raw) > MAX_FILE_BYTES:
        raise ValueError("PPTX 文件超过 25 MB 上限")
    check_zip_safe(raw)
    with zipfile.ZipFile(io.BytesIO(raw)) as zf:
        names = set(zf.namelist())
        slides = sorted(
            [n for n in names if re.match(r"^ppt/slides/slide\d+\.xml$", n)],
            key=lambda n: int(re.search(r"(\d+)", n).group(1)),
        )
        sections = []
        for s in slides[:80]:
            num = int(re.search(r"(\d+)", s).group(1))
            root = ET.fromstring(zf.read(s))
            texts = [t.text.strip() for t in root.findall(".//{*}t") if t.text and t.text.strip()]
            note_file = f"ppt/notesSlides/notesSlide{num}.xml"
            notes = []
            if note_file in names:
                nroot = ET.fromstring(zf.read(note_file))
                notes = [t.text.strip() for t in nroot.findall(".//{*}t") if t.text and t.text.strip()]
            block = f"## Slide {num}\n" + "\n".join(texts)
            if notes:
                block += "\n\n> Notes: " + " ".join(notes)
            sections.append(block)
        return {"format": "pptx", "slides": len(slides), "text": "\n\n".join(sections)}


def optimize_image(path: Path, max_dim: int = 1600, quality: int = 84, force_webp: bool = False):
    from PIL import Image
    with Image.open(path) as im:
        orig_w, orig_h = im.size
        im.thumbnail((max_dim, max_dim))
        out_w, out_h = im.size
        buf = io.BytesIO()
        use_png = (not force_webp) and im.mode in ("RGBA", "LA", "P") and path.suffix.lower() == ".png" and (out_w * out_h <= 1_200_000)
        if not use_png:
            if im.mode not in ("RGB", "RGBA"):
                im = im.convert("RGB")
            im.save(buf, format="WEBP", quality=max(40, min(95, quality)))
            mime = "image/webp"
        else:
            im.save(buf, format="PNG", optimize=True)
            mime = "image/png"
        data = buf.getvalue()
        return {
            "format": "image",
            "mime_type": mime,
            "width": out_w,
            "height": out_h,
            "original_width": orig_w,
            "original_height": orig_h,
            "bytes": len(data),
            "base64": base64.b64encode(data).decode("ascii"),
        }


def main():
    if len(sys.argv) < 3:
        raise ValueError("Usage: doc-extract.py <mode> <path> [args...]")
    mode = sys.argv[1].lower()
    path = Path(sys.argv[2])
    if mode == "image":
        max_dim = int(sys.argv[3]) if len(sys.argv) > 3 else 1600
        quality = int(sys.argv[4]) if len(sys.argv) > 4 else 84
        force_webp = (sys.argv[5] == "webp") if len(sys.argv) > 5 else False
        res = optimize_image(path, max_dim, quality, force_webp)
    elif mode == "pdf":
        sp = int(sys.argv[3]) if len(sys.argv) > 3 else 1
        mp = int(sys.argv[4]) if len(sys.argv) > 4 else 10
        res = extract_pdf(path, sp, mp)
    elif mode == "docx":
        res = extract_docx(path)
    elif mode == "xlsx":
        mr = int(sys.argv[3]) if len(sys.argv) > 3 else 120
        res = extract_xlsx(path, mr)
    elif mode == "pptx":
        res = extract_pptx(path)
    else:
        raise ValueError(f"Unsupported mode: {mode}")
    sys.stdout.write(json.dumps(res, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        sys.stderr.write(str(exc))
        sys.exit(1)
