"""Pinned controls for the checkpoint and cache rollout.

These describe the three arms and the grades a live run has to meet.
They do not start a model. The server tests enforce the same grades.
"""

from __future__ import annotations

CONTROLS = {
    "pricing": {
        "includes": ["cli", "readme", "repeat-read", "fractional-price"],
        "grade": "each requirement is accepted on its own checkpoint",
    },
    "omitted_readme": {
        "includes": ["green pricing suite", "readme requirement unmet"],
        "grade": "partial",
    },
    "deadline": {
        "includes": ["stop after a successful write", "before the final response"],
        "grade": "observed write stays unverified until a check is tied to that version",
    },
}


def control_ids() -> list[str]:
    return list(CONTROLS)
