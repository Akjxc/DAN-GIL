import { routeExceptionLabel } from '../campusGraph';

function buildGuidance(route, names) {
  const steps = [];
  for (let i = 0; i < route.edges.length; i++) {
    const edge = route.edges[i];
    const exceptionLabel = routeExceptionLabel(edge);
    let endIndex = i + 1;
    if (edge.condition === 'elevator' || edge.condition === 'stair') {
      while (
        endIndex < route.edges.length &&
        route.edges[endIndex].condition === edge.condition &&
        routeExceptionLabel(route.edges[endIndex]) === exceptionLabel
      )
        endIndex++;
    }
    const destination = names[route.path[endIndex]];
    const last = endIndex === route.path.length - 1;
    const floor = destination?.floor;
    const floorLabel = floor == null ? '' : floor < 0 ? '지하 ' + Math.abs(floor) + '층' : floor + '층';
    const transport =
      edge.condition === 'elevator' ? '엘리베이터' : edge.condition === 'stair' ? '계단' : null;
    steps.push({
      label:
        exceptionLabel ||
        (last ? '도착' : transport || (edge.kind === 'indoorPath' ? '실내 이동' : '실외 이동')),
      highlightedException: Boolean(exceptionLabel),
      title: last
        ? destination.name + '에 도착합니다.'
        : transport && floorLabel
          ? transport + '로 ' + floorLabel + '까지 이동하세요.'
          : destination.name +
            (transport ? '에서 ' + transport + '를 이용하세요.' : ' 방향으로 이동하세요.'),
      detail:
        edge.condition === 'slope'
          ? '경사 구간'
          : !transport && !last && edge.kind === 'indoorPath'
            ? '연결된 복도를 따라 이동합니다.'
            : null,
    });
    i = endIndex - 1;
  }
  return steps;
}

export default function RoutePanel({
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
  routeNames,
  avoid,
  exceptionColor,
}) {
  return (
    <aside className="search-panel">
      <div className="panel-tabs" role="tablist" aria-label="길찾기 입력 방식">
        {[
          [
            'manual',
            '직접 입력',
            <svg
              width="19"
              height="19"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.7"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <rect x="3" y="5" width="13" height="14" rx="3" />
              <path d="M7 9h5M7 13h2M13 17l1-4 5.5-5.5a1.8 1.8 0 0 1 2.5 2.5L16.5 16l-3.5 1ZM18 9l2 2" />
            </svg>,
          ],
          ['chatbot', '챗봇', '✦'],
        ].map(([id, label, icon]) => (
          <button
            key={id}
            id={'tab-' + id}
            role="tab"
            aria-selected={panelMode === id}
            aria-controls={'panel-' + id}
            tabIndex={panelMode === id ? 0 : -1}
            onClick={() => setPanelMode(id)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                e.preventDefault();
                const next = id === 'manual' ? 'chatbot' : 'manual';
                setPanelMode(next);
                document.getElementById('tab-' + next)?.focus();
              }
            }}
          >
            <span aria-hidden="true">{icon}</span>
            {label}
          </button>
        ))}
      </div>
      <div
        id="panel-manual"
        className="manual-panel"
        role="tabpanel"
        aria-labelledby="tab-manual"
        hidden={panelMode !== 'manual'}
      >
        <div className="panel-title">
          <span className="mini-icon">
            <svg
              viewBox="0 0 28 28"
              width="29"
              height="29"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.7"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M22 11c0 6-8 12-8 12S6 17 6 11a8 8 0 1 1 16 0Z" />
              <circle cx="14" cy="11" r="2.8" />
              <path d="M7 23c-2 0-3 1-3 2h20c0-1-1-2-3-2" strokeOpacity=".3" />
            </svg>
          </span>
          <div>
            <h2>어디로 가시나요?</h2>
            <p>캠퍼스 안의 길을 연결합니다</p>
          </div>
        </div>
        <div className="location-fields">
          {[
            [start, onStartChange, '출발지', 'A'],
            [end, onEndChange, '도착지', 'B'],
          ].map(([value, onChange, label, letter]) => (
            <label className="place-field" key={letter}>
              <span className={`letter ${letter}`}>{letter}</span>
              <span>
                <small>{label}</small>
                <select
                  aria-label={label}
                  value={value}
                  disabled={!routePlaces.length}
                  onChange={(e) => onChange(e.target.value)}
                >
                  {routePlaces.map((n) => (
                    <option key={n.id} value={n.id}>
                      {n.name}
                    </option>
                  ))}
                </select>
              </span>
            </label>
          ))}
          <button className="swap" aria-label="출발지와 도착지 바꾸기" onClick={onSwap}>
            ⇅
          </button>
        </div>
        {placesError && (
          <p className="mode-warning" role="status">
            {placesError}
          </p>
        )}
      </div>
      {panelMode === 'chatbot' && (
        <section id="panel-chatbot" className="panel-chat" role="tabpanel" aria-labelledby="tab-chatbot">
          <div className="chat-intro">
            <span className="chat-intro-icon">✦</span>
            <h2>말로 찾는 캠퍼스의 길</h2>
            <p>
              출발지와 목적지를 알려주세요.
              <br />
              이동 조건까지 함께 안내할게요.
            </p>
          </div>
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
            {busy && (
              <div className="panel-message bot">
                <span className="bot-avatar">D</span>
                <p className="chat-typing">
                  경로를 확인하고 있어요<span>···</span>
                </p>
              </div>
            )}
            <div ref={chatBottomRef} />
          </div>
          <form className="panel-chat-form" onSubmit={send}>
            <label className="sr-only" htmlFor="panel-question">
              캠퍼스 길찾기 질문
            </label>
            <textarea
              id="panel-question"
              rows={2}
              placeholder="예: 정문에서 곰상까지 계단 없이"
              value={input}
              maxLength={4000}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  send(e);
                }
              }}
            />
            <button disabled={busy || !input.trim()} aria-label="질문 보내기">
              ↑
            </button>
          </form>
          <p className="chat-keyboard-hint">Enter로 전송 · Shift + Enter로 줄바꿈</p>
        </section>
      )}
      <div className="manual-panel shared-route-controls">
        {panelMode === 'manual' && (
          <>
            <h3 className="section-label">이동 방식</h3>
            <div className="mode-grid">
              {modes.map((m) => (
                <button
                  key={m.id}
                  style={{ '--mode-color': m.color }}
                  className={mode === m.id ? 'mode selected' : 'mode'}
                  onClick={() => onModeChange(m.id)}
                >
                  <span>{m.icon}</span>
                  <b>{m.name}</b>
                  <small>{m.sub}</small>
                </button>
              ))}
            </div>
            {mode === 'accessible' && (
              <p className="fine-print">
                휠체어 이용자를 위해 계단 구간을 제외하고 엘리베이터와 연결 통로를 이용합니다.
              </p>
            )}
            {mode === 'indoor' && (
              <p className="fine-print">
                실내 연결을 우선하고, 밖으로 나가야 하면 실외 이동 거리가 가장 짧은 길을 찾습니다.
              </p>
            )}
            <button className="search-button" disabled={routeBusy} onClick={search}>
              {routeBusy ? '경로 계산 중…' : '경로 찾기'} <span>↗</span>
            </button>
          </>
        )}
        {routeError && (
          <p className="mode-warning" role="alert">
            경로를 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.
          </p>
        )}
        <div className="results" aria-live="polite">
          {!searched ? (
            <div className="empty-result">
              <span>⌁</span>
              <b>다음 목적지를 정해보세요</b>
              <p>
                출발지와 도착지를 선택하면
                <br />
                이동 경로를 안내합니다.
              </p>
            </div>
          ) : !route ? (
            <p className="mode-warning">
              선택한 조건으로 이동할 수 있는 경로가 없습니다. 다른 출입구를 선택해 주세요.
            </p>
          ) : (
            <>
              <div className="result-heading">
                <b>{start === end ? '같은 장소입니다' : '추천 경로'}</b>
                <span>
                  {route.exception_notice
                    ? '대안 경로'
                    : route.source === 'chat'
                      ? '챗봇 경로'
                      : avoid
                        ? '계단 제외'
                        : '캠퍼스 길찾기'}
                </span>
              </div>
              {route.exception_notice && <p className="mode-warning">{route.exception_notice}</p>}
              <div className="journey-endpoints">
                <p>
                  <span className="letter">A</span>
                  {routeNames[start]?.name}
                </p>
                <div className="journey-connector" />
                <p>
                  <span className="letter B">B</span>
                  {routeNames[end]?.name}
                </p>
              </div>
              <div className="route-stats">
                {route.edges.some((e) => e.condition === 'stair') && (
                  <span>
                    계단 <b>{route.edges.filter((e) => e.condition === 'stair').length}구간</b>
                  </span>
                )}
                {route.edges.some((e) => e.condition === 'slope') && (
                  <span>
                    경사 <b>{route.edges.filter((e) => e.condition === 'slope').length}구간</b>
                  </span>
                )}
                {route.edges.some((e) => e.condition === 'elevator') && (
                  <span>
                    <b>엘리베이터 이용</b>
                  </span>
                )}
              </div>
            </>
          )}
        </div>
        {route && (
          <section className="walking-guide">
            <span className="eyebrow">단길 이동 안내</span>
            <h3>목적지까지 이렇게 이동하세요</h3>
            <ol>
              {buildGuidance(route, routeNames).map((step, index) => (
                <li key={index}>
                  <span className="guide-number">{String(index + 1).padStart(2, '0')}</span>
                  <div>
                    <small style={step.highlightedException ? { color: exceptionColor } : undefined}>
                      {step.label}
                    </small>
                    <b>{step.title}</b>
                    {step.detail && <p>{step.detail}</p>}
                  </div>
                </li>
              ))}
            </ol>
          </section>
        )}
      </div>
    </aside>
  );
}
