import type { Run, StepResult } from '../api/types'
// Копия testdata/results/limit-found.json: файлы вне services/web не попадают в сборку Docker.
// CI сверяет копию с оригиналом (web.yml).
import result from './limit-found.json'

// Фикстура отчёта для тестов веб-интерфейса.
// Анализ — то, что координатор отдаёт для этого файла с порогами анализатора по умолчанию.
export const limitFoundRun: Run = {
  id: '7f1c2b8e-0000-4000-8000-000000000001',
  scenario: {
    name: result.scenario_name,
    target: { url: 'http://abstock:8080/', method: 'GET' },
    steps: result.steps.map((s) => ({ target_rps: s.target_rps, duration_seconds: s.duration_seconds })),
  },
  status: 'completed',
  created_at: '2026-10-01T12:00:00Z',
  started_at: '2026-10-01T12:00:01Z',
  finished_at: '2026-10-01T12:05:16Z',
  error: null,
  // В файле нет skipped_count, а координатор отдаёт его всегда
  steps: result.steps.map((s): StepResult => ({ ...s, skipped_count: 0 })),
  analysis: {
    status: 'found',
    limit_rps: 350,
    failed_step_index: 7,
    limit_confirmed: false,
    reasons: [
      'p99 812 мс выше порога 500 мс',
      'пропускная выросла на 3 запр/с при росте нагрузки на 50 запр/с',
      'ошибок 2.4 % при пороге 1 %',
    ],
    analyzed_steps: 7,
    message: 'Предел: 350 запр/с, отказ на ступени 7 (400 запр/с), предел не подтверждён: ступени закончились на первой с отказом',
  },
}
