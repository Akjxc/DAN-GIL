const LOCAL_DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/;
const KST_ISO_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?\+09:00$/;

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
 * Convert a KST datetime-local string (`YYYY-MM-DDTHH:mm`) to an ISO-8601 string
 * with explicit `+09:00` offset. Returns `undefined` when empty ("now") so callers
 * omit `departure_at` from JSON payloads.
 */
export function formatKstDepartureAt(value) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;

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
