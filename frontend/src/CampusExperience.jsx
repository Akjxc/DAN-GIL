import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  allEdgeNames,
  allEdges,
  allEdgesById,
  allNodes,
  allNodesById,
  buildingAnchors,
  places,
  byId,
  position,
  links,
  routeMapSegments,
  buildRouteVisualModel,
  buildSegmentArrows,
  SVG_VIEWBOX,
} from './campusGraph';
import BottomSheet from './components/BottomSheet';
import LiveMap from './components/LiveMap';
import PortalTimeline, { buildTimelineItems } from './components/PortalTimeline';
import ReportDialog from './components/ReportDialog';
import RoutePanel from './components/RoutePanel';
import {
  detectKeyboardOpen,
  isMobileWidth,
} from './bottomSheet';
import { buildPortals, hasCoordinates } from './portals';
import {
  applyResolvedReports,
  blockKey,
  BLOCKS_POLL_INTERVAL_MS,
  buildDisambiguatedTargetLabels,
  filterActiveBlocks,
  filterRetainedReports,
  findRelevantNewBlocks,
  formatExpiryTimeKst,
  formatKstHm,
  formatRemainingMinutes,
  getBlockTrackingId,
  getNextExpiryDelayMs,
  groupBlockMarkers,
  mergeReportIntoBlocks,
  resolveBlockTargetName,
} from './reports';
import {
  buildRouteConditionsSnapshot,
  countSegmentSelectedEdges,
  describeAppliedRouteConditions,
  describeSegmentLabel,
  getSegmentEdgeOptions,
  isSegmentSelected,
  isStaleRevision,
  mergeExcludedEdgeIds,
  resolveChatRouteConditions,
  shouldShowExclusionBar,
  toggleEdgeId,
} from './segmentSelection';
import { hasKakaoMapKey } from './services/mapService';
import { requestEnrichedBriefing } from './services/briefingService';
import { sendChatMessage } from './services/chatService';
import { fetchActiveBlocks, resolveReport, submitReport } from './services/reportService';
import {
  requestAllPlaces,
  requestPlaces,
  requestRoute,
  requestRouteAlternatives,
} from './services/routeService';
import {
  buildStrictConditionsFromAlternativeRequest,
  formatActiveRouteStairSummary,
  hasAlternativeRequest,
  normalizeAlternativesResponse,
  revalidateSelectedCandidate,
} from './alternatives';
import {
  detectCurrentLocationChatIntent,
  formatChatLocationFailureMessage,
} from './location';
import {
  isValidCoordinatePair,
  mapLocationToStartNode,
  normalizeHeading,
  useLocation,
} from './useLocation';

import {
  canApplyEnrichedBriefing,
  normalizeBriefing,
  shouldRequestEnrichedBriefing,
} from './briefing';
import {
  buildAffirmativePromptText,
  buildCancelFeedbackText,
  buildGlobalReportSubmittedText,
  buildPendingReport,
  buildPendingResolve,
  buildPersonalDetourFeedbackText,
  buildResolveAffirmativePromptText,
  buildResolveCancelFeedbackText,
  buildResolveSubmittedText,
  classifyChatFollowup,
  doesChatAnswerIndicateUnavailable,
  formatChatBotMessage,
  selectPendingCandidate,
  selectPendingResolveCandidate,
} from './chatReportFlow';
import {
  extractBypassedReasons,
  currentKstTime,
  formatKstDepartureAt,
  resolveReportsAvailable,
  scheduleStatusMessage,
  summarizeScheduleStatus,
} from './schedule';

const MODES = [
  { id: 'accessible', name: '계단 없는 경로', sub: '계단 엄격 제외' },
  { id: 'indoor', name: '실내 위주', sub: '실외 구간 최소화' },
  { id: 'shortest', name: '최단 경로', sub: '거리 기준' },
];

const ROUTE_COLOR = '#8B5CF6';
const ROUTE_EXCEPTION_COLOR = '#DC2626';

export default function CampusExperience() {
  const [start, setStart] = useState('humanityEntranceF1');
  const [end, setEnd] = useState('libraryEntranceF1');
  const [mode, setMode] = useState('shortest');
  const [indoorAvoidStairs, setIndoorAvoidStairs] = useState(false);
  const avoid = mode === 'accessible' || (mode === 'indoor' && indoorAvoidStairs);

  const [route, setRoute] = useState(null);
  const [noRouteInfo, setNoRouteInfo] = useState(null);
  const [alternativeComparison, setAlternativeComparison] = useState(null);
  const [activeAlternativeMeta, setActiveAlternativeMeta] = useState(null);
  const [searched, setSearched] = useState(false);
  const [editingRoute, setEditingRoute] = useState(true);
  const [routeBusy, setRouteBusy] = useState(false);
  const [routeError, setRouteError] = useState('');
  const [routePlaces, setRoutePlaces] = useState([]);
  const [serverPlaceIds, setServerPlaceIds] = useState(null);
  const [placesError, setPlacesError] = useState('');
  const [startLocationMeta, setStartLocationMeta] = useState(null);
  const {
    position: userLocation,
    tracking: locationTracking,
    locatingStart,
    error: locationError,
    locationNonce,
    toggleTracking,
    requestStartPosition,
    clearError: clearLocationError,
  } = useLocation();
  const [departure, setDeparture] = useState(() => currentKstTime());
  const departureAt = formatKstDepartureAt(departure);
  const [pendingExcludedIds, setPendingExcludedIds] = useState([]);
  const [appliedExcludedIds, setAppliedExcludedIds] = useState([]);
  const [chooserSegmentId, setChooserSegmentId] = useState(null);
  const [rawBlocks, setRawBlocks] = useState([]);
  const [clockNow, setClockNow] = useState(() => Date.now());
  const [blocksUnavailable, setBlocksUnavailable] = useState(false);
  const [chatReportsUnavailable, setChatReportsUnavailable] = useState(false);
  const [reportDialogOpen, setReportDialogOpen] = useState(false);
  const [reportDialogMode, setReportDialogMode] = useState('report');
  const [reportInitialTarget, setReportInitialTarget] = useState(null);
  const [reportHistoryOpen, setReportHistoryOpen] = useState(false);
  const [selectedBlockMarkerKey, setSelectedBlockMarkerKey] = useState(null);
  const [reportFeedback, setReportFeedback] = useState('');
  const [pendingReport, setPendingReport] = useState(null);
  const [pendingResolve, setPendingResolve] = useState(null);
  const [resolveBusy, setResolveBusy] = useState(false);
  const lastRouteConditionsRef = useRef(null);
  const chatRequest = useRef(null);
  const chatSubmittingRef = useRef(false);
  const pendingChatLocationRef = useRef(null);
  const chatUserMessageSeqRef = useRef(0);
  const detourBusyRef = useRef(false);
  const resolveBusyRef = useRef(false);
  const pendingReportSeqRef = useRef(0);
  const pendingResolveSeqRef = useRef(0);
  const reportContextRevisionRef = useRef(0);
  const reportDialogSourceRef = useRef(null);
  const reportHistoryPopoverRef = useRef(null);
  const reportHistoryBtnRef = useRef(null);
  const mobileReportHistoryBtnRef = useRef(null);
  const briefingRequest = useRef(null);
  const routeRequest = useRef(null);
  const alternativeRequestRef = useRef(null);
  const routeRevision = useRef(0);
  const blocksRequestRef = useRef(null);
  const blocksSeqRef = useRef(0);
  const handledAutoRerouteIdsRef = useRef(new Set());
  const routeRef = useRef(route);
  const searchedRef = useRef(searched);
  const appliedExcludedIdsRef = useRef(appliedExcludedIds);
  routeRef.current = route;
  searchedRef.current = searched;
  appliedExcludedIdsRef.current = appliedExcludedIds;

  useEffect(() => {
    const controller = new AbortController();
    requestPlaces(controller.signal)
      .then((nodes) => {
        if (!controller.signal.aborted) setRoutePlaces(nodes);
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setPlacesError('출발지와 도착지 목록을 불러오지 못했어요. 백엔드 실행 상태를 확인한 뒤 새로고침해 주세요.');
        }
      });
    requestAllPlaces(controller.signal)
      .then((nodes) => {
        if (!controller.signal.aborted && Array.isArray(nodes) && nodes.length > 0) {
          setServerPlaceIds(new Set(nodes.map((n) => n.id).filter(Boolean)));
        }
      })
      .catch(() => {
        // Fallback to bundled coordinate graph when full list request fails.
      });
    return () => {
      controller.abort();
      routeRequest.current?.abort();
      alternativeRequestRef.current?.abort();
      chatRequest.current?.abort();
      briefingRequest.current?.abort();
    };
  }, []);

  const [selected, setSelected] = useState(null);
  const [hoveredNodeId, setHoveredNodeId] = useState(null);
  const [focusedNodeId, setFocusedNodeId] = useState(null);
  const [activePortalKey, setActivePortalKey] = useState(null);
  const [focusRequest, setFocusRequest] = useState(null);
  const mapScrollRef = useRef(null);
  const [mapViewportSize, setMapViewportSize] = useState({ width: 960, height: 640 });
  const pendingScrollAnchorRef = useRef(null);
  const [showMapPlaces, setShowMapPlaces] = useState(
    () => localStorage.getItem('safepath-show-entrances') === 'true',
  );
  const [showRoutePlaces, setShowRoutePlaces] = useState(
    () => localStorage.getItem('safepath-show-route-places') !== 'false',
  );
  useEffect(() => {
    localStorage.setItem('safepath-show-entrances', String(showMapPlaces));
  }, [showMapPlaces]);
  useEffect(() => {
    localStorage.setItem('safepath-show-route-places', String(showRoutePlaces));
  }, [showRoutePlaces]);
  const showPlaces = route ? showRoutePlaces : showMapPlaces;
  const [zoom, setZoom] = useState(1);
  const [live, setLive] = useState(hasKakaoMapKey());
  const [mapError, setMapError] = useState('');
  const handleRetryKakaoMap = useCallback(() => {
    if (!hasKakaoMapKey()) return;
    setMapError('');
    setLive(true);
  }, []);
  const [panelMode, setPanelMode] = useState('chatbot');
  const [viewport, setViewport] = useState(() => {
    const w = typeof window !== 'undefined' ? window.innerWidth : 1440;
    const h = typeof window !== 'undefined' ? window.innerHeight : 900;
    const vh = typeof window !== 'undefined' && window.visualViewport ? window.visualViewport.height : h;
    return { width: w, height: h, visualHeight: vh };
  });
  const [sheetMode, setSheetMode] = useState(null);
  const [mobileChatInputFocused, setMobileChatInputFocused] = useState(false);
  const chatBottomRef = useRef(null);

  useEffect(() => {
    const updateViewport = () => {
      const w = window.innerWidth;
      const h = window.innerHeight;
      const vh = window.visualViewport ? window.visualViewport.height : h;
      setViewport((prev) =>
        prev.width === w && prev.height === h && prev.visualHeight === vh
          ? prev
          : { width: w, height: h, visualHeight: vh },
      );
    };
    window.addEventListener('resize', updateViewport);
    window.visualViewport?.addEventListener('resize', updateViewport);
    window.visualViewport?.addEventListener('scroll', updateViewport);
    return () => {
      window.removeEventListener('resize', updateViewport);
      window.visualViewport?.removeEventListener('resize', updateViewport);
      window.visualViewport?.removeEventListener('scroll', updateViewport);
    };
  }, []);

  const isMobile = isMobileWidth(viewport.width);
  const keyboardOpen =
    isMobile &&
    (detectKeyboardOpen(viewport.height, viewport.visualHeight) || mobileChatInputFocused);
  const effectiveMobileHeight = Math.min(viewport.height, viewport.visualHeight || viewport.height);

  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [chatBusyLabel, setChatBusyLabel] = useState('경로를 확인하고 있어요');
  const [messages, setMessages] = useState([
    { role: 'bot', text: '안녕하세요! 캠퍼스에서 어디로 가시나요?', local: true },
  ]);

  useEffect(() => {
    if (panelMode === 'chatbot' && (!isMobile || sheetMode === 'search')) {
      chatBottomRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }, [messages, busy, pendingReport, pendingResolve, panelMode, isMobile, sheetMode]);

  const routeNames = useMemo(
    () => ({
      ...allNodesById,
      ...byId,
      ...Object.fromEntries((route?.nodes || []).map((n) => [n.id, n])),
      ...Object.fromEntries(routePlaces.map((n) => [n.id, n])),
    }),
    [route, routePlaces],
  );
  const selectedPlace = routeNames[selected];
  const selectablePlace = routePlaces.some((n) => n.id === selected);
  const visible = route
    ? []
    : places
        .filter((n) => Number.isFinite(n.latitude) && Number.isFinite(n.longitude))
        .filter((n) => [start, end].includes(n.id) || showMapPlaces);

  const invalidatePendingChatReport = useCallback(() => {
    reportContextRevisionRef.current += 1;
    setPendingReport(null);
    setPendingResolve(null);
    if (reportDialogSourceRef.current?.source === 'chat') {
      reportDialogSourceRef.current = null;
      setReportDialogOpen(false);
      setReportInitialTarget(null);
    }
  }, []);

  const clear = () => {
    routeRevision.current++;
    invalidatePendingChatReport();
    pendingChatLocationRef.current = null;
    chatRequest.current?.abort();
    chatRequest.current = null;
    chatSubmittingRef.current = false;
    setBusy(false);
    setChatBusyLabel('경로를 확인하고 있어요');
    routeRequest.current?.abort();
    routeRequest.current = null;
    alternativeRequestRef.current?.abort();
    alternativeRequestRef.current = null;
    briefingRequest.current?.abort();
    briefingRequest.current = null;
    setRouteBusy(false);
    setRouteError('');
    setRoute(null);
    setNoRouteInfo(null);
    setAlternativeComparison(null);
    setActiveAlternativeMeta(null);
    setSearched(false);
    setEditingRoute(true);
    setActivePortalKey(null);
    setFocusRequest(null);
    setHoveredNodeId(null);
    setFocusedNodeId(null);
    setPendingExcludedIds([]);
    setChooserSegmentId(null);
    pendingScrollAnchorRef.current = null;
  };

  const choose = (setter, value) => {
    setter(value);
    clear();
  };

  function displayRoute(result, source, { alternativeMeta = null, preserveSheet = false } = {}) {
    briefingRequest.current?.abort();
    briefingRequest.current = null;
    alternativeRequestRef.current?.abort();
    alternativeRequestRef.current = null;
    setAlternativeComparison(null);
    setActiveAlternativeMeta(alternativeMeta);
    setSelected(null);
    setActivePortalKey(null);
    setFocusRequest(null);
    setHoveredNodeId(null);
    setFocusedNodeId(null);
    setChooserSegmentId(null);
    pendingScrollAnchorRef.current = null;
    setZoom(1);
    setSearched(true);
    if (!result || result.status === 'no_route' || !Array.isArray(result.nodes) || !result.nodes.length) {
      setRoute(null);
      setActiveAlternativeMeta(null);
      setNoRouteInfo(result && typeof result === 'object' ? { ...result, source } : null);
      if (isMobile) setSheetMode('search');
      setEditingRoute(false);
      return;
    }
    const nodes = result.nodes.map((node) => ({ ...byId[node.id], ...node }));
    if (!preserveSheet) setSheetMode(null);
    const edges = result.edges || [];
    const briefing = normalizeBriefing(result.briefing);
    setNoRouteInfo(null);
    setRoute({
      ...result,
      briefing,
      nodes,
      source,
      path: nodes.map((node) => node.id),
      mapSegments: routeMapSegments(nodes, edges),
      portals: buildPortals(nodes, edges),
    });
    setEditingRoute(false);

    if (shouldRequestEnrichedBriefing(briefing)) {
      const expectedToken = briefing.token;
      const revision = routeRevision.current;
      const controller = new AbortController();
      briefingRequest.current = controller;
      requestEnrichedBriefing(expectedToken, controller.signal)
        .then((enriched) => {
          if (controller.signal.aborted) return;
          if (
            !canApplyEnrichedBriefing(enriched, {
              currentToken: expectedToken,
              requestRevision: revision,
              currentRevision: routeRevision.current,
            })
          ) {
            return;
          }
          setRoute((prev) =>
            prev && prev.briefing?.token === expectedToken
              ? { ...prev, briefing: enriched }
              : prev,
          );
        })
        .catch(() => {
          // Silently preserve default fallback briefing lines on any failure.
        })
        .finally(() => {
          if (briefingRequest.current === controller) {
            briefingRequest.current = null;
          }
        });
    }
  }

  const retainedReports = useMemo(
    () => filterRetainedReports(rawBlocks, clockNow),
    [rawBlocks, clockNow],
  );

  const activeBlocks = useMemo(
    () => filterActiveBlocks(rawBlocks, clockNow),
    [rawBlocks, clockNow],
  );

  const nodeDisambiguatedLabels = useMemo(
    () => buildDisambiguatedTargetLabels(allNodes, 'node', allNodesById),
    [],
  );
  const edgeDisambiguatedLabels = useMemo(
    () => buildDisambiguatedTargetLabels(allEdges, 'edge', allNodesById),
    [],
  );

  const getReportDisplayName = useCallback(
    (report) => {
      if (!report) return '';
      const map = report.target_type === 'node' ? nodeDisambiguatedLabels : edgeDisambiguatedLabels;
      const mapped = map.get(report.target_id);
      if (mapped) return mapped;
      const fallback = resolveBlockTargetName(report, {
        nodesById: allNodesById,
        edgesById: allEdgesById,
      });
      if (fallback && fallback !== report.target_id) return fallback;
      return report.target_type === 'node' ? '캠퍼스 시설' : '캠퍼스 이동 구간';
    },
    [nodeDisambiguatedLabels, edgeDisambiguatedLabels],
  );

  const { markers: blockMarkers } = useMemo(
    () =>
      groupBlockMarkers(
        retainedReports,
        { nodesById: allNodesById, edgesById: allEdgesById, buildingAnchors },
        clockNow,
      ),
    [retainedReports, clockNow],
  );

  const markerByReportKey = useMemo(() => {
    const map = new Map();
    for (const marker of blockMarkers) {
      for (const item of marker.items) {
        if (item.id) map.set(item.id, marker);
        map.set(blockKey(item), marker);
      }
    }
    return map;
  }, [blockMarkers]);

  const selectedBlockMarker = useMemo(
    () => blockMarkers.find((m) => m.key === selectedBlockMarkerKey) || null,
    [blockMarkers, selectedBlockMarkerKey],
  );

  useEffect(() => {
    if (selectedBlockMarkerKey && !selectedBlockMarker) {
      setSelectedBlockMarkerKey(null);
    }
  }, [selectedBlockMarkerKey, selectedBlockMarker]);

  useEffect(() => {
    if (sheetMode === 'search') {
      setReportHistoryOpen(false);
    }
  }, [sheetMode]);

  useEffect(() => {
    if (!reportHistoryOpen) return undefined;
    const handleKeyDown = (event) => {
      if (event.key === 'Escape') {
        setReportHistoryOpen(false);
      }
    };
    const handlePointerDown = (event) => {
      const target = event.target;
      if (reportHistoryPopoverRef.current?.contains(target)) return;
      if (reportHistoryBtnRef.current?.contains(target)) return;
      if (mobileReportHistoryBtnRef.current?.contains(target)) return;
      setReportHistoryOpen(false);
    };
    window.addEventListener('keydown', handleKeyDown);
    document.addEventListener('mousedown', handlePointerDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('mousedown', handlePointerDown);
    };
  }, [reportHistoryOpen]);

  const rerouteWithCurrentConditions = useCallback(async ({ reason = 'sync' } = {}) => {
    const conditions = lastRouteConditionsRef.current;
    if (!conditions || !searchedRef.current) return false;

    routeRevision.current += 1;
    const revision = routeRevision.current;
    chatRequest.current?.abort();
    chatRequest.current = null;
    chatSubmittingRef.current = false;
    setBusy(false);
    routeRequest.current?.abort();
    const controller = new AbortController();
    routeRequest.current = controller;
    setRouteBusy(true);
    setRouteError('');

    try {
      const result = await requestRoute(
        conditions.start,
        conditions.end,
        conditions.avoid,
        controller.signal,
        conditions.retryMode ?? conditions.mode,
        {
          departureAt: conditions.departureAt,
          excludedEdgeIds: mergeExcludedEdgeIds(
            conditions.excludedEdgeIds || [],
            appliedExcludedIdsRef.current,
          ),
        },
      );
      if (controller.signal.aborted || isStaleRevision(revision, routeRevision.current)) {
        return false;
      }
      invalidatePendingChatReport();
      displayRoute(result, routeRef.current?.source || 'search', { preserveSheet: reason === 'sync' });
      if (reason === 'sync') {
        setReportFeedback('실시간 통제 제보가 반영되어 경로를 다시 탐색했습니다.');
      }
      return true;
    } catch (error) {
      if (!controller.signal.aborted && !isStaleRevision(revision, routeRevision.current)) {
        setRouteError(
          error instanceof TypeError
            ? '경로 서버에 연결하지 못했어요. 백엔드 실행 상태를 확인해 주세요.'
            : error.message,
        );
      }
      return false;
    } finally {
      if (routeRequest.current === controller) {
        routeRequest.current = null;
        setRouteBusy(false);
      }
    }
  }, [invalidatePendingChatReport]);

  const refreshBlocks = useCallback(
    async ({ allowAutoReroute = true } = {}) => {
      blocksRequestRef.current?.abort();
      const controller = new AbortController();
      blocksRequestRef.current = controller;
      blocksSeqRef.current += 1;
      const seq = blocksSeqRef.current;

      try {
        const fetched = await fetchActiveBlocks(controller.signal);
        if (controller.signal.aborted || seq !== blocksSeqRef.current) return;
        const nowMs = Date.now();
        const nextRetained = filterRetainedReports(fetched, nowMs);
        const nextActive = filterActiveBlocks(nextRetained, nowMs);
        setClockNow(nowMs);
        setRawBlocks(nextRetained);
        setBlocksUnavailable(false);
        setChatReportsUnavailable(false);

        // Prune expired IDs so newly submitted reports with fresh IDs are never suppressed.
        const activeTrackingIds = new Set(nextActive.map((block) => getBlockTrackingId(block)));
        for (const handledId of Array.from(handledAutoRerouteIdsRef.current)) {
          if (!activeTrackingIds.has(handledId)) {
            handledAutoRerouteIdsRef.current.delete(handledId);
          }
        }

        if (allowAutoReroute && routeRef.current) {
          const relevant = findRelevantNewBlocks(
            nextActive,
            routeRef.current,
            handledAutoRerouteIdsRef.current,
            nowMs,
          );
          if (relevant.length > 0) {
            const candidateIds = relevant.map((block) => getBlockTrackingId(block));
            const succeeded = await rerouteWithCurrentConditions({ reason: 'sync' });
            if (succeeded) {
              for (const id of candidateIds) {
                handledAutoRerouteIdsRef.current.add(id);
              }
            }
          }
        }
      } catch (error) {
        if (controller.signal.aborted || seq !== blocksSeqRef.current) return;
        setBlocksUnavailable(true);
      } finally {
        if (blocksRequestRef.current === controller) {
          blocksRequestRef.current = null;
        }
      }
    },
    [rerouteWithCurrentConditions],
  );

  // Initial fetch, 20-second polling, and visibilitychange sync
  useEffect(() => {
    refreshBlocks({ allowAutoReroute: true });
    const intervalId = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        refreshBlocks({ allowAutoReroute: true });
      }
    }, BLOCKS_POLL_INTERVAL_MS);

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        refreshBlocks({ allowAutoReroute: true });
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      window.clearInterval(intervalId);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      blocksRequestRef.current?.abort();
    };
  }, [refreshBlocks]);

  // Client-side expiry guard: transition 2h active->advisory & purge 24h retained records promptly
  useEffect(() => {
    const delay = getNextExpiryDelayMs(retainedReports, Date.now());
    if (delay == null) return undefined;
    const timerId = window.setTimeout(() => {
      setClockNow(Date.now());
      refreshBlocks({ allowAutoReroute: false });
    }, Math.min(delay, 2_147_483_647));
    return () => window.clearTimeout(timerId);
  }, [retainedReports, refreshBlocks]);

  const selectNode = (id) => {
    setReportHistoryOpen(false);
    setSelectedBlockMarkerKey(null);
    setSelected(id);
  };

  const toggleBlockMarker = (markerKey) => {
    setReportHistoryOpen(false);
    setSelected(null);
    setSelectedBlockMarkerKey((prev) => (prev === markerKey ? null : markerKey));
  };

  const openReportDialog = (initialTarget = null, sourceMeta = null, mode = 'report') => {
    setSelected(null);
    setSelectedBlockMarkerKey(null);
    setReportHistoryOpen(false);
    reportDialogSourceRef.current = sourceMeta;
    setReportDialogMode(mode === 'resolve' ? 'resolve' : 'report');
    setReportInitialTarget(initialTarget);
    setReportDialogOpen(true);
  };

  function handleRequestChatExclusionForReport(report) {
    const targetName = getReportDisplayName(report);
    const promptText =
      searchedRef.current && routeRef.current
        ? `${targetName} 제외하고 현재 경로 다시 찾아줘`
        : `${targetName} 제외하고 `;
    setReportHistoryOpen(false);
    setSelectedBlockMarkerKey(null);
    setPanelMode('chatbot');
    if (isMobile) {
      setSheetMode('search');
    }
    setInput(promptText);
    window.requestAnimationFrame(() => {
      const textarea = document.getElementById('panel-question');
      if (textarea && typeof textarea.focus === 'function') {
        textarea.focus();
        const len = promptText.length;
        if (typeof textarea.setSelectionRange === 'function') {
          textarea.setSelectionRange(len, len);
        }
      }
    });
  }

  function handleFocusReportMarker(report) {
    const marker = markerByReportKey.get(report.id) || markerByReportKey.get(blockKey(report));
    if (!marker) return;
    setReportHistoryOpen(false);
    setSelected(null);
    setSelectedBlockMarkerKey(marker.key);
    const anchor = { latitude: marker.latitude, longitude: marker.longitude };
    setFocusRequest((prev) => ({
      key: `block-marker-${marker.key}`,
      anchor,
      nonce: (prev?.nonce || 0) + 1,
    }));
    if (!live && hasCoordinates(anchor)) {
      pendingScrollAnchorRef.current = anchor;
      if (zoom < 1.5) setZoom(1.5);
    }
  }

  async function handleSubmitReport(payload) {
    const dialogSource = reportDialogSourceRef.current;
    if (
      dialogSource?.source === 'chat' &&
      dialogSource.contextRevision !== reportContextRevisionRef.current
    ) {
      reportDialogSourceRef.current = null;
      setReportDialogOpen(false);
      setReportInitialTarget(null);
      setPendingReport(null);
      throw new Error('경로 또는 개인 제외 조건이 변경되어 이전 제보 확인이 만료되었습니다. 다시 확인해 주세요.');
    }

    let created;
    try {
      created = await submitReport(payload);
    } catch (error) {
      if (error?.status === 503 || error?.code === 'reports_unavailable') {
        setBlocksUnavailable(true);
      }
      throw error;
    }
    blocksRequestRef.current?.abort();
    blocksRequestRef.current = null;
    blocksSeqRef.current += 1;

    const nowMs = Date.now();
    handledAutoRerouteIdsRef.current.add(getBlockTrackingId(created));
    handledAutoRerouteIdsRef.current.add(blockKey(created));
    setClockNow(nowMs);
    setRawBlocks((prev) => mergeReportIntoBlocks(prev, created, nowMs));
    setBlocksUnavailable(false);
    setChatReportsUnavailable(false);
    setReportDialogOpen(false);
    setReportInitialTarget(null);
    pendingChatLocationRef.current = null;
    setReportFeedback('실시간 통제 제보가 등록되었습니다 (2시간 자동 제외, 24시간 참고 보관).');

    reportDialogSourceRef.current = null;
    if (dialogSource?.source === 'chat') {
      setPendingReport((prev) =>
        prev && (!dialogSource.pendingReportId || prev.id === dialogSource.pendingReportId)
          ? null
          : prev,
      );
      setMessages((m) => [
        ...m,
        {
          role: 'bot',
          text: buildGlobalReportSubmittedText(dialogSource.candidate || payload),
          local: true,
        },
      ]);
    }

    if (searchedRef.current) {
      await rerouteWithCurrentConditions({ reason: 'submit' });
    }
    return created;
  }

  async function handleResolveReport(payload) {
    let resolvedList;
    try {
      resolvedList = await resolveReport(payload);
    } catch (error) {
      if (error?.status === 503 || error?.code === 'reports_unavailable') {
        setBlocksUnavailable(true);
      }
      throw error;
    }

    blocksRequestRef.current?.abort();
    blocksRequestRef.current = null;
    blocksSeqRef.current += 1;

    const nowMs = Date.now();
    const resolvedIds = new Set(resolvedList.map((r) => r.id).filter(Boolean));
    const resolvedKeys = new Set(resolvedList.map((r) => blockKey(r)));

    setClockNow(nowMs);
    setRawBlocks((prev) => applyResolvedReports(prev, resolvedList, nowMs));
    setBlocksUnavailable(false);
    setChatReportsUnavailable(false);
    setReportDialogOpen(false);
    setReportInitialTarget(null);
    reportDialogSourceRef.current = null;
    setPendingResolve((prev) => {
      if (!prev) return null;
      const matchesResolved = prev.candidates.some(
        (c) =>
          resolvedIds.has(c.id) ||
          resolvedKeys.has(
            blockKey({
              target_type: c.target_type,
              target_id: c.target_id,
              reason: c.reason,
            }),
          ),
      );
      return matchesResolved ? null : prev;
    });
    setReportFeedback('통제 해제 제보가 반영되었습니다.');

    if (searchedRef.current) {
      await rerouteWithCurrentConditions({ reason: 'resolve' });
    }
    return resolvedList;
  }

  const timelineItems = buildTimelineItems(route, routeNames);
  const activeTimelineItem = timelineItems.find((item) => item.key === activePortalKey) || null;
  const activeChooserSegment = useMemo(
    () => (route?.mapSegments || []).find((seg) => seg.id === chooserSegmentId) || null,
    [route, chooserSegmentId],
  );
  const chooserEdgeOptions = useMemo(
    () =>
      activeChooserSegment
        ? getSegmentEdgeOptions(activeChooserSegment, route, allEdgeNames, routeNames)
        : [],
    [activeChooserSegment, route, routeNames],
  );
  const nextExcludedIds = useMemo(
    () => mergeExcludedEdgeIds(appliedExcludedIds, pendingExcludedIds),
    [appliedExcludedIds, pendingExcludedIds],
  );
  const showExclusionBar = shouldShowExclusionBar(pendingExcludedIds, appliedExcludedIds);

  useEffect(() => {
    if (!chooserSegmentId) return undefined;
    const onKeyDown = (event) => {
      if (event.key === 'Escape') setChooserSegmentId(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [chooserSegmentId]);

  function handleSelectSegment(segment) {
    if (!segment?.edgeIds?.length) return;
    setSelected(null);
    if (segment.edgeIds.length === 1) {
      setChooserSegmentId(null);
      handleTogglePendingEdge(segment.edgeIds[0]);
      return;
    }
    setChooserSegmentId((prev) => (prev === segment.id ? null : segment.id));
  }

  function handleTogglePendingEdge(edgeId) {
    if (isMobile && !sheetMode) setSheetMode('exclusions');
    setPendingExcludedIds((prev) => toggleEdgeId(prev, edgeId));
  }

  useEffect(() => {
    if (live || !mapScrollRef.current) return undefined;
    const node = mapScrollRef.current;
    const updateSize = () => {
      if (node.clientWidth > 0 && node.clientHeight > 0) {
        setMapViewportSize({ width: node.clientWidth, height: node.clientHeight });
      }
    };
    updateSize();
    const observer = new ResizeObserver(updateSize);
    observer.observe(node);
    return () => observer.disconnect();
  }, [live, timelineItems.length]);

  const svgScale =
    Math.min(
      ((mapViewportSize.width || SVG_VIEWBOX.width) * zoom) / SVG_VIEWBOX.width,
      ((mapViewportSize.height || SVG_VIEWBOX.height) * zoom) / SVG_VIEWBOX.height,
    ) || 1;
  const badgeInvScale = 1 / svgScale;
  const projectSvgToScreen = (node) => {
    const p = position(node);
    return { x: p.x * svgScale, y: p.y * svgScale };
  };
  const routeVisual =
    !live && route
      ? buildRouteVisualModel({
          route,
          startId: start,
          endId: end,
          activeItem: activeTimelineItem,
          isZoomedIn: zoom >= 1.5,
          showEntrances: showPlaces,
          hoveredNodeId,
          focusedNodeId,
          projectToScreen: projectSvgToScreen,
          routeNames,
        })
      : null;
  const routeArrows = routeVisual
    ? buildSegmentArrows(routeVisual.segments, position, 18 / svgScale)
    : [];

  useEffect(() => {
    if (live || !pendingScrollAnchorRef.current || !mapScrollRef.current) return;
    const anchor = pendingScrollAnchorRef.current;
    if (!hasCoordinates(anchor)) {
      pendingScrollAnchorRef.current = null;
      return;
    }
    const scrollEl = mapScrollRef.current;
    const target = position(anchor);
    const svgW = scrollEl.scrollWidth;
    const svgH = scrollEl.scrollHeight;
    const scale = Math.min(svgW / 1060, svgH / 960);
    const offsetX = (svgW - 1060 * scale) / 2;
    const offsetY = (svgH - 960 * scale) / 2;
    const px = offsetX + target.x * scale;
    const py = offsetY + target.y * scale;
    scrollEl.scrollTo({
      left: Math.max(0, px - scrollEl.clientWidth / 2),
      top: Math.max(0, py - scrollEl.clientHeight / 2),
      behavior: 'smooth',
    });
    pendingScrollAnchorRef.current = null;
  }, [focusRequest, zoom, live]);

  useEffect(() => {
    if (
      live ||
      !locationTracking ||
      locationNonce <= 0 ||
      !userLocation ||
      !isValidCoordinatePair(userLocation.latitude, userLocation.longitude) ||
      !mapScrollRef.current
    ) {
      return;
    }
    const scrollEl = mapScrollRef.current;
    const target = position(userLocation);
    if (target.x < -120 || target.x > 1180 || target.y < -120 || target.y > 1080) {
      return;
    }
    const svgW = scrollEl.scrollWidth;
    const svgH = scrollEl.scrollHeight;
    const scale = Math.min(svgW / 1060, svgH / 960);
    const offsetX = (svgW - 1060 * scale) / 2;
    const offsetY = (svgH - 960 * scale) / 2;
    const px = offsetX + target.x * scale;
    const py = offsetY + target.y * scale;
    scrollEl.scrollTo({
      left: Math.max(0, px - scrollEl.clientWidth / 2),
      top: Math.max(0, py - scrollEl.clientHeight / 2),
      behavior: 'smooth',
    });
  }, [live, locationTracking, locationNonce, userLocation]);

  async function handleUseMyLocationStart() {
    clearLocationError();
    const fixResult = await requestStartPosition();
    if (!fixResult || fixResult.cancelled) return;
    if (!fixResult.ok || !fixResult.position) {
      setStartLocationMeta({
        status: fixResult.error?.code || 'position_unavailable',
        nodeId: null,
        nodeName: null,
        distanceM: null,
        requiresManualSelection: true,
        message:
          fixResult.error?.message ||
          '현재 위치를 확인할 수 없습니다. 출발지를 직접 선택해 주세요.',
      });
      setPanelMode('manual');
      setEditingRoute(true);
      return;
    }

    const mapped = mapLocationToStartNode(fixResult.position, {
      nodes: allNodes,
      edges: allEdges,
      serverPlaceIds,
      activeBlocks,
      excludedEdgeIds: appliedExcludedIds,
      nowMs: Date.now(),
    });

    if (mapped.status === 'ok' && mapped.node) {
      choose(setStart, mapped.node.id);
      setStartLocationMeta({
        status: 'ok',
        nodeId: mapped.node.id,
        nodeName: mapped.node.name || mapped.node.id,
        distanceM: mapped.distanceM,
        requiresManualSelection: false,
        message: mapped.message,
      });
      setFocusRequest((prev) => ({
        key: `location-start-${mapped.node.id}`,
        anchor: mapped.node,
        nonce: (prev?.nonce || 0) + 1,
      }));
      if (!live) {
        pendingScrollAnchorRef.current = mapped.node;
      }
      return;
    }

    setStartLocationMeta({
      status: mapped.status,
      nodeId: null,
      nodeName: null,
      distanceM: mapped.distanceM,
      requiresManualSelection: true,
      message: mapped.message,
    });
    setPanelMode('manual');
    setEditingRoute(true);
  }

  function handleSelectTimelineItem(item) {
    setSelected(null);
    setActivePortalKey(item.key);
    setFocusRequest((prev) => ({
      key: item.key,
      anchor: item.anchor,
      nonce: (prev?.nonce || 0) + 1,
    }));
    if (!live && hasCoordinates(item.anchor)) {
      pendingScrollAnchorRef.current = item.anchor;
      if (zoom < 1.75) setZoom(1.75);
    }
  }

  async function handleCompareAlternatives() {
    if (!hasAlternativeRequest(noRouteInfo)) return;
    const altRequest = noRouteInfo.alternative_request;
    const source = noRouteInfo.source || 'search';

    routeRevision.current += 1;
    const revision = routeRevision.current;
    chatRequest.current?.abort();
    chatRequest.current = null;
    chatSubmittingRef.current = false;
    setBusy(false);
    routeRequest.current?.abort();
    routeRequest.current = null;
    alternativeRequestRef.current?.abort();
    const controller = new AbortController();
    alternativeRequestRef.current = controller;

    setRouteError('');
    setAlternativeComparison({
      status: 'loading',
      request: altRequest,
      items: [],
      error: '',
      source,
    });

    try {
      const result = await requestRouteAlternatives(altRequest, controller.signal, {
        extraExcludedEdgeIds: appliedExcludedIdsRef.current,
      });
      if (controller.signal.aborted || isStaleRevision(revision, routeRevision.current)) return;

      const normalized = normalizeAlternativesResponse(result);
      if (normalized.kind === 'strict_available') {
        const strictCond = buildStrictConditionsFromAlternativeRequest(
          altRequest,
          lastRouteConditionsRef.current ||
            buildRouteConditionsSnapshot({
              start,
              end,
              mode,
              indoorAvoidStairs,
              avoid,
              departure,
              departureAt,
            }),
        );
        lastRouteConditionsRef.current = strictCond;
        setStart(strictCond.start);
        setEnd(strictCond.end);
        setMode(strictCond.mode);
        setIndoorAvoidStairs(strictCond.indoorAvoidStairs);
        displayRoute(normalized.route, source);
        return;
      }

      setNoRouteInfo((prev) => ({
        ...(prev || {}),
        ...normalized.noRouteInfo,
        alternative_request: normalized.noRouteInfo.alternative_request ?? altRequest,
        source,
      }));
      setAlternativeComparison({
        status: 'loaded',
        request: altRequest,
        items: normalized.alternatives,
        error: '',
        source,
      });
    } catch (error) {
      if (controller.signal.aborted || isStaleRevision(revision, routeRevision.current)) return;
      setAlternativeComparison({
        status: 'error',
        request: altRequest,
        items: [],
        error:
          error instanceof TypeError
            ? '경로 서버에 연결하지 못했어요. 백엔드 실행 상태를 확인해 주세요.'
            : error.message,
        source,
      });
    } finally {
      if (alternativeRequestRef.current === controller) {
        alternativeRequestRef.current = null;
      }
    }
  }

  async function handleSelectAlternative(candidate) {
    if (!candidate?.route || candidate.route.status !== 'ok') return;
    const altRequest = alternativeComparison?.request || noRouteInfo?.alternative_request;
    const source = alternativeComparison?.source || noRouteInfo?.source || 'search';
    const strictConditions = buildStrictConditionsFromAlternativeRequest(
      altRequest,
      lastRouteConditionsRef.current ||
        buildRouteConditionsSnapshot({
          start,
          end,
          mode,
          indoorAvoidStairs,
          avoid,
          departure,
          departureAt,
        }),
    );

    routeRevision.current += 1;
    const revision = routeRevision.current;
    chatRequest.current?.abort();
    chatRequest.current = null;
    chatSubmittingRef.current = false;
    setBusy(false);
    routeRequest.current?.abort();
    routeRequest.current = null;
    alternativeRequestRef.current?.abort();
    const controller = new AbortController();
    alternativeRequestRef.current = controller;
    setRouteBusy(true);
    setRouteError('');

    try {
      let latestBlocks = activeBlocks;
      try {
        const fetchedBlocks = await fetchActiveBlocks(controller.signal);
        if (controller.signal.aborted || isStaleRevision(revision, routeRevision.current)) return;
        const nowMs = Date.now();
        const nextRetained = filterRetainedReports(fetchedBlocks, nowMs);
        latestBlocks = filterActiveBlocks(nextRetained, nowMs);
        setClockNow(nowMs);
        setRawBlocks(nextRetained);
        setBlocksUnavailable(false);
        setChatReportsUnavailable(false);
      } catch (blockErr) {
        if (controller.signal.aborted || isStaleRevision(revision, routeRevision.current)) return;
        if (blockErr?.name !== 'AbortError') {
          setBlocksUnavailable(true);
        }
      }

      if (altRequest) {
        const freshResult = await requestRouteAlternatives(altRequest, controller.signal, {
          extraExcludedEdgeIds: appliedExcludedIdsRef.current,
        });
        if (controller.signal.aborted || isStaleRevision(revision, routeRevision.current)) return;
        const normalized = normalizeAlternativesResponse(freshResult);
        const validation = revalidateSelectedCandidate(candidate, normalized, {
          activeBlocks: latestBlocks,
          excludedEdgeIds: appliedExcludedIdsRef.current,
        });
        if (!validation.ok) {
          if (normalized.noRouteInfo) {
            setNoRouteInfo((prev) => ({
              ...(prev || {}),
              ...normalized.noRouteInfo,
              alternative_request: normalized.noRouteInfo.alternative_request ?? altRequest,
              source,
            }));
          }
          setAlternativeComparison({
            status: validation.refreshedAlternatives.length > 0 ? 'loaded' : 'error',
            request: altRequest,
            items: validation.refreshedAlternatives,
            error: validation.message,
            source,
          });
          setRouteError(validation.message);
          return;
        }
        candidate = validation.candidate;
      }

      lastRouteConditionsRef.current = strictConditions;
      if (strictConditions.excludedEdgeIds?.length) {
        setAppliedExcludedIds((prev) => mergeExcludedEdgeIds(prev, strictConditions.excludedEdgeIds));
      }
      setStart(strictConditions.start);
      setEnd(strictConditions.end);
      setMode(strictConditions.mode);
      setIndoorAvoidStairs(strictConditions.indoorAvoidStairs);

      displayRoute(candidate.route, source, {
        alternativeMeta: {
          kind: candidate.kind,
          label: candidate.label,
          includes_stairs: candidate.includes_stairs,
        },
      });
    } catch (error) {
      if (!controller.signal.aborted && !isStaleRevision(revision, routeRevision.current)) {
        setRouteError(
          error instanceof TypeError
            ? '경로 서버에 연결하지 못했어요. 백엔드 실행 상태를 확인해 주세요.'
            : error.message,
        );
      }
    } finally {
      if (alternativeRequestRef.current === controller) {
        alternativeRequestRef.current = null;
      }
      setRouteBusy(false);
    }
  }

  async function search() {
    const conditions = buildRouteConditionsSnapshot({
      start,
      end,
      mode,
      indoorAvoidStairs,
      avoid,
      departure,
      departureAt,
    });
    lastRouteConditionsRef.current = conditions;
    clear();
    const revision = routeRevision.current;
    const controller = new AbortController();
    routeRequest.current = controller;
    setRouteBusy(true);
    try {
      const result = await requestRoute(start, end, avoid, controller.signal, mode, {
        departureAt,
        excludedEdgeIds: appliedExcludedIds,
      });
      if (controller.signal.aborted || isStaleRevision(revision, routeRevision.current)) return;
      displayRoute(result, 'search');
    } catch (error) {
      if (!controller.signal.aborted && !isStaleRevision(revision, routeRevision.current)) {
        setRouteError(
          error instanceof TypeError
            ? '경로 서버에 연결하지 못했어요. 백엔드 실행 상태를 확인해 주세요.'
            : error.message,
        );
      }
    } finally {
      if (routeRequest.current === controller) {
        routeRequest.current = null;
        setRouteBusy(false);
      }
    }
  }

  async function applyExclusions() {
    if (pendingExcludedIds.length === 0) return;
    const conditions =
      lastRouteConditionsRef.current ||
      buildRouteConditionsSnapshot({
        start,
        end,
        mode,
        indoorAvoidStairs,
        avoid,
        departure,
        departureAt,
      });
    const targetExcludedIds = mergeExcludedEdgeIds(
      mergeExcludedEdgeIds(conditions.excludedEdgeIds || [], appliedExcludedIds),
      pendingExcludedIds,
    );
    lastRouteConditionsRef.current = { ...conditions, excludedEdgeIds: targetExcludedIds };

    routeRevision.current += 1;
    const revision = routeRevision.current;
    chatRequest.current?.abort();
    chatRequest.current = null;
    chatSubmittingRef.current = false;
    setBusy(false);
    alternativeRequestRef.current?.abort();
    alternativeRequestRef.current = null;
    routeRequest.current?.abort();
    const controller = new AbortController();
    routeRequest.current = controller;
    setRouteBusy(true);
    setRouteError('');

    try {
      const result = await requestRoute(
        conditions.start,
        conditions.end,
        conditions.avoid,
        controller.signal,
        conditions.retryMode ?? conditions.mode,
        {
          departureAt: conditions.departureAt,
          excludedEdgeIds: targetExcludedIds,
        },
      );
      if (controller.signal.aborted || isStaleRevision(revision, routeRevision.current)) return;
      invalidatePendingChatReport();
      setAppliedExcludedIds(targetExcludedIds);
      setPendingExcludedIds([]);
      setChooserSegmentId(null);
      displayRoute(result, route?.source || 'search');
    } catch (error) {
      if (!controller.signal.aborted && !isStaleRevision(revision, routeRevision.current)) {
        setRouteError(
          error instanceof TypeError
            ? '경로 서버에 연결하지 못했어요. 백엔드 실행 상태를 확인해 주세요.'
            : error.message,
        );
      }
    } finally {
      if (routeRequest.current === controller) {
        routeRequest.current = null;
        setRouteBusy(false);
      }
    }
  }

  async function resetExclusions() {
    setChooserSegmentId(null);
    if (appliedExcludedIds.length === 0) {
      setPendingExcludedIds([]);
      return;
    }

    const conditions =
      lastRouteConditionsRef.current ||
      buildRouteConditionsSnapshot({
        start,
        end,
        mode,
        indoorAvoidStairs,
        avoid,
        departure,
        departureAt,
      });
    lastRouteConditionsRef.current = { ...conditions, excludedEdgeIds: [] };

    routeRevision.current += 1;
    const revision = routeRevision.current;
    chatRequest.current?.abort();
    chatRequest.current = null;
    chatSubmittingRef.current = false;
    setBusy(false);
    alternativeRequestRef.current?.abort();
    alternativeRequestRef.current = null;
    routeRequest.current?.abort();
    const controller = new AbortController();
    routeRequest.current = controller;
    setRouteBusy(true);
    setRouteError('');

    setStart(conditions.start);
    setEnd(conditions.end);
    setMode(conditions.mode);
    setIndoorAvoidStairs(conditions.indoorAvoidStairs);
    setDeparture(conditions.departure);

    try {
      const result = await requestRoute(
        conditions.start,
        conditions.end,
        conditions.avoid,
        controller.signal,
        conditions.retryMode ?? conditions.mode,
        {
          departureAt: conditions.departureAt,
          excludedEdgeIds: [],
        },
      );
      if (controller.signal.aborted || isStaleRevision(revision, routeRevision.current)) return;
      invalidatePendingChatReport();
      setAppliedExcludedIds([]);
      setPendingExcludedIds([]);
      setChooserSegmentId(null);
      displayRoute(result, 'search');
    } catch (error) {
      if (!controller.signal.aborted && !isStaleRevision(revision, routeRevision.current)) {
        setRouteError(
          error instanceof TypeError
            ? '경로 서버에 연결하지 못했어요. 백엔드 실행 상태를 확인해 주세요.'
            : error.message,
        );
      }
    } finally {
      if (routeRequest.current === controller) {
        routeRequest.current = null;
        setRouteBusy(false);
      }
    }
  }

  function handleSelectPendingCandidate(candidateKey) {
    setPendingReport((prev) => selectPendingCandidate(prev, candidateKey));
  }

  function handleCancelPendingReport() {
    pendingChatLocationRef.current = null;
    setPendingReport(null);
    setMessages((m) => [
      ...m,
      { role: 'bot', text: buildCancelFeedbackText(), local: true },
    ]);
  }

  function handleSelectPendingResolveCandidate(candidateKey) {
    setPendingResolve((prev) => selectPendingResolveCandidate(prev, candidateKey));
  }

  function handleCancelPendingResolve() {
    pendingChatLocationRef.current = null;
    setPendingResolve(null);
    setMessages((m) => [
      ...m,
      { role: 'bot', text: buildResolveCancelFeedbackText(), local: true },
    ]);
  }

  async function handleConfirmResolveFromChat(candidate) {
    if (!candidate || resolveBusyRef.current || routeBusy) return;
    resolveBusyRef.current = true;
    setResolveBusy(true);
    try {
      await handleResolveReport({
        target_type: candidate.target_type,
        target_id: candidate.target_id,
        reason: candidate.reason,
      });
      setPendingResolve(null);
      setMessages((m) => [
        ...m,
        {
          role: 'bot',
          text: buildResolveSubmittedText(candidate),
          local: true,
        },
      ]);
    } catch (error) {
      const msg =
        error?.message || '통제 해제 제보를 반영하지 못했습니다. 잠시 후 다시 시도해 주세요.';
      setMessages((m) => [...m, { role: 'bot', text: msg, local: true }]);
    } finally {
      resolveBusyRef.current = false;
      setResolveBusy(false);
    }
  }

  function handleOpenGlobalReportFromChat(candidate) {
    if (!candidate) return;
    openReportDialog(
      {
        target_type: candidate.target_type,
        target_id: candidate.target_id,
        reason: candidate.reason,
      },
      {
        source: 'chat',
        pendingReportId: pendingReport?.id || null,
        contextRevision: reportContextRevisionRef.current,
        candidate,
      },
    );
  }

  async function handlePersonalDetourFromChat(candidate) {
    if (!candidate || detourBusyRef.current || routeBusy) return;
    const edgeIds = Array.isArray(candidate.personal_edge_ids) ? candidate.personal_edge_ids : [];
    if (edgeIds.length === 0) return;

    const currentExcluded = appliedExcludedIdsRef.current;
    const targetExcludedIds = mergeExcludedEdgeIds(currentExcluded, edgeIds);
    const alreadyExcluded = targetExcludedIds.length === currentExcluded.length;

    if (!searchedRef.current) {
      setAppliedExcludedIds(targetExcludedIds);
      setPendingExcludedIds((prev) => prev.filter((id) => !targetExcludedIds.includes(id)));
      setPendingReport(null);
      setMessages((m) => [
        ...m,
        {
          role: 'bot',
          text: buildPersonalDetourFeedbackText(candidate, {
            hasRoute: false,
            alreadyExcluded,
          }),
          local: true,
        },
      ]);
      return;
    }

    if (alreadyExcluded && routeRef.current) {
      setPendingReport(null);
      setMessages((m) => [
        ...m,
        {
          role: 'bot',
          text: buildPersonalDetourFeedbackText(candidate, {
            hasRoute: true,
            alreadyExcluded: true,
          }),
          local: true,
        },
      ]);
      return;
    }

    const conditions =
      lastRouteConditionsRef.current ||
      buildRouteConditionsSnapshot({
        start,
        end,
        mode,
        indoorAvoidStairs,
        avoid,
        departure,
        departureAt,
      });
    lastRouteConditionsRef.current = conditions;

    detourBusyRef.current = true;
    routeRevision.current += 1;
    const revision = routeRevision.current;
    chatRequest.current?.abort();
    chatRequest.current = null;
    chatSubmittingRef.current = false;
    setBusy(false);
    routeRequest.current?.abort();
    const controller = new AbortController();
    routeRequest.current = controller;
    setRouteBusy(true);
    setRouteError('');

    try {
      const result = await requestRoute(
        conditions.start,
        conditions.end,
        conditions.avoid,
        controller.signal,
        conditions.retryMode ?? conditions.mode,
        {
          departureAt: conditions.departureAt,
          excludedEdgeIds: targetExcludedIds,
        },
      );
      if (controller.signal.aborted || isStaleRevision(revision, routeRevision.current)) return;
      setAppliedExcludedIds(targetExcludedIds);
      setPendingExcludedIds((prev) => prev.filter((id) => !targetExcludedIds.includes(id)));
      setChooserSegmentId(null);
      setPendingReport(null);
      displayRoute(result, routeRef.current?.source || 'search');
      const isNoRoute =
        !result || result.status === 'no_route' || !Array.isArray(result.nodes) || !result.nodes.length;
      setMessages((m) => [
        ...m,
        {
          role: 'bot',
          text: buildPersonalDetourFeedbackText(candidate, {
            hasRoute: true,
            noRoute: isNoRoute,
          }),
          local: true,
        },
      ]);
    } catch (error) {
      if (!controller.signal.aborted && !isStaleRevision(revision, routeRevision.current)) {
        const message =
          error instanceof TypeError
            ? '경로 서버에 연결하지 못했어요. 백엔드 실행 상태를 확인해 주세요.'
            : error.message;
        setRouteError(message);
        setMessages((m) => [...m, { role: 'bot', text: message, local: true }]);
      }
    } finally {
      detourBusyRef.current = false;
      if (routeRequest.current === controller) {
        routeRequest.current = null;
        setRouteBusy(false);
      }
    }
  }

  async function send(event) {
    event.preventDefault();
    if (!input.trim() || busy || chatSubmittingRef.current) return;
    const text = input.trim();
    const reportFollowup = classifyChatFollowup(text, pendingReport);
    if (reportFollowup === 'cancel') {
      setInput('');
      pendingChatLocationRef.current = null;
      setPendingReport(null);
      setMessages((m) => [
        ...m,
        { role: 'user', text, local: true },
        { role: 'bot', text: buildCancelFeedbackText(), local: true },
      ]);
      return;
    }
    if (reportFollowup === 'affirmative') {
      setInput('');
      setPendingReport((prev) =>
        prev ? { ...prev, promptCount: (prev.promptCount || 0) + 1 } : prev,
      );
      setMessages((m) => [
        ...m,
        { role: 'user', text, local: true },
        { role: 'bot', text: buildAffirmativePromptText(pendingReport), local: true },
      ]);
      return;
    }

    const resolveFollowup = classifyChatFollowup(text, pendingResolve);
    if (resolveFollowup === 'cancel') {
      setInput('');
      pendingChatLocationRef.current = null;
      setPendingResolve(null);
      setMessages((m) => [
        ...m,
        { role: 'user', text, local: true },
        { role: 'bot', text: buildResolveCancelFeedbackText(), local: true },
      ]);
      return;
    }
    if (resolveFollowup === 'affirmative') {
      setInput('');
      setPendingResolve((prev) =>
        prev ? { ...prev, promptCount: (prev.promptCount || 0) + 1 } : prev,
      );
      setMessages((m) => [
        ...m,
        { role: 'user', text, local: true },
        { role: 'bot', text: buildResolveAffirmativePromptText(pendingResolve), local: true },
      ]);
      return;
    }

    const wantsCurrentLocation = detectCurrentLocationChatIntent(text);
    const priorMessages = messages;
    let resolvedLocation = null;

    setInput('');
    routeRequest.current?.abort();
    routeRequest.current = null;
    briefingRequest.current?.abort();
    briefingRequest.current = null;
    setRouteBusy(false);
    const controller = new AbortController();
    chatRequest.current = controller;
    chatSubmittingRef.current = true;
    setBusy(true);
    const revision = routeRevision.current;

    try {
      if (wantsCurrentLocation) {
        chatUserMessageSeqRef.current += 1;
        const userMsgId = `chat-user-${chatUserMessageSeqRef.current}`;
        setMessages((m) => [...m, { id: userMsgId, role: 'user', text, local: true }]);
        setChatBusyLabel('현재 위치를 확인하고 있어요');

        let position = null;
        if (
          locationTracking &&
          userLocation &&
          isValidCoordinatePair(userLocation.latitude, userLocation.longitude)
        ) {
          position = userLocation;
        } else {
          const fixResult = await requestStartPosition();
          if (controller.signal.aborted || isStaleRevision(revision, routeRevision.current)) return;
          if (!fixResult || fixResult.cancelled) return;
          if (!fixResult.ok || !fixResult.position) {
            pendingChatLocationRef.current = null;
            setMessages((m) => [
              ...m,
              {
                role: 'bot',
                text: formatChatLocationFailureMessage(fixResult.error?.message),
                local: true,
              },
            ]);
            return;
          }
          position = fixResult.position;
        }

        const mapped = mapLocationToStartNode(position, {
          nodes: allNodes,
          edges: allEdges,
          serverPlaceIds,
          activeBlocks,
          excludedEdgeIds: appliedExcludedIds,
          nowMs: Date.now(),
        });
        if (mapped.status !== 'ok' || !mapped.node) {
          pendingChatLocationRef.current = null;
          setMessages((m) => [
            ...m,
            {
              role: 'bot',
              text: formatChatLocationFailureMessage(mapped.message),
              local: true,
            },
          ]);
          return;
        }

        resolvedLocation = {
          nodeId: mapped.node.id,
          nodeName: mapped.node.name || mapped.node.id,
          distanceM: mapped.distanceM,
          message: mapped.message,
        };
        setMessages((m) =>
          m.map((item) => (item.id === userMsgId ? { ...item, local: false } : item)),
        );
        setChatBusyLabel('경로를 확인하고 있어요');
      } else {
        setMessages((m) => [...m, { role: 'user', text }]);
        setChatBusyLabel('경로를 확인하고 있어요');
        if (pendingChatLocationRef.current) {
          resolvedLocation = pendingChatLocationRef.current;
        }
      }

      const routeEdgeIds = (route?.edges || [])
        .map((edge) => edge?.id)
        .filter((id) => typeof id === 'string' && Object.hasOwn(allEdgesById, id));
      const answer = await sendChatMessage(text, priorMessages, {
        departureAt,
        excludedEdgeIds: appliedExcludedIds,
        routeEdgeIds,
        currentLocationNodeId: resolvedLocation?.nodeId,
        signal: controller.signal,
      });
      if (controller.signal.aborted || isStaleRevision(revision, routeRevision.current)) return;

      const answerIndicatesUnavailable = doesChatAnswerIndicateUnavailable(answer);
      if (answerIndicatesUnavailable) {
        setChatReportsUnavailable(true);
      }
      const effectiveUnavailable =
        blocksUnavailable || chatReportsUnavailable || answerIndicatesUnavailable;
      const botText = formatChatBotMessage(answer.message, {
        reportsUnavailable: effectiveUnavailable,
      });

      setMessages((m) => [
        ...m,
        { role: 'bot', text: botText, local: answer.status === 'error' },
      ]);
      if (answer.status === 'report_candidate' || answer.status === 'report_clarification') {
        pendingChatLocationRef.current = null;
        setPendingResolve(null);
        pendingReportSeqRef.current += 1;
        const nextPending = buildPendingReport(answer, {
          id: `chat-report-${pendingReportSeqRef.current}`,
          nodesById: allNodesById,
          edgesById: allEdgesById,
        });
        setPendingReport(nextPending);
      } else if (answer.status === 'resolve_candidate' || answer.status === 'resolve_clarification') {
        pendingChatLocationRef.current = null;
        setPendingReport(null);
        pendingResolveSeqRef.current += 1;
        const nextPendingResolve = buildPendingResolve(answer, {
          id: `chat-resolve-${pendingResolveSeqRef.current}`,
          nodesById: allNodesById,
          edgesById: allEdgesById,
        });
        setPendingResolve(nextPendingResolve);
      } else if (answer.status === 'route' && answer.route?.nodes?.length) {
        pendingChatLocationRef.current = null;
        setPendingReport(null);
        setPendingResolve(null);
        const rawChatExcluded = Array.isArray(answer.route?.excluded_edge_ids)
          ? answer.route.excluded_edge_ids
          : Array.isArray(answer.excluded_edge_ids)
            ? answer.excluded_edge_ids
            : [];
        const validChatExcluded = rawChatExcluded.filter(
          (id) => typeof id === 'string' && Object.hasOwn(allEdgesById, id),
        );
        const nextAppliedExcluded = validChatExcluded.length
          ? mergeExcludedEdgeIds(appliedExcludedIdsRef.current, validChatExcluded)
          : appliedExcludedIdsRef.current;
        if (validChatExcluded.length) {
          setAppliedExcludedIds(nextAppliedExcluded);
        }
        const chatConditions = resolveChatRouteConditions(answer.route, {
          start,
          end,
          mode,
          indoorAvoidStairs,
          avoid,
          departure,
          departureAt,
        });
        lastRouteConditionsRef.current = {
          ...chatConditions,
          excludedEdgeIds: nextAppliedExcluded,
        };
        clear();
        setStart(chatConditions.start);
        setEnd(chatConditions.end);
        setMode(chatConditions.mode);
        setIndoorAvoidStairs(chatConditions.indoorAvoidStairs);
        if (resolvedLocation && chatConditions.start === resolvedLocation.nodeId) {
          setStartLocationMeta({
            status: 'ok',
            nodeId: resolvedLocation.nodeId,
            nodeName: resolvedLocation.nodeName,
            distanceM: resolvedLocation.distanceM,
            requiresManualSelection: false,
            message: resolvedLocation.message,
          });
        } else {
          setStartLocationMeta(null);
        }
        displayRoute({
          ...answer.route,
          reports_available: resolveReportsAvailable(
            answer.reports_available,
            answer.route.reports_available,
          ),
          bypassed_reasons: extractBypassedReasons(answer.bypassed_reasons, answer.route.bypassed_reasons),
        }, 'chat');
      } else if (answer.status === 'no_route') {
        pendingChatLocationRef.current = null;
        setPendingReport(null);
        setPendingResolve(null);
        const rawChatExcluded = Array.isArray(answer.route?.excluded_edge_ids)
          ? answer.route.excluded_edge_ids
          : Array.isArray(answer.excluded_edge_ids)
            ? answer.excluded_edge_ids
            : [];
        const validChatExcluded = rawChatExcluded.filter(
          (id) => typeof id === 'string' && Object.hasOwn(allEdgesById, id),
        );
        const nextAppliedExcluded = validChatExcluded.length
          ? mergeExcludedEdgeIds(appliedExcludedIdsRef.current, validChatExcluded)
          : appliedExcludedIdsRef.current;
        if (validChatExcluded.length) {
          setAppliedExcludedIds(nextAppliedExcluded);
        }
        if (answer.alternative_request) {
          lastRouteConditionsRef.current = {
            ...buildStrictConditionsFromAlternativeRequest(
              answer.alternative_request,
              buildRouteConditionsSnapshot({
                start,
                end,
                mode,
                indoorAvoidStairs,
                avoid,
                departure,
                departureAt,
              }),
            ),
            excludedEdgeIds: nextAppliedExcluded,
          };
        } else if (!lastRouteConditionsRef.current) {
          lastRouteConditionsRef.current = {
            ...buildRouteConditionsSnapshot({
              start,
              end,
              mode,
              indoorAvoidStairs,
              avoid,
              departure,
              departureAt,
            }),
            excludedEdgeIds: nextAppliedExcluded,
          };
        } else if (validChatExcluded.length) {
          lastRouteConditionsRef.current = {
            ...lastRouteConditionsRef.current,
            excludedEdgeIds: nextAppliedExcluded,
          };
        }
        clear();
        displayRoute(answer, 'chat');
      } else if (answer.status === 'reply') {
        pendingChatLocationRef.current = resolvedLocation || null;
        setPendingReport(null);
        setPendingResolve(null);
      } else {
        pendingChatLocationRef.current = null;
      }
    } catch (error) {
      if (controller.signal.aborted || isStaleRevision(revision, routeRevision.current)) return;
      pendingChatLocationRef.current = null;
      setMessages((m) => [...m, { role: 'bot', text: error.message, local: true }]);
    } finally {
      if (chatRequest.current === controller) {
        chatRequest.current = null;
        chatSubmittingRef.current = false;
        setBusy(false);
        setChatBusyLabel('경로를 확인하고 있어요');
      }
    }
  }

  const startLabel = routeNames[start]?.name || start;
  const endLabel = routeNames[end]?.name || end;
  const activeModeObj = MODES.find((m) => m.id === mode);
  const appliedConditions = useMemo(
    () =>
      describeAppliedRouteConditions(route, {
        mode,
        avoid,
        activeAlternativeMeta,
        appliedExcludedIds,
        departure,
      }),
    [route, mode, avoid, activeAlternativeMeta, appliedExcludedIds, departure],
  );
  const mapConditionChips = [
    ...appliedConditions.routeChips,
    ...appliedConditions.contextChips,
  ];
  const routeScheduleStatus = route ? summarizeScheduleStatus(route.edges) : null;
  const routeScheduleMessage = routeScheduleStatus ? scheduleStatusMessage(routeScheduleStatus) : '';

  const exclusionBarNode = showExclusionBar ? (
    <div
      className="exclusion-action-bar"
      role="region"
      aria-label="개인 제외 구간 작업"
      data-pending-count={pendingExcludedIds.length}
      data-applied-count={appliedExcludedIds.length}
    >
      <span className="exclusion-bar-status">
        <span className="exclusion-bar-dot" aria-hidden="true" />
        {pendingExcludedIds.length > 0 && appliedExcludedIds.length > 0
          ? `개인 제외 적용 ${appliedExcludedIds.length}개 · 추가 선택 ${pendingExcludedIds.length}개`
          : pendingExcludedIds.length > 0
            ? `현재 탭에서 ${pendingExcludedIds.length}개 구간 선택됨`
            : `현재 탭에 개인 제외 ${appliedExcludedIds.length}개 적용 중`}
      </span>
      <div className="exclusion-bar-actions">
        <button
          type="button"
          className="exclusion-reset-btn"
          disabled={routeBusy}
          onClick={resetExclusions}
        >
          전체 초기화
        </button>
        {pendingExcludedIds.length > 0 && (
          <button
            type="button"
            className="exclusion-apply-btn"
            disabled={routeBusy}
            onClick={applyExclusions}
          >
            {nextExcludedIds.length}개 구간 제외하고 재탐색
          </button>
        )}
      </div>
    </div>
  ) : null;

  const isMobileChatbotDefault = !searched && panelMode === 'chatbot';
  const mobileSheetSummary =
    panelMode === 'chatbot'
      ? '단길 AI 챗봇'
      : searched
        ? `${startLabel} → ${endLabel}`
        : '출발지 · 도착지 검색';

  return (
    <div
      className={`experience${isMobile ? ' is-mobile-layout' : ''}${keyboardOpen ? ' is-keyboard-open' : ''}`}
      style={isMobile ? { '--mobile-vh': `${effectiveMobileHeight}px` } : undefined}
    >
      <div className="map-workspace">
        {isMobile && (
          <div className="mobile-floating-search" role="region" aria-label="모바일 상단 경로 검색" inert={sheetMode === 'search'}>
            <button
              type="button"
              className="mobile-search-trigger"
              aria-label={isMobileChatbotDefault ? '단길 AI 챗봇 및 경로 검색 열기' : '경로 검색 열기'}
              aria-expanded={sheetMode === 'search'}
              aria-controls="mobile-route-sheet"
              onClick={() => {
                setSelected(null);
                setSelectedBlockMarkerKey(null);
                setReportHistoryOpen(false);
                setEditingRoute(true);
                setSheetMode('search');
              }}
            >
              {isMobileChatbotDefault ? (
                <>
                  <span className="mobile-search-icon is-chatbot" aria-hidden="true">✦</span>
                  <span className="mobile-search-text">
                    <b>단길 AI 챗봇에게 길 묻기</b>
                    <small>눌러서 챗봇 · 직접 입력 열기</small>
                  </span>
                </>
              ) : (
                <>
                  <span className="mobile-search-icon" aria-hidden="true">⌕</span>
                  <span className="mobile-search-text">
                    <b>{startLabel} → {endLabel}</b>
                    <small>
                      {searched && route
                        ? formatActiveRouteStairSummary(route, activeAlternativeMeta) ||
                          (route.metric === 'indoor_priority' && appliedConditions.summaryLabel) ||
                          activeModeObj?.name ||
                          '길찾기'
                        : `${activeModeObj?.name || '길찾기'} · 눌러서 검색`}
                    </small>
                  </span>
                </>
              )}
            </button>
            <div className="mobile-search-actions">
              <button
                type="button"
                className="mobile-icon-btn"
                aria-label="출발지와 도착지 바꾸기"
                title="출발지와 도착지 바꾸기"
                onClick={() => {
                  setSelected(null);
                  setSelectedBlockMarkerKey(null);
                  setReportHistoryOpen(false);
                  setStart(end);
                  setEnd(start);
                  clear();
                  setPanelMode('manual');
                  setSheetMode('search');
                }}
              >
                ⇄
              </button>
              <button
                type="button"
                className="mobile-icon-btn report"
                aria-label="통제 제보 열기"
                title="통제 제보"
                onClick={() => openReportDialog(null)}
              >
                <span aria-hidden="true">▲</span>
                {activeBlocks.length > 0 && (
                  <span className="mobile-report-badge">{activeBlocks.length}</span>
                )}
              </button>
              <button
                ref={mobileReportHistoryBtnRef}
                type="button"
                className={`mobile-icon-btn report-history${reportHistoryOpen ? ' is-open' : ''}`}
                aria-label="최근 24시간 제보 기록 열기"
                aria-expanded={reportHistoryOpen}
                aria-controls="report-history-popover"
                title="제보 기록 (24시간)"
                onClick={() => {
                  setSelected(null);
                  setSelectedBlockMarkerKey(null);
                  setReportHistoryOpen((prev) => !prev);
                }}
              >
                <span aria-hidden="true">◷</span>
                {retainedReports.length > 0 && (
                  <span className="mobile-report-history-badge">{retainedReports.length}</span>
                )}
              </button>
              {!live && hasKakaoMapKey() && (
                <button
                  type="button"
                  className="mobile-icon-btn map-retry-mobile-btn"
                  aria-label="카카오맵 다시 시도"
                  onClick={handleRetryKakaoMap}
                >
                  재시도
                </button>
              )}
            </div>
          </div>
        )}
        <BottomSheet
          isMobile={isMobile}
          mode={sheetMode}
          onClose={() => setSheetMode(null)}
          summaryText={mobileSheetSummary}
          topSlot={isMobile && sheetMode ? exclusionBarNode : null}
        >
          <RoutePanel
            {...{
              departure,
              panelMode,
              setPanelMode,
              start,
              end,
              routePlaces,
              placesError,
              modes: MODES,
              mode,
              indoorAvoidStairs,
              avoid,
              editingRoute,
              setEditingRoute,
              messages,
              busy,
              chatBusyLabel,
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
              blocksUnavailable: blocksUnavailable || chatReportsUnavailable,
              activeBlocks,
              pendingReport,
              onSelectPendingCandidate: handleSelectPendingCandidate,
              onPersonalDetourFromChat: handlePersonalDetourFromChat,
              onOpenGlobalReportFromChat: handleOpenGlobalReportFromChat,
              onCancelPendingReport: handleCancelPendingReport,
              pendingResolve,
              resolveBusy,
              onSelectPendingResolveCandidate: handleSelectPendingResolveCandidate,
              onConfirmResolveFromChat: handleConfirmResolveFromChat,
              onCancelPendingResolve: handleCancelPendingResolve,
              onChatInputFocus: () => {
                if (isMobile) {
                  setMobileChatInputFocused(true);
                  setSheetMode('search');
                }
              },
              onChatInputBlur: () => {
                setMobileChatInputFocused(false);
              },
              locatingStart,
              onUseMyLocationStart: handleUseMyLocationStart,
              startLocationMeta,
              locationError,
              onDismissLocationNotice: () => {
                setStartLocationMeta(null);
                clearLocationError();
              },
              alternativeComparison,
              activeAlternativeMeta,
              onCompareAlternatives: handleCompareAlternatives,
              onSelectAlternative: handleSelectAlternative,
              appliedExcludedIds,
            }}
            onDepartureChange={(value) => {
              if (value !== departure) choose(setDeparture, value);
            }}
            onStartChange={(value) => {
              setStartLocationMeta(null);
              clearLocationError();
              choose(setStart, value);
            }}
            onEndChange={(value) => choose(setEnd, value)}
            onSwap={() => {
              setStartLocationMeta(null);
              clearLocationError();
              setStart(end);
              setEnd(start);
              clear();
            }}
            onModeChange={(value) => {
              if (value === 'shortest') setIndoorAvoidStairs(false);
              choose(setMode, value);
            }}
            onToggleIndoorAvoid={() => {
              if (mode !== 'indoor') return;
              choose(setIndoorAvoidStairs, !indoorAvoidStairs);
            }}
          />
        </BottomSheet>
        <main className="map-panel" inert={isMobile && sheetMode === 'search'}>
          <div className="map-toolbar">
            <div className="map-toolbar-title">
              <i aria-hidden="true" />
              <span>단국대학교 죽전캠퍼스</span>
              {!live && <span className="map-kind">임시 지도</span>}
            </div>
            {searched && route && mapConditionChips.length > 0 && (
              <div
                className="map-active-conditions"
                data-testid="map-active-conditions"
                aria-label="현재 경로 적용 조건"
              >
                <span className="active-conditions-label">적용 조건</span>
                <div className="active-conditions-chips">
                  {mapConditionChips.map((chip) => (
                    <span
                      key={chip.key}
                      className="applied-condition-chip"
                      data-tone={chip.tone}
                      title={chip.label}
                    >
                      {chip.label}
                    </span>
                  ))}
                </div>
              </div>
            )}
            <div className="map-toolbar-actions">
              <button
                type="button"
                className="report-open-btn"
                onClick={() => openReportDialog(null)}
              >
                <span className="report-btn-icon" aria-hidden="true">▲</span>
                <span>통제 제보</span>
                {activeBlocks.length > 0 && (
                  <span className="report-active-count" aria-label={`활성 통제 ${activeBlocks.length}건`}>
                    {activeBlocks.length}
                  </span>
                )}
              </button>
              <button
                ref={reportHistoryBtnRef}
                type="button"
                className={`report-history-btn${reportHistoryOpen ? ' is-open' : ''}`}
                aria-expanded={reportHistoryOpen}
                aria-controls="report-history-popover"
                onClick={() => {
                  setSelected(null);
                  setSelectedBlockMarkerKey(null);
                  setReportHistoryOpen((prev) => !prev);
                }}
              >
                <span className="report-history-icon" aria-hidden="true">◷</span>
                <span className="report-history-label">제보 기록</span>
                {retainedReports.length > 0 && (
                  <span
                    className="report-history-count"
                    aria-label={`최근 24시간 제보 ${retainedReports.length}건`}
                  >
                    {retainedReports.length}
                  </span>
                )}
              </button>
              {route && (
                <div
                  className={`map-schedule-status is-${routeScheduleStatus}`}
                  role="status"
                  aria-label={`시간대별 통제: ${routeScheduleMessage}`}
                  title={`시간대별 통제 · ${routeScheduleMessage}`}
                  data-testid="map-schedule-status"
                >
                  <span className="map-schedule-icon" aria-hidden="true">◷</span>
                  <span className="map-schedule-label">시간대별 통제</span>
                  <span className="map-schedule-value">{routeScheduleMessage}</span>
                </div>
              )}
              {!live && hasKakaoMapKey() && (
                <button
                  type="button"
                  className="map-retry-btn"
                  onClick={handleRetryKakaoMap}
                >
                  카카오맵 다시 시도
                </button>
              )}
            </div>
          </div>
          <div
            className={[
              'map-surface',
              timelineItems.length ? 'has-portal-timeline' : '',
              showExclusionBar ? 'has-exclusion-bar' : '',
            ]
              .filter(Boolean)
              .join(' ')}
          >
            {live ? (
              <LiveMap
                isMobile={isMobile}
                exceptionColor={ROUTE_EXCEPTION_COLOR}
                routeColor={ROUTE_COLOR}
                activeItem={activeTimelineItem}
                focusRequest={focusRequest}
                routeNames={routeNames}
                edgeNames={allEdgeNames}
                pendingExcludedIds={pendingExcludedIds}
                activeChooserSegmentId={chooserSegmentId}
                blockMarkers={blockMarkers}
                userLocation={userLocation}
                locationTracking={locationTracking}
                locationNonce={locationNonce}
                showEntrances={showPlaces}
                {...{ route, start, end }}
                onPick={selectNode}
                onPickBlockMarker={(marker) => toggleBlockMarker(marker.key)}
                onSelectSegment={handleSelectSegment}
                onSelectPortal={(portalKey) => {
                  const match = timelineItems.find((t) => t.key === portalKey);
                  if (match) handleSelectTimelineItem(match);
                }}
                onError={(e) => {
                  setMapError(
                    e?.message || '카카오맵을 불러오지 못해 임시 지도로 표시하고 있습니다.',
                  );
                  setLive(false);
                }}
              />
            ) : (
              <div className="map-scroll" ref={mapScrollRef}>
                <svg
                  className="campus-svg"
                  viewBox="0 0 1060 960"
                  style={{ width: `${zoom * 100}%`, height: `${zoom * 100}%` }}
                  aria-label="실제 입력 좌표로 배치한 캠퍼스 연결 지도"
                >
                  <defs>
                    <pattern id="dots" width="28" height="28" patternUnits="userSpaceOnUse">
                      <circle cx="2" cy="2" r="1" fill="#cfdacf" />
                    </pattern>
                    <filter id="pin-shadow">
                      <feDropShadow dx="0" dy="4" stdDeviation="5" floodOpacity=".12" />
                    </filter>
                    <linearGradient id="elevator-gradient" x1="0%" y1="0%" x2="100%" y2="100%">
                      <stop offset="0%" stopColor="#9654F5" />
                      <stop offset="100%" stopColor="#527BFA" />
                    </linearGradient>
                  </defs>
                  <rect width="1060" height="960" fill="#edf2ea" />
                  <rect width="1060" height="960" fill="url(#dots)" />
                  <path
                    d="M0 0H420Q120 220 110 480T0 950Z M780 0H1060V960H900Q710 780 870 500T780 0"
                    fill="#dfebda"
                  />
                  <text x="870" y="840" className="park-label">
                    캠퍼스 녹지
                  </text>
                  <text x="50" y="890" className="north-label">
                    N ↑
                  </text>
                  {links.map((e) => {
                    const a = position(byId[e.from]);
                    const b = position(byId[e.to]);
                    return (
                      <g key={e.id}>
                        <line
                          x1={a.x}
                          y1={a.y}
                          x2={b.x}
                          y2={b.y}
                          stroke="#d5ddd1"
                          strokeWidth="21"
                          strokeLinecap="round"
                        />
                        <line
                          x1={a.x}
                          y1={a.y}
                          x2={b.x}
                          y2={b.y}
                          stroke={e.kind === 'indoorPath' ? '#e3e1ee' : '#fff'}
                          strokeWidth="14"
                          strokeLinecap="round"
                        />
                        <line
                          x1={a.x}
                          y1={a.y}
                          x2={b.x}
                          y2={b.y}
                          stroke={e.condition === 'stair' ? '#d7a667' : '#dce3db'}
                          strokeWidth="2"
                          strokeDasharray={e.condition === 'stair' ? '2 5' : '4 8'}
                        />
                      </g>
                    );
                  })}
                  {Object.entries(
                    Object.groupBy(
                      places.filter((n) => n.buildingId),
                      (n) => n.buildingId,
                    ),
                  ).map(([id, ns]) => {
                    const x = ns.reduce((s, n) => s + position(n).x, 0) / ns.length;
                    const y = ns.reduce((s, n) => s + position(n).y, 0) / ns.length;
                    return (
                      <g key={id} className="map-building" transform={`translate(${x},${y})`}>
                        <rect x="-48" y="-27" width="96" height="54" rx="10" />
                        <path d="M-38 -17H38M-38 -10H38" stroke="#dce3ec" strokeWidth="3" />
                        <text y="7">{ns[0].name.split(/ [1-9지]/)[0]}</text>
                      </g>
                    );
                  })}
                  {routeVisual?.segments.map((seg, idx) => {
                    const points = seg.nodes
                      .map((node) => {
                        const p = position(node);
                        return `${p.x},${p.y}`;
                      })
                      .join(' ');
                    const isSelectable = Array.isArray(seg.edgeIds) && seg.edgeIds.length > 0;
                    const isPending = isSegmentSelected(seg, pendingExcludedIds);
                    const isChooserOpen = chooserSegmentId === seg.id;
                    const selectedCount = countSegmentSelectedEdges(seg, pendingExcludedIds);
                    const segLabel = describeSegmentLabel(seg, route, allEdgeNames, routeNames);
                    const segStatusText =
                      seg.edgeIds?.length > 1
                        ? selectedCount > 0
                          ? `${selectedCount}개 제외 선택됨 · 세부 구간 선택`
                          : '세부 구간 선택'
                        : isPending
                          ? '제외 선택됨'
                          : '제외 선택';
                    const strokeColor =
                      isPending || seg.highlightedException
                        ? ROUTE_EXCEPTION_COLOR
                        : seg.kind === 'indoor'
                          ? '#7c3aed'
                          : ROUTE_COLOR;
                    const casingColor = isPending
                      ? 'rgba(254, 202, 202, 0.96)'
                      : isChooserOpen
                        ? 'rgba(191, 219, 254, 0.96)'
                        : 'rgba(255,255,255,0.92)';
                    return (
                      <g
                        key={seg.id || `seg-${idx}`}
                        role={isSelectable ? 'button' : undefined}
                        tabIndex={isSelectable ? 0 : undefined}
                        aria-label={isSelectable ? `${segLabel} (${segStatusText})` : undefined}
                        aria-pressed={isSelectable && seg.edgeIds.length === 1 ? isPending : undefined}
                        aria-expanded={isSelectable && seg.edgeIds.length > 1 ? isChooserOpen : undefined}
                        className={[
                          'route-segment',
                          `route-segment-${seg.kind}`,
                          isSelectable ? 'is-selectable' : '',
                          isPending ? 'is-pending' : '',
                          isChooserOpen ? 'is-chooser-open' : '',
                        ]
                          .filter(Boolean)
                          .join(' ')}
                        data-segment-id={seg.id}
                        data-segment-kind={seg.kind}
                        data-edge-ids={seg.edgeIds?.join(',') || ''}
                        data-selected={isPending ? 'true' : 'false'}
                        onClick={isSelectable ? () => handleSelectSegment(seg) : undefined}
                        onKeyDown={
                          isSelectable
                            ? (e) => {
                                if (e.key === 'Enter' || e.key === ' ') {
                                  e.preventDefault();
                                  handleSelectSegment(seg);
                                }
                              }
                            : undefined
                        }
                      >
                        {isSelectable && <title>{`${segLabel} (${segStatusText})`}</title>}
                        {isSelectable && (
                          <polyline
                            points={points}
                            fill="none"
                            stroke="transparent"
                            strokeWidth={22 * badgeInvScale}
                            strokeLinejoin="round"
                            strokeLinecap="round"
                          />
                        )}
                        <polyline
                          points={points}
                          fill="none"
                          stroke={casingColor}
                          strokeWidth={(isPending ? (seg.kind === 'indoor' ? 13 : 16) : seg.kind === 'indoor' ? 10 : 13) * badgeInvScale}
                          strokeLinejoin="round"
                          strokeLinecap="round"
                        />
                        <polyline
                          points={points}
                          fill="none"
                          stroke={strokeColor}
                          strokeWidth={(isPending ? (seg.kind === 'indoor' ? 5.5 : 7.5) : seg.kind === 'indoor' ? 4.5 : 6.5) * badgeInvScale}
                          strokeDasharray={
                            seg.kind === 'indoor'
                              ? `${5 * badgeInvScale} ${7 * badgeInvScale}`
                              : undefined
                          }
                          strokeLinejoin="round"
                          strokeLinecap="round"
                        />
                      </g>
                    );
                  })}
                  {routeArrows.map((arrow) => (
                    <g
                      key={arrow.id}
                      className={`route-arrow route-arrow-${arrow.kind}`}
                      transform={`translate(${arrow.x},${arrow.y}) scale(${badgeInvScale}) rotate(${arrow.angleDeg})`}
                      aria-hidden="true"
                    >
                      <circle r="7.5" fill="#ffffff" fillOpacity="0.94" stroke="#e2e8f0" strokeWidth="1" />
                      <path
                        d="M-3.2 -3.8 L4.2 0 L-3.2 3.8 L-1.4 0 Z"
                        fill={
                          arrow.highlightedException
                            ? ROUTE_EXCEPTION_COLOR
                            : arrow.kind === 'indoor'
                              ? '#6d28d9'
                              : ROUTE_COLOR
                        }
                      />
                    </g>
                  ))}
                  {activeTimelineItem && hasCoordinates(activeTimelineItem.anchor) && (() => {
                    const fp = position(activeTimelineItem.anchor);
                    return (
                      <g
                        className="svg-portal-focus"
                        transform={`translate(${fp.x},${fp.y}) scale(${badgeInvScale})`}
                      >
                        <circle r="22" className="svg-portal-pulse" />
                        <circle r="11" className="svg-portal-ring" />
                      </g>
                    );
                  })()}
                  {routeVisual ? (
                    <>
                      {routeVisual.junctions.map((j) => {
                        const p = position(j);
                        const isEntrance = j.kind === 'entrance';
                        const isHoveredOrFocused = hoveredNodeId === j.id || focusedNodeId === j.id;
                        return (
                          <g
                            key={j.id}
                            role="button"
                            tabIndex="0"
                            aria-label={`${j.name}${j.floor != null ? ` (${j.floor}층)` : ''}`}
                            onClick={() => selectNode(j.id)}
                            onMouseEnter={() => setHoveredNodeId(j.id)}
                            onMouseLeave={() => setHoveredNodeId((prev) => (prev === j.id ? null : prev))}
                            onFocus={() => setFocusedNodeId(j.id)}
                            onBlur={() => setFocusedNodeId((prev) => (prev === j.id ? null : prev))}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault();
                                selectNode(j.id);
                              }
                            }}
                            className={`node-hit route-node-hit ${isEntrance ? 'is-entrance' : 'is-junction'}${isHoveredOrFocused ? ' is-highlighted' : ''}`}
                            data-node-id={j.id}
                            transform={`translate(${p.x},${p.y}) scale(${badgeInvScale})`}
                          >
                            <title>{j.name}</title>
                            <circle r="14" fill="transparent" />
                            <circle
                              r={isHoveredOrFocused ? 7 : isEntrance ? 5.5 : 4.5}
                              fill={isEntrance ? '#ffffff' : isHoveredOrFocused ? '#2563EB' : '#20ac7c'}
                              stroke={isEntrance ? '#7c3aed' : '#ffffff'}
                              strokeWidth={isEntrance ? 2.5 : 2}
                            />
                          </g>
                        );
                      })}
                      {[route.nodes[0], route.nodes.at(-1)]
                        .filter((n, idx, arr) => n && hasCoordinates(n) && (idx === 0 || n.id !== arr[0].id))
                        .map((n) => {
                          const p = position(n);
                          const isStart = n.id === start;
                          return (
                            <g
                              key={`route-end-${n.id}`}
                              role="button"
                              tabIndex="0"
                              aria-label={`${isStart ? '출발지' : '도착지'} ${n.name}`}
                              onClick={() => selectNode(n.id)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter' || e.key === ' ') {
                                  e.preventDefault();
                                  selectNode(n.id);
                                }
                              }}
                              className="node-hit"
                              data-node-id={n.id}
                              transform={`translate(${p.x},${p.y}) scale(${badgeInvScale})`}
                            >
                              <title>{n.name}</title>
                              <circle r="15" fill="transparent" />
                              <circle
                                r="7"
                                fill={isStart ? '#2563EB' : '#172033'}
                                stroke="#ffffff"
                                strokeWidth="2.5"
                              />
                            </g>
                          );
                        })}
                      {[...routeVisual.badges]
                        .sort((a, b) => (a.priority || 0) - (b.priority || 0))
                        .map((badge) => {
                          const coord = position(badge.coordNode);
                          const pt = projectSvgToScreen(badge.coordNode);
                          const relX = badge.box.left - pt.x;
                          const relY = badge.box.top - pt.y;
                          const w = badge.box.right - badge.box.left;
                          const h = badge.box.bottom - badge.box.top;
                          const isGradient =
                            badge.kind === 'floor-change' || badge.kind === 'portal-combined-elevator';
                          const isEndpoint = badge.kind === 'endpoint';
                          const handleBadgeClick = () => {
                            if (badge.portalKey && (badge.kind === 'floor-change' || badge.kind === 'portal-combined-elevator')) {
                              const match = timelineItems.find((t) => t.key === badge.portalKey);
                              if (match) {
                                handleSelectTimelineItem(match);
                                return;
                              }
                            }
                            if (badge.nodeId) selectNode(badge.nodeId);
                          };
                          return (
                            <g
                              key={badge.id}
                              role="button"
                              tabIndex={0}
                              aria-label={badge.subLabel ? `${badge.label}, ${badge.subLabel}` : badge.label}
                              className={`svg-route-badge svg-badge-${badge.kind}${badge.isActive ? ' is-active' : ''}`}
                              data-badge-id={badge.id}
                              data-badge-kind={badge.kind}
                              transform={`translate(${coord.x},${coord.y}) scale(${badgeInvScale})`}
                              onClick={handleBadgeClick}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter' || e.key === ' ') {
                                  e.preventDefault();
                                  handleBadgeClick();
                                }
                              }}
                              style={{ cursor: 'pointer' }}
                            >
                              <g transform={`translate(${relX},${relY})`} filter="url(#pin-shadow)">
                                {isEndpoint ? (
                                  <>
                                    <rect
                                      x="0"
                                      y="0"
                                      width={w}
                                      height={h}
                                      rx="13"
                                      fill="#ffffff"
                                      stroke={badge.role === 'end' ? '#172033' : '#2563EB'}
                                      strokeWidth="1.8"
                                    />
                                    <circle
                                      cx="13"
                                      cy={h / 2}
                                      r="9"
                                      fill={badge.role === 'end' ? '#172033' : '#2563EB'}
                                    />
                                    <text
                                      x="13"
                                      y={h / 2 + 0.5}
                                      className="svg-badge-letter-text"
                                    >
                                      {badge.badgeLetter}
                                    </text>
                                    <text x="27" y={h / 2 + 0.5} className="svg-badge-endpoint-label">
                                      {badge.label}
                                    </text>
                                  </>
                                ) : badge.kind === 'floor-change' ? (
                                  <>
                                    <rect
                                      x="0"
                                      y="0"
                                      width={w}
                                      height={h}
                                      rx="12"
                                      fill={
                                        badge.via === 'elevator'
                                          ? 'url(#elevator-gradient)'
                                          : badge.via === 'stair'
                                            ? '#fef3c7'
                                            : '#eff6ff'
                                      }
                                      stroke={
                                        badge.isActive
                                          ? '#ffffff'
                                          : badge.via === 'elevator'
                                            ? '#6d28d9'
                                            : '#cbd5e1'
                                      }
                                      strokeWidth={badge.isActive ? '2' : '1.2'}
                                    />
                                    <g transform={`translate(10, ${h / 2 - 6})`}>
                                      <rect x="0" y="0" width="12" height="12" rx="3" fill="rgba(255,255,255,0.22)" />
                                      <path
                                        d="M4 3v6M4 3L2.5 4.5M4 3l1.5 1.5M8 9V3M8 9L6.5 7.5M8 9l1.5-1.5"
                                        stroke={badge.via === 'elevator' ? '#ffffff' : '#1e3a8a'}
                                        strokeWidth="1.3"
                                        strokeLinecap="round"
                                        strokeLinejoin="round"
                                        fill="none"
                                      />
                                    </g>
                                    <text
                                      x="27"
                                      y={badge.subLabel ? 14 : h / 2 + 0.5}
                                      className={
                                        badge.via === 'elevator'
                                          ? 'svg-badge-gradient-title'
                                          : 'svg-badge-dark-title'
                                      }
                                    >
                                      {badge.label}
                                    </text>
                                    {badge.subLabel && (
                                      <text
                                        x="27"
                                        y="28"
                                        className={
                                          badge.via === 'elevator'
                                            ? 'svg-badge-gradient-sub'
                                            : 'svg-badge-muted-sub'
                                        }
                                      >
                                        {badge.subLabel}
                                      </text>
                                    )}
                                  </>
                                ) : isGradient ? (
                                  <>
                                    <rect
                                      x="0"
                                      y="0"
                                      width={w}
                                      height={h}
                                      rx="12"
                                      fill="url(#elevator-gradient)"
                                      stroke={badge.isActive ? '#312e81' : '#7c3aed'}
                                      strokeWidth={badge.isActive ? '2' : '1.2'}
                                    />
                                    <g transform={`translate(9, ${h / 2 - 6})`}>
                                      <rect x="0" y="0" width="12" height="12" rx="3" fill="rgba(255,255,255,0.22)" />
                                      <path
                                        d="M4 3v6M4 3L2.5 4.5M4 3l1.5 1.5M8 9V3M8 9L6.5 7.5M8 9l1.5-1.5"
                                        stroke="#ffffff"
                                        strokeWidth="1.3"
                                        strokeLinecap="round"
                                        strokeLinejoin="round"
                                        fill="none"
                                      />
                                    </g>
                                    <text x="26" y={badge.subLabel ? 14 : h / 2 + 0.5} className="svg-badge-gradient-title">
                                      {badge.label}
                                    </text>
                                    {badge.subLabel && (
                                      <text x="26" y="28" className="svg-badge-gradient-sub">
                                        {badge.subLabel}
                                      </text>
                                    )}
                                  </>
                                ) : (
                                  <>
                                    <rect
                                      x="0"
                                      y="0"
                                      width={w}
                                      height={h}
                                      rx="11"
                                      fill="#ffffff"
                                      stroke={
                                        badge.isActive
                                          ? '#4f46e5'
                                          : badge.kind === 'junction'
                                            ? '#b9dfcf'
                                            : '#dce1e9'
                                      }
                                      strokeWidth={badge.isActive ? '2' : '1.4'}
                                    />
                                    {badge.kind === 'entrance' && (
                                      <g transform={`translate(8, ${h / 2 - 5.5})`}>
                                        <rect
                                          x="1"
                                          y="1"
                                          width="9"
                                          height="9"
                                          rx="2"
                                          fill="#eff6ff"
                                          stroke="#2563EB"
                                          strokeWidth="1.2"
                                        />
                                        <circle cx="7.5" cy="5.5" r="0.9" fill="#2563EB" />
                                      </g>
                                    )}
                                    <text
                                      x={badge.kind === 'entrance' ? 23 : 10}
                                      y={badge.subLabel ? 14 : h / 2 + 0.5}
                                      className={
                                        badge.kind === 'junction'
                                          ? 'svg-badge-junction-title'
                                          : 'svg-badge-white-title'
                                      }
                                    >
                                      {badge.label}
                                    </text>
                                    {badge.subLabel && (
                                      <text x={badge.kind === 'entrance' ? 23 : 10} y="28" className="svg-badge-muted-sub">
                                        {badge.subLabel}
                                      </text>
                                    )}
                                  </>
                                )}
                              </g>
                            </g>
                          );
                        })}
                      {routeVisual.junctions
                        .filter((j) => hoveredNodeId === j.id || focusedNodeId === j.id)
                        .map((j) => {
                          const p = position(j);
                          const label = `${j.name}${j.floor != null ? ` (${j.floor}F)` : ''}`;
                          const bw = Math.max(88, Array.from(label).length * 10 + 20);
                          return (
                            <g
                              key={`hover-float-${j.id}`}
                              className="svg-hover-float"
                              transform={`translate(${p.x},${p.y}) scale(${badgeInvScale})`}
                              pointerEvents="none"
                            >
                              <g transform={`translate(${-bw / 2}, -42)`} filter="url(#pin-shadow)">
                                <rect
                                  x="0"
                                  y="0"
                                  width={bw}
                                  height="26"
                                  rx="10"
                                  fill="#ffffff"
                                  stroke="#2563EB"
                                  strokeWidth="1.8"
                                />
                                <text x={bw / 2} y="13.5" className="svg-hover-float-text">
                                  {label}
                                </text>
                              </g>
                            </g>
                          );
                        })}
                    </>
                  ) : (
                    visible.map((n) => {
                      const p = position(n);
                      const active = [start, end].includes(n.id);
                      return (
                        <g
                          key={n.id}
                          role="button"
                          tabIndex="0"
                          aria-label={n.name}
                          onClick={() => selectNode(n.id)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              selectNode(n.id);
                            }
                          }}
                          className="node-hit"
                          transform={`translate(${p.x},${p.y}) scale(${badgeInvScale})`}
                        >
                          <title>{n.name}</title>
                          {showPlaces && !active && (
                            <text className="route-place-label" y="-14" textAnchor="middle">
                              {n.name}
                            </text>
                          )}
                          <circle r="14" fill="transparent" />
                          <circle
                            r={active ? 7 : 4}
                            fill={active ? '#2563EB' : n.kind === 'entrance' ? '#fff' : '#9eafa0'}
                            stroke={active ? 'white' : '#739281'}
                            strokeWidth="2"
                          />
                          {active && (
                            <g transform="translate(0,-26)" filter="url(#pin-shadow)">
                              <rect
                                x="-18"
                                y="-21"
                                width="36"
                                height="36"
                                rx="13"
                                fill={n.id === start ? '#2563EB' : '#172033'}
                              />
                              <text className="endpoint-text" y="3">
                                {n.id === start ? 'A' : 'B'}
                              </text>
                            </g>
                          )}
                        </g>
                      );
                    })
                  )}
                  {blockMarkers.map((marker) => {
                    const p = position(marker);
                    const isSelectedMarker = selectedBlockMarkerKey === marker.key;
                    const isAdvisory = Boolean(marker.isAdvisoryOnly);
                    const fillHex = isAdvisory ? '#b45309' : '#dc2626';
                    const haloFill = isAdvisory
                      ? 'rgba(180, 83, 9, 0.18)'
                      : 'rgba(220, 38, 38, 0.16)';
                    const labelWidth = Math.max(
                      96,
                      Math.min(220, Array.from(marker.shortLabel).length * 9.6 + 34),
                    );
                    const subHeight = marker.subLabel ? 13 : 0;
                    const boxHeight = 26 + subHeight;
                    return (
                      <g
                        key={marker.key}
                        role="button"
                        tabIndex={0}
                        aria-label={marker.ariaLabel}
                        className={`svg-block-marker${marker.isBuildingLevel ? ' is-building-level' : ''}${isAdvisory ? ' is-advisory' : ''}${isSelectedMarker ? ' is-selected' : ''}`}
                        data-block-marker-key={marker.key}
                        data-building-level={marker.isBuildingLevel ? 'true' : 'false'}
                        data-target-ids={marker.items.map((item) => item.target_id).join(',')}
                        data-marker-phase={marker.hasActive ? 'active' : 'advisory'}
                        transform={`translate(${p.x},${p.y}) scale(${badgeInvScale})`}
                        onClick={() => toggleBlockMarker(marker.key)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            toggleBlockMarker(marker.key);
                          }
                        }}
                      >
                        <title>{marker.ariaLabel}</title>
                        <circle r="16" fill={haloFill} />
                        <circle r="7.5" fill={fillHex} stroke="#ffffff" strokeWidth="2.2" />
                        <g
                          transform={`translate(${-labelWidth / 2}, ${-(boxHeight + 14)})`}
                          filter="url(#pin-shadow)"
                        >
                          <rect
                            x="0"
                            y="0"
                            width={labelWidth}
                            height={boxHeight}
                            rx="11"
                            fill={fillHex}
                            stroke={isSelectedMarker ? '#172033' : '#ffffff'}
                            strokeWidth={isSelectedMarker ? '2' : '1.6'}
                          />
                          <g transform={`translate(9, ${boxHeight / 2 - 6})`}>
                            <path
                              d="M6 1.2 11.2 10.6H0.8L6 1.2Z"
                              fill="none"
                              stroke="#ffffff"
                              strokeWidth="1.4"
                              strokeLinejoin="round"
                            />
                            <path
                              d="M6 4.6v2.6M6 8.9h0.01"
                              stroke="#ffffff"
                              strokeWidth="1.4"
                              strokeLinecap="round"
                            />
                          </g>
                          <text
                            x="26"
                            y={marker.subLabel ? 13.5 : boxHeight / 2 + 0.5}
                            className="svg-block-marker-title"
                          >
                            {marker.shortLabel}
                          </text>
                          {marker.subLabel && (
                            <text x="26" y="27" className="svg-block-marker-sub">
                              {marker.subLabel}
                            </text>
                          )}
                        </g>
                      </g>
                    );
                  })}
                  {locationTracking &&
                    userLocation &&
                    isValidCoordinatePair(userLocation.latitude, userLocation.longitude) && (() => {
                      const up = position(userLocation);
                      const validHeading = normalizeHeading(userLocation.heading);
                      return (
                        <g
                          className="svg-user-location"
                          data-testid="svg-user-location"
                          role="img"
                          aria-label={
                            validHeading !== null
                              ? `현재 위치 (방향 ${Math.round(validHeading)}도)`
                              : '현재 위치'
                          }
                          transform={`translate(${up.x},${up.y}) scale(${badgeInvScale})`}
                        >
                          {validHeading !== null && (
                            <g
                              className="svg-user-heading"
                              data-testid="svg-user-heading"
                              data-heading={validHeading}
                              transform={`rotate(${validHeading})`}
                            >
                              <path
                                d="M0 0 L-12 -30 A32 32 0 0 1 12 -30 Z"
                                fill="rgba(37, 99, 235, 0.28)"
                              />
                            </g>
                          )}
                          <circle r="18" className="svg-user-pulse" />
                          <circle r="7.5" fill="#2563EB" stroke="#ffffff" strokeWidth="2.8" />
                        </g>
                      );
                    })()}
                </svg>
              </div>
            )}
            <button
              type="button"
              className={`map-location-btn${locationTracking ? ' is-tracking' : ''}`}
              data-testid="map-location-btn"
              aria-pressed={locationTracking}
              aria-label={locationTracking ? '현위치 추적 중지' : '현위치 추적 시작'}
              title={locationTracking ? '현위치 추적 중지' : '현위치 표시 및 추적'}
              onClick={() => {
                setStartLocationMeta(null);
                toggleTracking();
              }}
            >
              <span className="map-location-dot" aria-hidden="true" />
              <span>{locationTracking ? '추적 중' : '현위치'}</span>
            </button>
            {!live && (
              <div className="zoom-control">
                <button type="button" aria-label="확대" onClick={() => setZoom((z) => Math.min(2, z + 0.25))}>
                  +
                </button>
                <button type="button" aria-label="축소" onClick={() => setZoom((z) => Math.max(1, z - 0.25))}>
                  −
                </button>
                <button
                  type="button"
                  aria-label="지도 초기화"
                  onClick={() => {
                    setZoom(1);
                    setActivePortalKey(null);
                    setFocusRequest(null);
                  }}
                >
                  ⌖
                </button>
              </div>
            )}
            {activeTimelineItem && !activeTimelineItem.anchor && (
              <div className="map-portal-notice" role="status">
                {activeTimelineItem.kind === 'portal'
                  ? `${activeTimelineItem.buildingName} 구간의 좌표 정보가 없습니다.`
                  : `${activeTimelineItem.label} 좌표 정보가 없습니다.`}
              </div>
            )}
            {activeChooserSegment && chooserEdgeOptions.length > 0 && (
              <section
                className="segment-chooser"
                role="region"
                aria-label="세부 구간 선택"
                data-segment-id={activeChooserSegment.id}
              >
                <div className="segment-chooser-header">
                  <div>
                    <span className="segment-chooser-eyebrow">
                      {activeChooserSegment.kind === 'indoor' ? '실내 개략 경로 세부 구간' : '연결 구간 선택'}
                    </span>
                    <h3>{describeSegmentLabel(activeChooserSegment, route, allEdgeNames, routeNames)}</h3>
                  </div>
                  <button
                    type="button"
                    className="segment-chooser-close"
                    aria-label="세부 구간 선택 닫기"
                    onClick={() => setChooserSegmentId(null)}
                  >
                    ×
                  </button>
                </div>
                <p className="segment-chooser-hint">
                  제외할 실제 구간을 선택하세요. 이 탭의 개인 경로에만 적용됩니다.
                </p>
                <ul className="segment-chooser-list">
                  {chooserEdgeOptions.map((opt) => {
                    const checked = pendingExcludedIds.includes(opt.id);
                    return (
                      <li key={opt.id}>
                        <label className={`segment-chooser-option${checked ? ' is-checked' : ''}`}>
                          <input
                            type="checkbox"
                            checked={checked}
                            data-edge-id={opt.id}
                            onChange={() => handleTogglePendingEdge(opt.id)}
                          />
                          <span className="segment-option-body">
                            <span className="segment-option-title">
                              <strong>{opt.name}</strong>
                              <span className="segment-option-meta">
                                {opt.kindLabel}
                                {opt.conditionLabel ? ` · ${opt.conditionLabel}` : ''}
                              </span>
                            </span>
                            {opt.fromName && opt.toName && (
                              <small className="segment-option-endpoints">
                                {opt.fromName} → {opt.toName}
                              </small>
                            )}
                          </span>
                        </label>
                      </li>
                    );
                  })}
                </ul>
              </section>
            )}
            {(!isMobile || !sheetMode) && (timelineItems.length > 0 || (!isMobile && showExclusionBar)) && (
              <div className="map-bottom-dock">
                {!isMobile && exclusionBarNode}
                <PortalTimeline
                  items={timelineItems}
                  activeKey={activePortalKey}
                  onSelect={handleSelectTimelineItem}
                />
              </div>
            )}
            {reportHistoryOpen && (
              <section
                ref={reportHistoryPopoverRef}
                id="report-history-popover"
                className="report-history-popover"
                role="region"
                aria-label="최근 24시간 제보 기록"
              >
                <div className="report-history-header">
                  <div>
                    <h3>최근 24시간 제보 기록</h3>
                    <p>2시간 자동 제외 · 24시간 보관</p>
                  </div>
                  <button
                    type="button"
                    className="report-history-close"
                    aria-label="제보 기록 닫기"
                    onClick={() => setReportHistoryOpen(false)}
                  >
                    ×
                  </button>
                </div>
                {retainedReports.length === 0 ? (
                  <p className="report-history-empty" role="status">
                    최근 24시간 내 등록된 통제 제보가 없습니다.
                  </p>
                ) : (
                  <ul className="report-history-list">
                    {retainedReports.map((item) => {
                      const phase = item.phase;
                      const displayName = getReportDisplayName(item);
                      const reportedHm = formatKstHm(item.reported_at);
                      const resolvedHm = formatKstHm(item.resolved_at);
                      const remaining = formatRemainingMinutes(item.expires_at, clockNow);
                      const anchoredMarker =
                        markerByReportKey.get(item.id) || markerByReportKey.get(blockKey(item));
                      return (
                        <li
                          key={item.id || blockKey(item)}
                          className={`report-history-item is-${phase}`}
                          data-report-phase={phase}
                        >
                          <div className="report-history-item-head">
                            <span className={`report-phase-pill is-${phase}`}>
                              {phase === 'active'
                                ? '자동 제외 중'
                                : phase === 'advisory'
                                  ? '참고 기록'
                                  : '해제됨'}
                            </span>
                            <span className={`block-reason-pill is-${phase}`}>{item.reason}</span>
                            <strong>{displayName}</strong>
                          </div>
                          <small className="report-history-timing">
                            {phase === 'active'
                              ? `제보 ${reportedHm || '-'} · 자동 제외 ${remaining || ''}`
                              : phase === 'advisory'
                                ? `제보 ${reportedHm || '-'} · 자동 제외 종료 (챗봇 제외 가능)`
                                : `제보 ${reportedHm || '-'} · 해제 ${resolvedHm || '-'} 확인됨`}
                          </small>
                          {phase !== 'resolved' && (
                            <div className="report-history-actions">
                              {phase === 'advisory' && (
                                <button
                                  type="button"
                                  className="report-history-action-btn is-chat"
                                  onClick={() => handleRequestChatExclusionForReport(item)}
                                >
                                  챗봇에 제외 요청
                                </button>
                              )}
                              <button
                                type="button"
                                className="report-history-action-btn is-resolve"
                                onClick={() =>
                                  openReportDialog(
                                    {
                                      target_type: item.target_type,
                                      target_id: item.target_id,
                                      reason: item.reason,
                                    },
                                    null,
                                    'resolve',
                                  )
                                }
                              >
                                해제 제보
                              </button>
                              {anchoredMarker && (
                                <button
                                  type="button"
                                  className="report-history-action-btn"
                                  onClick={() => handleFocusReportMarker(item)}
                                >
                                  지도 보기
                                </button>
                              )}
                            </div>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>
            )}
            {selectedBlockMarker && (
              <div
                className={`block-detail-card${selectedBlockMarker.isAdvisoryOnly ? ' is-advisory' : ''}`}
                role="region"
                aria-label="통제 제보 상세"
                data-block-detail-key={selectedBlockMarker.key}
              >
                <button
                  type="button"
                  className="close-card"
                  aria-label="통제 상세 닫기"
                  onClick={() => setSelectedBlockMarkerKey(null)}
                >
                  ×
                </button>
                <span className={`eyebrow ${selectedBlockMarker.isAdvisoryOnly ? 'advisory' : 'danger'}`}>
                  {selectedBlockMarker.isAdvisoryOnly
                    ? '참고 제보 (2~24시간)'
                    : selectedBlockMarker.isBuildingLevel
                      ? '건물 단위 실시간 통제'
                      : '실시간 통제 제보'}
                </span>
                <h3>
                  {selectedBlockMarker.isBuildingLevel
                    ? `${selectedBlockMarker.buildingName || '건물'} ${selectedBlockMarker.isAdvisoryOnly ? '참고 제보' : '실시간 통제'}`
                    : getReportDisplayName(selectedBlockMarker.items[0]) || '통제 제보'}
                </h3>
                {selectedBlockMarker.isBuildingLevel && (
                  <p className="block-detail-note">
                    실내 좌표가 없는 시설은 건물 단위로 표시됩니다.
                  </p>
                )}
                <ul className="block-detail-list">
                  {selectedBlockMarker.items.map((item) => {
                    const phase = item.phase || 'active';
                    const displayName = getReportDisplayName(item);
                    const reportedHm = formatKstHm(item.reported_at);
                    return (
                      <li key={item.id || blockKey(item)} className={`is-${phase}`}>
                        <div className="block-detail-item-head">
                          <span className={`report-phase-pill is-${phase}`}>
                            {phase === 'active' ? '자동 제외 중' : '참고 기록'}
                          </span>
                          <span className={`block-reason-pill is-${phase}`}>{item.reason}</span>
                          <strong>{displayName}</strong>
                        </div>
                        <small>
                          {phase === 'active'
                            ? `자동 제외 종료 ${formatExpiryTimeKst(item.expires_at)} (${formatRemainingMinutes(item.expires_at, clockNow)})`
                            : `제보 ${reportedHm || '-'} · 자동 제외 종료 (챗봇에서 제외 요청 가능)`}
                        </small>
                        <div className="block-detail-actions">
                          <button
                            type="button"
                            className="block-detail-action-btn is-resolve"
                            onClick={() =>
                              openReportDialog(
                                {
                                  target_type: item.target_type,
                                  target_id: item.target_id,
                                  reason: item.reason,
                                },
                                null,
                                'resolve',
                              )
                            }
                          >
                            해제 제보 (통행 가능)
                          </button>
                          {phase === 'advisory' && (
                            <button
                              type="button"
                              className="block-detail-action-btn is-chat"
                              onClick={() => handleRequestChatExclusionForReport(item)}
                            >
                              챗봇에 제외 요청
                            </button>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}
            {selectedPlace && (
              <div className="place-card">
                <button
                  type="button"
                  className="close-card"
                  aria-label="장소 닫기"
                  onClick={() => setSelected(null)}
                >
                  ×
                </button>
                <span className="eyebrow">
                  {selectedPlace.kind === 'entrance' ? 'BUILDING ENTRANCE' : 'CAMPUS WAYPOINT'}
                </span>
                <h3>{selectedPlace.name}</h3>
                <p>{selectedPlace.floor != null ? `${selectedPlace.floor}층 · ` : ''}사용자 제공 좌표</p>
                <div className="place-card-actions">
                  {selectablePlace && (
                    <>
                      <button
                        type="button"
                        onClick={() => {
                          choose(setStart, selected);
                          setSelected(null);
                        }}
                      >
                        출발지로
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          choose(setEnd, selected);
                          setSelected(null);
                        }}
                      >
                        도착지로
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    className="place-report-btn"
                    onClick={() => openReportDialog({ target_type: 'node', target_id: selected })}
                  >
                    통제 제보
                  </button>
                </div>
              </div>
            )}
            <div className="map-caption">
              {live ? 'Kakao Maps' : '대체 캠퍼스 지도'}
            </div>
          </div>
          <div className="map-bottom">
            <button
              type="button"
              className="entrance-toggle"
              role="switch"
              aria-checked={showPlaces}
              onClick={() => {
                if (route) {
                  setShowRoutePlaces((v) => !v);
                } else {
                  setShowMapPlaces((v) => !v);
                }
                setSelected(null);
              }}
            >
              <span className={`toggle-track ${showPlaces ? 'on' : ''}`}>
                <span />
              </span>
              <span>장소 이름 {showPlaces ? '표시' : '숨김'}</span>
            </button>
            <span className="map-legend">
              <span className="legend-item"><i className="legend-route" aria-hidden="true" /> 실외 보행</span>
              <span className="legend-item"><i className="legend-indoor" aria-hidden="true" /> 실내 개략</span>
              <span className="legend-item"><i className="legend-elevator" aria-hidden="true" /> 수직 이동</span>
              <span className="legend-item"><i className="legend-block" aria-hidden="true" /> 통제</span>
              <span className="legend-item"><i className="legend-dot" aria-hidden="true" /> 출입구</span>
            </span>
          </div>
          {reportFeedback && (
            <div className="map-feedback report-feedback" role="status">
              {reportFeedback}
              <button
                type="button"
                onClick={() => setReportFeedback('')}
                aria-label="제보 알림 닫기"
              >
                ×
              </button>
            </div>
          )}
          {locationError?.message && (panelMode !== 'manual' || (searched && !editingRoute)) && (
            <div
              className="map-feedback location-map-feedback"
              role="status"
              data-testid="location-map-feedback"
            >
              {locationError.message}
              <button
                type="button"
                onClick={clearLocationError}
                aria-label="위치 알림 닫기"
              >
                ×
              </button>
            </div>
          )}
          {mapError && (
            <div className="map-feedback map-error-feedback" role="status">
              <span>{mapError}</span>
              <div className="map-feedback-actions">
                {!live && hasKakaoMapKey() && (
                  <button
                    type="button"
                    className="map-feedback-retry"
                    onClick={handleRetryKakaoMap}
                  >
                    다시 시도
                  </button>
                )}
                <button
                  type="button"
                  className="map-feedback-close"
                  onClick={() => setMapError('')}
                  aria-label="알림 닫기"
                >
                  ×
                </button>
              </div>
            </div>
          )}
        </main>
      </div>
      <ReportDialog
        open={reportDialogOpen}
        initialMode={reportDialogMode}
        initialTarget={reportInitialTarget}
        nodes={allNodes}
        nodesById={allNodesById}
        edges={allEdges}
        edgesById={allEdgesById}
        route={route}
        activeBlocks={activeBlocks}
        retainedReports={retainedReports}
        blocksUnavailable={blocksUnavailable || chatReportsUnavailable}
        onClose={() => {
          reportDialogSourceRef.current = null;
          setReportDialogOpen(false);
          setReportInitialTarget(null);
        }}
        onSubmitReport={handleSubmitReport}
        onResolveReport={handleResolveReport}
      />
    </div>
  );
}
