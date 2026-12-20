import { isValidReportPayload, blockKey } from './reports.js';
import {
  REPORTS_UNAVAILABLE_NOTICE,
  stripDuplicateReportsNotice,
} from './schedule.js';
import { normalizeEdgeIds } from './segmentSelection.js';

const CANCEL_TOKENS = new Set([
  '취소',
  '취소해',
  '취소해요',
  '취소할래',
  '취소할래요',
  '취소합니다',
  '아니',
  '아니요',
  '아니야',
  '아냐',
  '안해',
  '안해요',
  '안할래',
  '안할래요',
  '됐어',
  '됐어요',
  '그만',
  '그만해',
  '그만해요',
  '말아',
  '말아줘',
  '말아주세요',
  '하지마',
  '하지마세요',
  '제보안해',
  '제보안할래',
  '등록안해',
  '등록안할래',
  '제보취소',
  '등록취소',
  'cancel',
  'no',
]);

const AFFIRMATIVE_TOKENS = new Set([
  '응',
  '웅',
  '어',
  '네',
  '예',
  '넵',
  '넹',
  'ㅇㅇ',
  'ㅇ',
  '맞아',
  '맞아요',
  '그래',
  '그래요',
  '좋아',
  '좋아요',
  '확인',
  '오케이',
  '알겠어',
  '알겠어요',
  '그거',
  '그거야',
  '그거요',
  '그걸로',
  '그걸로해',
  '그걸로해줘',
  'ok',
  'okay',
  'yes',
  'yep',
  'yeah',
]);

export const CHAT_REPORT_LABELS = {
  personalDetour: '나만 우회하기',
  globalReport: '전체 사용자에게 제보',
  cancel: '취소',
};

export const CHAT_RESOLVE_LABELS = {
  confirmResolve: '통제 해제 제보',
  cancel: '취소',
};

const VALID_RESOLVE_STATUSES = new Set(['active', 'advisory']);

function normalizeFollowupToken(text) {
  if (typeof text !== 'string') return '';
  return text
    .trim()
    .toLowerCase()
    .replace(/[\s.,!?~]+/g, '');
}

/**
 * Classify a short user chat message while a pending report proposal is open.
 * - 'cancel': cancels only the pending report, preserving route and exclusions.
 * - 'affirmative': surfaces explicit choices without ever auto-posting.
 * - 'other': forward as a normal chat message.
 */
export function classifyChatFollowup(text, pendingReport) {
  if (!pendingReport || !Array.isArray(pendingReport.candidates) || pendingReport.candidates.length === 0) {
    return 'other';
  }
  const normalized = normalizeFollowupToken(text);
  if (!normalized) return 'other';
  if (CANCEL_TOKENS.has(normalized)) return 'cancel';
  if (AFFIRMATIVE_TOKENS.has(normalized)) return 'affirmative';
  return 'other';
}

export function sanitizeReportCandidate(
  candidate,
  { nodesById = null, edgesById = null } = {},
) {
  if (!isValidReportPayload(candidate)) return null;
  const targetType = candidate.target_type;
  const targetId = candidate.target_id.trim();
  const reason = candidate.reason;

  if (targetType === 'node' && nodesById && !Object.hasOwn(nodesById, targetId)) {
    return null;
  }
  if (targetType === 'edge' && edgesById && !Object.hasOwn(edgesById, targetId)) {
    return null;
  }

  let personalEdgeIds = normalizeEdgeIds(candidate.personal_edge_ids);
  if (edgesById) {
    personalEdgeIds = personalEdgeIds.filter((id) => Object.hasOwn(edgesById, id));
  }
  if (personalEdgeIds.length === 0 && targetType === 'edge') {
    personalEdgeIds = [targetId];
  }

  const fallbackLabel =
    targetType === 'node'
      ? nodesById?.[targetId]?.name || targetId
      : edgesById?.[targetId]?.name || targetId;
  const label =
    typeof candidate.label === 'string' && candidate.label.trim()
      ? candidate.label.trim()
      : fallbackLabel;

  return {
    key: blockKey({ target_type: targetType, target_id: targetId, reason }),
    target_type: targetType,
    target_id: targetId,
    reason,
    label,
    personal_edge_ids: personalEdgeIds,
  };
}

export function buildPendingReport(
  answer,
  { id = '', nodesById = null, edgesById = null, createdAt = Date.now() } = {},
) {
  if (!answer || typeof answer !== 'object') return null;
  if (answer.status !== 'report_candidate' && answer.status !== 'report_clarification') {
    return null;
  }
  const rawCandidates = Array.isArray(answer.report_candidates) ? answer.report_candidates : [];
  const seen = new Set();
  const candidates = [];

  for (const raw of rawCandidates) {
    const clean = sanitizeReportCandidate(raw, { nodesById, edgesById });
    if (!clean || seen.has(clean.key)) continue;
    seen.add(clean.key);
    candidates.push(clean);
  }

  if (candidates.length === 0) return null;

  const isSingle = candidates.length === 1;
  return {
    id: id || `pending-${createdAt}`,
    status: isSingle ? 'candidate' : 'clarification',
    candidates,
    selectedKey: isSingle ? candidates[0].key : null,
    promptCount: 0,
    createdAt,
  };
}

export function getSelectedPendingCandidate(pendingReport) {
  if (!pendingReport || !Array.isArray(pendingReport.candidates)) return null;
  if (!pendingReport.selectedKey) return null;
  return pendingReport.candidates.find((c) => c.key === pendingReport.selectedKey) || null;
}

export function selectPendingCandidate(pendingReport, candidateKey) {
  if (!pendingReport || !Array.isArray(pendingReport.candidates)) return pendingReport;
  const exists = pendingReport.candidates.some((c) => c.key === candidateKey);
  if (!exists) return pendingReport;
  return {
    ...pendingReport,
    selectedKey: candidateKey,
  };
}

export function buildAffirmativePromptText(pendingReport) {
  const selected = getSelectedPendingCandidate(pendingReport);
  if (!selected) {
    return `아직 대상이 선택되지 않았고 제보도 등록되지 않았어요. 아래 후보 중 하나를 먼저 고르거나 '${CHAT_REPORT_LABELS.cancel}'를 눌러 주세요.`;
  }
  return `${selected.label}(${selected.reason})은 아직 제보로 등록되지 않았어요. 아래에서 '${CHAT_REPORT_LABELS.personalDetour}', '${CHAT_REPORT_LABELS.globalReport}', 또는 '${CHAT_REPORT_LABELS.cancel}'를 선택해 주세요.`;
}

export function buildCancelFeedbackText() {
  return '진행 중이던 제보 선택을 취소했어요. 기존 경로 안내와 개인 제외 설정은 그대로 유지됩니다.';
}

export function buildPersonalDetourFeedbackText(candidate, { hasRoute, noRoute, alreadyExcluded } = {}) {
  const label = candidate?.label || candidate?.target_id || '선택한 구간';
  if (alreadyExcluded) {
    return `${label} 구간은 이미 현재 탭의 개인 제외에 반영되어 있어요. 다른 사용자에게는 반영되지 않습니다.`;
  }
  if (!hasRoute) {
    return `${label} 구간을 현재 탭의 개인 제외에 추가했어요. 경로를 찾으면 해당 구간을 피해 안내하며 다른 사용자에게는 반영되지 않습니다.`;
  }
  if (noRoute) {
    return `${label} 구간을 현재 탭에서만 제외하고 다시 확인했지만 이동 가능한 경로가 없어요. 기존 개인 제외는 지도 상단의 초기화 버튼으로 되돌릴 수 있어요.`;
  }
  return `${label} 구간을 현재 탭에서만 제외하고 경로를 다시 찾았어요. 다른 사용자에게는 반영되지 않습니다.`;
}

export function buildGlobalReportSubmittedText(candidate) {
  const label = candidate?.label || '선택한 대상';
  const reason = candidate?.reason ? `(${candidate.reason})` : '';
  return `${label}${reason} 전역 통제 제보가 등록되었어요 (2시간 자동 제외, 24시간 참고 보관). 지도와 경로를 다시 확인했습니다.`;
}

function resolveKoreanFallbackLabel(targetType, targetId, { nodesById = null, edgesById = null } = {}) {
  if (targetType === 'node') {
    const nodeName = nodesById?.[targetId]?.name;
    if (typeof nodeName === 'string' && nodeName.trim()) return nodeName.trim();
    return '선택한 시설';
  }
  const edge = edgesById?.[targetId];
  if (typeof edge?.name === 'string' && edge.name.trim()) return edge.name.trim();
  if (edge?.from && edge?.to && nodesById) {
    const fromName = String(nodesById[edge.from]?.name || '').trim();
    const toName = String(nodesById[edge.to]?.name || '').trim();
    if (fromName && toName) return `${fromName} → ${toName}`;
  }
  return '선택한 구간';
}

export function sanitizeResolveCandidate(
  candidate,
  { nodesById = null, edgesById = null } = {},
) {
  if (!isValidReportPayload(candidate)) return null;
  const id = typeof candidate.id === 'string' ? candidate.id.trim() : '';
  if (!id) return null;
  const status = typeof candidate.status === 'string' ? candidate.status.trim() : '';
  if (!VALID_RESOLVE_STATUSES.has(status)) return null;

  const targetType = candidate.target_type;
  const targetId = candidate.target_id.trim();
  const reason = candidate.reason;

  if (targetType === 'node' && nodesById && !Object.hasOwn(nodesById, targetId)) {
    return null;
  }
  if (targetType === 'edge' && edgesById && !Object.hasOwn(edgesById, targetId)) {
    return null;
  }

  const fallbackLabel = resolveKoreanFallbackLabel(targetType, targetId, {
    nodesById,
    edgesById,
  });
  const label =
    typeof candidate.label === 'string' && candidate.label.trim()
      ? candidate.label.trim()
      : fallbackLabel;

  return {
    id,
    key: id,
    target_type: targetType,
    target_id: targetId,
    reason,
    label,
    status,
    reported_at: typeof candidate.reported_at === 'string' ? candidate.reported_at : '',
    expires_at: typeof candidate.expires_at === 'string' ? candidate.expires_at : '',
    retained_until: typeof candidate.retained_until === 'string' ? candidate.retained_until : '',
  };
}

export function buildPendingResolve(
  answer,
  { id = '', nodesById = null, edgesById = null, createdAt = Date.now() } = {},
) {
  if (!answer || typeof answer !== 'object') return null;
  if (answer.status !== 'resolve_candidate' && answer.status !== 'resolve_clarification') {
    return null;
  }
  const rawCandidates = Array.isArray(answer.resolve_candidates) ? answer.resolve_candidates : [];
  const seen = new Set();
  const candidates = [];

  for (const raw of rawCandidates) {
    const clean = sanitizeResolveCandidate(raw, { nodesById, edgesById });
    if (!clean || seen.has(clean.key)) continue;
    seen.add(clean.key);
    candidates.push(clean);
  }

  if (candidates.length === 0) return null;

  const isSingle = candidates.length === 1;
  return {
    id: id || `pending-resolve-${createdAt}`,
    status: isSingle ? 'candidate' : 'clarification',
    candidates,
    selectedKey: isSingle ? candidates[0].key : null,
    promptCount: 0,
    createdAt,
  };
}

export function getSelectedPendingResolveCandidate(pendingResolve) {
  if (!pendingResolve || !Array.isArray(pendingResolve.candidates)) return null;
  if (!pendingResolve.selectedKey) return null;
  return pendingResolve.candidates.find((c) => c.key === pendingResolve.selectedKey) || null;
}

export function selectPendingResolveCandidate(pendingResolve, candidateKey) {
  if (!pendingResolve || !Array.isArray(pendingResolve.candidates)) return pendingResolve;
  const exists = pendingResolve.candidates.some((c) => c.key === candidateKey);
  if (!exists) return pendingResolve;
  return {
    ...pendingResolve,
    selectedKey: candidateKey,
  };
}

export function buildResolveAffirmativePromptText(pendingResolve) {
  const selected = getSelectedPendingResolveCandidate(pendingResolve);
  if (!selected) {
    return `아직 해제할 제보가 선택되지 않았고 반영되지 않았어요. 아래 후보 중 하나를 먼저 고르거나 '${CHAT_RESOLVE_LABELS.cancel}'를 눌러 주세요.`;
  }
  return `${selected.label}(${selected.reason}) 통제 해제는 아직 반영되지 않았어요. 아래에서 '${CHAT_RESOLVE_LABELS.confirmResolve}' 또는 '${CHAT_RESOLVE_LABELS.cancel}'를 눌러 주세요.`;
}

export function buildResolveCancelFeedbackText() {
  return '진행 중이던 통제 해제 확인을 취소했어요. 기존 통제 상태와 경로 안내는 그대로 유지됩니다.';
}

export function buildResolveSubmittedText(candidate) {
  const label = candidate?.label || '선택한 대상';
  const reason = candidate?.reason ? `(${candidate.reason})` : '';
  return `${label}${reason} 통제 해제 제보가 반영되었어요. 지도와 경로를 다시 확인했습니다.`;
}

export function messageMentionsReportsUnavailable(text) {
  return typeof text === 'string' && text.includes(REPORTS_UNAVAILABLE_NOTICE);
}

/**
 * Backend ChatResponse defaults `reports_available` to `false` on non-route
 * responses (including `report_candidate`, `report_clarification`,
 * `resolve_candidate`, and `resolve_clarification`) even when the report store
 * is healthy. Only trust `reports_available === false` on `route` / `no_route`
 * responses, or when the server explicitly appended the unverified storage notice.
 */
export function doesChatAnswerIndicateUnavailable(answer) {
  if (!answer || typeof answer !== 'object') return false;
  if (messageMentionsReportsUnavailable(answer.message)) return true;
  if (answer.status === 'route' || answer.status === 'no_route') {
    return answer.reports_available === false || answer.route?.reports_available === false;
  }
  return false;
}

export function formatChatBotMessage(message, { reportsUnavailable = false } = {}) {
  if (typeof message !== 'string') return '';
  const stripped = stripDuplicateReportsNotice(message, reportsUnavailable);
  if (stripped) return stripped;
  return message.trim();
}
