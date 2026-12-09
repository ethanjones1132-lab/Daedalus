# tally

A small command line tool that reconciles a household budget from a CSV file.

## Layout

```
tally/__init__.py      package metadata
tally/__main__.py      CLI (argparse, subcommands `summary` and `over`)
tally/reconcile.py     decimal parsing, per-category totals, formatting, warnings
tests/test_reconcile.py  unit tests for the reconciliation logic
tests/test_cli.py        unit tests for both subcommands, help and warnings
sample_budget.csv        a small fixture covering refunds and a bad row
```

Requires Python 3.8+ and the standard library only - no third party packages.

## Run the tool

Run it from a directory that contains `tally/` (this project root), since
`python -m tally` imports the package from the working directory.

```sh
# every line: one line per category, sorted by category name, then TOTAL
python -m tally summary sample_budget.csv

# only the categories whose total is above the limit
python -m tally over sample_budget.csv --limit 200

# help for the tool and for each subcommand
python -m tally --help
python -m tally summary --help
python -m tally over --help
```

`sample_budget.csv` produces:

```
$ python -m tally summary sample_budget.csv
warning: line 5 skipped: amount '12.3.4' is not a number
groceries  133.25
household   42.50
transport  180.00
TOTAL      355.75

$ python -m tally over sample_budget.csv --limit 200
No categories over the limit.

$ python -m tally over sample_budget.csv --limit 100
groceries  133.25
transport  180.00
```

## Input format

The CSV must start with the header `date,category,amount,note`.

- `amount` is a decimal written in plain notation (`12.50`, `-3.25`).
- A negative `amount` is a refund and reduces that category's total.
- `note` may be empty and is ignored; surrounding whitespace is trimmed.

A malformed row - wrong column count, an amount that is not a number, or an
empty category - is skipped. Each one is reported on stderr as
`warning: line N skipped: <reason>`, using the physical line number from the
file, and the remaining rows are still processed (exit status stays 0).
Bad header, unreadable file or a bad `--limit` value are hard errors (exit 2).

## Semantics

- All money maths uses `decimal.Decimal`, so floats never enter the totals.
- Every amount is rounded half-up to two decimals before it is totalled.
- `TOTAL` is the sum of the category totals.
- `over` reports categories strictly above the limit (`==` and below are not
  reported) and prints `No categories over the limit.` when none qualify.

## Run the tests

From the project root:

```sh
python -m unittest discover
```

This discovers both `tests/test_reconcile.py` and `tests/test_cli.py`.
