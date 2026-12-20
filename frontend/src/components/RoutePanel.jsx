import { useEffect, useRef } from 'react';
import { currentKstTime } from '../schedule';

import {
  formatActiveRouteStairSummary,
  measuredStairCount,
  formatAlternativeStairBadge,
  hasAlternativeRequest,
} from '../alternatives';
import { formatDurationLabel, formatIndoorRatioPercent } from '../briefing';
import { allEdgeNames, allNodesById, links } from '../campusGraph';
import {
  CHAT_REPORT_LABELS,
  CHAT_RESOLVE_LABELS,
  getSelectedPendingCandidate,
  getSelectedPendingResolveCandidate,
} from '../chatReportFlow';
import { BUILDING_NAMES } from '../portals';
import { hasDuplicateActiveReport } from '../reports';
import {
  isReportsUnavailable,
  REPORTS_UNAVAILABLE_NOTICE,
  resolveRestrictionTargetLabel,
  stripDuplicateReportsNotice,
} from '../schedule';
import { describeAppliedRouteConditions } from '../segmentSelection';

const edgeNames = {
  ...Object.fromEntries(links.map(edge => [edge.id, edge.name])),
  ...allEdgeNames,
};

function modeSummaryLabel(route, modes, mode, avoid, activeAlternativeMeta, summaryLabel = '') {
  if (activeAlternativeMeta?.label) return `예외 대안 · ${activeAlternativeMeta.label}`;
  if (route?.metric === 'indoor_priority') return summaryLabel || '실내 위주';
  if (route?.exception_notice) return '대안 경로';
  if (route?.source === 'chat') {
    return summaryLabel ? `챗봇 · ${summaryLabel}` : '챗봇 경로';
  }
  const activeMode = modes.find((m) => m.id === mode);
  if (mode === 'indoor' && avoid) return `${activeMode?.name || '실내 위주'} · 계단 제외`;
  return activeMode?.name || '캠퍼스 길찾기';
}

export default function RoutePanel({
  departure,
  onDepartureChange,
  panelMode,
  setPanelMode,
  start,
  end,
  routePlaces,
  placesError,
  onStartChange,
  onEndChange,
  onSwap,
  modes,
  mode,
  onModeChange,
  indoorAvoidStairs,
  onToggleIndoorAvoid,
  avoid,
  editingRoute,
  setEditingRoute,
  messages,
  busy,
  chatBusyLabel = '경로를 확인하고 있어요',
  chatBottomRef,
  input,
  setInput,
  send,
  routeBusy,
  search,
  routeError,
  searched,
  route,
  noRouteInfo,
  routeNames,
  blocksUnavailable = false,
  activeBlocks = [],
  pendingReport = null,
  onSelectPendingCandidate,
  onPersonalDetourFromChat,
  onOpenGlobalReportFromChat,
  onCancelPendingReport,
  pendingResolve = null,
  resolveBusy = false,
  onSelectPendingResolveCandidate,
  onConfirmResolveFromChat,
  onCancelPendingResolve,
  onChatInputFocus,
  onChatInputBlur,
  locatingStart = false,
  onUseMyLocationStart,
  startLocationMeta = null,
  locationError = null,
  onDismissLocationNotice,
  alternativeComparison = null,
  activeAlternativeMeta = null,
  onCompareAlternatives,
  onSelectAlternative,
  appliedExcludedIds = [],
}) {
  const chatInputRef = useRef(null);
  const tabRefs = useRef({});
  const tabSwitchSourceRef = useRef('click');
  const hasMountedRef = useRef(false);

  useEffect(() => {
    if (!hasMountedRef.current) {
      hasMountedRef.current = true;
      return;
    }
    const source = tabSwitchSourceRef.current;
    tabSwitchSourceRef.current = 'click';
    if (source === 'keyboard') {
      tabRefs.current[panelMode]?.focus();
      return;
    }
    if (panelMode === 'chatbot') {
      chatInputRef.current?.focus();
    }
  }, [panelMode]);

  const startName = routeNames[start]?.name || start;
  const endName = routeNames[end]?.name || end;
  const activeMode = modes.find((m) => m.id === mode);

  const stairCount = route
    ? Number.isFinite(route?.metrics?.stair_sections)
      ? route.metrics.stair_sections
      : route.edges.filter((e) => e.condition === 'stair').length
    : 0;
  const slopeCount = route ? route.edges.filter((e) => e.condition === 'slope').length : 0;
  const elevatorCount = route ? route.edges.filter((e) => e.condition === 'elevator').length : 0;
  const activeStairSummary = formatActiveRouteStairSummary(route, activeAlternativeMeta);
  const warnStairs = Boolean(activeStairSummary && (stairCount > 0 || activeAlternativeMeta?.includes_stairs));
  const appliedConditions = describeAppliedRouteConditions(route, {
    mode,
    avoid,
    activeAlternativeMeta,
    appliedExcludedIds,
    departure,
  });
  const chatConditionChips = [...appliedConditions.routeChips, ...appliedConditions.contextChips];
  const briefingLines = route?.briefing?.lines || [];
  const briefingSource = route?.briefing?.source || null;
  const routeDistanceM = Number.isFinite(route?.metrics?.distance_m)
    ? route.metrics.distance_m
    : Number.isFinite(route?.distance_m)
      ? route.distance_m
      : null;
  const indoorRatioLabel = formatIndoorRatioPercent(route?.metrics?.indoor_ratio);
  const durationLabel = formatDurationLabel(route?.metrics?.duration_seconds);
  const stairsStepCount = measuredStairCount(route?.metrics);

  const bypassedReasons =
    route?.bypassed_reasons?.length
      ? route.bypassed_reasons
      : noRouteInfo?.bypassed_reasons?.length
        ? noRouteInfo.bypassed_reasons
        : [];
  const reportsUnavailable = blocksUnavailable || isReportsUnavailable(route, noRouteInfo);
  const noRouteMessage = stripDuplicateReportsNotice(noRouteInfo?.message, reportsUnavailable);
  // Indoor-priority outdoor segments are summarized in the briefing, not a closure.
  const controlNotice = route?.metric === 'indoor_priority' ? null : route?.exception_notice;
  const hasControlNotice = Boolean(controlNotice || bypassedReasons.length);
  const showChatNotices = reportsUnavailable || (searched && (!route || hasControlNotice));
  const selectedPendingCandidate = getSelectedPendingCandidate(pendingReport);
  const selectedPendingResolveCandidate = getSelectedPendingResolveCandidate(pendingResolve);
  const pendingDuplicateBlock = selectedPendingCandidate
    ? hasDuplicateActiveReport(activeBlocks, selectedPendingCandidate)
    : null;

  const canCompareAlternatives =
    Boolean(searched && !route && hasAlternativeRequest(noRouteInfo));
  const alternativesSection =
    searched && !route && (canCompareAlternatives || alternativeComparison) ? (
      <section
        className="sidebar-card alternatives-card"
        aria-label="예외 경로 비교"
        data-testid="alternatives-section"
      >
        <div className="card-header">
          <span className="card-icon primary" aria-hidden="true">⇄</span>
          <strong>예외 경로 비교</strong>
          {alternativeComparison?.status === 'loaded' && (
            <span className="card-badge">
              {alternativeComparison.items.length}개 후보
            </span>
          )}
        </div>

        {!alternativeComparison || alternativeComparison.status === 'idle' ? (
          <div className="alternatives-prompt" data-testid="alternatives-prompt">
            <p className="card-body-text">
              계단 없는 경로가 없어 안내하지 않았습니다. 통제·고장·개인 제외 조건은 그대로 유지한 채 예외 경로 후보를 비교할 수 있습니다.
            </p>
            <button
              type="button"
              className="alternatives-compare-btn"
              data-testid="compare-alternatives-btn"
              disabled={routeBusy}
              onClick={onCompareAlternatives}
            >
              예외 경로 비교하기
            </button>
          </div>
        ) : alternativeComparison.status === 'loading' ? (
          <p className="card-body-text" role="status" data-testid="alternatives-loading">
            통제 및 제외 조건을 유지한 채 예외 경로 후보를 계산하고 있습니다…
          </p>
        ) : alternativeComparison.status === 'error' ? (
          <div className="alternatives-error" role="alert" data-testid="alternatives-error">
            <p className="card-body-text">
              {alternativeComparison.error || '예외 경로 후보를 불러오지 못했습니다.'}
            </p>
            {canCompareAlternatives && (
              <button
                type="button"
                className="alternatives-compare-btn"
                data-testid="compare-alternatives-btn"
                disabled={routeBusy}
                onClick={onCompareAlternatives}
              >
                다시 비교하기
              </button>
            )}
          </div>
        ) : alternativeComparison.items.length === 0 ? (
          <p className="card-body-text" role="status" data-testid="alternatives-empty">
            현재 통제 및 제외 조건을 유지한 상태에서 선택 가능한 예외 경로 후보가 없습니다.
          </p>
        ) : (
          <div className="alternatives-list" data-testid="alternatives-list">
            <p className="alternatives-hint">
              자동으로 적용되지 않습니다. 계단 포함 여부를 확인한 뒤 직접 선택해 주세요.
            </p>
            {alternativeComparison.items.map((candidate) => {
              const cMetrics = candidate.route?.metrics;
              const cDist = Number.isFinite(cMetrics?.distance_m)
                ? cMetrics.distance_m
                : Number.isFinite(candidate.route?.distance_m)
                  ? candidate.route.distance_m
                  : null;
              const cIndoor = formatIndoorRatioPercent(cMetrics?.indoor_ratio);
              const cDuration = formatDurationLabel(cMetrics?.duration_seconds);
              const firstLine = candidate.route?.briefing?.lines?.[0] || null;
              return (
                <div
                  key={candidate.kind}
                  className="alternative-option-card"
                  data-testid={`alternative-card-${candidate.kind}`}
                  data-alternative-kind={candidate.kind}
                  data-includes-stairs={String(candidate.includes_stairs)}
                >
                  <div className="alternative-option-head">
                    <b>{candidate.label}</b>
                    <span
                      className={`alternative-stair-pill ${
                        candidate.includes_stairs ? 'has-stairs' : 'no-stairs'
                      }`}
                    >
                      {formatAlternativeStairBadge(candidate)}
                    </span>
                  </div>
                  {firstLine && <p className="alternative-briefing-line">{firstLine}</p>}
                  <div className="alternative-option-meta">
                    {cDist != null && <span>약 {Math.round(cDist)}m</span>}
                    {cIndoor && <span>실내 {cIndoor}</span>}
                    {cDuration && <span>{cDuration}</span>}
                    <span>{candidate.route.edges?.length || 0}구간</span>
                  </div>
                  <button
                    type="button"
                    className="alternative-select-btn"
                    data-testid={`select-alternative-${candidate.kind}`}
                    disabled={routeBusy}
                    onClick={() => onSelectAlternative?.(candidate)}
                  >
                    이 경로 선택
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </section>
    ) : null;

  const targetNames = {
    ...BUILDING_NAMES,
    ...edgeNames,
    ...Object.fromEntries(Object.values(allNodesById).map(node => [node.id, node.name])),
    ...Object.fromEntries(Object.values(routeNames).map(node => [node.id, node.name])),
  };
  const notices = (
    <>
      {reportsUnavailable && (
        <div
          className="reports-unavailable-notice"
          role="status"
          data-notice="reports-unavailable"
        >
          <span className="notice-icon" aria-hidden="true">!</span>
          <span>{REPORTS_UNAVAILABLE_NOTICE}</span>
        </div>
      )}
      {hasControlNotice && (
        <section className="sidebar-card control-card" role="status" aria-label="통제 및 우회 안내">
          <div className="card-header">
            <span className="card-icon danger" aria-hidden="true">▲</span>
            <strong>통제 · 우회 안내</strong>
          </div>
          {controlNotice && (
            <p className="card-body-text">{controlNotice}</p>
          )}
          {bypassedReasons.length > 0 && (
            <ul className="control-reason-list">
              {bypassedReasons.map((item, idx) => (
                <li key={`${item.target_id || 'reason'}-${idx}`}>
                  <span className="reason-dot" aria-hidden="true" />
                  <div>
                    <b>{item.reason}</b>
                    {item.target_id && <small>{resolveRestrictionTargetLabel(item, targetNames)}</small>}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </>
  );

  return (
    <aside className="search-panel">
      <div className="dangil-brand" aria-label="단길, 단국대학교 캠퍼스 길찾기">
        <img src="/icons/dangil-d-large.png" width="48" height="48" alt="" />
        <div className="dangil-brand-copy">
          <strong>DAN<span>GIL</span><small>단길</small></strong>
          <p>단국대학교 캠퍼스를 잇는 길</p>
        </div>
      </div>
      <div className="panel-tabs" role="tablist" aria-label="길찾기 입력 방식">
        {[
          ['chatbot', '챗봇', '✦'],
          [
            'manual',
            '직접 입력',
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <rect x="3" y="5" width="13" height="14" rx="3" />
              <path d="M7 9h5M7 13h2M13 17l1-4 5.5-5.5a1.8 1.8 0 0 1 2.5 2.5L16.5 16l-3.5 1ZM18 9l2 2" />
            </svg>,
          ],
        ].map(([id, label, icon]) => (
          <button
            key={id}
            ref={(el) => {
              if (el) tabRefs.current[id] = el;
              else delete tabRefs.current[id];
            }}
            type="button"
            id={'tab-' + id}
            role="tab"
            aria-selected={panelMode === id}
            aria-controls={'panel-' + id}
            tabIndex={panelMode === id ? 0 : -1}
            onClick={() => {
              tabSwitchSourceRef.current = 'click';
              setPanelMode(id);
            }}
            onKeyDown={(e) => {
              if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                e.preventDefault();
                const next = id === 'manual' ? 'chatbot' : 'manual';
                tabSwitchSourceRef.current = 'keyboard';
                setPanelMode(next);
              }
            }}
          >
            <span aria-hidden="true">{icon}</span>
            {label}
          </button>
        ))}
      </div>

      <div className="departure-time">
        <label htmlFor="departure">출발 시각 (KST)</label>
        <button type="button" onClick={() => onDepartureChange(currentKstTime())}>
          지금 출발
        </button>
        <input id="departure" type="time" value={departure}
          onChange={event => onDepartureChange(event.target.value)} />
      </div>

      <div
        id="panel-manual"
        className="manual-panel"
        role="tabpanel"
        aria-labelledby="tab-manual"
        hidden={panelMode !== 'manual'}
      >
        {searched && (
          <div className="route-summary-header">
            <div className="route-summary-row">
              <button
                type="button"
                className={`route-summary-pill ${editingRoute ? 'editing' : ''}`}
                aria-expanded={editingRoute}
                onClick={() => setEditingRoute((v) => !v)}
                title="출발지·도착지 및 이동 조건 편집"
              >
                <svg
                  width="15"
                  height="15"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <circle cx="11" cy="11" r="7" />
                  <path d="m20 20-3.5-3.5" />
                </svg>
                <span className="summary-text">
                  {startName} → {endName}
                </span>
                {editingRoute && <span className="summary-edit-hint">접기</span>}
              </button>
              <button
                type="button"
                className="swap-inline"
                aria-label="출발지와 도착지 바꾸기"
                title="출발지와 도착지 바꾸기"
                onClick={onSwap}
              >
                ⇄
              </button>
            </div>
            {!editingRoute && (
              <div className="active-condition-row">
                {activeStairSummary ? (
                  <>
                    <button
                      type="button"
                      className={`condition-chip active${warnStairs ? ' is-exception' : ''}`}
                      data-testid="active-stair-condition-chip"
                      onClick={() => setEditingRoute(true)}
                    >
                      <span aria-hidden="true">⚠</span>
                      <span>{activeStairSummary}</span>
                    </button>
                    {(mode === 'accessible' || (mode === 'indoor' && indoorAvoidStairs)) && (
                      <span className="condition-retry-note" data-testid="strict-retry-note">
                        재탐색 기준: 계단 제외 유지
                      </span>
                    )}
                  </>
                ) : (
                  <button
                    type="button"
                    className="condition-chip active"
                    onClick={() => setEditingRoute(true)}
                  >
                    <span aria-hidden="true">✦</span>
                    <span>
                      {route?.metric === 'indoor_priority' ? appliedConditions.summaryLabel : activeMode?.name}
                      {route?.metric !== 'indoor_priority' && (mode === 'accessible'
                        ? ' (계단 엄격 제외)'
                        : mode === 'indoor' && indoorAvoidStairs
                          ? ' (계단 제외)'
                          : '')}
                    </span>
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {(!searched || editingRoute) && (
          <div className="route-form-section">
            <div className="location-fields">
              {[
                [start, onStartChange, '출발지', 'A'],
                [end, onEndChange, '도착지', 'B'],
              ].map(([value, onChange, label, letter]) => {
                const hasValueInList = routePlaces.some((n) => n.id === value);
                const extraOptionName =
                  !hasValueInList && value
                    ? routeNames[value]?.name || allNodesById[value]?.name || value
                    : null;
                return (
                  <label className="place-field" key={letter}>
                    <span className={`letter ${letter}`}>{letter}</span>
                    <span>
                      <small>{label}</small>
                      <select
                        aria-label={label}
                        value={value}
                        disabled={!routePlaces.length && !extraOptionName}
                        onChange={(e) => onChange(e.target.value)}
                      >
                        {extraOptionName && (
                          <option value={value}>
                            {extraOptionName}
                            {letter === 'A' && startLocationMeta?.nodeId === value ? ' (내 위치 인근)' : ''}
                          </option>
                        )}
                        {routePlaces.map((n) => (
                          <option key={n.id} value={n.id}>
                            {n.name}
                          </option>
                        ))}
                      </select>
                    </span>
                  </label>
                );
              })}
              <button
                type="button"
                className="swap"
                aria-label="출발지와 도착지 바꾸기"
                title="출발지와 도착지 바꾸기"
                onClick={onSwap}
              >
                ⇅
              </button>
            </div>
            {onUseMyLocationStart && (
              <div className="location-start-row">
                <button
                  type="button"
                  className="use-location-start-btn"
                  data-testid="use-my-location-start"
                  aria-label="내 위치에서 출발지 자동 설정"
                  disabled={locatingStart || routeBusy}
                  onClick={onUseMyLocationStart}
                >
                  <span className="location-start-icon" aria-hidden="true">◎</span>
                  <span>{locatingStart ? '현재 위치 확인 중…' : '내 위치 출발'}</span>
                </button>
              </div>
            )}
            {(startLocationMeta?.message || locationError?.message) && (
              <div
                className={`location-status-banner${
                  startLocationMeta?.status === 'ok' && !locationError ? ' is-ok' : ' is-warn'
                }`}
                role="status"
                data-testid="location-status-banner"
                data-location-status={locationError?.code || startLocationMeta?.status || 'info'}
              >
                <span>{locationError?.message || startLocationMeta?.message}</span>
                {onDismissLocationNotice && (
                  <button
                    type="button"
                    className="location-status-close"
                    aria-label="위치 안내 닫기"
                    onClick={onDismissLocationNotice}
                  >
                    ×
                  </button>
                )}
              </div>
            )}
            {placesError && (
              <p className="mode-warning" role="status">
                {placesError}
              </p>
            )}

            <div className="condition-section">
              <span className="section-label">이동 조건</span>
              <div className="mode-chips" role="group" aria-label="이동 방식 선택">
                {modes.map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    aria-pressed={mode === m.id}
                    className={`mode-chip ${mode === m.id ? 'selected' : ''}`}
                    onClick={() => onModeChange(m.id)}
                  >
                    <b>{m.name}</b>
                    <small>{m.sub}</small>
                  </button>
                ))}
              </div>
              <div className="exclusion-row">
                <button
                  type="button"
                  className={`exclusion-chip ${avoid ? 'selected' : ''}`}
                  aria-pressed={avoid}
                  disabled={mode !== 'indoor'}
                  title={
                    mode === 'shortest'
                      ? '최단 경로(거리 기준)에서는 제외 조건을 함께 사용할 수 없습니다.'
                      : mode === 'accessible'
                        ? '계단 없는 경로에서는 계단이 항상 엄격 제외됩니다.'
                        : '실내 위주 탐색 시 계단 구간을 제외합니다.'
                  }
                  onClick={onToggleIndoorAvoid}
                >
                  <span className="chip-check" aria-hidden="true">
                    {avoid ? '✓' : '+'}
                  </span>
                  <span>계단 제외</span>
                  <small>
                    {mode === 'accessible'
                      ? '엄격 적용'
                      : mode === 'shortest'
                        ? '거리 기준과 동시 사용 불가'
                        : indoorAvoidStairs
                          ? '적용 중'
                          : '선택 가능'}
                  </small>
                </button>
              </div>
            </div>

            <button type="button" className="search-button" disabled={routeBusy} onClick={search}>
              {routeBusy ? '경로 계산 중…' : '경로 찾기'} <span aria-hidden="true">↗</span>
            </button>
          </div>
        )}

        {routeError && (
          <div className="sidebar-card alert-card" role="alert">
            <div className="card-header">
              <span className="card-icon danger" aria-hidden="true">!</span>
              <strong>경로 조회 오류</strong>
            </div>
            <p className="card-body-text">{routeError}</p>
          </div>
        )}

        <div className="results" aria-live="polite">
          {!searched ? (
            <div className="sidebar-card empty-card">
              <p className="card-body-text">
                출발지와 도착지, 이동 조건을 선택한 뒤 <b>경로 찾기</b>를 눌러 주세요.
              </p>
            </div>
          ) : !route ? (
            <>
              <div className="sidebar-card alert-card">
                <div className="card-header">
                  <span className="card-icon danger" aria-hidden="true">!</span>
                  <strong>이동 가능한 경로 없음</strong>
                </div>
                <p className="card-body-text">
                  {noRouteMessage ||
                    '선택한 조건으로 이동할 수 있는 경로가 없습니다. 다른 출입구 또는 이동 조건을 선택해 주세요.'}
                </p>
              </div>
              {panelMode === 'manual' && alternativesSection}
            </>
          ) : (
            <section className="sidebar-card briefing-card" aria-label="경로 브리핑">
              <div className="card-header">
                <span className="card-icon primary" aria-hidden="true">✦</span>
                <strong>{start === end ? '같은 장소입니다' : '경로 브리핑'}</strong>
                <span
                  className={`card-badge${warnStairs ? ' is-warning' : ''}`}
                >
                  {modeSummaryLabel(
                    route,
                    modes,
                    mode,
                    avoid,
                    activeAlternativeMeta,
                    appliedConditions.summaryLabel,
                  )}
                </span>
              </div>
              {start === end && (
                <div className="journey-endpoints">
                  <p>
                    <span className="letter">A</span>
                    <span>{startName}</span>
                  </p>
                </div>
              )}
              {briefingLines.length > 0 && (
                <ul
                  className="briefing-lines"
                  data-briefing-source={briefingSource || 'fallback'}
                  aria-label="경로 핵심 안내"
                >
                  {briefingLines.map((line, idx) => (
                    <li key={idx}>{line}</li>
                  ))}
                </ul>
              )}
              <div className="route-stats">
                {routeDistanceM != null && (
                  <span className={`route-stat-item${route.metric === 'distance' ? ' is-priority' : ''}`}>
                    거리 <b>약 {Math.round(routeDistanceM)}m</b>
                  </span>
                )}
                {indoorRatioLabel && (
                  <span className={`route-stat-item${route.metric === 'indoor_priority' ? ' is-priority' : ''}`}>
                    실내 <b>{indoorRatioLabel}</b>
                  </span>
                )}
                {durationLabel && (
                  <span className="route-stat-item">
                    소요 <b>{durationLabel}</b>
                  </span>
                )}
                {Number.isFinite(route.outdoor_distance_m) && (
                  <span className={`route-stat-item${route.metric === 'indoor_priority' ? ' is-priority' : ''}`}>
                    실외 <b>약 {Math.round(route.outdoor_distance_m)}m</b>
                  </span>
                )}
                <span className={`route-stat-item${warnStairs ? ' is-stair-warning' : ''}`}>
                  계단{' '}
                  <b>
                    {stairCount}구간
                    {stairCount > 0
                      ? stairsStepCount != null
                        ? ` (${stairsStepCount}단)`
                        : warnStairs ? ' (단수 미확인)' : ''
                      : ''}
                  </b>
                </span>
                {slopeCount > 0 && (
                  <span className="route-stat-item">
                    경사 <b>{slopeCount}구간</b>
                  </span>
                )}
                {elevatorCount > 0 && (
                  <span className="route-stat-item">
                    <b>엘리베이터 이용</b>
                  </span>
                )}
                <span className="route-stat-item">
                  이동 <b>{route.edges.length}구간</b>
                </span>
              </div>
            </section>
          )}

          {panelMode === 'manual' && notices}
        </div>
      </div>

      {panelMode === 'chatbot' && (
        <section
          id="panel-chatbot"
          className="panel-chat"
          role="tabpanel"
          aria-labelledby="tab-chatbot"
        >
          {searched && route && (
            <div className="chat-route-banner">
              <span className="chat-route-text">
                지도 경로: {startName} → {endName}
                {activeStairSummary ? ` · ${activeStairSummary}` : ''}
              </span>
              <button
                type="button"
                className="chat-route-link"
                onClick={() => setPanelMode('manual')}
              >
                요약 보기
              </button>
            </div>
          )}
          {showChatNotices && (
            <div className="chat-notices">
              {searched && !route && <strong>이동 가능한 경로 없음</strong>}
              {searched ? (
                notices
              ) : (
                <div
                  className="reports-unavailable-notice"
                  role="status"
                  data-notice="reports-unavailable"
                >
                  <span className="notice-icon" aria-hidden="true">!</span>
                  <span>{REPORTS_UNAVAILABLE_NOTICE}</span>
                </div>
              )}
            </div>
          )}
          <div className="panel-messages" aria-live="polite" aria-busy={busy}>
            {messages.map((m, i) => (
              <div className={'panel-message ' + m.role} key={i}>
                {m.role === 'bot' && (
                  <span className="bot-avatar" aria-hidden="true">
                    D
                  </span>
                )}
                <p>{m.text}</p>
              </div>
            ))}
            {alternativesSection}
            {pendingReport && pendingReport.candidates.length > 0 && (
              <section
                className={`chat-report-card${pendingReport.promptCount > 0 ? ' is-emphasized' : ''}`}
                aria-label="제보 대상 확인 및 처리 선택"
                data-pending-report-id={pendingReport.id}
              >
                <div className="chat-report-card-header">
                  <span className="chat-report-status-pill">제보 미등록</span>
                  <strong>
                    {pendingReport.candidates.length > 1
                      ? '대상을 먼저 선택해 주세요'
                      : '처리 방식을 선택해 주세요'}
                  </strong>
                </div>

                {pendingReport.candidates.length > 1 ? (
                  <div
                    className="chat-report-candidates"
                    role="radiogroup"
                    aria-label="제보 대상 후보 목록"
                  >
                    {pendingReport.candidates.map((candidate) => {
                      const isSelected = selectedPendingCandidate?.key === candidate.key;
                      return (
                        <button
                          key={candidate.key}
                          type="button"
                          role="radio"
                          aria-checked={isSelected}
                          className={`chat-report-candidate-option${isSelected ? ' is-selected' : ''}`}
                          disabled={routeBusy}
                          onClick={() => onSelectPendingCandidate?.(candidate.key)}
                        >
                          <span className="candidate-radio-dot" aria-hidden="true" />
                          <span className="candidate-option-text">
                            <b>{candidate.label}</b>
                            <small>
                              {candidate.target_type === 'node' ? '시설' : '구간'} · {candidate.reason}
                            </small>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  selectedPendingCandidate && (
                    <div className="chat-report-selected-summary">
                      <span className="chat-report-reason-tag">
                        {selectedPendingCandidate.reason}
                      </span>
                      <div className="chat-report-selected-info">
                        <b>{selectedPendingCandidate.label}</b>
                        <small>{selectedPendingCandidate.target_type === 'node' ? '시설' : '구간'}</small>
                      </div>
                    </div>
                  )
                )}

                {pendingDuplicateBlock && (
                  <p className="chat-report-hint warning" role="status">
                    이미 동일한 전역 제보가 활성 상태입니다. 현재 탭에서 개인 우회는 계속 이용할 수 있습니다.
                  </p>
                )}

                {reportsUnavailable && (
                  <p className="chat-report-hint" role="status">
                    공유 제보 저장소를 사용할 수 없지만 &lsquo;{CHAT_REPORT_LABELS.personalDetour}&rsquo;는 정상 작동합니다.
                  </p>
                )}

                <div className="chat-report-actions">
                  <button
                    type="button"
                    className="chat-report-btn personal"
                    disabled={
                      !selectedPendingCandidate ||
                      !selectedPendingCandidate.personal_edge_ids.length ||
                      routeBusy
                    }
                    onClick={() => onPersonalDetourFromChat?.(selectedPendingCandidate)}
                  >
                    {routeBusy ? '우회 경로 계산 중…' : CHAT_REPORT_LABELS.personalDetour}
                  </button>
                  <button
                    type="button"
                    className="chat-report-btn global"
                    disabled={!selectedPendingCandidate || routeBusy}
                    onClick={() => onOpenGlobalReportFromChat?.(selectedPendingCandidate)}
                  >
                    {CHAT_REPORT_LABELS.globalReport}
                  </button>
                  <button
                    type="button"
                    className="chat-report-btn cancel"
                    disabled={routeBusy}
                    onClick={() => onCancelPendingReport?.()}
                  >
                    {CHAT_REPORT_LABELS.cancel}
                  </button>
                </div>
              </section>
            )}
            {pendingResolve && pendingResolve.candidates.length > 0 && (
              <section
                className={`chat-resolve-card${pendingResolve.promptCount > 0 ? ' is-emphasized' : ''}`}
                aria-label="통제 해제 대상 확인 및 처리 선택"
                data-pending-resolve-id={pendingResolve.id}
              >
                <div className="chat-resolve-card-header">
                  <span className="chat-resolve-status-pill">통제 해제 확인</span>
                  <strong>
                    {pendingResolve.candidates.length > 1
                      ? '해제할 제보를 선택해 주세요'
                      : '통행 가능 여부를 확인해 주세요'}
                  </strong>
                </div>

                {pendingResolve.candidates.length > 1 ? (
                  <div
                    className="chat-report-candidates"
                    role="radiogroup"
                    aria-label="통제 해제 후보 목록"
                  >
                    {pendingResolve.candidates.map((candidate) => {
                      const isSelected = selectedPendingResolveCandidate?.key === candidate.key;
                      const phaseText =
                        candidate.status === 'active' ? '자동 제외 중' : '참고 기록';
                      return (
                        <button
                          key={candidate.key}
                          type="button"
                          role="radio"
                          aria-checked={isSelected}
                          className={`chat-report-candidate-option is-resolve${isSelected ? ' is-selected' : ''}`}
                          disabled={resolveBusy || routeBusy}
                          onClick={() => onSelectPendingResolveCandidate?.(candidate.key)}
                        >
                          <span className="candidate-radio-dot" aria-hidden="true" />
                          <span className="candidate-option-text">
                            <b>{candidate.label}</b>
                            <small>
                              {candidate.reason} · {phaseText}
                            </small>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  selectedPendingResolveCandidate && (
                    <div className="chat-resolve-selected-summary">
                      <span
                        className={`chat-resolve-phase-tag is-${selectedPendingResolveCandidate.status}`}
                      >
                        {selectedPendingResolveCandidate.status === 'active'
                          ? '자동 제외 중'
                          : '참고 기록'}
                      </span>
                      <div className="chat-report-selected-info">
                        <b>{selectedPendingResolveCandidate.label}</b>
                        <small>{selectedPendingResolveCandidate.reason}</small>
                      </div>
                    </div>
                  )
                )}

                {reportsUnavailable && (
                  <p className="chat-report-hint warning" role="status">
                    현재 공유 제보 저장소에 연결할 수 없어 통제 해제 반영이 실패할 수 있습니다.
                  </p>
                )}

                <div className="chat-report-actions">
                  <button
                    type="button"
                    className="chat-report-btn resolve-confirm"
                    disabled={!selectedPendingResolveCandidate || resolveBusy || routeBusy}
                    onClick={() =>
                      onConfirmResolveFromChat?.(selectedPendingResolveCandidate)
                    }
                  >
                    {resolveBusy ? '해제 반영 중…' : CHAT_RESOLVE_LABELS.confirmResolve}
                  </button>
                  <button
                    type="button"
                    className="chat-report-btn cancel"
                    disabled={resolveBusy || routeBusy}
                    onClick={() => onCancelPendingResolve?.()}
                  >
                    {CHAT_RESOLVE_LABELS.cancel}
                  </button>
                </div>
              </section>
            )}
            {busy && (
              <div className="panel-message bot">
                <span className="bot-avatar" aria-hidden="true">
                  D
                </span>
                <p className="chat-typing">
                  {chatBusyLabel}<span>···</span>
                </p>
              </div>
            )}
            <div ref={chatBottomRef} />
          </div>
          <div
            className="chat-active-conditions"
            data-testid="chat-active-conditions"
            role="status"
          >
            {route || appliedConditions.contextChips.length > 0 ? (
              <>
                <div className="chat-active-conditions-head">
                  <span className="active-conditions-label">적용 조건</span>
                  <span className="chat-active-conditions-note">새 질문 시 이동 조건 초기화</span>
                </div>
                <div className="active-conditions-chips">
                  {chatConditionChips.map((chip) => (
                    <span
                      key={chip.key}
                      className="applied-condition-chip"
                      data-tone={chip.tone}
                    >
                      {chip.label}
                    </span>
                  ))}
                </div>
              </>
            ) : (
              <span className="chat-active-conditions-empty">
                새 경로 질문마다 이동 조건이 초기화됩니다
              </span>
            )}
          </div>
          <form className="panel-chat-form" onSubmit={send}>
            <label className="sr-only" htmlFor="panel-question">
              캠퍼스 길찾기 질문
            </label>
            <textarea
              ref={chatInputRef}
              id="panel-question"
              rows={2}
              placeholder="예: 여기서 곰상까지 계단 없이 / 치과대학 방면에서 곰상까지"
              value={input}
              maxLength={4000}
              onFocus={() => onChatInputFocus?.()}
              onBlur={() => onChatInputBlur?.()}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  send(e);
                }
              }}
            />
            <button type="submit" disabled={busy || !input.trim()} aria-label="질문 보내기">
              ↑
            </button>
          </form>
          <p className="chat-keyboard-hint">Enter로 전송 · Shift + Enter로 줄바꿈</p>
        </section>
      )}
    </aside>
  );
}
