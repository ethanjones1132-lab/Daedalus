"""Reconciliation logic for household budget CSV files.

Money is handled with :class:`decimal.Decimal` quantised to two decimal
places so that totals never drift through binary floating point.
"""

import csv
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
from typing import Dict, List, Optional, Tuple

REQUIRED_COLUMNS = ["date", "category", "amount", "note"]

TWO_PLACES = Decimal("0.01")


class MalformedRowError(ValueError):
    """Raised when a CSV row cannot be reconciled."""


def parse_amount(raw: str) -> Decimal:
    """Return ``raw`` as a Decimal quantised to two decimal places.

    Empty amounts are treated as zero so that blank cells stay usable;
    anything that is not a number is rejected.
    """
    text = (raw or "").strip()
    if not text:
        text = "0"
    try:
        value = Decimal(text)
    except InvalidOperation:
        raise MalformedRowError("amount %r is not a number" % raw)
    if not value.is_finite():
        raise MalformedRowError("amount %r is not a number" % raw)
    return value.quantize(TWO_PLACES, rounding=ROUND_HALF_UP)


def parse_row(row) -> Tuple[str, str, Decimal]:
    """Validate one CSV row, returning ``(date, category, amount)``."""
    if row is None:
        raise MalformedRowError("empty row")
    if len(row) != len(REQUIRED_COLUMNS):
        raise MalformedRowError(
            "expected %d columns, found %d" % (len(REQUIRED_COLUMNS), len(row))
        )
    date, category, amount, _note = row
    if not (category or "").strip():
        raise MalformedRowError("category is empty")
    return date.strip(), category.strip(), parse_amount(amount)


def read_transactions(path) -> Tuple[List[Tuple[str, str, Decimal]], List[str]]:
    """Read the budget file.

    Returns the surviving transactions and one warning string per skipped
    row. Warnings name the physical line number in the file (the header is
    line 1) so they can be pointed straight at the offending row.
    """
    good: List[Tuple[str, str, Decimal]] = []
    warnings: List[str] = []
    with open(path, newline="", encoding="utf-8") as handle:
        reader = csv.reader(handle)
        header = next(reader, None)
        if header is None:
            raise MalformedRowError("file is empty: no header row")
        normalised = [(column or "").strip().lower() for column in header[:4]]
        if normalised != REQUIRED_COLUMNS:
            raise MalformedRowError(
                "header must be %s, found %s" % (
                    ",".join(REQUIRED_COLUMNS), ",".join(header)
                )
            )
        for line_number, row in enumerate(reader, start=2):
            if not row or not [cell.strip() for cell in row if cell]:
                continue  # blank lines carry no transaction
            try:
                good.append(parse_row(row))
            except MalformedRowError as exc:
                warnings.append(
                    "warning: line %d skipped: %s" % (line_number, exc)
                )
    return good, warnings


def totals_by_category(transactions) -> Dict[str, Decimal]:
    """Sum amounts per category. Negative amounts are refunds."""
    totals: Dict[str, Decimal] = {}
    for _date, category, amount in transactions:
        totals[category] = totals.get(category, Decimal("0.00")) + amount
    return {name: totals[name].quantize(TWO_PLACES) for name in totals}


def reconcile(path) -> Tuple[Dict[str, Decimal], List[str]]:
    """Reconcile a budget file, focusing on ``(totals, warnings)``.

    ``totals`` maps category name to its two-decimal total; refunds have
    already been subtracted.
    """
    transactions, warnings = read_transactions(path)
    return totals_by_category(transactions), warnings


def sorted_categories(totals: Dict[str, Decimal]) -> List[str]:
    """Category names in sorted order."""
    return sorted(totals)


def grand_total(totals: Dict[str, Decimal]) -> Decimal:
    """Sum of every category total, quantised to two decimals."""
    return sum(totals.values(), Decimal("0.00")).quantize(TWO_PLACES)


def format_money(value: Decimal) -> str:
    """Format ``value`` with exactly two decimal places."""
    return format(value.quantize(TWO_PLACES), "f")


def format_category_line(name: str, total: Decimal, width: Optional[int] = None) -> str:
    """One category as ``name<pad>  <total>``."""
    if width is None:
        width = max(len(name), 1)
    return "%-*s  %s" % (width, name, format_money(total))


def format_summary(totals: Dict[str, Decimal]) -> str:
    """Full ``summary`` output: categories sorted, then a TOTAL line."""
    names = sorted_categories(totals)
    width = max([len(name) for name in names] + [len("TOTAL")])
    lines = [format_category_line(name, totals[name], width) for name in names]
    lines.append(format_category_line("TOTAL", grand_total(totals), width))
    return "\n".join(lines)


def categories_over(totals: Dict[str, Decimal], limit: Decimal) -> List[Tuple[str, Decimal]]:
    """Categories whose total is strictly above ``limit``, sorted by name."""
    limit = Decimal(limit).quantize(TWO_PLACES, rounding=ROUND_HALF_UP)
    return [
        (name, totals[name])
        for name in sorted_categories(totals)
        if totals[name] > limit
    ]


def format_over(totals: Dict[str, Decimal], limit: Decimal) -> str:
    """``over`` output, or the empty-state message when nothing qualifies."""
    matches = categories_over(totals, limit)
    if not matches:
        return "No categories over the limit."
    width = max(len(name) for name, _ in matches)
    return "\n".join(format_category_line(name, total, width) for name, total in matches)
