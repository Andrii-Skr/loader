import json
import unittest

from qa import FAMILIES, WAVES, selected_files, tesseract_page, validate_rust
from scoring import distance, normalize, percentile, score_regions


class CorpusTests(unittest.TestCase):
    def test_every_historical_file_has_one_family_and_wave(self):
        self.assertEqual(sorted(index for wave in WAVES for index in wave), list(range(1, 25)))
        self.assertEqual(
            sorted(index for family in FAMILIES.values() for index in family), list(range(1, 25))
        )
        self.assertTrue(all(len(wave) in (2, 3) for wave in WAVES))

    def test_accepts_a_curated_holdout_and_rejects_unsafe_ids(self):
        manifest = {
            "schemaVersion": 1,
            "cohort": "holdout",
            "files": [{"id": "packet-a", "wave": 0}],
        }
        self.assertEqual(selected_files(manifest, None), manifest["files"])
        with self.assertRaisesRegex(ValueError, "invalid or duplicate"):
            selected_files({**manifest, "files": [{"id": "../packet-a"}]}, None)


class ContractTests(unittest.TestCase):
    def setUp(self):
        self.raster = {"pageNumber": 1, "width": 40, "height": 30}
        self.page = {
            **self.raster,
            "text": "Текст",
            "warnings": [],
            "lines": [
                {"text": "Текст", "confidence": 0.87, "quad": [[1, 2], [17, 2], [17, 8], [1, 8]]}
            ],
        }

    def rust(self, pages, expected):
        return validate_rust(
            json.dumps({"schemaVersion": 1, "models": {}, "pages": pages}), expected
        )

    def test_recognizes_a_valid_page(self):
        self.assertEqual(self.rust([self.page], [self.raster]), [self.page])

    def test_rejects_missing_reordered_and_inconsistent_pages(self):
        with self.assertRaisesRegex(ValueError, "page count"):
            self.rust([], [self.raster])
        with self.assertRaisesRegex(ValueError, "page order"):
            self.rust([{**self.page, "pageNumber": 2}], [self.raster])
        with self.assertRaisesRegex(ValueError, "ordered lines"):
            self.rust([{**self.page, "text": "unrelated"}], [self.raster])

    def test_rejects_out_of_bounds_and_counterclockwise_quads(self):
        line = self.page["lines"][0]
        for quad, message in (
            ([[1, 2], [40, 2], [40, 8], [1, 8]], "outside"),
            (list(reversed(line["quad"])), "counterclockwise"),
        ):
            with self.subTest(quad=quad), self.assertRaisesRegex(ValueError, message):
                self.rust([{**self.page, "lines": [{**line, "quad": quad}]}], [self.raster])

    def test_reads_tesseract_words_and_keeps_quotes(self):
        text = (
            "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext\n"
            '5\t1\t1\t1\t1\t1\t2\t3\t6\t7\t88.5\t"Счёт"\n'
            "5\t1\t1\t1\t1\t2\t10\t3\t7\t7\t71\t2,00\n"
        )
        page = tesseract_page(text.encode(), self.raster)
        self.assertEqual(page["text"], '"Счёт" 2,00')
        self.assertEqual(page["lines"][0]["quad"], [[2, 3], [7, 3], [7, 9], [2, 9]])


class ScoringTests(unittest.TestCase):
    def test_normalizes_whitespace_and_nfc_without_folding_lookalikes(self):
        self.assertEqual(normalize("е\u0308 \n\t 1\u00a0000"), "ё 1 000")
        self.assertEqual(distance("А", "A"), 1)
        self.assertEqual(distance(["один", "два"], ["два", "один"]), 2)
        self.assertEqual(percentile([4, 1, 2, 3], .95), 4)

    def test_scoring_counts_numeric_separator_errors_and_failed_pages(self):
        source = {
            "id": "01",
            "pageNumber": 1,
            "width": 80,
            "height": 80,
            "rasterSha256": "same",
            "engines": {
                "rust": {
                    "page": {
                        "lines": [
                            {"text": "1 000.00", "quad": [[2, 2], [7, 2], [7, 8], [2, 8]]},
                            {"text": "шум", "quad": [[2, 22], [7, 22], [7, 28], [2, 28]]},
                        ]
                    }
                },
                "tesseract": {"error": "timeout"},
            },
        }
        labels = [
            {
                "id": "01",
                "pageNumber": 1,
                "rasterSha256": "same",
                "regions": [
                    {"label": "number", "box": [0, 0, 20, 20], "text": "1 000,00", "kind": "number"},
                    {"label": "blank", "box": [0, 20, 20, 40], "text": "", "kind": "blank"},
                ],
            }
        ]
        rust, _ = score_regions([source], labels, "rust")
        self.assertEqual(rust["exactPrintedNumbers"], 0)
        self.assertEqual(rust["blankRegionsWithText"], 1)
        self.assertEqual(rust["characterEdits"], 4)
        tesseract, _ = score_regions([source], labels, "tesseract")
        self.assertEqual(tesseract["unavailableRegions"], 2)
        self.assertEqual(tesseract["cer"], 1)
        labels[0]["rasterSha256"] = "changed"
        with self.assertRaisesRegex(ValueError, "checksum"):
            score_regions([source], labels, "rust")


if __name__ == "__main__":
    unittest.main()
