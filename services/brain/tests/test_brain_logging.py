"""The brain's INFO lines (e.g. `llm route=...`) must reach stderr under uvicorn, whose own
logging setup leaves the root logger at WARNING."""

import subprocess
import sys

SCRIPT = """
import logging
import tubelore_brain.app  # noqa: F401
logging.getLogger("tubelore_brain.router").info("llm route=free model=m est_in=1 reason=fits")
logging.getLogger("tubelore_brain").debug("debug line stays hidden")
"""


def test_info_lines_reach_stderr_without_root_logging_setup():
    out = subprocess.run(
        [sys.executable, "-c", SCRIPT], capture_output=True, text=True, timeout=120, check=True
    )
    assert "llm route=free model=m est_in=1 reason=fits" in out.stderr
    assert "debug line stays hidden" not in out.stderr
