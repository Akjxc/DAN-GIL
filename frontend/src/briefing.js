export function normalizeBriefing(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (!Array.isArray(raw.lines)) return null;
  const lines = raw.lines
    .filter((line) => typeof line === 'string')
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length < 2 || lines.length > 3) return null;

  const source = raw.source === 'gemini' ? 'gemini' : 'fallback';
  const token =
    typeof raw.token === 'string' && raw.token.trim() ? raw.token.trim() : null;

  return { lines, source, token };
}

export function shouldRequestEnrichedBriefing(briefing) {
  const normalized = normalizeBriefing(briefing);
  return Boolean(normalized && normalized.token && normalized.source !== 'gemini');
}

export function canApplyEnrichedBriefing(
  incoming,
  { currentToken, requestRevision, currentRevision } = {},
) {
  if (
    typeof requestRevision !== 'number' ||
    typeof currentRevision !== 'number' ||
    requestRevision !== currentRevision
  ) {
    return false;
  }
  if (typeof currentToken !== 'string' || !currentToken.trim()) {
    return false;
  }
  const normalized = normalizeBriefing(incoming);
  if (!normalized) return false;
  if (normalized.source !== 'gemini') return false;
  if (normalized.token !== currentToken.trim()) return false;
  return true;
}

export function formatIndoorRatioPercent(ratio) {
  if (typeof ratio !== 'number' || !Number.isFinite(ratio) || ratio < 0 || ratio > 1) {
    return null;
  }
  const pct = Math.round(ratio * 100);
  return `${pct}%`;
}

export function formatDurationLabel(seconds) {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) {
    return null;
  }
  const rounded = Math.round(seconds);
  if (rounded < 60) return `${rounded}초`;
  const mins = Math.floor(rounded / 60);
  const rem = rounded % 60;
  return rem > 0 ? `${mins}분 ${rem}초` : `${mins}분`;
}
