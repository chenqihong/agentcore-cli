"""Puts the template's agent folder on sys.path, so the tests import main.py and sync.py as copied."""

import sys
from pathlib import Path

# The template files are imported from src/assets/, which create copies into every new project:
# write no __pycache__ there (create skips one too, but the asset folder stays clean).
sys.dont_write_bytecode = True

TEMPLATES = Path(__file__).resolve().parents[2] / "src" / "assets" / "templates"
AGENT_DIR = TEMPLATES / "codex" / "agent"
# sync.py is shared by every agent and copied beside main.py; main.py imports it from there.
sys.path.insert(0, str(TEMPLATES / "thirdparty-shared" / "agent"))
sys.path.insert(0, str(AGENT_DIR))
