import tempfile
import unittest
from pathlib import Path

from backend.app import create_app


PDF_CONTENT = b"%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n"


class PdfReaderApiTest(unittest.TestCase):
    def setUp(self):
        self.temporary_directory = tempfile.TemporaryDirectory()
        root = Path(self.temporary_directory.name)
        self.library = root / "library"
        self.library.mkdir()
        self.database = root / "data" / "reader.sqlite3"
        static_root = Path(__file__).resolve().parent.parent / "frontend"
        self.app = create_app(
            {
                "TESTING": True,
                "LIBRARY_ROOT": str(self.library),
                "DATABASE_PATH": str(self.database),
                "STATIC_ROOT": str(static_root),
            }
        )
        self.client = self.app.test_client()

    def tearDown(self):
        self.temporary_directory.cleanup()

    def create_document(self, relative_path="Issue 1.pdf"):
        path = self.library / relative_path
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(PDF_CONTENT)
        response = self.client.get("/pdf-reader/api/library")
        self.assertEqual(response.status_code, 200)
        documents = response.get_json()["documents"]
        return documents[0]

    def test_library_and_reading_state_round_trip(self):
        document = self.create_document("Archive/Issue 1.pdf")
        self.assertEqual(document["folder"], "Archive")

        response = self.client.put(
            "/pdf-reader/api/current-document",
            json={"documentId": document["id"]},
        )
        self.assertEqual(response.status_code, 200)

        response = self.client.put(
            f"/pdf-reader/api/documents/{document['id']}/state",
            json={"pageNumber": 37, "anchorX": 0.5, "anchorY": 0.62},
        )
        self.assertEqual(response.status_code, 200)

        response = self.client.get("/pdf-reader/api/state")
        payload = response.get_json()
        self.assertEqual(payload["currentDocumentId"], document["id"])
        self.assertEqual(payload["readingState"]["pageNumber"], 37)
        self.assertEqual(payload["readingState"]["anchorY"], 0.62)

    def test_current_document_can_be_closed_without_losing_reading_state(self):
        document = self.create_document()
        response = self.client.put(
            "/pdf-reader/api/current-document",
            json={"documentId": document["id"]},
        )
        self.assertEqual(response.status_code, 200)
        response = self.client.put(
            f"/pdf-reader/api/documents/{document['id']}/state",
            json={"pageNumber": 19, "anchorX": 0.4, "anchorY": 0.7},
        )
        self.assertEqual(response.status_code, 200)

        response = self.client.put(
            "/pdf-reader/api/current-document", json={"documentId": None}
        )
        self.assertEqual(response.status_code, 200)
        self.assertIsNone(response.get_json()["currentDocumentId"])

        response = self.client.get("/pdf-reader/api/state")
        self.assertIsNone(response.get_json()["currentDocumentId"])

        response = self.client.put(
            f"/pdf-reader/api/documents/{document['id']}/state",
            json={"pageNumber": 20, "anchorX": 0.4, "anchorY": 0.72},
        )
        self.assertEqual(response.status_code, 200)
        response = self.client.get("/pdf-reader/api/state")
        self.assertIsNone(response.get_json()["currentDocumentId"])
        response = self.client.get(
            f"/pdf-reader/api/documents/{document['id']}/state"
        )
        self.assertEqual(response.get_json()["state"]["pageNumber"], 20)

    def test_application_startup_clears_only_the_current_document(self):
        document = self.create_document()
        response = self.client.put(
            "/pdf-reader/api/current-document",
            json={"documentId": document["id"]},
        )
        self.assertEqual(response.status_code, 200)
        response = self.client.put(
            f"/pdf-reader/api/documents/{document['id']}/state",
            json={"pageNumber": 23, "anchorX": 0.5, "anchorY": 0.3},
        )
        self.assertEqual(response.status_code, 200)

        restarted_app = create_app(
            {
                "TESTING": True,
                "LIBRARY_ROOT": str(self.library),
                "DATABASE_PATH": str(self.database),
                "STATIC_ROOT": str(
                    Path(__file__).resolve().parent.parent / "frontend"
                ),
            }
        )
        restarted_client = restarted_app.test_client()

        response = restarted_client.get("/pdf-reader/api/state")
        self.assertIsNone(response.get_json()["currentDocumentId"])
        response = restarted_client.get(
            f"/pdf-reader/api/documents/{document['id']}/state"
        )
        self.assertEqual(response.get_json()["state"]["pageNumber"], 23)

    def test_mobile_zoom_setting_is_global_and_survives_restart(self):
        response = self.client.get("/pdf-reader/api/library")
        self.assertEqual(response.get_json()["mobileZoomPercent"], 200)

        response = self.client.put(
            "/pdf-reader/api/settings/mobile-zoom", json={"percent": 275}
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json()["mobileZoomPercent"], 275)

        response = self.client.get("/pdf-reader/api/state")
        self.assertEqual(response.get_json()["mobileZoomPercent"], 275)

        restarted_app = create_app(
            {
                "TESTING": True,
                "LIBRARY_ROOT": str(self.library),
                "DATABASE_PATH": str(self.database),
                "STATIC_ROOT": str(
                    Path(__file__).resolve().parent.parent / "frontend"
                ),
            }
        )
        response = restarted_app.test_client().get("/pdf-reader/api/library")
        self.assertEqual(response.get_json()["mobileZoomPercent"], 275)

    def test_mobile_zoom_validation(self):
        invalid_payloads = [
            None,
            {},
            {"percent": True},
            {"percent": 99},
            {"percent": 501},
            {"percent": 200.5},
            {"percent": "200"},
        ]
        for payload in invalid_payloads:
            with self.subTest(payload=payload):
                response = self.client.put(
                    "/pdf-reader/api/settings/mobile-zoom", json=payload
                )
                self.assertEqual(response.status_code, 400)

    def test_document_id_survives_a_rename(self):
        document = self.create_document("Issue 1.pdf")
        (self.library / "Issue 1.pdf").rename(self.library / "Renamed.pdf")

        response = self.client.get("/pdf-reader/api/library")
        renamed = response.get_json()["documents"][0]
        self.assertEqual(renamed["id"], document["id"])
        self.assertEqual(renamed["name"], "Renamed.pdf")

    def test_identical_files_remain_separate_documents(self):
        first = self.create_document("Issue 1.pdf")
        duplicate_path = self.library / "Archive" / "Issue 1.pdf"
        duplicate_path.parent.mkdir()
        duplicate_path.write_bytes(PDF_CONTENT)

        response = self.client.get("/pdf-reader/api/library")
        documents = response.get_json()["documents"]
        self.assertEqual(len(documents), 2)
        self.assertEqual(len({document["id"] for document in documents}), 2)
        self.assertIn(first["id"], {document["id"] for document in documents})

    def test_pdf_content_supports_range_requests(self):
        document = self.create_document()
        response = self.client.get(
            f"/pdf-reader/content/{document['id']}",
            headers={"Range": "bytes=0-3"},
        )
        self.assertEqual(response.status_code, 206)
        self.assertEqual(response.data, b"%PDF")
        self.assertEqual(response.headers["Accept-Ranges"], "bytes")
        self.assertTrue(response.headers["Content-Disposition"].startswith("inline;"))
        response.close()

    def test_pdf_content_can_be_downloaded(self):
        document = self.create_document()
        response = self.client.get(
            f"/pdf-reader/content/{document['id']}?download=1"
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.data, PDF_CONTENT)
        disposition = response.headers["Content-Disposition"]
        self.assertTrue(disposition.startswith("attachment;"))
        self.assertIn("Issue 1.pdf", disposition)
        response.close()

    def test_state_validation(self):
        document = self.create_document()
        response = self.client.put(
            f"/pdf-reader/api/documents/{document['id']}/state",
            json={"pageNumber": 0, "anchorX": 0.5, "anchorY": 1.2},
        )
        self.assertEqual(response.status_code, 400)

    def save_state(self, document_id, **fields):
        payload = {"pageNumber": 3, "anchorX": 0.5, "anchorY": 0.2, **fields}
        return self.client.put(
            f"/pdf-reader/api/documents/{document_id}/state", json=payload
        )

    def get_zooms(self, document_id, client=None):
        response = (client or self.client).get(
            f"/pdf-reader/api/documents/{document_id}/state"
        )
        return response.get_json()["state"]["zooms"]

    def test_zoom_is_saved_per_platform(self):
        document = self.create_document()
        self.client.put(
            "/pdf-reader/api/current-document",
            json={"documentId": document["id"]},
        )
        response = self.save_state(document["id"])
        self.assertEqual(
            response.get_json()["state"]["zooms"],
            {"desktop": None, "mobile": None},
        )

        response = self.save_state(
            document["id"],
            platform="desktop",
            zoom={"mode": "custom", "ratio": 1.5},
        )
        self.assertEqual(response.status_code, 200)
        response = self.save_state(
            document["id"],
            platform="mobile",
            zoom={"mode": "page-fit", "ratio": 3},
        )
        self.assertEqual(response.status_code, 200)

        expected = {
            "desktop": {"mode": "custom", "ratio": 1.5},
            "mobile": {"mode": "page-fit", "ratio": None},
        }
        self.assertEqual(response.get_json()["state"]["zooms"], expected)
        self.assertEqual(self.get_zooms(document["id"]), expected)
        response = self.client.get("/pdf-reader/api/state")
        self.assertEqual(response.get_json()["readingState"]["zooms"], expected)

        self.save_state(document["id"])
        self.save_state(document["id"], platform="desktop")
        self.assertEqual(self.get_zooms(document["id"]), expected)

    def test_zoom_survives_restart_and_rename(self):
        document = self.create_document("Issue 1.pdf")
        zoom = {"mode": "custom", "ratio": 2.25}
        response = self.save_state(document["id"], platform="mobile", zoom=zoom)
        self.assertEqual(response.status_code, 200)

        (self.library / "Issue 1.pdf").rename(self.library / "Renamed.pdf")
        restarted_app = create_app(
            {
                "TESTING": True,
                "LIBRARY_ROOT": str(self.library),
                "DATABASE_PATH": str(self.database),
                "STATIC_ROOT": str(
                    Path(__file__).resolve().parent.parent / "frontend"
                ),
            }
        )
        restarted_client = restarted_app.test_client()
        response = restarted_client.get("/pdf-reader/api/library")
        self.assertEqual(response.get_json()["documents"][0]["id"], document["id"])
        self.assertEqual(
            self.get_zooms(document["id"], restarted_client)["mobile"], zoom
        )

    def test_zoom_validation(self):
        document = self.create_document()
        custom = lambda ratio: {
            "platform": "desktop",
            "zoom": {"mode": "custom", "ratio": ratio},
        }
        invalid_fields = [
            {"platform": "tablet"},
            {"zoom": {"mode": "page-width"}},
            {"platform": "desktop", "zoom": "page-width"},
            {"platform": "desktop", "zoom": {"mode": "huge"}},
            {"platform": "desktop", "zoom": {"mode": "custom"}},
            custom(True),
            custom(0),
            custom(-1),
            custom(21),
            custom("2"),
            custom(float("nan")),
            custom(float("inf")),
        ]
        for fields in invalid_fields:
            with self.subTest(fields=fields):
                response = self.save_state(document["id"], **fields)
                self.assertEqual(response.status_code, 400)


if __name__ == "__main__":
    unittest.main()
