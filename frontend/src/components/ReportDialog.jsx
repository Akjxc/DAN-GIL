import { useEffect, useMemo, useRef, useState } from 'react';
import { BUILDING_NAMES, getNodeBuildingId } from '../portals';
import {
  buildDisambiguatedTargetLabels,
  buildTargetOptionLabel,
  formatExpiryTimeKst,
  hasDuplicateActiveReport,
  REPORT_REASONS,
  REPORT_TTL_HOURS,
} from '../reports';

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

const REASON_DESCRIPTIONS = {
  폐쇄: '출입구·통로가 닫혀 이동 불가',
  고장: '엘리베이터 등 시설 작동 중단',
  공사: '공사·작업으로 통행 제한',
  침수: '침수·미끄럼 등으로 통행 불가',
};

function matchesQuery(item, targetType, query, nodesById) {
  if (!query) return true;
  const q = query.toLowerCase();
  const id = String(item.id || '').toLowerCase();
  const name = String(item.name || '').toLowerCase();
  if (id.includes(q) || name.includes(q)) return true;
  if (targetType === 'node') {
    const buildingId = getNodeBuildingId(item);
    const buildingName =
      buildingId && Object.hasOwn(BUILDING_NAMES, buildingId)
        ? BUILDING_NAMES[buildingId].toLowerCase()
        : '';
    if (buildingId && buildingId.toLowerCase().includes(q)) return true;
    if (buildingName && buildingName.includes(q)) return true;
  } else {
    const fromName = String(nodesById[item.from]?.name || item.from || '').toLowerCase();
    const toName = String(nodesById[item.to]?.name || item.to || '').toLowerCase();
    if (fromName.includes(q) || toName.includes(q)) return true;
  }
  return false;
}

export default function ReportDialog({
  open,
  initialTarget = null,
  nodes = [],
  nodesById = {},
  edges = [],
  edgesById = {},
  route = null,
  activeBlocks = [],
  blocksUnavailable = false,
  onClose,
  onSubmitReport,
}) {
  const dialogRef = useRef(null);
  const searchInputRef = useRef(null);
  const previousFocusRef = useRef(null);
  const submittingRef = useRef(false);

  const [targetType, setTargetType] = useState('node');
  const [targetId, setTargetId] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [reason, setReason] = useState('고장');
  const [confirmed, setConfirmed] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');

  const routeNodeIds = useMemo(
    () => new Set((route?.nodes || []).map((n) => n?.id).filter(Boolean)),
    [route],
  );
  const routeEdgeIds = useMemo(
    () => new Set((route?.edges || []).map((e) => e?.id).filter(Boolean)),
    [route],
  );

  const labelMap = useMemo(() => {
    const source = targetType === 'node' ? nodes : edges;
    return buildDisambiguatedTargetLabels(source, targetType, nodesById);
  }, [targetType, nodes, edges, nodesById]);

  const allOptions = useMemo(() => {
    const source = targetType === 'node' ? nodes : edges;
    const routeSet = targetType === 'node' ? routeNodeIds : routeEdgeIds;
    const trimmed = searchQuery.trim();
    const filtered = source.filter((item) => matchesQuery(item, targetType, trimmed, nodesById));

    const routeItems = [];
    const otherItems = [];
    for (const item of filtered) {
      const option = {
        id: item.id,
        item,
        label: labelMap.get(item.id) || buildTargetOptionLabel(item, targetType, nodesById),
      };
      if (routeSet.has(item.id)) routeItems.push(option);
      else otherItems.push(option);
    }

    const byLabel = (a, b) => a.label.localeCompare(b.label, 'ko');
    otherItems.sort(byLabel);
    return { routeItems, otherItems, flat: [...routeItems, ...otherItems] };
  }, [targetType, nodes, edges, nodesById, labelMap, routeNodeIds, routeEdgeIds, searchQuery]);

  // Initialize form state and focus management when dialog opens/closes
  useEffect(() => {
    if (!open) return undefined;
    previousFocusRef.current = document.activeElement;
    submittingRef.current = false;
    setSubmitting(false);
    setErrorMessage('');
    setConfirmed(false);
    setSearchQuery('');

    const nextType = initialTarget?.target_type === 'edge' ? 'edge' : 'node';
    setTargetType(nextType);

    if (initialTarget?.target_id) {
      setTargetId(initialTarget.target_id);
    } else if (nextType === 'node') {
      const preferred =
        route?.nodes?.find((n) => n?.kind === 'elevator')?.id ||
        route?.nodes?.[0]?.id ||
        nodes[0]?.id ||
        '';
      setTargetId(preferred);
    } else {
      setTargetId(route?.edges?.[0]?.id || edges[0]?.id || '');
    }

    setReason(initialTarget?.reason && REPORT_REASONS.includes(initialTarget.reason) ? initialTarget.reason : '고장');

    const rafId = window.requestAnimationFrame(() => {
      searchInputRef.current?.focus();
    });

    return () => {
      window.cancelAnimationFrame(rafId);
      const prev = previousFocusRef.current;
      if (prev && typeof prev.focus === 'function' && document.contains(prev)) {
        prev.focus();
      }
    };
  }, [open, initialTarget]);

  // Keep targetId aligned with filtered options when switching type or filtering
  useEffect(() => {
    if (!open) return;
    if (allOptions.flat.length === 0) {
      setTargetId('');
      return;
    }
    if (targetId && allOptions.flat.some((opt) => opt.id === targetId)) {
      return;
    }
    if (
      !targetId &&
      initialTarget?.target_id &&
      allOptions.flat.some((opt) => opt.id === initialTarget.target_id)
    ) {
      setTargetId(initialTarget.target_id);
      return;
    }
    setTargetId(allOptions.flat[0].id);
  }, [open, allOptions, targetId, initialTarget]);

  // Keyboard accessibility: Escape to close & Tab focus trap
  useEffect(() => {
    if (!open) return undefined;
    const handleKeyDown = (event) => {
      if (event.key === 'Escape') {
        if (!submittingRef.current) {
          event.preventDefault();
          onClose?.();
        }
        return;
      }
      if (event.key !== 'Tab' || !dialogRef.current) return;
      const focusable = Array.from(dialogRef.current.querySelectorAll(FOCUSABLE_SELECTOR));
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey) {
        if (document.activeElement === first || !dialogRef.current.contains(document.activeElement)) {
          event.preventDefault();
          last.focus();
        }
      } else if (document.activeElement === last || !dialogRef.current.contains(document.activeElement)) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const selectedItem = targetType === 'node' ? nodesById[targetId] : edgesById[targetId];
  const selectedLabel =
    labelMap.get(targetId) ||
    (selectedItem ? buildTargetOptionLabel(selectedItem, targetType, nodesById) : '');
  const duplicateBlock = hasDuplicateActiveReport(activeBlocks, {
    target_type: targetType,
    target_id: targetId,
    reason,
  });

  const canSubmit = Boolean(targetId && reason && confirmed && !duplicateBlock && !submitting);

  async function handleSubmit(event) {
    event.preventDefault();
    if (!canSubmit || submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    setErrorMessage('');
    try {
      await onSubmitReport?.({
        target_type: targetType,
        target_id: targetId,
        reason,
      });
    } catch (error) {
      setErrorMessage(
        error?.message || '통제 제보를 등록하지 못했습니다. 잠시 후 다시 시도해 주세요.',
      );
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }

  return (
    <div
      className="report-dialog-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !submittingRef.current) {
          onClose?.();
        }
      }}
    >
      <div
        ref={dialogRef}
        className="report-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="report-dialog-title"
        aria-describedby="report-dialog-desc"
      >
        <div className="report-dialog-header">
          <div>
            <span className="report-dialog-eyebrow">전역 실시간 통제 제보</span>
            <h2 id="report-dialog-title">통제 시설·구간 제보</h2>
          </div>
          <button
            type="button"
            className="report-dialog-close"
            aria-label="제보 창 닫기"
            disabled={submitting}
            onClick={() => onClose?.()}
          >
            ×
          </button>
        </div>

        <p id="report-dialog-desc" className="report-dialog-intro">
          실제 통행이 어려운 시설이나 구간을 제보하면 모든 사용자의 지도와 경로 탐색에 반영됩니다.
        </p>

        <form className="report-dialog-form" onSubmit={handleSubmit}>
          <fieldset className="report-fieldset">
            <legend>1. 제보 대상 유형</legend>
            <div className="report-type-tabs" role="radiogroup" aria-label="제보 대상 유형">
              {[
                ['node', '시설·장소 (노드)', '엘리베이터, 출입구, 분기점 등'],
                ['edge', '이동 구간 (엣지)', '복도, 계단, 보행로 등 연결 구간'],
              ].map(([value, title, sub]) => (
                <label
                  key={value}
                  className={`report-type-option${targetType === value ? ' is-selected' : ''}`}
                >
                  <input
                    type="radio"
                    name="report-target-type"
                    value={value}
                    checked={targetType === value}
                    disabled={submitting}
                    onChange={() => {
                      setTargetType(value);
                      setSearchQuery('');
                      setErrorMessage('');
                    }}
                  />
                  <span>
                    <strong>{title}</strong>
                    <small>{sub}</small>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>

          <div className="report-field">
            <label htmlFor="report-target-search">2. 구체적인 대상 선택</label>
            <input
              ref={searchInputRef}
              id="report-target-search"
              type="search"
              className="report-search-input"
              placeholder={
                targetType === 'node'
                  ? '이름·건물 검색 (예: 제1공학관 엘리베이터)'
                  : '구간 이름 검색 (예: 제1공학관 4층)'
              }
              value={searchQuery}
              disabled={submitting}
              onChange={(event) => setSearchQuery(event.target.value)}
            />
            <select
              id="report-target-select"
              aria-label="제보 대상 목록"
              className="report-select"
              value={targetId}
              disabled={submitting || allOptions.flat.length === 0}
              onChange={(event) => {
                setTargetId(event.target.value);
                setErrorMessage('');
              }}
            >
              {allOptions.flat.length === 0 && (
                <option value="">검색 조건에 맞는 대상이 없습니다</option>
              )}
              {allOptions.routeItems.length > 0 && (
                <optgroup label="현재 경로에 포함된 대상">
                  {allOptions.routeItems.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.label}
                    </option>
                  ))}
                </optgroup>
              )}
              {allOptions.otherItems.length > 0 && (
                <optgroup label={targetType === 'node' ? '전체 시설·장소' : '전체 이동 구간'}>
                  {allOptions.otherItems.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.label}
                    </option>
                  ))}
                </optgroup>
              )}
            </select>
            {targetId && (
              <div className="report-target-summary">
                <div className="report-target-summary-row">
                  <strong>{selectedLabel}</strong>
                </div>
                {targetType === 'node' && (
                  <small>노드 제보는 해당 시설에 연결된 모든 층과 방향을 차단합니다.</small>
                )}
              </div>
            )}
          </div>

          <fieldset className="report-fieldset">
            <legend>3. 통제 사유</legend>
            <div className="report-reason-grid">
              {REPORT_REASONS.map((item) => (
                <label
                  key={item}
                  className={`report-reason-option${reason === item ? ' is-selected' : ''}`}
                >
                  <input
                    type="radio"
                    name="report-reason"
                    value={item}
                    checked={reason === item}
                    disabled={submitting}
                    onChange={() => {
                      setReason(item);
                      setErrorMessage('');
                    }}
                  />
                  <span>
                    <strong>{item}</strong>
                    <small>{REASON_DESCRIPTIONS[item]}</small>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>

          {blocksUnavailable && (
            <div className="report-duplicate-warning" role="status">
              현재 공유 제보 저장소에 연결할 수 없어 전역 등록이 실패할 수 있습니다. 현재 탭에서만 우회하려면
              &lsquo;나만 우회하기&rsquo; 또는 지도 구간 제외를 이용해 주세요.
            </div>
          )}

          {duplicateBlock && (
            <div className="report-duplicate-warning" role="status">
              이미 동일한 대상·사유로 활성 제보가 등록되어 있습니다
              {duplicateBlock.expires_at ? ` (만료 예정: ${formatExpiryTimeKst(duplicateBlock.expires_at)})` : ''}.
              중복 등록은 만료 시간을 연장하지 않습니다.
            </div>
          )}

          <div className="report-scope-box">
            <ul>
              <li>
                <b>전체 공유:</b> 이 제보는 다른 사용자의 지도와 경로 탐색에도 반영됩니다. 현재 탭에서만 우회하려면
                지도에서 경로 구간을 눌러 <b>개인 제외</b>를 사용해 주세요.
              </li>
              <li>
                <b>자동 만료:</b> 서버 기준 등록 후 <b>{REPORT_TTL_HOURS}시간</b>이 지나면 자동으로 만료됩니다.
              </li>
            </ul>
            <label className="report-confirm-checkbox">
              <input
                type="checkbox"
                checked={confirmed}
                disabled={submitting}
                onChange={(event) => setConfirmed(event.target.checked)}
              />
              <span>전체 사용자 공유 및 {REPORT_TTL_HOURS}시간 후 자동 만료를 확인했습니다.</span>
            </label>
          </div>

          {errorMessage && (
            <div className="report-dialog-error" role="alert">
              {errorMessage}
            </div>
          )}

          <div className="report-dialog-actions">
            <button
              type="button"
              className="report-cancel-btn"
              disabled={submitting}
              onClick={() => onClose?.()}
            >
              취소
            </button>
            <button
              type="submit"
              className="report-submit-btn"
              disabled={!canSubmit}
            >
              {submitting ? '제보 등록 중…' : '전역 통제 제보 등록'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
