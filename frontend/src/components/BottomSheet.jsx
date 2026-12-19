import { useLayoutEffect, useRef, useState } from 'react';
import {
  clampDragHeightPx,
  cycleSnap,
  getNextSnap,
  getSheetHeightPx,
  normalizeSnap,
  resolveSnapFromDrag,
  SNAP_LABELS,
  SNAP_STATES,
} from '../bottomSheet';

export default function BottomSheet({
  isMobile,
  snap = 'default',
  onSnapChange,
  viewportHeight = 800,
  isLandscape = false,
  keyboardOpen = false,
  summaryText = '',
  topSlot = null,
  children,
}) {
  const hidden = isMobile && snap === null;
  const safeSnap = normalizeSnap(snap);
  const hasTopSlot = Boolean(topSlot);
  const [dragHeightPx, setDragHeightPx] = useState(null);
  const [measuredHeaderPx, setMeasuredHeaderPx] = useState(0);
  const dragRef = useRef(null);
  const headerRef = useRef(null);

  useLayoutEffect(() => {
    if (!isMobile || hidden || !headerRef.current) {
      dragRef.current = null;
      setDragHeightPx(null);
      setMeasuredHeaderPx(0);
      return undefined;
    }
    const el = headerRef.current;
    const measure = () => {
      const next = Math.ceil(el.scrollHeight || el.getBoundingClientRect().height || 0);
      setMeasuredHeaderPx((prev) => (prev === next ? prev : next));
    };
    measure();
    if (typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(measure);
      ro.observe(el);
      return () => ro.disconnect();
    }
    return undefined;
  }, [isMobile, hidden, hasTopSlot, isLandscape, viewportHeight]);

  const topSlotExtraPx =
    hasTopSlot && measuredHeaderPx > 0
      ? Math.max(0, measuredHeaderPx - (isLandscape ? 82 : 104) - 44 + 8)
      : 0;
  const baseTargetHeightPx = getSheetHeightPx(safeSnap, viewportHeight, {
    isLandscape,
    keyboardOpen,
    hasTopSlot,
    topSlotExtraPx,
  });
  const maxAllowedPx = Math.max(180, (Number.isFinite(viewportHeight) ? viewportHeight : 800) - (isLandscape ? 58 : 72));
  const targetHeightPx =
    safeSnap === 'collapsed' && measuredHeaderPx > 0
      ? Math.min(maxAllowedPx, Math.max(baseTargetHeightPx, measuredHeaderPx + 8))
      : baseTargetHeightPx;
  const activeHeightPx = dragHeightPx ?? targetHeightPx;
  const isDragging = dragHeightPx !== null;

  function handlePointerDown(event) {
    if (!isMobile) return;
    // Do not hijack clicks on the explicit snap buttons inside the header
    if (event.target.closest('.bottom-sheet-snap-controls')) return;
    event.stopPropagation();
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId);
    } catch {
      // ignore synthetic events without active pointerId
    }
    dragRef.current = {
      pointerId: event.pointerId,
      startY: event.clientY,
      startTime: performance.now(),
      startHeight: targetHeightPx,
      startSnap: safeSnap,
      moved: false,
    };
  }

  function handlePointerMove(event) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    event.stopPropagation();
    const deltaY = event.clientY - drag.startY;
    if (Math.abs(deltaY) > 4) {
      drag.moved = true;
    }
    if (drag.moved) {
      const nextHeight = clampDragHeightPx(drag.startHeight - deltaY, viewportHeight, {
        isLandscape,
      });
      setDragHeightPx(nextHeight);
    }
  }

  function finishDrag(event, cancelled = false) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    event.stopPropagation();
    try {
      event.currentTarget.releasePointerCapture?.(event.pointerId);
    } catch {
      // ignore
    }
    setDragHeightPx(null);

    if (cancelled || !drag.moved) return;
    const deltaY = event.clientY - drag.startY;
    const elapsedMs = Math.max(16, performance.now() - drag.startTime);
    const velocityY = deltaY / elapsedMs;
    const nextSnap = resolveSnapFromDrag({
      startSnap: drag.startSnap,
      deltaY,
      velocityY,
      viewportHeight,
    });
    if (nextSnap !== safeSnap) {
      onSnapChange?.(nextSnap);
    }
  }

  function handleHandleKeyDown(event) {
    if (!isMobile) return;
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      onSnapChange?.(getNextSnap(safeSnap, 'up'));
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      onSnapChange?.(getNextSnap(safeSnap, 'down'));
    } else if (event.key === 'Escape') {
      event.preventDefault();
      onSnapChange?.(null);
    }
  }

  const shellClass = isMobile
    ? [
        'bottom-sheet-shell',
        'is-mobile',
        `snap-${safeSnap}`,
        isDragging ? 'is-dragging' : '',
        keyboardOpen ? 'is-keyboard-open' : '',
      ]
        .filter(Boolean)
        .join(' ')
    : 'bottom-sheet-shell is-desktop';

  return (
    <div
      className={shellClass}
      id={isMobile ? 'mobile-route-sheet' : undefined}
      hidden={hidden}
      role={isMobile ? 'region' : undefined}
      aria-label={isMobile ? '경로 안내 및 챗봇 하단 시트' : undefined}
      data-sheet-snap={isMobile ? safeSnap : undefined}
      style={isMobile ? { height: `${activeHeightPx}px` } : undefined}
    >
      {isMobile && (
        <div
          ref={headerRef}
          className="bottom-sheet-header"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={(event) => finishDrag(event, false)}
          onPointerCancel={(event) => finishDrag(event, true)}
        >
          <button
            type="button"
            className="bottom-sheet-handle-btn"
            aria-label={`하단 시트 크기 조절 (현재 ${SNAP_LABELS[safeSnap]})`}
            aria-expanded={safeSnap !== 'collapsed'}
            aria-controls="mobile-sheet-body"
            onClick={() => onSnapChange?.(cycleSnap(safeSnap))}
            onKeyDown={handleHandleKeyDown}
          >
            <span className="bottom-sheet-pill" aria-hidden="true" />
          </button>

          <div className="bottom-sheet-bar-row">
            <span className="bottom-sheet-summary">{summaryText || '길찾기 · 브리핑 · 챗봇'}</span>
            <div className="bottom-sheet-snap-controls" role="group" aria-label="시트 높이 선택">
              {SNAP_STATES.map((state) => (
                <button
                  key={state}
                  type="button"
                  data-snap-btn={state}
                  className={`sheet-snap-btn${safeSnap === state ? ' active' : ''}`}
                  aria-pressed={safeSnap === state}
                  aria-label={`시트 ${SNAP_LABELS[state]}`}
                  onClick={() => onSnapChange?.(state)}
                >
                  {SNAP_LABELS[state]}
                </button>
              ))}
              <button
                type="button"
                className="sheet-snap-btn sheet-close-btn"
                aria-label="경로 탐색창 닫기"
                onClick={() => onSnapChange?.(null)}
              >
                ×
              </button>
            </div>
          </div>

          {topSlot && <div className="bottom-sheet-top-slot">{topSlot}</div>}
        </div>
      )}

      <div id={isMobile ? 'mobile-sheet-body' : undefined} className="bottom-sheet-body">
        {children}
      </div>
    </div>
  );
}
