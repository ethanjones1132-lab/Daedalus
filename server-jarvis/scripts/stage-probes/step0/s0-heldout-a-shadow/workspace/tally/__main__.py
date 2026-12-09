"""Command line entry point: ``python -m tally <subcommand> ...``."""

import argparse
import sys
from decimal import Decimal, InvalidOperation

from . import __version__
from .reconcile import (
    MalformedRowError,
    format_over,
    format_summary,
    reconcile,
)

PROG = "tally"
DESCRIPTION = (
    "Reconcile a household budget from a CSV file with columns "
    "date,category,amount,note. Negative amounts are refunds."
)


def build_parser() -> argparse.ArgumentParser:
    """Command line definition, including help text for both subcommands."""
    parser = argparse.ArgumentParser(prog=PROG, description=DESCRIPTION)
    parser.add_argument(
        "--version", action="version", version="%(prog)s " + __version__
    )
    subparsers = parser.add_subparsers(dest="command", metavar="<command>")

    summary = subparsers.add_parser(
        "summary",
        help="print one line per category plus a TOTAL line",
        description=(
            "Print one line per category with its total, sorted by category "
            "name, then a TOTAL line. Amounts use exactly two decimals and "
            "negative amounts act as refunds."
        ),
    )
    summary.add_argument("file", metavar="FILE", help="budget CSV file to reconcile")

    over = subparsers.add_parser(
        "over",
        help="print only the categories whose total is above LIMIT",
        description=(
            "Print only the categories whose total is above the given limit, "
            "sorted by category name, then a TOTAL line for the matches. "
            "Prints 'No categories over the limit.' when none qualify."
        ),
    )
    over.add_argument("file", metavar="FILE", help="budget CSV file to reconcile")
    over.add_argument(
        "--limit",
        required=True,
        metavar="AMOUNT",
        help="category totals above this amount are reported",
    )
    return parser


def parse_limit(raw: str) -> Decimal:
    """Turn the --limit argument into a two-decimal Decimal or fail cleanly."""
    try:
        return Decimal((raw or "").strip())
    except InvalidOperation:
        raise argparse.ArgumentTypeError("limit %r is not a number" % raw)


def main(argv=None) -> int:
    """Run the CLI. Returns the process exit status."""
    parser = build_parser()
    args = parser.parse_args(argv)
    if not args.command:
        parser.print_help()
        return 2

    try:
        totals, warnings = reconcile(args.file)
    except OSError as exc:
        print("tally: error: %s" % exc, file=sys.stderr)
        return 2
    except MalformedRowError as exc:
        print("tally: error: %s" % exc, file=sys.stderr)
        return 2

    for warning in warnings:
        print(warning, file=sys.stderr)

    if args.command == "summary":
        print(format_summary(totals))
    else:
        try:
            limit = parse_limit(args.limit)
        except argparse.ArgumentTypeError as exc:
            parser.error(str(exc))
        print(format_over(totals, limit))
    return 0


if __name__ == "__main__":
    sys.exit(main())
