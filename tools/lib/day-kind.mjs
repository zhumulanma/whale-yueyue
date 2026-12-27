// 一周两套作息只分「工作日 / 周末」；暂不识别法定节假日调休。
export function dayKind(value = Date.now()) {
  const d = value instanceof Date ? value : new Date(value)
  if (!Number.isFinite(d.getTime())) throw new Error('无效日期')
  return d.getDay() === 0 || d.getDay() === 6 ? 'weekend' : 'weekday'
}

export function isWeekend(value = Date.now()) {
  return dayKind(value) === 'weekend'
}
