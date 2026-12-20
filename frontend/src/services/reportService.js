import {
  isValidReportPayload,
  REPORT_REASONS,
  REPORT_TARGET_TYPES,
} from '../reports.js';

const VALID_REPORT_STATUSES = new Set(['active', 'advisory', 'resolved']);

function isValidReportRecord(body) {
  if (
    !body ||
    typeof body !== 'object' ||
    typeof body.id !== 'string' ||
    !body.id ||
    typeof body.expires_at !== 'string' ||
    !isValidReportPayload(body)
  ) {
    return false;
  }
  if (
    body.retained_until !== undefined &&
    body.retained_until !== null &&
    typeof body.retained_until !== 'string'
  ) {
    return false;
  }
  if (
    body.resolved_at !== undefined &&
    body.resolved_at !== null &&
    typeof body.resolved_at !== 'string'
  ) {
    return false;
  }
  if (
    body.status !== undefined &&
    body.status !== null &&
    (typeof body.status !== 'string' || !VALID_REPORT_STATUSES.has(body.status))
  ) {
    return false;
  }
  return true;
}

export class ReportApiError extends Error {
  constructor(message, { status = 0, code = 'unknown_error' } = {}) {
    super(message);
    this.name = 'ReportApiError';
    this.status = status;
    this.code = code;
  }
}

function parseErrorDetail(body, depth = 0) {
  if (!body || typeof body !== 'object' || depth > 4) return { code: null, message: '' };
  if (typeof body.detail === 'string') {
    return {
      code: typeof body.code === 'string' ? body.code : null,
      message: body.detail,
    };
  }
  if (body.detail && typeof body.detail === 'object' && !Array.isArray(body.detail)) {
    const nested = parseErrorDetail(body.detail, depth + 1);
    return {
      code:
        nested.code ||
        (typeof body.detail.code === 'string' ? body.detail.code : null) ||
        (typeof body.code === 'string' ? body.code : null),
      message:
        nested.message ||
        (typeof body.detail.message === 'string' ? body.detail.message : '') ||
        (typeof body.message === 'string' ? body.message : ''),
    };
  }
  if (body.error && typeof body.error === 'object' && !Array.isArray(body.error)) {
    return parseErrorDetail(body.error, depth + 1);
  }
  return {
    code: typeof body.code === 'string' ? body.code : null,
    message: typeof body.message === 'string' ? body.message : '',
  };
}

export async function fetchActiveBlocks(signal) {
  let response;
  try {
    response = await fetch('/api/blocks', {
      method: 'GET',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
      signal,
    });
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    throw new ReportApiError('실시간 통제 제보를 확인하지 못했습니다. 네트워크 연결을 확인해 주세요.', {
      status: 0,
      code: 'network_error',
    });
  }

  const body = await response.json().catch(() => null);
  if (!response.ok) {
    const { code, message } = parseErrorDetail(body);
    if (response.status === 503 || code === 'reports_unavailable') {
      throw new ReportApiError(
        message || '현재 통제 제보를 확인할 수 없습니다.',
        { status: response.status, code: code || 'reports_unavailable' },
      );
    }
    throw new ReportApiError(
      message || '실시간 통제 제보 목록을 불러오지 못했습니다.',
      { status: response.status, code: code || 'blocks_fetch_failed' },
    );
  }

  if (!Array.isArray(body)) {
    throw new ReportApiError('올바른 통제 제보 목록을 받지 못했습니다.', {
      status: response.status,
      code: 'invalid_response',
    });
  }

  return body;
}

export async function submitReport({ target_type, target_id, reason }, signal) {
  const payload = {
    target_type,
    target_id: typeof target_id === 'string' ? target_id.trim() : '',
    reason,
  };
  if (!isValidReportPayload(payload)) {
    throw new ReportApiError('제보 대상과 사유를 정확히 선택해 주세요.', {
      status: 422,
      code: 'invalid_payload',
    });
  }

  let response;
  try {
    response = await fetch('/api/reports', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      signal,
      body: JSON.stringify(payload),
    });
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    throw new ReportApiError('통제 제보 서버에 연결하지 못했습니다. 잠시 후 다시 시도해 주세요.', {
      status: 0,
      code: 'network_error',
    });
  }

  const body = await response.json().catch(() => null);
  if (!response.ok) {
    const { code, message } = parseErrorDetail(body);
    if (response.status === 503 || code === 'reports_unavailable') {
      throw new ReportApiError(
        message || '현재 통제 제보를 확인할 수 없습니다. 제보가 저장되지 않았습니다.',
        { status: 503, code: code || 'reports_unavailable' },
      );
    }
    if (response.status === 429 || code === 'report_rate_limited') {
      throw new ReportApiError(
        '짧은 시간에 제보가 너무 많이 요청되었습니다. 60초 후 다시 시도해 주세요.',
        { status: 429, code: code || 'report_rate_limited' },
      );
    }
    if (response.status === 400 || code === 'unknown_target') {
      throw new ReportApiError(
        '선택한 시설 또는 구간 ID를 찾을 수 없습니다. 대상을 다시 확인해 주세요.',
        { status: 400, code: code || 'unknown_target' },
      );
    }
    if (response.status === 422) {
      throw new ReportApiError(
        '허용되지 않은 제보 사유 또는 요청 형식입니다.',
        { status: 422, code: code || 'validation_error' },
      );
    }
    throw new ReportApiError(
      message || '통제 제보를 등록하지 못했습니다. 잠시 후 다시 시도해 주세요.',
      { status: response.status, code: code || 'report_submit_failed' },
    );
  }

  if (!isValidReportRecord(body)) {
    throw new ReportApiError('제보 응답을 확인하지 못했습니다. 저장 여부를 확인해 주세요.', {
      status: response.status,
      code: 'invalid_response',
    });
  }

  return body;
}

export async function resolveReport({ target_type, target_id, reason } = {}, signal) {
  const trimmedTargetId = typeof target_id === 'string' ? target_id.trim() : '';
  if (!REPORT_TARGET_TYPES.includes(target_type) || !trimmedTargetId) {
    throw new ReportApiError('해제할 제보 대상을 정확히 선택해 주세요.', {
      status: 422,
      code: 'invalid_payload',
    });
  }
  const payload = {
    target_type,
    target_id: trimmedTargetId,
  };
  if (typeof reason === 'string' && reason.trim()) {
    const trimmedReason = reason.trim();
    if (!REPORT_REASONS.includes(trimmedReason)) {
      throw new ReportApiError('허용되지 않은 제보 사유입니다.', {
        status: 422,
        code: 'invalid_payload',
      });
    }
    payload.reason = trimmedReason;
  }

  let response;
  try {
    response = await fetch('/api/reports/resolve', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      signal,
      body: JSON.stringify(payload),
    });
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    throw new ReportApiError('통제 해제 서버에 연결하지 못했습니다. 잠시 후 다시 시도해 주세요.', {
      status: 0,
      code: 'network_error',
    });
  }

  const body = await response.json().catch(() => null);
  if (!response.ok) {
    const { code, message } = parseErrorDetail(body);
    if (response.status === 503 || code === 'reports_unavailable') {
      throw new ReportApiError(
        message || '현재 통제 제보를 확인할 수 없습니다. 해제 요청이 저장되지 않았습니다.',
        { status: 503, code: code || 'reports_unavailable' },
      );
    }
    if (response.status === 429 || code === 'report_rate_limited') {
      throw new ReportApiError(
        '짧은 시간에 요청이 너무 많이 접수되었습니다. 60초 후 다시 시도해 주세요.',
        { status: 429, code: code || 'report_rate_limited' },
      );
    }
    if (response.status === 404 || code === 'report_not_found') {
      throw new ReportApiError(
        '이미 해제되었거나 일치하는 제보가 없습니다.',
        { status: 404, code: code || 'report_not_found' },
      );
    }
    if (response.status === 400 || code === 'unknown_target') {
      throw new ReportApiError(
        '선택한 시설 또는 구간을 찾을 수 없습니다. 대상을 다시 확인해 주세요.',
        { status: 400, code: code || 'unknown_target' },
      );
    }
    if (response.status === 422) {
      throw new ReportApiError(
        '허용되지 않은 통제 해제 요청 형식입니다.',
        { status: 422, code: code || 'validation_error' },
      );
    }
    throw new ReportApiError(
      message || '통제 해제 제보를 반영하지 못했습니다. 잠시 후 다시 시도해 주세요.',
      { status: response.status, code: code || 'report_resolve_failed' },
    );
  }

  if (!Array.isArray(body) || body.length === 0 || !body.every((item) => isValidReportRecord(item))) {
    throw new ReportApiError('통제 해제 응답을 확인하지 못했습니다. 반영 여부를 확인해 주세요.', {
      status: response.status,
      code: 'invalid_response',
    });
  }

  return body;
}
