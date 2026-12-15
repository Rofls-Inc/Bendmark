# Замедление эмулятора под нагрузкой

Демо-ветка содержит две соседние версии. В последнем коммите общий мьютекс
остаётся захваченным на время обработки запроса. При 50 мс на запрос это
ограничивает обработку примерно до 20 запросов в секунду. На ступени 5 запр/с
запросы успевают по одному, а на 30 запр/с должны начать ждать друг друга.

Запускать из корня отдельной копии на ветке `demo/113-emulator-regression`.
Для обеих версий используем один координатор, те же агенты и те же настройки
эмулятора. При переключении версии пересобираем только эмулятор.

```bash
export EMULATOR_MODE=saturation
export EMULATOR_WORKERS=16
export EMULATOR_QUEUE_SIZE=64
export EMULATOR_SERVICE_TIME=50ms
export EMULATOR_JITTER=0s
export EMULATOR_OUTLIER_RATE=0

git switch --detach demo/113-emulator-regression^
docker compose -p bendmark-113 --profile emulator up --build -d --wait coordinator emulator
python3 scripts/measure_emulator_regression.py /tmp/bendmark-113-before

git switch demo/113-emulator-regression
docker compose -p bendmark-113 --profile emulator up --build -d --wait --no-deps emulator
python3 scripts/measure_emulator_regression.py /tmp/bendmark-113-after
```

Сравниваем p99, долю ошибок и пропуски на ступени 30 запр/с во всех шести
отчётах. Минимальный p99 после изменения должен быть выше максимального p99
до изменения. Для проверки одиночной обработки смотрим ступень 5 запр/с.
В JSON сохраняются хеш сборки и полный ответ координатора.
