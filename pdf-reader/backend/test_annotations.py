import io
import os
import tempfile
import unittest
from pathlib import Path

from pypdf import PdfReader, PdfWriter
from pypdf.generic import (
    ArrayObject,
    DictionaryObject,
    FloatObject,
    NameObject,
    TextStringObject,
)

from backend.app import create_app


QUAD = [20, 250, 120, 250, 20, 238, 120, 238]


def blank_pdf(pages=2):
    writer = PdfWriter()
    for _ in range(pages):
        writer.add_blank_page(width=200, height=300)
    buffer = io.BytesIO()
    writer.write(buffer)
    return buffer.getvalue()


def annotation(subtype, **entries):
    result = DictionaryObject(
        {
            NameObject("/Type"): NameObject("/Annot"),
            NameObject("/Subtype"): NameObject(subtype),
            NameObject("/Rect"): ArrayObject(FloatObject(v) for v in (20, 238, 120, 250)),
        }
    )
    for name, value in entries.items():
        result[NameObject(f"/{name}")] = value
    return result


def reference_id(obj):
    return f"{obj.indirect_reference.idnum}R"


class AnnotationApiTest(unittest.TestCase):
    def setUp(self):
        self.temporary_directory = tempfile.TemporaryDirectory()
        root = Path(self.temporary_directory.name)
        self.library = root / "library"
        self.library.mkdir()
        self.app = create_app(
            {
                "TESTING": True,
                "LIBRARY_ROOT": str(self.library),
                "DATABASE_PATH": str(root / "data" / "reader.sqlite3"),
                "STATIC_ROOT": str(Path(__file__).resolve().parent.parent / "frontend"),
            }
        )
        self.client = self.app.test_client()
        self.path = self.library / "Issue 1.pdf"

    def tearDown(self):
        os.chmod(self.library, 0o755)
        self.temporary_directory.cleanup()

    def add_document(self, content=None):
        self.path.write_bytes(content if content is not None else blank_pdf())
        return self.list_documents()[0]

    def list_documents(self):
        response = self.client.get("/pdf-reader/api/library")
        self.assertEqual(response.status_code, 200)
        return response.get_json()["documents"]

    def url(self, document, annotation_id=None):
        url = f"/pdf-reader/api/documents/{document['id']}/annotations"
        return url if annotation_id is None else f"{url}/{annotation_id}"

    def create(self, document, **fields):
        payload = {"pageNumber": 1, "quadPoints": [QUAD], "contents": "A note", **fields}
        return self.client.post(self.url(document), json=payload)

    def annotations(self, page=0):
        entries = PdfReader(self.path).pages[page].get("/Annots", [])
        return [entry.get_object() for entry in entries]

    def assert_no_temporary_file(self):
        self.assertEqual([path.name for path in self.library.iterdir()], ["Issue 1.pdf"])

    def test_create_appends_a_highlight_and_keeps_identity_and_state(self):
        original = blank_pdf()
        document = self.add_document(original)
        os.chmod(self.path, 0o640)
        state_url = f"/pdf-reader/api/documents/{document['id']}/state"
        self.client.put(
            state_url,
            json={
                "pageNumber": 2,
                "anchorX": 0.5,
                "anchorY": 0.4,
                "platform": "desktop",
                "zoom": {"mode": "custom", "ratio": 1.5},
            },
        )
        state = self.client.get(state_url).get_json()
        content_url = f"/pdf-reader/content/{document['id']}"
        with self.client.get(content_url) as response:
            etag = response.headers["ETag"]

        response = self.create(document, version=document["version"])
        self.assertEqual(response.status_code, 201)
        payload = response.get_json()

        self.assertTrue(self.path.read_bytes().startswith(original))
        self.assertEqual(self.path.stat().st_mode & 0o777, 0o640)
        self.assert_no_temporary_file()
        [highlight] = self.annotations()
        self.assertEqual(highlight["/Subtype"], "/Highlight")
        self.assertEqual(highlight["/Contents"], "A note")
        self.assertEqual(list(highlight["/QuadPoints"]), QUAD)
        self.assertEqual(list(highlight["/Rect"]), [20, 238, 120, 250])
        self.assertIn("/N", highlight["/AP"])
        self.assertIn(b"re\nf", highlight["/AP"]["/N"].get_data())
        self.assertNotIn("/T", highlight)
        self.assertEqual(payload["annotation"]["id"], reference_id(highlight))

        updated = payload["document"]
        self.assertEqual(updated["id"], document["id"])
        self.assertNotEqual(updated["version"], document["version"])
        self.assertEqual(updated["size"], self.path.stat().st_size)
        [listed] = self.list_documents()
        self.assertEqual(listed["id"], document["id"])
        self.assertEqual(listed["version"], updated["version"])

        after = self.client.get(state_url).get_json()
        self.assertEqual(after["state"], state["state"])
        self.assertEqual(after["documentVersion"], updated["version"])
        with self.client.get(content_url) as response:
            self.assertNotEqual(response.headers["ETag"], etag)
        with self.client.get(f"{content_url}?download=1") as response:
            self.assertEqual(response.data, self.path.read_bytes())
            self.assertEqual(response.headers["Cache-Control"], "private, no-cache")

    def test_quads_are_normalized_and_several_highlights_accumulate(self):
        document = self.add_document()
        reversed_quad = [120, 238, 20, 238, 120, 250, 20, 250]
        self.assertEqual(
            self.create(document, quadPoints=[reversed_quad]).status_code, 201
        )
        self.assertEqual(self.create(document, contents="Second").status_code, 201)

        first, second = self.annotations()
        self.assertEqual(list(first["/QuadPoints"]), QUAD)
        self.assertEqual(second["/Contents"], "Second")

    def test_existing_indirect_annotation_array_is_extended(self):
        writer = PdfWriter()
        page = writer.add_blank_page(width=200, height=300)
        array = ArrayObject([writer._add_object(annotation("/Text"))])
        page[NameObject("/Annots")] = writer._add_object(array)
        buffer = io.BytesIO()
        writer.write(buffer)
        document = self.add_document(buffer.getvalue())

        self.assertEqual(self.create(document).status_code, 201)
        self.assertEqual(
            [item["/Subtype"] for item in self.annotations()], ["/Text", "/Highlight"]
        )

    def test_comment_text_round_trip(self):
        document = self.add_document()
        comment = "Déjà vu (été)\nline two \\ 中文"
        self.assertEqual(self.create(document, contents=comment).status_code, 201)
        self.assertEqual(self.create(document, contents="").status_code, 201)

        first, second = self.annotations()
        self.assertEqual(first["/Contents"], comment)
        self.assertNotIn("/Contents", second)

    def test_edit_replaces_the_comment(self):
        document = self.add_document()
        created = self.create(document).get_json()
        annotation_id = created["annotation"]["id"]
        url = self.url(document, annotation_id)

        response = self.client.patch(
            url,
            json={
                "pageNumber": 1,
                "contents": "Changed",
                "version": created["document"]["version"],
            },
        )
        self.assertEqual(response.status_code, 200)
        [highlight] = self.annotations()
        self.assertEqual(highlight["/Contents"], "Changed")

        response = self.client.patch(
            url,
            json={
                "pageNumber": 1,
                "contents": "",
                "version": response.get_json()["document"]["version"],
            },
        )
        self.assertEqual(response.status_code, 200)
        [highlight] = self.annotations()
        self.assertNotIn("/Contents", highlight)
        self.assert_no_temporary_file()

    def build_foreign_annotations(self):
        """A highlight as another tool writes it, with popup and reply threads."""
        writer = PdfWriter()
        page = writer.add_blank_page(width=200, height=300)
        highlight = annotation(
            "/Highlight",
            Contents=TextStringObject("Old"),
            RC=TextStringObject("<p>Old rich text</p>"),
        )
        highlight_ref = writer._add_object(highlight)
        popup_ref = writer._add_object(annotation("/Popup", Parent=highlight_ref))
        highlight[NameObject("/Popup")] = popup_ref
        reply_ref = writer._add_object(annotation("/Text", IRT=highlight_ref))
        second_reply_ref = writer._add_object(annotation("/Text", IRT=reply_ref))
        reply_popup_ref = writer._add_object(annotation("/Popup", Parent=reply_ref))
        unrelated_ref = writer._add_object(annotation("/Text"))
        page[NameObject("/Annots")] = ArrayObject(
            [
                second_reply_ref,
                highlight_ref,
                popup_ref,
                reply_ref,
                reply_popup_ref,
                unrelated_ref,
            ]
        )
        buffer = io.BytesIO()
        writer.write(buffer)
        document = self.add_document(buffer.getvalue())
        highlight_id = f"{highlight_ref.idnum}R"
        return document, highlight_id, f"{unrelated_ref.idnum}R"

    def test_edit_drops_rich_text_of_a_foreign_highlight(self):
        document, highlight_id, _unrelated = self.build_foreign_annotations()
        response = self.client.patch(
            self.url(document, highlight_id),
            json={"pageNumber": 1, "contents": "New", "version": document["version"]},
        )
        self.assertEqual(response.status_code, 200)
        highlight = next(
            item for item in self.annotations() if item["/Subtype"] == "/Highlight"
        )
        self.assertEqual(highlight["/Contents"], "New")
        self.assertNotIn("/RC", highlight)

    def test_delete_removes_popup_and_replies_only(self):
        document, highlight_id, unrelated_id = self.build_foreign_annotations()
        response = self.client.delete(
            self.url(document, highlight_id),
            query_string={"pageNumber": 1, "version": document["version"]},
        )
        self.assertEqual(response.status_code, 200)
        [remaining] = self.annotations()
        self.assertEqual(reference_id(remaining), unrelated_id)

    def test_annotation_targets_are_checked(self):
        document, highlight_id, unrelated_id = self.build_foreign_annotations()
        cases = [
            ("999R", 1, 404),
            (unrelated_id, 1, 409),
            ("annot_p0_1", 1, 409),
            (highlight_id, 2, 400),
        ]
        before = self.path.read_bytes()
        for annotation_id, page_number, status in cases:
            with self.subTest(annotation_id=annotation_id, page_number=page_number):
                response = self.client.delete(
                    self.url(document, annotation_id),
                    query_string={
                        "pageNumber": page_number,
                        "version": document["version"],
                    },
                )
                self.assertEqual(response.status_code, status)
                self.assertIn("error", response.get_json())
        self.assertEqual(self.path.read_bytes(), before)
        self.assert_no_temporary_file()

    def test_stale_version_is_rejected(self):
        document = self.add_document()
        created = self.create(document).get_json()
        before = self.path.read_bytes()
        url = self.url(document, created["annotation"]["id"])

        self.assertEqual(
            self.create(document, version=document["version"]).status_code, 409
        )
        response = self.client.patch(
            url,
            json={"pageNumber": 1, "contents": "x", "version": document["version"]},
        )
        self.assertEqual(response.status_code, 409)
        response = self.client.delete(
            url, query_string={"pageNumber": 1, "version": document["version"]}
        )
        self.assertEqual(response.status_code, 409)
        self.assertEqual(self.path.read_bytes(), before)

    def test_request_validation(self):
        document = self.add_document()
        before = self.path.read_bytes()
        invalid_fields = [
            {"pageNumber": 0},
            {"pageNumber": 3},
            {"pageNumber": "1"},
            {"pageNumber": True},
            {"quadPoints": []},
            {"quadPoints": QUAD},
            {"quadPoints": [QUAD[:7]]},
            {"quadPoints": [[*QUAD[:7], "1"]]},
            {"quadPoints": [[*QUAD[:7], float("nan")]]},
            {"quadPoints": [[*QUAD[:7], float("inf")]]},
            {"quadPoints": [[*QUAD[:7], 1e12]]},
            {"quadPoints": [[1, 1, 1, 1, 1, 1, 1, 1]]},
            {"quadPoints": [QUAD] * 501},
            {"contents": None},
            {"contents": 5},
            {"contents": "x" * 10001},
            {"contents": "\ud800"},
            {"version": 5},
        ]
        for fields in invalid_fields:
            with self.subTest(fields=str(fields)[:60]):
                self.assertEqual(self.create(document, **fields).status_code, 400)
        response = self.client.post(self.url(document), data="not json")
        self.assertEqual(response.status_code, 400)
        response = self.client.patch(
            self.url(document, "1R"), json={"pageNumber": 1, "contents": "x"}
        )
        self.assertEqual(response.status_code, 400)
        response = self.client.delete(self.url(document, "1R"))
        self.assertEqual(response.status_code, 400)
        self.assertEqual(self.path.read_bytes(), before)

        response = self.create({"id": "missing"})
        self.assertEqual(response.status_code, 404)

    def test_unreadable_and_encrypted_files_are_left_untouched(self):
        writer = PdfWriter()
        writer.add_blank_page(width=200, height=300)
        writer.encrypt(user_password="", owner_password="owner", algorithm="RC4-128")
        encrypted = io.BytesIO()
        writer.write(encrypted)

        for content in (
            b"%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n",
            b"not a PDF at all",
            encrypted.getvalue(),
        ):
            with self.subTest(content=content[:20]):
                document = self.add_document(content)
                response = self.create(document)
                self.assertEqual(response.status_code, 422)
                self.assertEqual(self.path.read_bytes(), content)
                self.assert_no_temporary_file()

    @unittest.skipIf(os.geteuid() == 0, "root ignores directory permissions")
    def test_read_only_library_is_reported(self):
        document = self.add_document()
        before = self.path.read_bytes()
        os.chmod(self.library, 0o555)

        response = self.create(document)

        self.assertEqual(response.status_code, 503)
        self.assertEqual(self.path.read_bytes(), before)


if __name__ == "__main__":
    unittest.main()
