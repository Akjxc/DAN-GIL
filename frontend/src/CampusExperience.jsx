import { useEffect, useRef, useState } from 'react';
import { places, byId, position, links, routeMapSegments } from './campusGraph';
import LiveMap from './components/LiveMap';
import PortalTimeline, { buildTimelineItems } from './components/PortalTimeline';
import RoutePanel from './components/RoutePanel';
import { buildPortals, formatFloor, hasCoordinates } from './portals';
import { hasKakaoMapKey } from './services/mapService';
import { sendChatMessage } from './services/chatService';
import { requestPlaces, requestRoute } from './services/routeService';

import { extractBypassedReasons, formatKstDepartureAt } from './schedule';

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
  const [searched, setSearched] = useState(false);
  const [editingRoute, setEditingRoute] = useState(true);
  const [routeBusy, setRouteBusy] = useState(false);
  const [routeError, setRouteError] = useState('');
  const [routePlaces, setRoutePlaces] = useState([]);
  const [placesError, setPlacesError] = useState('');
  const [departure, setDeparture] = useState('');
  const departureAt = formatKstDepartureAt(departure);
  const chatRequest = useRef(null);
  const routeRequest = useRef(null);
  const routeRevision = useRef(0);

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
    return () => {
      controller.abort();
      routeRequest.current?.abort();
      chatRequest.current?.abort();
    };
  }, []);

  const [selected, setSelected] = useState(null);
  const [activePortalKey, setActivePortalKey] = useState(null);
  const [focusRequest, setFocusRequest] = useState(null);
  const mapScrollRef = useRef(null);
  const pendingScrollAnchorRef = useRef(null);
  const [showEntrances, setShowEntrances] = useState(
    () => localStorage.getItem('safepath-show-entrances') === 'true',
  );
  useEffect(() => {
    localStorage.setItem('safepath-show-entrances', String(showEntrances));
  }, [showEntrances]);

  const [filter, setFilter] = useState('all');
  const [zoom, setZoom] = useState(1);
  const [live, setLive] = useState(hasKakaoMapKey());
  const [mapError, setMapError] = useState('');
  const [panelMode, setPanelMode] = useState('manual');
  const chatBottomRef = useRef(null);

  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [messages, setMessages] = useState([
    { role: 'bot', text: '안녕하세요! 캠퍼스에서 어디로 가시나요?', local: true },
  ]);

  useEffect(() => {
    if (panelMode === 'chatbot') {
      chatBottomRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }, [messages, busy, panelMode]);

  const routeNames = {
    ...byId,
    ...Object.fromEntries((route?.nodes || []).map((n) => [n.id, n])),
    ...Object.fromEntries(routePlaces.map((n) => [n.id, n])),
  };
  const selectedPlace = routeNames[selected];
  const selectablePlace = routePlaces.some((n) => n.id === selected);
  const visible = (route ? route.nodes : places)
    .filter((n) => Number.isFinite(n.latitude) && Number.isFinite(n.longitude))
    .filter(
      (n) =>
        [start, end].includes(n.id) ||
        (showEntrances &&
          (filter === 'all' ||
            (filter === 'entrance' ? n.kind === 'entrance' : n.kind === 'outdoorPath'))),
    );

  const clear = () => {
    routeRevision.current++;
    chatRequest.current?.abort();
    chatRequest.current = null;
    setBusy(false);
    routeRequest.current?.abort();
    routeRequest.current = null;
    setRouteBusy(false);
    setRouteError('');
    setRoute(null);
    setNoRouteInfo(null);
    setSearched(false);
    setEditingRoute(true);
    setActivePortalKey(null);
    setFocusRequest(null);
    pendingScrollAnchorRef.current = null;
  };

  const choose = (setter, value) => {
    setter(value);
    clear();
  };

  function displayRoute(result, source) {
    setSelected(null);
    setActivePortalKey(null);
    setFocusRequest(null);
    pendingScrollAnchorRef.current = null;
    setZoom(1);
    setSearched(true);
    if (!result || result.status === 'no_route' || !Array.isArray(result.nodes) || !result.nodes.length) {
      setRoute(null);
      setNoRouteInfo(result && typeof result === 'object' ? result : null);
      setEditingRoute(false);
      return;
    }
    const nodes = result.nodes.map((node) => ({ ...byId[node.id], ...node }));
    const edges = result.edges || [];
    setNoRouteInfo(null);
    setRoute({
      ...result,
      nodes,
      source,
      path: nodes.map((node) => node.id),
      mapSegments: routeMapSegments(nodes, edges),
      portals: buildPortals(nodes, edges),
    });
    setEditingRoute(false);
  }

  const timelineItems = buildTimelineItems(route, routeNames);
  const activeTimelineItem = timelineItems.find((item) => item.key === activePortalKey) || null;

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

  async function search() {
    clear();
    const controller = new AbortController();
    routeRequest.current = controller;
    setRouteBusy(true);
    try {
      const result = await requestRoute(start, end, avoid, controller.signal, mode, { departureAt });
      if (controller.signal.aborted) return;
      displayRoute(result, 'search');
    } catch (error) {
      if (!controller.signal.aborted) {
        setRouteError(
          error instanceof TypeError
            ? '경로 서버에 연결하지 못했어요. 백엔드 실행 상태를 확인해 주세요.'
            : error.message,
        );
      }
    } finally {
      if (!controller.signal.aborted) {
        routeRequest.current = null;
        setRouteBusy(false);
      }
    }
  }

  async function send(event) {
    event.preventDefault();
    if (!input.trim() || busy) return;
    const text = input.trim();
    setInput('');
    routeRequest.current?.abort();
    setRouteBusy(false);
    const controller = new AbortController();
    chatRequest.current = controller;
    setBusy(true);
    const revision = routeRevision.current;
    setMessages((m) => [...m, { role: 'user', text }]);
    try {
      const answer = await sendChatMessage(text, messages, { departureAt, signal: controller.signal });
      if (revision !== routeRevision.current) return;
      setMessages((m) => [...m, { role: 'bot', text: answer.message, local: answer.status === 'error' }]);
      if (answer.status === 'route' && answer.route?.nodes?.length) {
        clear();
        setStart(answer.route.nodes[0].id);
        setEnd(answer.route.nodes.at(-1).id);
        displayRoute({
          ...answer.route,
          bypassed_reasons: extractBypassedReasons(answer.bypassed_reasons, answer.route.bypassed_reasons),
        }, 'chat');
      } else if (answer.status === 'no_route') {
        clear();
        displayRoute(answer, 'chat');
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      setMessages((m) => [...m, { role: 'bot', text: error.message, local: true }]);
    } finally {
      if (chatRequest.current === controller) {
        chatRequest.current = null;
        setBusy(false);
      }
    }
  }

  return (
    <div className="experience">
      <div className="map-workspace">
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
          }}
          onDepartureChange={(value) => choose(setDeparture, value)}
          onStartChange={(value) => choose(setStart, value)}
          onEndChange={(value) => choose(setEnd, value)}
          onSwap={() => {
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
        <main className="map-panel">
          <div className="map-toolbar">
            <div className="map-toolbar-title">
              <i aria-hidden="true" />
              <span>단국대학교 죽전캠퍼스</span>
              <span className="map-kind">{live ? '카카오맵' : '좌표 기반 캠퍼스맵'}</span>
            </div>
            <button
              type="button"
              onClick={() => {
                if (hasKakaoMapKey()) setLive((v) => !v);
                else {
                  setMapError(
                    '카카오 지도를 사용하려면 frontend/.env에 VITE_KAKAO_MAP_KEY를 설정해 주세요.',
                  );
                }
              }}
            >
              {live ? '캠퍼스맵 보기' : '카카오맵 보기'} ↗
            </button>
          </div>
          <div className={`map-surface${timelineItems.length ? ' has-portal-timeline' : ''}`}>
            {live ? (
              <LiveMap
                exceptionColor={ROUTE_EXCEPTION_COLOR}
                routeColor={ROUTE_COLOR}
                activeItem={activeTimelineItem}
                focusRequest={focusRequest}
                {...{ route, start, end, showEntrances, filter }}
                onPick={setSelected}
                onError={(e) => {
                  setMapError(e.message);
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
                  {route?.mapSegments.map(({ nodes, highlightedException }) => {
                    const points = nodes
                      .map((node) => {
                        const p = position(node);
                        return `${p.x},${p.y}`;
                      })
                      .join(' ');
                    return (
                      <g key={nodes[0].id}>
                        <polyline
                          points={points}
                          fill="none"
                          stroke="white"
                          strokeWidth="13"
                          strokeLinejoin="round"
                          strokeLinecap="round"
                        />
                        <polyline
                          points={points}
                          fill="none"
                          stroke={highlightedException ? ROUTE_EXCEPTION_COLOR : ROUTE_COLOR}
                          strokeWidth="7"
                          strokeLinejoin="round"
                          strokeLinecap="round"
                        />
                      </g>
                    );
                  })}
                  {visible.map((n) => {
                    const p = position(n);
                    const active = [start, end].includes(n.id);
                    return (
                      <g
                        key={n.id}
                        role="button"
                        tabIndex="0"
                        aria-label={n.name}
                        onClick={() => setSelected(n.id)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            setSelected(n.id);
                          }
                        }}
                        className="node-hit"
                        transform={`translate(${p.x},${p.y})`}
                      >
                        <title>{n.name}</title>
                        {showEntrances && !active && (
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
                  })}
                  {activeTimelineItem && hasCoordinates(activeTimelineItem.anchor) && (() => {
                    const fp = position(activeTimelineItem.anchor);
                    const focusTitle =
                      activeTimelineItem.kind === 'portal'
                        ? [
                            activeTimelineItem.buildingName,
                            (() => {
                              const ef = formatFloor(activeTimelineItem.entryFloor);
                              const xf = formatFloor(activeTimelineItem.exitFloor);
                              if (ef && xf) return ef === xf ? ef : `${ef}→${xf}`;
                              return ef || xf;
                            })(),
                          ]
                            .filter(Boolean)
                            .join(' ')
                        : activeTimelineItem.label;
                    const badgeWidth = Math.max(96, focusTitle.length * 10.5 + 24);
                    return (
                      <g className="svg-portal-focus" transform={`translate(${fp.x},${fp.y})`}>
                        <circle r="22" className="svg-portal-pulse" />
                        <circle r="11" className="svg-portal-ring" />
                        <g transform="translate(0,-34)" filter="url(#pin-shadow)">
                          <rect
                            x={-badgeWidth / 2}
                            y="-16"
                            width={badgeWidth}
                            height="26"
                            rx="13"
                            className="svg-portal-pill"
                          />
                          <text y="1" className="svg-portal-pill-text">
                            {focusTitle}
                          </text>
                        </g>
                      </g>
                    );
                  })()}
                </svg>
              </div>
            )}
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
            <PortalTimeline
              items={timelineItems}
              activeKey={activePortalKey}
              onSelect={handleSelectTimelineItem}
            />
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
                {selectablePlace && (
                  <div>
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
                  </div>
                )}
              </div>
            )}
            <div className="map-caption">
              {live ? 'Kakao Maps' : '입력 좌표 기반 개략도 · 건물 도형은 실제 외곽선이 아닙니다'}
            </div>
          </div>
          <div className="map-bottom">
            <button
              type="button"
              className="entrance-toggle"
              role="switch"
              aria-checked={showEntrances}
              onClick={() => {
                setShowEntrances((v) => !v);
                setSelected(null);
              }}
            >
              <span className={`toggle-track ${showEntrances ? 'on' : ''}`}>
                <span />
              </span>
              <span>
                {route ? '경로 장소' : '장소 이름'} {showEntrances ? '표시' : '숨김'}
              </span>
            </button>
            <div className="filter-buttons" role="group" aria-label="지도 장소 필터">
              {[
                ['all', '전체 보기'],
                ['entrance', '출입구'],
                ['junction', '분기점'],
              ].map(([id, label]) => (
                <button
                  type="button"
                  className={filter === id ? 'selected' : ''}
                  key={id}
                  onClick={() => setFilter(id)}
                >
                  {label}
                </button>
              ))}
            </div>
            <span className="map-legend">
              <i className="legend-route" aria-hidden="true" /> 경로
              <i className="legend-dot" aria-hidden="true" /> 출입구
              <i className="legend-line" aria-hidden="true" /> 연결 보행로
            </span>
          </div>
          {mapError && (
            <div className="map-feedback" role="status">
              {mapError}
              <button type="button" onClick={() => setMapError('')} aria-label="알림 닫기">
                ×
              </button>
            </div>
          )}
        </main>
      </div>
    </div>
  );
}
