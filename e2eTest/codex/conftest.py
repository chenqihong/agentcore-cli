"""Puts the template's agent folder on sys.path, so the tests import main.py and sync.py as copied."""

import sys
from pathlib import Path

AGENT_DIR = Path(__file__).resolve().parents[2] / "src" / "assets" / "templates" / "codex" / "agent"
sys.path.insert(0, str(AGENT_DIR))
