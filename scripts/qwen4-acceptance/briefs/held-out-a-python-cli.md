Build a small Python command-line tool called `tally` in this empty workspace that reconciles a household budget from a CSV file.

- The CSV has columns `date,category,amount,note` (amounts are decimals; negative means a refund).
- `python -m tally summary <file.csv>` prints one line per category with its total, sorted by category name, then a `TOTAL` line. Money is printed with exactly two decimals.
- `python -m tally over <file.csv> --limit <amount>` prints only the categories whose total is above the limit, or `No categories over the limit.` when there are none.
- `python -m tally --help` explains both subcommands.
- A malformed row (wrong column count or an amount that is not a number) is skipped with a warning on stderr that names the line number; the rest of the file is still processed.
- Organise it as a package (`tally/` with `__init__.py`, `__main__.py` and at least one module for the reconciliation logic) and include a `unittest` suite under `tests/` that covers both subcommands, refunds, rounding and the malformed-row warning. `python -m unittest discover` must pass.

Tell me how to run it when you are done.
