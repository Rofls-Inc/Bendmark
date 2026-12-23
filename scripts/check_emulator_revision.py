"""Совместимая команда проверки ревизии эмулятора."""

import sys

from check_revision import main
from regression_profiles import ROOT


if __name__ == "__main__":
    sys.exit(main(ROOT / "build/emulator-revisions", emulator_only=True))
