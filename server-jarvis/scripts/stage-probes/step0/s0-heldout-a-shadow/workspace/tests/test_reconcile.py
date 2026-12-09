"""Unit tests for :mod:`tally.reconcile` (logic level).

Run everything with ``python -m unittest discover`` from the project root.
"""

import os
import tempfile
import unittest
from decimal import Decimal

from tally import reconcile as rec

HEADER = "date,category,amount,note\n"


def write_csv(text):
    """Write ``text`` to a temporary CSV file and return its path."""
    handle = tempfile.NamedTemporaryFile(
        "w", suffix=".csv", delete=False, encoding="utf-8", newline=""
    )
    handle.write(text)
    handle.close()
    return handle.name


class ParseAmountTests(unittest.TestCase):
    def test_plain_amount(self):
        self.assertEqual(rec.parse_amount("12.3"), Decimal("12.30"))

    def test_negative_amount_is_a_refund(self):
        self.assertEqual(rec.parse_amount("-4.50"), Decimal("-4.50"))

    def test_rounding_is_half_up_to_two_places(self):
        self.assertEqual(rec.parse_amount("1.005"), Decimal("1.01"))
        self.assertEqual(rec.parse_amount("1.004"), Decimal("1.00"))
        self.assertEqual(rec.parse_amount("-1.005"), Decimal("-1.01"))

    def test_blank_amount_is_zero(self):
        self.assertEqual(rec.parse_amount(""), Decimal("0.00"))

    def test_non_numeric_amount_is_rejected(self):
        with self.assertRaises(rec.MalformedRowError):
            rec.parse_amount("twelve")

    def test_non_finite_amount_is_rejected(self):
        with self.assertRaises(rec.MalformedRowError):
            rec.parse_amount("NaN")


class ParseRowTests(unittest.TestCase):
    def test_wrong_column_count_is_rejected(self):
        with self.assertRaises(rec.MalformedRowError):
            rec.parse_row(["2024-01-01", "Groceries"])

    def test_extra_column_is_rejected(self):
        with self.assertRaises(rec.MalformedRowError):
            rec.parse_row(["2024-01-01", "Groceries", "10.00", "x", "y"])

    def test_empty_category_is_rejected(self):
        with self.assertRaises(rec.MalformedRowError):
            rec.parse_row(["2024-01-01", "  ", "10.00", "note"])

    def test_valid_row_trims_whitespace_and_drops_note(self):
        self.assertEqual(
            rec.parse_row([" 2024-01-01 ", "Groceries", "10.005", "weekly"]),
            ("2024-01-01", "Groceries", Decimal("10.01")),
        )


class ReadTransactionTests(unittest.TestCase):
    def setUp(self):
        self.path = None

    def tearDown(self):
        if self.path and os.path.exists(self.path):
            os.unlink(self.path)

    def _read(self, body, header=HEADER):
        self.path = write_csv(header + body)
        return rec.read_transactions(self.path)

    def test_good_rows_are_read_with_line_numbers_of_duplicates(self):
        good, warnings = self._read("a,b\n")
        self.assertEqual(warnings, [])
        self.assertEqual(good, [("a", "b", Decimal("0.00"))])

    def test_malformed_row_is_skipped_with_a_line_numbered_warning(self):
        good, warnings = self._read(
            "2024-01-01,Groceries,10.00,ok\n"
            "2024-01-02,Bills,12.00\n"                      # line 3: 3 columns
            "2024-01-03,Coffee,abc,not a number\n"           # line 4: bad amount
            "2024-01-04,Groceries,-3.00,refund\n"
        )
        self.assertEqual(len(warnings), 2)
        self.assertIn("line 3", warnings[0])
        self.assertIn("line 4", warnings[1])
        # The rest of the file is still processed.
        self.assertEqual(
            [(d, c, a) for d, c, a in good],
            [
                ("2024-01-01", "Groceries", Decimal("10.00")),
                ("2024-01-04", "Groceries", Decimal("-3.00")),
            ],
        )

    def test_blank_lines_are_ignored_without_a_warning(self):
        good, warnings = self._read("a,B,1.00,\n\n\nc,D,2.00,\n")
        self.assertEqual(warnings, [])
        self.assertEqual(len(good), 2)

    def test_wrong_header_is_rejected(self):
        with tempfile.NamedTemporaryFile(
            "w", suffix=".csv", delete=False, encoding="utf-8", newline=""
        ) as handle:
            handle.write("day,item,cost\n1,x,2\n")
            self.path = handle.name
        with self.assertRaises(rec.MalformedRowError):
            rec.read_transactions(self.path)

    def test_empty_file_is_rejected(self):
        self.path = write_csv("")
        with self.assertRaises(rec.MalformedRowError):
            rec.read_transactions(self.path)


class TotalsTests(unittest.TestCase):
    def test_totals_net_off_refunds(self):
        totals = rec.totals_by_category(
            [
                ("2024-01-01", "Groceries", Decimal("10.00")),
                ("2024-01-02", "Groceries", Decimal("-2.50")),
                ("2024-01-03", "Bills", Decimal("40.00")),
            ]
        )
        self.assertEqual(totals["Groceries"], Decimal("7.50"))
        self.assertEqual(totals["Bills"], Decimal("40.00"))

    def test_refund_can_drive_a_category_negative(self):
        totals = rec.totals_by_category([("d", "Refunds", Decimal("-5.25"))])
        self.assertEqual(totals["Refunds"], Decimal("-5.25"))

    def test_reconcile_returns_totals_and_warnings(self):
        path = write_csv(
            HEADER + "2024-01-01,Groceries,10.005,rounding up\nbad\n"
        )
        try:
            totals, warnings = rec.reconcile(path)
        finally:
            os.unlink(path)
        self.assertEqual(totals, {"Groceries": Decimal("10.01")})
        self.assertEqual(len(warnings), 1)
        self.assertIn("line 3", warnings[0])


class FormattingTests(unittest.TestCase):
    def test_format_money_always_shows_two_decimals(self):
        self.assertEqual(rec.format_money(Decimal("10")), "10.00")
        self.assertEqual(rec.format_money(Decimal("-0.5")), "-0.50")

    def test_summary_is_sorted_and_ends_with_total(self):
        totals = {
            "Utilities": Decimal("50.00"),
            "Groceries": Decimal("7.50"),
            "Bills": Decimal("40.00"),
        }
        self.assertEqual(
            rec.format_summary(totals).splitlines(),
            [
                "Bills        40.00",
                "Groceries     7.50",
                "Utilities    50.00",
                "TOTAL       97.50",
            ],
        )

    def test_categories_over_is_strict_and_sorted(self):
        totals = {"Bills": Decimal("40.00"), "Groceries": Decimal("50.00")}
        self.assertEqual(
            rec.categories_over(totals, Decimal("40.00")),
            [("Groceries", Decimal("50.00"))],
        )

    def test_categories_over_rejects_equal_and_below(self):
        totals = {"Bills": Decimal("40.00")}
        self.assertEqual(rec.categories_over(totals, Decimal("40.00")), [])
        self.assertEqual(rec.categories_over(totals, Decimal("40.01")), [])

    def test_format_over_when_nothing_qualifies(self):
        self.assertEqual(rec.format_over({"Bills": Decimal("40.00")}, Decimal("99")),
                         "No categories over the limit.")

    def test_format_over_lists_matches(self):
        totals = {"Bills": Decimal("40.00"), "Groceries": Decimal("50.00")}
        self.assertEqual(
            rec.format_over(totals, Decimal("40.00")).splitlines(),
            ["Groceries  50.00"],
        )


class EdgeCaseTests(unittest.TestCase):
    def test_grand_total_of_all_refunds_is_negative_zero_free(self):
        totals = {"Refunds": Decimal("-2.10"), "Fees": Decimal("0.10")}
        self.assertEqual(rec.grand_total(totals), Decimal("-2.00"))
        self.assertEqual(rec.format_money(rec.grand_total(totals)), "-2.00")


if __name__ == "__main__":
    unittest.main()
