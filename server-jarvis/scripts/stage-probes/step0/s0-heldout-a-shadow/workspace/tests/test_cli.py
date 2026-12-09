"""End-to-end tests for the ``python -m tally`` command line interface.

These exercise :func:`tally.__main__.main` with real temporary CSV files so
that the summary subcommand, the over subcommand, the help text, refunds,
rounding and the malformed-row warning are all covered through the CLI.

Run everything with ``python -m unittest discover`` from the project root.
"""

import contextlib
import io
import os
import runpy
import tempfile
import unittest
from decimal import Decimal

from tally.__main__ import main

OVER_LIMIT_MESSAGE = "No categories over the limit."

SAMPLE = (
    "date,category,amount,note\n"
    "2024-01-01,Groceries,42.50,weekly shop\n"
    "2024-01-02,Bills,120.00,electricity\n"
    "2024-01-03,Groceries,-6.25,refund for returned goods\n"  # refund
    "2024-01-04,Utilities,18.00,internet\n"
    "2024-01-05,Coffee,3.005,rounded half up\n"
    "2024-01-06,Bad Row\n"                                     # 2 columns
    "2024-01-07,Coffee,free,not a number\n"                    # bad amount
    "2024-01-08,Bills,-20.00,credit\n"
)


def write_csv(text):
    """Write ``text`` to a temporary CSV file and return its path."""
    handle = tempfile.NamedTemporaryFile(
        "w", suffix=".csv", delete=False, encoding="utf-8", newline=""
    )
    handle.write(text)
    handle.close()
    return handle.name


class CliTestCase(unittest.TestCase):
    """Base class: run ``main`` capturing stdout and stderr."""

    def setUp(self):
        self.paths = []

    def tearDown(self):
        for path in self.paths:
            if os.path.exists(path):
                os.unlink(path)

    def csv(self, text=SAMPLE):
        """Create a fixture CSV that is cleaned up automatically."""
        path = write_csv(text)
        self.paths.append(path)
        return path

    def run_cli(self, *argv):
        """Return ``(exit_code, stdout, stderr)`` for one CLI invocation."""
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = main(list(argv))
        return code, out.getvalue(), err.getvalue()


class SummaryCommandTests(CliTestCase):
    def test_exits_zero_and_prints_two_decimal_money(self):
        code, out, _err = self.run_cli("summary", self.csv())
        self.assertEqual(code, 0)
        lines = out.splitlines()
        self.assertEqual(len(lines), 5)  # 4 categories + TOTAL
        for line in lines:
            money = line.rsplit("  ", 1)[-1]
            self.assertRegex(money, r"^-?\d+\.\d\d$", money)

    def test_categories_are_sorted_and_total_last(self):
        _, out, _err = self.run_cli("summary", self.csv())
        names = [line.rsplit("  ", 1)[0].strip() for line in out.splitlines()]
        self.assertEqual(
            names, ["Bills", "Coffee", "Groceries", "Utilities", "TOTAL"]
        )

    def test_refunds_reduce_the_category_total(self):
        _, out, _err = self.run_cli("summary", self.csv())
        by_name = {
            line.rsplit("  ", 1)[0].strip(): line.rsplit("  ", 1)[1].strip()
            for line in out.splitlines()
        }
        # 42.50 - 6.25
        self.assertEqual(by_name["Groceries"], "36.25")
        # 120.00 - 20.00
        self.assertEqual(by_name["Bills"], "100.00")

    def test_rounding_is_half_up_in_the_output(self):
        _, out, _err = self.run_cli(
            "summary", self.csv("date,category,amount,note\n"
                                "2024-01-01,X,2.345,penny up\n")
        )
        self.assertIn("X  2.35", out)

    def test_total_line_is_last_and_sums_every_category(self):
        _, out, _err = self.run_cli("summary", self.csv(HEADER_AND_ROWS))
        lines = out.splitlines()
        self.assertTrue(lines[-1].startswith("TOTAL"))
        self.assertEqual(lines[-1].rsplit("  ", 1)[1].strip(), "231.26")

    def test_each_sale_is_rounded_before_summing(self):
        _, out, _err = self.run_cli("summary", self.csv("date,category,amount,note\n"
            "2024-01-01,Cents,0.005\n"
            "2024-01-02,Cents,0.005\n"))
        self.assertIn("Cents  0.01", out)

    def test_empty_file_still_prints_a_zero_total(self):
        code, out, err = self.run_cli(
            "summary", self.csv("date,category,amount,note\n")
        )
        self.assertEqual(code, 0)
        self.assertEqual(err.strip(), "")
        self.assertEqual(out.strip().splitlines(), ["TOTAL  0.00"])

    def test_malformed_rows_warn_on_stderr_and_processing_continues(self):
        code, out, err = self.run_cli("summary", self.csv())
        self.assertEqual(code, 0, "bad rows must not abort the run")
        warnings = [line for line in err.splitlines() if line.strip()]
        self.assertEqual(len(warnings), 2)
        self.assertIn("line 7", warnings[0])   # wrong column count
        self.assertIn("line 8", warnings[1])   # non-numeric amount
        self.assertEqual(len(out.splitlines()), 5)  # good rows still totalled

    def test_warning_goes_to_stderr_not_stdout(self):
        _, out, err = self.run_cli("summary", self.csv())
        self.assertNotIn("warning", out)
        self.assertIn("warning", err)

    def test_missing_file_is_reported_on_stderr(self):
        code, _out, err = self.run_cli("summary", "does-not-exist.csv")
        self.assertEqual(code, 2)
        self.assertIn("error", err)


class OverCommandTests(CliTestCase):
    def test_only_categories_above_the_limit_are_printed(self):
        code, out, _err = self.run_cli("over", self.csv(), "--limit", "50.00")
        self.assertEqual(code, 0)
        self.assertEqual(out.splitlines(), ["Bills  100.00"])

    def test_limit_is_strictly_greater_than(self):
        _, out, _err = self.run_cli("over", self.csv(), "--limit", "100.00")
        self.assertEqual(out.strip(), OVER_LIMIT_MESSAGE)

    def test_empty_state_message_when_nothing_qualifies(self):
        code, out, err = self.run_cli(
            "over", self.csv(), "--limit", "999999.00"
        )
        self.assertEqual(code, 0)
        self.assertEqual(err.strip(), "")
        self.assertEqual(out.strip(), OVER_LIMIT_MESSAGE)

    def test_decimal_and_integer_limits_both_work(self):
        _, out_a, _err = self.run_cli("over", self.csv(), "--limit", "40")
        _, out_b, _err = self.run_cli("over", self.csv(), "--limit", "40.00")
        self.assertEqual(out_a, out_b)
        # Only Bills (100.00) is strictly above 40.00.
        self.assertEqual(
            [line.rsplit("  ", 1)[0].strip() for line in out_a.splitlines()],
            ["Bills"],
        )

    def test_limit_argument_is_required(self):
        with self.assertRaises(SystemExit) as ctx:
            with contextlib.redirect_stderr(io.StringIO()):
                self.run_cli("over", self.csv())
        self.assertEqual(ctx.exception.code, 2)

    def test_non_numeric_limit_is_rejected(self):
        with self.assertRaises(SystemExit) as ctx:
            with contextlib.redirect_stderr(io.StringIO()):
                self.run_cli("over", self.csv(), "--limit", "free")
        self.assertEqual(ctx.exception.code, 2)

    def test_malformed_rows_warn_and_the_rest_is_still_filtered(self):
        code, out, err = self.run_cli("over", self.csv(), "--limit", "30.00")
        self.assertEqual(code, 0)
        self.assertEqual(len([w for w in err.splitlines() if w.strip()]), 2)
        self.assertEqual(out.splitlines(), ["Bills  100.00"])


class HelpTests(unittest.TestCase):
    def run_help(self, *argv):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            try:
                main(list(argv))
            except SystemExit as exc:
                self.assertEqual(exc.code, 0)
        return out.getvalue() + err.getvalue()

    def test_top_level_help_mentions_both_subcommands(self):
        text = self.run_help("--help")
        self.assertIn("summary", text)
        self.assertIn("over", text)

    def test_each_subcommand_has_its_own_help(self):
        self.assertIn("TOTAL line", self.run_help("summary", "--help"))
        limit_help = self.run_help("over", "--help")
        self.assertIn("--limit", limit_help)
        self.assertIn("No categories over the limit.", limit_help)

    def test_no_subcommand_prints_help_and_exits_nonzero(self):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            self.assertEqual(main([]), 2)
        self.assertIn("summary", out.getvalue())


class ModuleEntryPointTests(unittest.TestCase):
    def test_python_dash_m_tally_is_runnable(self):
        """``python -m tally`` works as a module entry point."""
        path = write_csv(
            "date,category,amount,note\n2024-01-02,Cents,2.005,rounds\n"
        )
        out, err = io.StringIO(), io.StringIO()
        try:
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                runpy.run_module("tally", run_name="__main__", alter_sys=True)
        finally:
            os.unlink(path)
        self.assertEqual(out.getvalue().strip().splitlines(),
                         ["Cents  2.01", "TOTAL  2.01"])


HEADER_AND_ROWS = (
    "date,category,amount,note\n"
    "2024-01-01,Groceries,100.00,shop\n"
    "2024-01-02,Bills,100.00,electric\n"
    "2024-01-03,Utilities,18.00,internet\n"
    "2024-01-04,Coffee,13.26,beans\n"
)


if __name__ == "__main__":
    unittest.main()
