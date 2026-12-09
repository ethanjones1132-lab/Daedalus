"""tally - a small household budget reconciliation tool.

Public API::

    from tally import reconcile, format_summary, format_over

The command line front end lives in :mod:`tally.__main__` and is reached with
``python -m tally <command> ...``.
"""

from .reconcile import (
    MalformedRowError,
    categories_over,
    format_category_line,
    format_money,
    format_over,
    format_summary,
    grand_total,
    parse_amount,
    parse_row,
    read_transactions,
    reconcile,
    sorted_categories,
    totals_by_category,
)

__version__ = "0.1.0"

__all__ = [
    "MalformedRowError",
    "categories_over",
    "format_category_line",
    "format_money",
    "format_over",
    "format_summary",
    "grand_total",
    "parse_amount",
    "parse_row",
    "read_transactions",
    "reconcile",
    "sorted_categories",
    "totals_by_category",
    "__version__",
]
