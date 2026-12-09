export function classifyFailure(failure) {
  if (failure == null) return { failure_class: 'none', failure_code: '', fix_hint: '' }
  const code = String(failure.code ?? '').toUpperCase()
  const status = Number(failure.status)
  const message = String(failure.message ?? '').toLowerCase()
  if (code === 'LOCAL_AGENT_QUOTA') return terminal('quota', '无法区分限流与额度，请人工核查本地 CLI。')
  if (/BILLING|BALANCE|PAYMENT/.test(code) || status === 402 || /insufficient balance|billing limit/.test(message)) {
    return terminal('billing', '请检查余额与计费状态。')
  }
  if (/QUOTA|CREDIT_EXHAUST/.test(code) || /insufficient_quota|quota exhausted/.test(message)) return terminal('quota', '请检查账户额度。')
  if ([401, 403].includes(status) || /AUTH|CREDENTIAL|SIGN.?IN|SIGNED_OUT|TOKEN_INVALID/.test(code)) return terminal('auth', '请检查登录状态或授权。')
  if (/CONTEXT.*(LENGTH|OVERFLOW)|TOKEN_LIMIT/.test(code) || /context length|context overflow/.test(message)) {
    return terminal('context_overflow', '请缩减上下文后再继续。')
  }
  if (status === 429 || /RATE_LIMIT/.test(code)) return retryable('retryable_upstream', 'rate_limited', '请核查上游限流后手动继续。')
  if (status === 503 || status === 529 || /OVERLOAD/.test(code)) return retryable('retryable_upstream', 'overloaded', '请确认上游恢复后手动继续。')
  if (/NETWORK|FETCH_FAILED|ENOTFOUND|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN/.test(code) ||
    /econnreset|enotfound|eai_again|network timeout|socket hang up/.test(message)) {
    return retryable('retryable_network', 'network', '请检查网络后手动继续。')
  }
  if (status >= 500 && status < 600) return retryable('retryable_upstream', 'provider_error', '请确认上游恢复后手动继续。')
  return terminal('provider_error', '请核查失败原因后手动继续。')
}

function terminal(failure_code, fix_hint) {
  return { failure_class: 'non_retryable', failure_code, fix_hint }
}

function retryable(failure_class, failure_code, fix_hint) {
  return { failure_class, failure_code, fix_hint }
}

export function observeRetry(previous, event, turn) {
  const data = event.data
  if (data?.turn !== turn) return previous
  if (event.type === 'llm/retry') {
    if (typeof data.retryId !== 'string' || !Number.isSafeInteger(data.retry) || data.retry < 1 ||
      !Number.isSafeInteger(data.step) || !Number.isFinite(data.delayMs) || data.delayMs < 0 || !Number.isFinite(event.time)) return previous
    if (previous && (data.step < previous.step || (data.step === previous.step && data.retryId === previous.id && data.retry <= previous.retry_attempt))) return previous
    return {
      id: data.retryId, step: data.step, ...classifyFailure(data.failure),
      retry_attempt: data.retry, retry_limit: Number.isSafeInteger(data.maxRetries) ? data.maxRetries : null,
      next_retry_at: new Date(event.time + data.delayMs).toISOString(), touched_files: previous?.touched_files ?? [],
    }
  }
  if (previous && event.type === 'llm/retry-started' && data.retryId === previous.id &&
    data.step === previous.step && data.retry === previous.retry_attempt) return { ...previous, next_retry_at: null }
  if (previous && (event.type === 'assistant/message' || (event.type === 'step/start' && data.step > previous.step))) return undefined
  return previous
}

export function safeTouchedFiles(overview) {
  return [...new Set((overview?.files ?? []).map(file => file.path).filter(path =>
    typeof path === 'string' && path !== '' && !/^([~/\\]|[A-Za-z]:)/.test(path) && !path.split(/[\\/]/).includes('..')))]
}
