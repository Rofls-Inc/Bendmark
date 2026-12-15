// Сущности из docs/domain.md. Имена полей как в JSON координатора (snake_case).

export interface Target {
  url: string
  // GET, POST, PUT, PATCH или DELETE
  method: string
  // Заголовки и тело каждого запроса; у старых прогонов и GET-сценариев их нет (null)
  headers?: Record<string, string> | null
  body?: string | null
}

export interface Step {
  target_rps: number
  duration_seconds: number
}

export type EmulatorMode = 'healthy' | 'reject' | 'saturation' | 'slow'

export interface EmulatorSettings {
  mode: EmulatorMode
  service_time: string
  workers: number
  queue_size: number
  slow_delay: string
  jitter: string
  outlier_rate: string
  outlier_delay: string
  seed: string
}

export interface EmulatorConfiguration {
  target_url: string
  capacity_rps: number
  settings: EmulatorSettings
}

export interface Scenario {
  name: string
  target: Target
  steps: Step[]
}

export type RunStatus = 'created' | 'running' | 'completed' | 'failed' | 'aborted'

export const FINAL_STATUSES: readonly RunStatus[] = ['completed', 'failed', 'aborted']

export interface StepResult {
  index: number
  target_rps: number
  duration_seconds: number
  request_count: number
  throughput_rps: number
  successful_rps_in_step?: number
  latency_ms: { p50: number; p90: number; p99: number }
  errors: { count: number; rate_percent: number }
  // Тики, которые агент не отправил: не было свободного рабочего потока
  skipped_count: number
  load_started_unix_us?: number
  load_ended_unix_us?: number
}

export interface TelemetrySnapshot {
  captured_at: string
  started_at: string
  workers_busy: number | null
  workers_total: number | null
  queue_length: number | null
  queue_capacity: number | null
  rejected_total: number | null
  process?: {
    cpu_percent: number | null
    memory_bytes: number | null
    active_http_requests: number | null
  } | null
}

export interface RunTelemetry {
  status: 'disabled' | 'unavailable' | 'partial' | 'complete'
  failed_polls: number
  snapshots: { snapshot: TelemetrySnapshot }[]
}

// pending — прогон завершён, анализатор ещё не ответил
export type AnalysisStatus = 'pending' | 'found' | 'not_found' | 'undetermined' | 'error'

// Поиск предела, как в Analysis.cs координатора
export interface Analysis {
  status: AnalysisStatus
  // found: последняя ступень без отказа (null, если отказ на первой); not_found: нижняя оценка
  limit_rps: number | null
  failed_step_index: number | null
  // Может отсутствовать у прогонов, записанных до появления подтверждения.
  limit_confirmed?: boolean | null
  reasons: string[]
  // Сколько первых ступеней ушло анализатору
  analyzed_steps: number
  // Итог для человека от координатора
  message: string
  // Диагноз анализатора; null — анализатор не ответил или старый, без диагноза
  diagnosis?: Diagnosis | null
}

export interface Diagnosis {
  status: 'diagnosed' | 'no_limit' | 'too_few_steps'
  // cause и confidence — только при diagnosed
  cause: 'rejecting' | 'slow_responses' | 'saturation' | 'inconclusive' | null
  confidence: 'low' | 'medium' | 'high' | null
  explanation: string
  evidence: string[]
}

export interface RunExplanation {
  hypothesis: string
  facts: {
    step_index: number
    target_rps: number
    metric: 'request_count' | 'skipped_count' | 'throughput_rps' | 'p99_ms' | 'error_rate_percent'
    value: number
  }[]
  experiment: string
  experiment_plan?: EmulatorExperimentPlan
  sources?: {
    run_id: string
    scenario_name: string | null
    finished_at: string | null
    summary: string
  }[]
}

export interface EmulatorExperimentPlan {
  parameter: 'workers' | 'queue_size'
  before: number
  after: number
  step_index: number
  target_rps: number
  metric: 'successful_rps_in_step' | 'error_rate_percent'
  baseline_value: number
  threshold: number
}

export interface MlRunDiagnosis {
  label: 'healthy' | 'reject' | 'saturation' | 'slow'
  measurements: {
    peak_p99_ms: number
    error_fraction: number
    peak_queue_length: number
    rejected_fraction: number
  }
}

export interface Run {
  id: string
  scenario: Scenario
  status: RunStatus
  agent_count?: number
  emulator_configuration?: Omit<EmulatorConfiguration, 'target_url'>
  experiment?: { baseline_id: string; plan: EmulatorExperimentPlan }
  created_at: string
  started_at: string | null
  finished_at: string | null
  // Причина для failed и части aborted
  error: string | null
  steps: StepResult[]
  // null, пока прогон не завершён, и у failed или без ступеней
  analysis: Analysis | null
  ml_diagnosis?: MlRunDiagnosis
  can_investigate?: boolean
  telemetry?: RunTelemetry
}

// Строка списка GET /runs: без сценария и ступеней
export interface RunSummary {
  id: string
  scenario_name: string
  status: RunStatus
  created_at: string
  started_at: string | null
  finished_at: string | null
  // Из analysis прогона, null, пока анализа нет
  analysis_status: AnalysisStatus | null
  limit_rps: number | null
}

export interface RunList {
  runs: RunSummary[]
  // id для следующей страницы (?before=), null - страниц больше нет
  next_before: string | null
}
