import type { EmulatorConfiguration, EmulatorExperimentPlan, EmulatorSettings, Run, RunExplanation, RunList, RunStatus, Scenario } from './types'

const BASE = '/api'

// Ошибки полей из ValidationProblem координатора: { "steps[1].target_rps": ["..."] }
export type FieldErrors = Record<string, string[]>

export class ValidationError extends Error {
  readonly fields: FieldErrors

  constructor(fields: FieldErrors) {
    super('Сценарий не прошёл проверку')
    this.fields = fields
  }
}

export class ApiError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export const UNAVAILABLE_MESSAGE = 'Координатор недоступен'

// fetch бросает TypeError («Failed to fetch»), если до координатора не достучаться
export async function request(url: string, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init)
  } catch (e) {
    if (e instanceof TypeError)
      throw new ApiError(0, UNAVAILABLE_MESSAGE)
    throw e
  }
}

export async function createRun(scenario: Scenario, agentCount?: number): Promise<{ id: string; status: RunStatus }> {
  const response = await request(`${BASE}/runs${agentCount == null ? '' : `?agentCount=${agentCount}`}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(scenario),
  })
  if (response.status === 201)
    return response.json()
  throw await toError(response)
}

export async function getEmulatorConfiguration(signal?: AbortSignal): Promise<EmulatorConfiguration> {
  const response = await request(`${BASE}/emulator/config`, { signal })
  if (!response.ok)
    throw await toError(response)
  return response.json()
}

export async function updateEmulatorConfiguration(settings: EmulatorSettings): Promise<EmulatorConfiguration> {
  const response = await request(`${BASE}/emulator/config`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(settings),
  })
  if (!response.ok)
    throw await toError(response)
  return response.json()
}

export async function getRun(id: string, signal?: AbortSignal): Promise<Run> {
  const response = await request(`${BASE}/runs/${encodeURIComponent(id)}`, { signal })
  if (response.ok)
    return response.json()
  if (response.status === 404)
    throw new ApiError(404, 'Прогон не найден')
  throw await toError(response)
}

// Прогоны от новых к старым: limit от 1 до 100, before - id последнего прогона прошлой страницы
export async function listRuns(page: { limit?: number; before?: string; excludeCalibration?: boolean } = {}, signal?: AbortSignal): Promise<RunList> {
  const query = new URLSearchParams()
  if (page.limit !== undefined)
    query.set('limit', String(page.limit))
  if (page.before !== undefined)
    query.set('before', page.before)
  if (page.excludeCalibration) query.set('excludeCalibration', 'true')
  const qs = query.toString()
  const response = await request(qs ? `${BASE}/runs?${qs}` : `${BASE}/runs`, { signal })
  if (!response.ok)
    throw await toError(response)
  const body = await readJson(response)
  if (!Array.isArray(body?.runs))
    throw new ApiError(response.status, 'Координатор вернул список прогонов в неожиданном виде')
  return body as unknown as RunList
}

// 200 - прогон уже остановлен; 202 - остановка идёт, итог придёт в GET /runs/{id}
export async function stopRun(id: string): Promise<{ run: Run; pending: boolean }> {
  const response = await request(`${BASE}/runs/${encodeURIComponent(id)}/stop`, { method: 'POST' })
  if (response.status === 200 || response.status === 202)
    return { run: await response.json(), pending: response.status === 202 }
  if (response.status === 404)
    throw new ApiError(404, 'Прогон не найден')
  throw await toError(response)
}

// result.json для анализатора: есть только у completed и aborted
export interface RequestSample {
  agent: number
  scheduled_us: number
  started_us: number
  finished_us: number
  http_code: number
  timed_out: boolean
}

export async function getRequestSamples(id: string, index: number, signal: AbortSignal): Promise<RequestSample[]> {
  const response = await request(`${BASE}/runs/${encodeURIComponent(id)}/steps/${index}/samples`, { signal })
  if (!response.ok) throw await toError(response)
  return response.json()
}

export function resultUrl(id: string): string {
  return `${BASE}/runs/${encodeURIComponent(id)}/result`
}

export async function explainRun(id: string, signal: AbortSignal): Promise<RunExplanation> {
  const response = await request(`${BASE}/runs/${encodeURIComponent(id)}/explanation`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal,
  })
  if (response.ok)
    return response.json()
  throw await toError(response)
}

export async function startExperiment(id: string, parameter: EmulatorExperimentPlan['parameter']): Promise<{ id: string }> {
  const response = await request(`${BASE}/runs/${encodeURIComponent(id)}/experiment`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ parameter }),
  })
  if (response.status === 201)
    return response.json()
  throw await toError(response)
}

export async function toError(response: Response): Promise<Error> {
  const body = await readJson(response)
  const errors = body?.errors
  if (response.status === 400 && isFieldErrors(errors))
    return new ValidationError(errors)

  // nginx отвечает 502/503/504 своей HTML-страницей, когда координатор лежит
  if (body === null && [502, 503, 504].includes(response.status))
    return new ApiError(response.status, UNAVAILABLE_MESSAGE)

  const detail = typeof body?.detail === 'string' ? body.detail
    : typeof body?.title === 'string' ? body.title
    : null
  return new ApiError(response.status, detail ?? `Координатор ответил ${response.status}`)
}

async function readJson(response: Response): Promise<Record<string, unknown> | null> {
  try {
    const body = await response.json()
    return body !== null && typeof body === 'object' ? body : null
  } catch {
    return null
  }
}

function isFieldErrors(value: unknown): value is FieldErrors {
  return value !== null && typeof value === 'object'
    && Object.values(value).every((messages) =>
      Array.isArray(messages) && messages.every((m) => typeof m === 'string'))
}
