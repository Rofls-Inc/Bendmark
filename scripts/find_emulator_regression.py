"""Совместимая команда поиска замедления эмулятора."""

import sys

from find_regression import main
from regression_profiles import ROOT


if __name__ == "__main__":
    sys.exit(main(ROOT / "build/emulator-bisect", emulator_only=True))
