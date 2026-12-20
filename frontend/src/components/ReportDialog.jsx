import { useEffect, useMemo, useRef, useState } from 'react';
import { BUILDING_NAMES, getNodeBuildingId } from '../portals';
import {
  blockKey,
  buildDisambiguatedTargetLabels,
  buildTargetOptionLabel,
  filterUnresolvedReports,
  formatExpiryTimeKst,
  formatKstClock,
  hasDuplicateActiveReport,
  REPORT_REASONS,
  REPORT_RETENTION_HOURS,
  REPORT_TTL_HOURS,
  resolveBlockTargetName,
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
  initialMode = 'report',
  initialTarget = null,
  nodes = [],
  nodesById = {},
  edges = [],
  edgesById = {},
  route = null,
  activeBlocks = [],
  retainedReports = [],
  blocksUnavailable = false,
  onClose,
  onSubmitReport,
  onResolveReport,
}) {
  const dialogRef = useRef(null);
  const searchInputRef = useRef(null);
  const resolveSelectRef = useRef(null);
  const previousFocusRef = useRef(null);
  const submittingRef = useRef(false);

  const [dialogMode, setDialogMode] = useState('report');
  const [targetType, setTargetType] = useState('node');
  const [targetId, setTargetId] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [reason, setReason] = useState('고장');
  const [selectedResolveKey, setSelectedResolveKey] = useState('');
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

  const nodeLabelMap = useMemo(
    () => buildDisambiguatedTargetLabels(nodes, 'node', nodesById),
    [nodes, nodesById],
  );
  const edgeLabelMap = useMemo(
    () => buildDisambiguatedTargetLabels(edges, 'edge', nodesById),
    [edges, nodesById],
  );
  const labelMap = targetType === 'node' ? nodeLabelMap : edgeLabelMap;

  const resolveDisplayLabel = (report) => {
    if (!report) return '';
    const map = report.target_type === 'node' ? nodeLabelMap : edgeLabelMap;
    const mapped = map.get(report.target_id);
    if (mapped) return mapped;
    const fallback = resolveBlockTargetName(report, { nodesById, edgesById });
    if (fallback && fallback !== report.target_id) return fallback;
    return report.target_type === 'node' ? '캠퍼스 시설' : '캠퍼스 이동 구간';
  };

  const unresolvedOptions = useMemo(() => {
    const list = filterUnresolvedReports(retainedReports);
    const activeItems = [];
    const advisoryItems = [];
    for (const report of list) {
      const key = report.id || blockKey(report);
      const label = resolveDisplayLabel(report);
      const option = {
        key,
        report,
        label,
        phase: report.phase,
        optionText: `${label} · ${report.reason}`,
      };
      if (report.phase === 'active') activeItems.push(option);
      else advisoryItems.push(option);
    }
    return {
      activeItems,
      advisoryItems,
      flat: [...activeItems, ...advisoryItems],
    };
  }, [retainedReports, nodeLabelMap, edgeLabelMap, nodesById, edgesById]);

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

    const nextMode = initialMode === 'resolve' ? 'resolve' : 'report';
    setDialogMode(nextMode);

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

    if (initialTarget?.target_id) {
      const matched = unresolvedOptions.flat.find(
        (opt) =>
          opt.report.target_type === initialTarget.target_type &&
          opt.report.target_id === initialTarget.target_id &&
          (!initialTarget.reason || opt.report.reason === initialTarget.reason),
      );
      setSelectedResolveKey(matched?.key || unresolvedOptions.flat[0]?.key || '');
    } else {
      setSelectedResolveKey(unresolvedOptions.flat[0]?.key || '');
    }

    const rafId = window.requestAnimationFrame(() => {
      if (nextMode === 'resolve') {
        resolveSelectRef.current?.focus();
      } else {
        searchInputRef.current?.focus();
      }
    });

    return () => {
      window.cancelAnimationFrame(rafId);
      const prev = previousFocusRef.current;
      if (prev && typeof prev.focus === 'function' && document.contains(prev)) {
        prev.focus();
      }
    };
  }, [open, initialMode, initialTarget]);

  // Keep targetId aligned with filtered options when switching type or filtering
  useEffect(() => {
    if (!open || dialogMode !== 'report') return;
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
  }, [open, dialogMode, allOptions, targetId, initialTarget]);

  // Keep selectedResolveKey aligned with unresolved reports
  useEffect(() => {
    if (!open || dialogMode !== 'resolve') return;
    if (unresolvedOptions.flat.length === 0) {
      setSelectedResolveKey('');
      return;
    }
    if (
      selectedResolveKey &&
      unresolvedOptions.flat.some((opt) => opt.key === selectedResolveKey)
    ) {
      return;
    }
    if (initialTarget?.target_id) {
      const matched = unresolvedOptions.flat.find(
        (opt) =>
          opt.report.target_type === initialTarget.target_type &&
          opt.report.target_id === initialTarget.target_id &&
          (!initialTarget.reason || opt.report.reason === initialTarget.reason),
      );
      if (matched) {
        setSelectedResolveKey(matched.key);
        return;
      }
    }
    setSelectedResolveKey(unresolvedOptions.flat[0].key);
  }, [open, dialogMode, unresolvedOptions, selectedResolveKey, initialTarget]);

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

  const selectedResolveOption =
    unresolvedOptions.flat.find((opt) => opt.key === selectedResolveKey) || null;

  const canSubmitReport = Boolean(targetId && reason && confirmed && !duplicateBlock && !submitting);
  const canSubmitResolve = Boolean(selectedResolveOption && confirmed && !submitting);
  const canSubmit = dialogMode === 'resolve' ? canSubmitResolve : canSubmitReport;

  function handleModeSwitch(nextMode) {
    if (submitting || nextMode === dialogMode) return;
    setDialogMode(nextMode);
    setConfirmed(false);
    setErrorMessage('');
    setSearchQuery('');
  }

  async function handleSubmit(event) {
    event.preventDefault();
    if (!canSubmit || submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    setErrorMessage('');
    try {
      if (dialogMode === 'resolve') {
        const target = selectedResolveOption.report;
        await onResolveReport?.({
          target_type: target.target_type,
          target_id: target.target_id,
          reason: target.reason,
        });
      } else {
        await onSubmitReport?.({
          target_type: targetType,
          target_id: targetId,
          reason,
        });
      }
    } catch (error) {
      setErrorMessage(
        error?.message ||
          (dialogMode === 'resolve'
            ? '통제 해제 제보를 반영하지 못했습니다. 잠시 후 다시 시도해 주세요.'
            : '통제 제보를 등록하지 못했습니다. 잠시 후 다시 시도해 주세요.'),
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
            <span className={`report-dialog-eyebrow${dialogMode === 'resolve' ? ' is-resolve' : ''}`}>
              {dialogMode === 'resolve' ? '전역 실시간 통제 해제' : '전역 실시간 통제 제보'}
            </span>
            <h2 id="report-dialog-title">
              {dialogMode === 'resolve' ? '통제 해제 제보' : '통제 시설·구간 제보'}
            </h2>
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

        <div className="report-mode-tabs" role="tablist" aria-label="제보 작업 선택">
          <button
            type="button"
            role="tab"
            aria-selected={dialogMode === 'report'}
            className={`report-mode-tab${dialogMode === 'report' ? ' is-active' : ''}`}
            disabled={submitting}
            onClick={() => handleModeSwitch('report')}
          >
            통제 제보
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={dialogMode === 'resolve'}
            className={`report-mode-tab is-resolve${dialogMode === 'resolve' ? ' is-active' : ''}`}
            disabled={submitting}
            onClick={() => handleModeSwitch('resolve')}
          >
            통제 해제
            {unresolvedOptions.flat.length > 0 && (
              <span className="report-mode-count">{unresolvedOptions.flat.length}</span>
            )}
          </button>
        </div>

        <p id="report-dialog-desc" className="report-dialog-intro">
          {dialogMode === 'resolve'
            ? '현장 통행이 다시 가능해졌다면 통제 해제를 제보해 주세요. 즉시 모든 사용자의 경로와 지도에 반영됩니다.'
            : `실제 통행이 어려운 시설이나 구간을 제보하면 모든 사용자의 지도와 경로 탐색에 실시간 공유됩니다 (${REPORT_TTL_HOURS}시간 자동 경로 제외, ${REPORT_RETENTION_HOURS}시간 참고 보관).`}
        </p>

        <form className="report-dialog-form" onSubmit={handleSubmit}>
          {dialogMode === 'report' ? (
            <>
              <fieldset className="report-fieldset">
                <legend>1. 제보 대상 유형</legend>
                <div className="report-type-tabs" role="radiogroup" aria-label="제보 대상 유형">
                  {[
                    ['node', '시설·장소', '엘리베이터, 출입구, 분기점 등'],
                    ['edge', '이동 구간', '복도, 계단, 보행로 등 연결 구간'],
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
                      <small>시설·장소 제보는 해당 시설에 연결된 모든 층과 방향을 차단합니다.</small>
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
                  {duplicateBlock.expires_at ? ` (자동 제외 종료: ${formatExpiryTimeKst(duplicateBlock.expires_at)})` : ''}.
                  중복 등록은 자동 제외 시간을 연장하지 않습니다.
                </div>
              )}

              <div className="report-scope-box">
                <ul>
                  <li>
                    <b>전체 공유:</b> 이 제보는 다른 사용자의 지도와 경로 탐색에도 반영됩니다. 현재 탭에서만 우회하려면
                    지도에서 경로 구간을 눌러 <b>개인 제외</b>를 사용해 주세요.
                  </li>
                  <li>
                    <b>자동 제외 및 보관:</b> 등록 후 {REPORT_TTL_HOURS}시간 동안 모든 사용자의 경로에서 자동 제외되고,
                    이후 {REPORT_RETENTION_HOURS}시간까지 참고 기록으로 남아 챗봇으로 제외를 요청할 수 있습니다.
                  </li>
                </ul>
                <label className="report-confirm-checkbox">
                  <input
                    type="checkbox"
                    checked={confirmed}
                    disabled={submitting}
                    onChange={(event) => setConfirmed(event.target.checked)}
                  />
                  <span>
                    전체 사용자 공유, {REPORT_TTL_HOURS}시간 자동 제외 및 {REPORT_RETENTION_HOURS}시간 기록 보관을 확인했습니다.
                  </span>
                </label>
              </div>
            </>
          ) : (
            <>
              <div className="report-field">
                <label htmlFor="report-resolve-select">1. 해제할 통제 제보 선택</label>
                {unresolvedOptions.flat.length === 0 ? (
                  <div className="report-resolve-empty" role="status">
                    현재 해제할 수 있는 통제 제보가 없습니다.
                  </div>
                ) : (
                  <>
                    <select
                      ref={resolveSelectRef}
                      id="report-resolve-select"
                      aria-label="해제할 통제 제보 목록"
                      className="report-select"
                      value={selectedResolveKey}
                      disabled={submitting}
                      onChange={(event) => {
                        setSelectedResolveKey(event.target.value);
                        setErrorMessage('');
                      }}
                    >
                      {unresolvedOptions.activeItems.length > 0 && (
                        <optgroup label="자동 제외 중 (2시간 이내)">
                          {unresolvedOptions.activeItems.map((opt) => (
                            <option key={opt.key} value={opt.key}>
                              {opt.optionText}
                            </option>
                          ))}
                        </optgroup>
                      )}
                      {unresolvedOptions.advisoryItems.length > 0 && (
                        <optgroup label="최근 참고 제보 (2~24시간)">
                          {unresolvedOptions.advisoryItems.map((opt) => (
                            <option key={opt.key} value={opt.key}>
                              {opt.optionText}
                            </option>
                          ))}
                        </optgroup>
                      )}
                    </select>
                    {selectedResolveOption && (
                      <div className="report-target-summary">
                        <div className="report-target-summary-row">
                          <strong>{selectedResolveOption.label}</strong>
                          <span
                            className={`report-phase-pill is-${selectedResolveOption.phase}`}
                          >
                            {selectedResolveOption.phase === 'active' ? '자동 제외 중' : '참고 기록'}
                          </span>
                        </div>
                        <small>
                          사유: {selectedResolveOption.report.reason}
                          {selectedResolveOption.report.reported_at
                            ? ` · 제보 시각: ${formatKstClock(selectedResolveOption.report.reported_at)}`
                            : ''}
                        </small>
                      </div>
                    )}
                  </>
                )}
              </div>

              {blocksUnavailable && (
                <div className="report-duplicate-warning" role="status">
                  현재 공유 제보 저장소에 연결할 수 없어 통제 해제 반영이 실패할 수 있습니다.
                </div>
              )}

              <div className="report-scope-box">
                <ul>
                  <li>
                    <b>즉시 반영:</b> 통제 해제를 등록하면 해당 제보의 지도 마커가 제거되고 모든 사용자의 경로 탐색에 즉시 반영됩니다.
                  </li>
                  <li>
                    <b>기록 유지:</b> 해제된 제보는 24시간 제보 기록에서 해제됨 상태로 확인할 수 있습니다.
                  </li>
                </ul>
                <label className="report-confirm-checkbox">
                  <input
                    type="checkbox"
                    checked={confirmed}
                    disabled={submitting || unresolvedOptions.flat.length === 0}
                    onChange={(event) => setConfirmed(event.target.checked)}
                  />
                  <span>현장 통행이 가능해져 전역 통제 해제에 동의합니다.</span>
                </label>
              </div>
            </>
          )}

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
              className={`report-submit-btn${dialogMode === 'resolve' ? ' is-resolve' : ''}`}
              disabled={!canSubmit}
            >
              {submitting
                ? dialogMode === 'resolve'
                  ? '해제 반영 중…'
                  : '제보 등록 중…'
                : dialogMode === 'resolve'
                  ? '통제 해제 제보 등록'
                  : '전역 통제 제보 등록'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
