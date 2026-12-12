import importlib.util
import json
import os
import sys
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path


def run(root, example, index):
    name = example["exportName"]
    if name.startswith("__") and name.endswith("__"):
        return False, "refused dunder export"

    try:
        path = (root / example["module"]).resolve(strict=True)
        if not path.is_relative_to(root) or path == root:
            return False, "module is outside the acceptance copy"
        spec = importlib.util.spec_from_file_location(f"_jarvis_example_{index}", path)
        module = importlib.util.module_from_spec(spec)
    except BaseException as error:
        return False, f"could not load {example['module']}: {error}"

    old_path = sys.path[:]
    sys.path[:0] = [str(root), str(path.parent)]
    sys.modules[spec.name] = module
    try:
        try:
            spec.loader.exec_module(module)
        except BaseException as error:
            return False, f"could not import {example['module']}: {error}"

        fn = vars(module).get(name)
        if not callable(fn):
            return False, f"export {name} is not a function"
        if getattr(fn, "__module__", None) != module.__name__:
            return False, f"export {name} was not defined in the target module"

        try:
            value = fn(*json.loads(example["argsJson"]))
        except BaseException as error:
            detail = str(error)
            passed = example["outcome"] == "throws" and example["messageHas"].lower() in detail.lower()
            return passed, f"threw: {detail}"
        if example["outcome"] == "throws":
            return False, "returned instead of throwing"
        passed = value == json.loads(example["valueJson"])
        return passed, "returned the expected value" if passed else "returned a different value"
    finally:
        sys.path[:] = old_path
        sys.modules.pop(spec.name, None)


def main():
    root = Path(sys.argv[1]).resolve(strict=True)
    examples = json.loads(Path(sys.argv[2]).read_text(encoding="utf-8"))
    marker = sys.argv[3]
    with open(os.devnull, "w", encoding="utf-8") as sink:
        for index, example in enumerate(examples):
            with redirect_stdout(sink), redirect_stderr(sink):
                try:
                    passed, detail = run(root, example, index)
                except BaseException as error:
                    passed, detail = False, str(error)
            line = {"id": example["id"], "pass": bool(passed), "detail": detail[:300]}
            # The leading newline terminates any partial line the module
            # left on stdout, so this record starts a fresh line. The
            # per-spawn marker prefix separates fixed-runner records from
            # module output written to the same stdout.
            print("\n" + marker + ":" + json.dumps(line), flush=True)


if __name__ == "__main__":
    main()
