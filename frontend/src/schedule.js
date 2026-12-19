const LOCAL_DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/;
const KST_ISO_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?\+09:00$/;

export function currentKstTime(now = new Date()) {
  return new Date(now.getTime() + 9 * 60 * 60 * 1000)
    .toISOString().slice(11, 16);
}

function isValidCalendarDate(year, month, day, hour, minute, second) {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) {
    return false;
  }
  const check = new Date(Date.UTC(year, month - 1, day));
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day
  );
}

/**
 * Convert a KST time (today) or datetime string to an ISO-8601 string
 * with explicit `+09:00` offset. Returns `undefined` when empty ("now") so callers
 * omit `departure_at` from JSON payloads.
 */
export function formatKstDepartureAt(value, now = new Date()) {
  if (typeof value !== 'string') return undefined;
  let trimmed = value.trim();
  if (!trimmed) return undefined;

  if (/^\d{2}:\d{2}$/.test(trimmed)) {
    const todayKst = new Date(now.getTime() + 9 * 60 * 60 * 1000)
      .toISOString().slice(0, 10);
    trimmed = `${todayKst}T${trimmed}`;
  }

  const match = LOCAL_DATETIME_RE.exec(trimmed) || KST_ISO_RE.exec(trimmed);
  if (!match) return undefined;

  const [, y, m, d, hh, mm, ss = '00'] = match;
  if (!isValidCalendarDate(Number(y), Number(m), Number(d), Number(hh), Number(mm), Number(ss))) {
    return undefined;
  }
  return `${y}-${m}-${d}T${hh}:${mm}:${ss}+09:00`;
}

export function formatKstDisplayLabel(value) {
  const iso = formatKstDepartureAt(value);
  if (!iso) return '현재 시각';
  if (/^\d{2}:\d{2}$/.test(value.trim())) return `${value.trim()} (KST)`;
  const [, , month, day, hour, minute] = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(iso) || [];
  if (!month) return '현재 시각';
  return `${Number(month)}/${Number(day)} ${hour}:${minute} (KST)`;
}

/**
 * Summarize `edges[].schedule_status`. Never assume `open` when edges are missing
 * or any edge reports `unknown` or omits `schedule_status`.
 */
export function summarizeScheduleStatus(edges) {
  if (!Array.isArray(edges) || edges.length === 0) {
    return 'unknown';
  }
  const allOpen = edges.every((edge) => edge?.schedule_status === 'open');
  return allOpen ? 'open' : 'unknown';
}

export function scheduleStatusMessage(status) {
  if (status === 'open') {
    return '선택한 시각 기준 운영 중';
  }
  return '운영시간 미확인';
}

export function resolveRestrictionTargetLabel(item, targetNames = {}) {
  const id = item?.target_id;
  if (!id) return '';
  if (targetNames && Object.hasOwn(targetNames, id) && targetNames[id]) {
    return targetNames[id];
  }
  return id;
}

export function extractBypassedReasons(primary, fallback) {
  if (Array.isArray(primary) && primary.length > 0) return primary;
  if (Array.isArray(fallback) && fallback.length > 0) return fallback;
  return [];
}

export const REPORTS_UNAVAILABLE_NOTICE =
  '실시간 통제 제보를 확인하지 못했습니다. 현장 통행 가능 여부를 확인해 주세요.';

export function resolveReportsAvailable(primary, fallback) {
  if (primary === false || fallback === false) return false;
  if (typeof primary === 'boolean') return primary;
  if (typeof fallback === 'boolean') return fallback;
  return undefined;
}

export function isReportsUnavailable(route, noRouteInfo) {
  return route?.reports_available === false || noRouteInfo?.reports_available === false;
}

export function stripDuplicateReportsNotice(message, reportsUnavailable) {
  if (typeof message !== 'string') return '';
  const trimmed = message.trim();
  if (!reportsUnavailable || !trimmed) return trimmed;
  if (trimmed === REPORTS_UNAVAILABLE_NOTICE) return '';
  if (trimmed.endsWith(REPORTS_UNAVAILABLE_NOTICE)) {
    return trimmed.slice(0, -REPORTS_UNAVAILABLE_NOTICE.length).trim();
  }
  return trimmed;
}
