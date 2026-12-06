import unittest

from scripts.direct_vs_orchestrated.controls import CONTROLS, control_ids
from scripts.direct_vs_orchestrated.runner import build_parser, trial_flags_from_args


class TrialFlagTests(unittest.TestCase):
    def test_omitted_flags_keep_the_server_default(self) -> None:
        args = build_parser().parse_args(["--llama-server", "llama.exe", "--model", "model.gguf", "--out-dir", "out"])
        self.assertEqual(trial_flags_from_args(args), {
            "checkpoints": None,
            "stable_cache": None,
            "read_bundle": None,
            "fused_action": None,
        })

    def test_each_flag_is_independent(self) -> None:
        args = build_parser().parse_args([
            "--llama-server", "llama.exe", "--model", "model.gguf", "--out-dir", "out",
            "--checkpoints", "--no-stable-cache", "--read-bundle", "--fused-action",
        ])
        self.assertEqual(trial_flags_from_args(args), {
            "checkpoints": True,
            "stable_cache": False,
            "read_bundle": True,
            "fused_action": True,
        })

    def test_pinned_controls_stay_distinct(self) -> None:
        self.assertEqual(control_ids(), ["pricing", "omitted_readme", "deadline"])
        self.assertEqual(CONTROLS["omitted_readme"]["grade"], "partial")
        self.assertIn("before the final response", CONTROLS["deadline"]["includes"])


if __name__ == "__main__":
    unittest.main()
