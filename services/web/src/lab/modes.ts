export const modes = [
  { value: 'healthy', name: 'Норма', description: 'Обрабатывает запросы без ограничения размером пула.' },
  { value: 'reject', name: 'Отказы', description: 'Отвечает 503, когда все обработчики заняты.' },
  { value: 'saturation', name: 'Насыщение', description: 'Запросы ждут в очереди, пока освободится обработчик.' },
  { value: 'slow', name: 'Замедление', description: 'Запросы из очереди дополнительно задерживаются.' },
] as const
