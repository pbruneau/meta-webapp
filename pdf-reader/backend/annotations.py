"""Highlight annotations written into PDF files as incremental updates.

The original bytes are never rewritten: every change is appended after them, and
the file is then replaced atomically.
"""

from __future__ import annotations

import logging
import os
import re
import stat
import tempfile
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Sequence

from pypdf import PdfReader, PdfWriter
from pypdf.generic import (
    ArrayObject,
    DecodedStreamObject,
    DictionaryObject,
    FloatObject,
    IndirectObject,
    NameObject,
    NumberObject,
    TextStringObject,
)


HIGHLIGHT_COLOR = (1.0, 0.85, 0.0)
PRINT_FLAG = 4
ANNOTATION_ID = re.compile(r"(\d+)R(\d*)")

logger = logging.getLogger(__name__)


class AnnotationError(Exception):
    status = 422


class InvalidPage(AnnotationError):
    status = 400


class AnnotationNotFound(AnnotationError):
    status = 404


class AnnotationNotEditable(AnnotationError):
    status = 409


class UnreadablePdf(AnnotationError):
    status = 422


def _pdf_date() -> str:
    return datetime.now(timezone.utc).strftime("D:%Y%m%d%H%M%S+00'00'")


def _page(document: PdfReader | PdfWriter, page_number: int) -> Any:
    if not 1 <= page_number <= len(document.pages):
        raise InvalidPage("pageNumber is beyond the last page of the PDF")
    return document.pages[page_number - 1]


def _page_annotations(page: Any) -> ArrayObject:
    annotations = page.get("/Annots")
    annotations = annotations.get_object() if annotations is not None else None
    return annotations if isinstance(annotations, ArrayObject) else ArrayObject()


def _key(reference: IndirectObject) -> tuple[int, int]:
    return reference.idnum, reference.generation


def _find_highlight(
    page: Any, annotation_id: str
) -> tuple[IndirectObject, DictionaryObject]:
    # PDF.js ids are "57R", or "57R2" for a non-zero generation. Annotations
    # stored directly in the page array have no object number and another format.
    match = ANNOTATION_ID.fullmatch(annotation_id)
    if match is None:
        raise AnnotationNotEditable("This annotation cannot be modified")
    wanted = int(match[1]), int(match[2] or 0)
    for entry in _page_annotations(page):
        if isinstance(entry, IndirectObject) and _key(entry) == wanted:
            annotation = entry.get_object()
            if annotation.get("/Subtype") != "/Highlight":
                raise AnnotationNotEditable("This annotation is not a highlight")
            return entry, annotation
    raise AnnotationNotFound("Annotation not found")


def _rewrite(
    path: Path,
    mutate: Callable[[PdfWriter], Any],
    verify: Callable[[PdfReader, Any], None],
) -> Any:
    """Apply mutate() to the PDF and replace the file only if the result is valid."""
    original = path.stat()
    temporary: Path | None = None
    try:
        reader = PdfReader(path)
        if reader.is_encrypted:
            raise UnreadablePdf("Encrypted PDF files cannot be annotated")
        writer = PdfWriter(reader, incremental=True)
        page_count = len(writer.pages)
        result = mutate(writer)

        # The suffix keeps library scans from listing the temporary file.
        descriptor, name = tempfile.mkstemp(
            dir=path.parent, prefix=".", suffix=".annotating"
        )
        temporary = Path(name)
        with os.fdopen(descriptor, "wb") as target:
            writer.write(target)
            target.flush()
            os.fsync(target.fileno())
        os.chmod(temporary, stat.S_IMODE(original.st_mode))

        written = PdfReader(temporary)
        if len(written.pages) != page_count:
            raise UnreadablePdf("The annotated PDF failed validation")
        verify(written, result)

        os.replace(temporary, path)
        temporary = None
        return result
    except (AnnotationError, OSError):
        raise
    except Exception as error:
        # pypdf raises a wide range of exception types on damaged files.
        logger.warning("Could not annotate %s", path, exc_info=True)
        raise UnreadablePdf("This PDF cannot be annotated") from error
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def _normalize_quad(quad: Sequence[float]) -> tuple[float, float, float, float]:
    horizontal, vertical = quad[0::2], quad[1::2]
    return min(horizontal), min(vertical), max(horizontal), max(vertical)


def _appearance(
    rect: ArrayObject, boxes: list[tuple[float, float, float, float]]
) -> DecodedStreamObject:
    """Build the drawn form of the highlight, for readers that do not generate one."""
    red, green, blue = HIGHLIGHT_COLOR
    commands = [f"/GS gs {red} {green} {blue} rg"]
    commands.extend(
        f"{left:.3f} {bottom:.3f} {right - left:.3f} {top - bottom:.3f} re"
        for left, bottom, right, top in boxes
    )
    # A single fill keeps overlapping lines from being multiplied twice.
    commands.append("f")
    stream = DecodedStreamObject()
    stream.set_data("\n".join(commands).encode("ascii"))
    stream.update(
        {
            NameObject("/Type"): NameObject("/XObject"),
            NameObject("/Subtype"): NameObject("/Form"),
            NameObject("/BBox"): ArrayObject(rect),
            NameObject("/Resources"): DictionaryObject(
                {
                    NameObject("/ExtGState"): DictionaryObject(
                        {
                            NameObject("/GS"): DictionaryObject(
                                {
                                    NameObject("/Type"): NameObject("/ExtGState"),
                                    NameObject("/BM"): NameObject("/Multiply"),
                                }
                            )
                        }
                    )
                }
            ),
        }
    )
    return stream


def add_highlight(
    path: Path,
    page_number: int,
    quads: Sequence[Sequence[float]],
    contents: str,
) -> str:
    """Add a highlight and return its PDF.js annotation id.

    Each quad holds four corners, as eight numbers in PDF user space.
    """
    boxes = [_normalize_quad(quad) for quad in quads]
    lefts, bottoms, rights, tops = zip(*boxes)
    rect = ArrayObject(
        FloatObject(value)
        for value in (min(lefts), min(bottoms), max(rights), max(tops))
    )
    # Corner order used by Acrobat: top left, top right, bottom left, bottom right.
    quad_points = ArrayObject(
        FloatObject(value)
        for left, bottom, right, top in boxes
        for value in (left, top, right, top, left, bottom, right, bottom)
    )

    def mutate(writer: PdfWriter) -> str:
        _page(writer, page_number)
        date = TextStringObject(_pdf_date())
        annotation = DictionaryObject(
            {
                NameObject("/Type"): NameObject("/Annot"),
                NameObject("/Subtype"): NameObject("/Highlight"),
                NameObject("/Rect"): rect,
                NameObject("/QuadPoints"): quad_points,
                NameObject("/C"): ArrayObject(
                    FloatObject(value) for value in HIGHLIGHT_COLOR
                ),
                NameObject("/F"): NumberObject(PRINT_FLAG),
                NameObject("/NM"): TextStringObject(str(uuid.uuid4())),
                NameObject("/CreationDate"): date,
                NameObject("/M"): date,
                # pypdf has no public way to add a stream as an indirect object.
                NameObject("/AP"): DictionaryObject(
                    {
                        NameObject("/N"): writer._add_object(
                            _appearance(rect, boxes)
                        )
                    }
                ),
            }
        )
        if contents:
            annotation[NameObject("/Contents")] = TextStringObject(contents)
        added = writer.add_annotation(page_number - 1, annotation)
        reference = added.indirect_reference
        return f"{reference.idnum}R{reference.generation or ''}"

    def verify(reader: PdfReader, annotation_id: str) -> None:
        _find_highlight(_page(reader, page_number), annotation_id)

    return _rewrite(path, mutate, verify)


def update_highlight(
    path: Path, page_number: int, annotation_id: str, contents: str
) -> None:
    def mutate(writer: PdfWriter) -> None:
        _reference, annotation = _find_highlight(
            _page(writer, page_number), annotation_id
        )
        if contents:
            annotation[NameObject("/Contents")] = TextStringObject(contents)
        else:
            annotation.pop(NameObject("/Contents"), None)
        # Rich text takes precedence over /Contents in readers, so it is dropped.
        annotation.pop(NameObject("/RC"), None)
        annotation[NameObject("/M")] = TextStringObject(_pdf_date())

    def verify(reader: PdfReader, _result: None) -> None:
        _reference, annotation = _find_highlight(
            _page(reader, page_number), annotation_id
        )
        if str(annotation.get("/Contents", "")) != contents:
            raise UnreadablePdf("The annotated PDF failed validation")

    _rewrite(path, mutate, verify)


def delete_highlight(path: Path, page_number: int, annotation_id: str) -> None:
    """Remove a highlight together with its popup and its replies."""

    def mutate(writer: PdfWriter) -> None:
        page = _page(writer, page_number)
        target, _annotation = _find_highlight(page, annotation_id)
        entries = _page_annotations(page)
        references = [entry for entry in entries if isinstance(entry, IndirectObject)]
        removed = {_key(target)}
        while True:
            related = set()
            for reference in references:
                annotation = reference.get_object()
                if _key(reference) in removed:
                    linked = [annotation.raw_get("/Popup")] if "/Popup" in annotation else []
                    related.update(
                        _key(link)
                        for link in linked
                        if isinstance(link, IndirectObject)
                    )
                    continue
                for name in ("/IRT", "/Parent"):
                    if name not in annotation:
                        continue
                    link = annotation.raw_get(name)
                    if isinstance(link, IndirectObject) and _key(link) in removed:
                        related.add(_key(reference))
            if related <= removed:
                break
            removed |= related

        for index in reversed(range(len(entries))):
            entry = entries[index]
            if isinstance(entry, IndirectObject) and _key(entry) in removed:
                del entries[index]

    def verify(reader: PdfReader, _result: None) -> None:
        try:
            _find_highlight(_page(reader, page_number), annotation_id)
        except AnnotationNotFound:
            return
        raise UnreadablePdf("The annotated PDF failed validation")

    _rewrite(path, mutate, verify)
