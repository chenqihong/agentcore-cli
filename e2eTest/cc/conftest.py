"""Loads the cc template's main.py as `cc_main`, beside the shared sync.py, so its tests can run in
the same pytest process as the Codex template's (both files are named main.py)."""

import importlib.util
import sys
from pathlib import Path

# The template files are imported from src/assets/, which create copies into every new project:
# write no __pycache__ there (create skips one too, but the asset folder stays clean).
sys.dont_write_bytecode = True

TEMPLATES = Path(__file__).resolve().parents[2] / "src" / "assets" / "templates"
AGENT_DIR = TEMPLATES / "cc" / "agent"
sys.path.insert(0, str(TEMPLATES / "thirdparty-shared" / "agent"))

_spec = importlib.util.spec_from_file_location("cc_main", AGENT_DIR / "main.py")
cc_main = importlib.util.module_from_spec(_spec)
sys.modules["cc_main"] = cc_main
_spec.loader.exec_module(cc_main)
