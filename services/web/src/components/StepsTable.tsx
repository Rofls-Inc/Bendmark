import type { Analysis, StepResult } from '../api/types'
import { P99_THRESHOLD_MS, formatNumber, hasVerdicts, stepVerdict, type StepVerdict } from '../run/view'

interface Props {
  steps: StepResult[]
  analysis?: Analysis | null
  fullStepLabel?: boolean
  selectedStepIndex?: number
  // Ступень, которая идёт сейчас: строка-заглушка под таблицей
  runningStep?: { index: number; targetRps: number } | null
}

const verdictLabel: Record<StepVerdict, string> = {
  ok: 'норма',
  limit: 'предел',
  failed: 'отказ',
  after: '',
  'not-analyzed': 'не анализ.',
}

export function StepsTable({ steps, analysis = null, runningStep, fullStepLabel, selectedStepIndex }: Props) {
  const sorted = [...steps].sort((a, b) => a.index - b.index)
  const withVerdicts = hasVerdicts(analysis)
  // Колонка пропусков нужна, только если агент хоть раз не успевал
  const showSkipped = sorted.some((s) => s.skipped_count > 0)
  const showSuccessful = sorted.some((s) => s.successful_rps_in_step != null)
  const columns = 7 + Number(showSkipped) + Number(showSuccessful) + Number(withVerdicts)

  return (
    // На узком экране таблица прокручивается сама, а не растягивает страницу
    <div className="table-scroll">
      <table className="steps">
        <thead>
          <tr>
            <th>{fullStepLabel ? 'Ступень' : 'Ступ.'}</th>
            <th>Нагрузка</th>
            <th>Пропускная</th>
            {showSuccessful && <th title="Успешные ответы до конца ступени в секунду">Успехи в окне, RPS</th>}
            <th>p50</th>
            <th>p90</th>
            <th>p99</th>
            <th>Ошибки</th>
            {showSkipped && <th>Пропуски</th>}
            {withVerdicts && <th>Статус</th>}
          </tr>
        </thead>
        <tbody>
          {sorted.map((s) => {
            const verdict = stepVerdict(s, analysis)
            const selected = s.index === selectedStepIndex
            return (
              <tr key={s.index} aria-current={selected || undefined}
                className={[verdict && `verdict-${verdict}`, selected && 'report-step-selected'].filter(Boolean).join(' ')}>
                <td>{s.index}</td>
                <td>{formatNumber(s.target_rps)}</td>
                <td>{formatNumber(s.throughput_rps, 1)}</td>
                {showSuccessful && (
                  <td>{s.successful_rps_in_step == null ? '—' : formatNumber(s.successful_rps_in_step, 1)}</td>
                )}
                <td>{formatNumber(s.latency_ms.p50)}</td>
                <td>{formatNumber(s.latency_ms.p90)}</td>
                <td className={s.latency_ms.p99 > P99_THRESHOLD_MS ? 'bad' : undefined}>
                  {formatNumber(s.latency_ms.p99)}
                </td>
                <td>
                  {formatNumber(s.errors.rate_percent, 1)} %
                  <span className="muted"> · {formatNumber(s.errors.count)}</span>
                </td>
                {showSkipped && (
                  <td
                    className={s.skipped_count > 0 ? 'warn' : 'muted'}
                    title={s.skipped_count > 0 ? 'Агент не успевал отправлять запросы' : undefined}
                  >
                    {formatNumber(s.skipped_count)}
                  </td>
                )}
                {withVerdicts && (
                  <td className="verdict" title={verdict === 'not-analyzed'
                    ? 'В анализ вошли только ступени до первой с пропусками' : undefined}>
                    {verdict && verdictLabel[verdict]}
                  </td>
                )}
              </tr>
            )
          })}
          {runningStep && (
            <tr className="running">
              <td>{runningStep.index}</td>
              <td>{formatNumber(runningStep.targetRps)}</td>
              <td colSpan={columns - 2} className="muted">идёт…</td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  )
}
