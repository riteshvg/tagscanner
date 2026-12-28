#!/usr/bin/env python3
"""Regression checks for Chrome Store case-insensitive package filenames."""
import importlib.util
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location("package_extension", Path(__file__).with_name("package-extension.py"))
packager = importlib.util.module_from_spec(spec)
spec.loader.exec_module(packager)


class PackagePaths(unittest.TestCase):
    def test_case_alias_resolves_to_the_actual_filename(self):
        names = packager.unique_paths({"vendor/customcode.js", "popup.js"})
        self.assertEqual(names["vendor/customCode.js".casefold()], "vendor/customcode.js")

    def test_case_collisions_are_rejected_including_the_reported_pair(self):
        with self.assertRaisesRegex(RuntimeError, r"vendor/customCode\.js, vendor/customcode\.js"):
            packager.unique_paths({"vendor/customCode.js", "vendor/customcode.js"})

    def test_exact_duplicate_zip_entries_are_rejected(self):
        with self.assertRaisesRegex(RuntimeError, "Duplicate files"):
            packager.unique_paths(["popup.js", "popup.js"])

    def test_distinct_files_in_different_directories_are_preserved(self):
        names = packager.unique_paths({"vendor/customcode.js", "js/customcode.js"})
        self.assertEqual(len(names), 2)


if __name__ == "__main__":
    unittest.main()
