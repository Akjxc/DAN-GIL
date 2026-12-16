import { useEffect, useRef, useState } from 'react';
import { places, byId, position, links, routeMapSegments } from './campusGraph';
import LiveMap from './components/LiveMap';
import RoutePanel from './components/RoutePanel';
import { hasKakaoMapKey } from './services/mapService';
import { sendChatMessage } from './services/chatService';
import { requestPlaces, requestRoute } from './services/routeService';

const modes = [{ id: 'accessible', icon: '♿', name: '계단 없는 경로', sub: '엘리베이터·연결 통로', color: '#8660d9' }, { id: 'indoor', icon: (<svg viewBox="0 0 28 28" width="28" height="28" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M6 24V6l8-3 8 3v18M3 24h22M11 24v-6h6v6"/><path d="M10 9h1m6 0h1m-8 4h1m6 0h1"/></svg>), name: '실내 위주', sub: '실외 구간 최소화', color: '#169d78' }, { id: 'shortest', icon: (<svg viewBox="0 0 28 28" width="28" height="28" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="6" cy="22" r="3"/><circle cx="22" cy="6" r="3"/><path d="M8.5 19.5l11-11M12 8h6v6"/><path d="M4 14V7a3 3 0 0 1 3-3h7M14 24h7a3 3 0 0 0 3-3v-7" strokeOpacity=".25"/></svg>), name: '최단 경로', sub: '거리 기준', color: '#3778f6' }];
const ROUTE_EXCEPTION_COLOR = '#b45309';

export default function CampusExperience() {
  const [start, setStart] = useState('humanityEntranceF1');
  const [end, setEnd] = useState('libraryEntranceF1');
  const [mode, setMode] = useState('shortest');
  const avoid = mode === 'accessible';
  const [route, setRoute] = useState(null);
  const [searched, setSearched] = useState(false);
  const [routeBusy, setRouteBusy] = useState(false);
  const [routeError, setRouteError] = useState('');
  const [routePlaces, setRoutePlaces] = useState([]);
  const [placesError, setPlacesError] = useState('');
  const routeRequest = useRef(null);
  const routeRevision = useRef(0);
  useEffect(() => {
    const controller = new AbortController();
    requestPlaces(controller.signal)
      .then(nodes => { if (!controller.signal.aborted) setRoutePlaces(nodes); })
      .catch(() => { if (!controller.signal.aborted) setPlacesError('출발지와 도착지 목록을 불러오지 못했어요. 백엔드 실행 상태를 확인한 뒤 새로고침해 주세요.'); });
    return () => {
      controller.abort();
      routeRequest.current?.abort();
    };
  }, []);
  const [selected, setSelected] = useState(null);
  const [showEntrances, setShowEntrances] = useState(() => localStorage.getItem('safepath-show-entrances') === 'true');
  useEffect(() => { localStorage.setItem('safepath-show-entrances', String(showEntrances)); }, [showEntrances]);

  const [filter, setFilter] = useState('all');
  const [zoom, setZoom] = useState(1);
  const [live, setLive] = useState(hasKakaoMapKey());
  const [mapError, setMapError] = useState('');
  const [about, setAbout] = useState(false);
  const [panelMode, setPanelMode] = useState('manual');
  const chatBottomRef = useRef(null);

  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [messages, setMessages] = useState([{ role: 'bot', text: '안녕하세요! 캠퍼스에서 어디로 가시나요?', local: true }]);
  useEffect(() => { if (panelMode === 'chatbot') chatBottomRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }, [messages, busy, panelMode]);
  const routeNames = { ...byId, ...Object.fromEntries(routePlaces.map(n => [n.id,n])), ...Object.fromEntries((route?.nodes || []).map(n => [n.id,n])) };
  const selectedPlace = routeNames[selected];
  const selectablePlace = routePlaces.some(n => n.id === selected);
  const chosenMode = modes.find(m => m.id === mode);
  const visible = (route ? route.nodes : places).filter(n => Number.isFinite(n.latitude) && Number.isFinite(n.longitude)).filter(n => [start, end].includes(n.id) || (showEntrances && (filter === 'all' || (filter === 'entrance' ? n.kind === 'entrance' : n.kind === 'outdoorPath'))));
  const clear = () => {
    routeRevision.current++;
    routeRequest.current?.abort();
    routeRequest.current = null;
    setRouteBusy(false);
    setRouteError('');
    setRoute(null);
    setSearched(false);
  };
  const choose = (setter, value) => { setter(value); clear(); };
  function displayRoute(result, source) {
    const nodes = result?.nodes.map(node => ({ ...byId[node.id], ...node }));
    setRoute(result && {
      ...result,
      nodes,
      source,
      path: nodes.map(node => node.id),
      mapSegments: routeMapSegments(nodes, result.edges),
    });
    setSelected(null);
    setSearched(true);
  }
  async function search() {
    clear();
    const controller = new AbortController();
    routeRequest.current = controller;
    setRouteBusy(true);
    try {
      const result = await requestRoute(start, end, avoid, controller.signal, mode);
      if (controller.signal.aborted) return;
      displayRoute(result, 'search');
    } catch (error) {
      if (!controller.signal.aborted) {
        setRouteError(error instanceof TypeError ? '경로 서버에 연결하지 못했어요. 백엔드 실행 상태를 확인해 주세요.' : error.message);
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
    const text = input.trim(); setInput(''); setBusy(true);
    const revision = routeRevision.current;
    setMessages(m => [...m, { role: 'user', text }]);
    try {
      const answer = await sendChatMessage(text, messages);
      setMessages(m => [...m, { role: 'bot', text: answer.message, local: answer.status === 'error' }]);
      if (revision === routeRevision.current) {
        if (answer.status === 'route' && answer.route?.nodes.length) {
          clear();
          setStart(answer.route.nodes[0].id);
          setEnd(answer.route.nodes.at(-1).id);
          displayRoute(answer.route, 'chat');
        } else if (answer.status === 'no_route' && route?.source === 'chat') {
          clear();
        }
      }
    } catch (error) {
      setMessages(m => [...m, { role: 'bot', text: error.message, local: true }]);
    } finally {
      setBusy(false);
    }
  }
  return <div className="experience">
<header className="topbar"><a className="brand" href="#"><span className="brand-symbol d-path-logo"><svg viewBox="0 0 48 48" aria-hidden="true"><path d="M13 10h10c10 0 16 5 16 14s-6 14-16 14H13V10Z" fill="none" stroke="white" strokeWidth="4" strokeLinejoin="round"/><path d="M13 31h9V20h10" fill="none" stroke="#8ee4d2" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"/><circle cx="13" cy="31" r="3" fill="white"/><circle cx="32" cy="20" r="3.5" fill="#8ee4d2"/></svg></span><span className="brand-wordmark"><b>DAN-GIL</b><small>단국대학교 캠퍼스 길찾기</small></span></a><span className="campus-badge"><i /> 죽전캠퍼스</span></header>
    <div className="page-heading"><div><span className="eyebrow">YOUR CAMPUS, YOUR WAY</span><h1>우리의 캠퍼스, 더 편안한 한 걸음.</h1><p>출입구부터 연결 통로까지, 나에게 맞는 길을 찾아보세요.</p></div><div className="heading-mark">DKU<span>WALK BETTER.</span></div></div>
    <div className="map-workspace">
      <RoutePanel
        {...{ panelMode, setPanelMode, start, end, routePlaces, placesError, modes, mode }}
        {...{ messages, busy, chatBottomRef, input, setInput, send }}
        {...{ routeBusy, search, routeError, searched, route, routeNames, avoid }}
        exceptionColor={ROUTE_EXCEPTION_COLOR}
        onStartChange={value => choose(setStart, value)}
        onEndChange={value => choose(setEnd, value)}
        onSwap={() => { setStart(end); setEnd(start); clear(); }}
        onModeChange={value => choose(setMode, value)}
      />
      <main className="map-panel"><div className="map-toolbar"><div><i /> 단국대학교 <b>죽전캠퍼스</b><span className="map-kind">{live ? '카카오맵' : '좌표 기반 캠퍼스맵'}</span></div><button onClick={() => { if (hasKakaoMapKey()) setLive(v => !v); else setMapError('카카오 지도를 사용하려면 frontend/.env에 VITE_KAKAO_MAP_KEY를 설정해 주세요.'); }}>{live ? '캠퍼스맵 보기' : '카카오맵 보기'} ↗</button></div>
        <div className="map-surface">{live ? <LiveMap exceptionColor={ROUTE_EXCEPTION_COLOR} routeColor={chosenMode.color} {...{route,start,end,showEntrances,filter}} onPick={setSelected} onError={e => { setMapError(e.message); setLive(false); }} /> : <div className="map-scroll"><svg className="campus-svg" viewBox="0 0 1060 960" style={{width: `${zoom * 100}%`, height: `${zoom * 100}%`}} aria-label="실제 입력 좌표로 배치한 캠퍼스 연결 지도">
          <defs><pattern id="dots" width="28" height="28" patternUnits="userSpaceOnUse"><circle cx="2" cy="2" r="1" fill="#cfdacf" /></pattern><filter id="pin-shadow"><feDropShadow dx="0" dy="4" stdDeviation="5" floodOpacity=".12" /></filter></defs><rect width="1060" height="960" fill="#edf2ea"/><rect width="1060" height="960" fill="url(#dots)"/><path d="M0 0H420Q120 220 110 480T0 950Z M780 0H1060V960H900Q710 780 870 500T780 0" fill="#dfebda"/><text x="870" y="840" className="park-label">캠퍼스 녹지</text><text x="50" y="890" className="north-label">N ↑</text>
          {links.map(e => { const a=position(byId[e.from]),b=position(byId[e.to]);return <g key={e.id}><line x1={a.x} y1={a.y} x2={b.x} y2={b.y} stroke="#d5ddd1" strokeWidth="21" strokeLinecap="round"/><line x1={a.x} y1={a.y} x2={b.x} y2={b.y} stroke={e.kind === 'indoorPath' ? '#e3e1ee' : '#fff'} strokeWidth="14" strokeLinecap="round"/><line x1={a.x} y1={a.y} x2={b.x} y2={b.y} stroke={e.condition==='stair'?'#d7a667': '#dce3db'} strokeWidth="2" strokeDasharray={e.condition==='stair'?'2 5':'4 8'}/></g>; })}
          {Object.entries(Object.groupBy(places.filter(n=>n.buildingId), n=>n.buildingId)).map(([id,ns]) => {const x=ns.reduce((s,n)=>s+position(n).x,0)/ns.length,y=ns.reduce((s,n)=>s+position(n).y,0)/ns.length;return <g key={id} className="map-building" transform={`translate(${x},${y})`}><rect x="-48" y="-27" width="96" height="54" rx="10"/><path d="M-38 -17H38M-38 -10H38" stroke="#dce3ec" strokeWidth="3"/><text y="7">{ns[0].name.split(/ [1-9지]/)[0]}</text></g>;})}
          {route?.mapSegments.map(({ nodes, highlightedException }) => {
            const points = nodes.map(node => { const p = position(node); return `${p.x},${p.y}`; }).join(' ');
            return <g key={nodes[0].id}><polyline points={points} fill="none" stroke="white" strokeWidth="13" strokeLinejoin="round" strokeLinecap="round"/><polyline points={points} fill="none" stroke={highlightedException ? ROUTE_EXCEPTION_COLOR : route.source === 'chat' ? modes[0].color : chosenMode.color} strokeWidth="7" strokeLinejoin="round" strokeLinecap="round"/></g>;
          })}
          {visible.map(n=>{const p=position(n),active=[start,end].includes(n.id);return <g key={n.id} role="button" tabIndex="0" aria-label={n.name} onClick={()=>setSelected(n.id)} onKeyDown={e=>{if(e.key==='Enter'||e.key===' ')setSelected(n.id);}} className="node-hit" transform={`translate(${p.x},${p.y})`}><title>{n.name}</title>{showEntrances && !active && <text className="route-place-label" y="-14" textAnchor="middle">{n.name}</text>}<circle r="14" fill="transparent"/><circle r={active?7:4} fill={active?'#3979ef':n.kind==='entrance'?'#fff':'#9eafa0'} stroke={active?'white':'#739281'} strokeWidth="2"/>{active&&<g transform="translate(0,-26)" filter="url(#pin-shadow)"><rect x="-18" y="-21" width="36" height="36" rx="13" fill={n.id===start?'#3478f6':'#142d4c'}/><text className="endpoint-text" y="3">{n.id===start?'A':'B'}</text></g>}</g>;})}
        </svg></div>}
        <div className="floating-map-label"><span>◉</span><div><b>죽전캠퍼스</b><small>{places.length}개 출입구·분기점 연결</small></div></div>
        {!live&&<div className="zoom-control"><button aria-label="확대" onClick={()=>setZoom(z=>Math.min(2,z+.25))}>+</button><button aria-label="축소" onClick={()=>setZoom(z=>Math.max(1,z-.25))}>−</button><button aria-label="지도 초기화" onClick={()=>setZoom(1)}>⌖</button></div>}
        {selectedPlace&&<div className="place-card"><button className="close-card" aria-label="장소 닫기" onClick={()=>setSelected(null)}>×</button><span className="eyebrow">{selectedPlace.kind==='entrance'?'BUILDING ENTRANCE':'CAMPUS WAYPOINT'}</span><h3>{selectedPlace.name}</h3><p>{selectedPlace.floor!=null?`${selectedPlace.floor}층 · `:''}사용자 제공 좌표</p>{selectablePlace && <div><button onClick={()=>{choose(setStart,selected);setSelected(null);}}>출발지로</button><button onClick={()=>{choose(setEnd,selected);setSelected(null);}}>도착지로</button></div>}</div>}
        <div className="map-caption">{live?'Kakao Maps':'입력 좌표 기반 개략도 · 건물 도형은 실제 외곽선이 아닙니다'}</div></div>
        <div className="map-bottom"><button className="entrance-toggle" role="switch" aria-checked={showEntrances} onClick={() => { setShowEntrances(v => !v); setSelected(null); }}><span className={`toggle-track ${showEntrances ? 'on' : ''}`}><span /></span><span>{route ? '경로 장소' : '장소 이름'} {showEntrances ? '표시' : '숨김'}</span></button><div className="filter-buttons">{[['all','전체 보기'],['entrance','출입구'],['junction','분기점']].map(([id,label])=><button className={filter===id?'selected':''} key={id} onClick={()=>setFilter(id)}>{label}</button>)}</div><span><i className="legend-dot"/> 출입구 <i className="legend-line"/> 연결 보행로</span></div>
        {mapError&&<div className="map-feedback" role="status">{mapError}<button onClick={()=>setMapError('')} aria-label="알림 닫기">×</button></div>}
      </main>
    </div>
    <footer className="page-footer"><b>DKU SafePath</b><span>더 가까운 캠퍼스, 모두를 위한 이동.</span><small>단국대학교 학생 프로젝트 · Prototype</small></footer>
    {about&&<div className="modal-backdrop" onClick={()=>setAbout(false)}><section role="dialog" aria-modal="true" aria-label="서비스 소개" className="about-dialog" onClick={e=>e.stopPropagation()}><button onClick={()=>setAbout(false)} aria-label="닫기">×</button><span className="eyebrow">ABOUT SAFEPATH</span><h2>모두에게 열린 캠퍼스를 위해.</h2><p>DKU SafePath는 학생과 보행약자의 이동을 돕는 캠퍼스 길찾기 프로젝트입니다. 사용자 제공 좌표와 팀이 작성한 연결 정보를 활용합니다.</p><p>등록된 실외·실내 통로와 층간 연결을 바탕으로 경로를 계산합니다. 실내 이동은 경로 목록에서 확인할 수 있어요.</p></section></div>}
  </div>;
}
