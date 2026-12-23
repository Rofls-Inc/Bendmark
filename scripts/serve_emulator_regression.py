"""Совместимая команда запуска локального API поиска."""

from serve_regression import main


if __name__ == "__main__":
    main(legacy=True)
