import { useEffect, useRef } from 'react';
import { formatFloor, getNodeBuildingId, hasCoordinates } from '../portals';

function buildEndpointAnchor(node, displayName) {
  if (!hasCoordinates(node)) return null;
  return {
    nodeId: node.id,
    name: displayName,
    kind: node.kind ?? null,
    floor: typeof node.floor === 'number' && Number.isFinite(node.floor) ? node.floor : null,
    latitude: node.latitude,
    longitude: node.longitude,
  };
}

export function buildTimelineItems(route, routeNames = {}) {
  if (!route || !Array.isArray(route.nodes) || route.nodes.length === 0) {
    return [];
  }

  const portals = Array.isArray(route.portals) ? route.portals : [];
  const startNode = route.nodes[0];
  const endNode = route.nodes.at(-1);
  const nameOf = (node) => routeNames[node.id]?.name || node.name || node.id;

  const makeEndpoint = (node, role) => {
    const label = nameOf(node);
    return {
      key: `endpoint-${role}-${node.id}`,
      kind: 'endpoint',
      role,
      label,
      anchor: buildEndpointAnchor(node, label),
    };
  };

  if (portals.length === 0) {
    if (route.nodes.length <= 1) return [];
    return [makeEndpoint(startNode, 'start'), makeEndpoint(endNode, 'end')];
  }

  const items = [];
  if (!getNodeBuildingId(startNode)) {
    items.push(makeEndpoint(startNode, 'start'));
  }
  for (const portal of portals) {
    items.push({ ...portal, kind: 'portal' });
  }
  if (route.nodes.length > 1 && !getNodeBuildingId(endNode)) {
    items.push(makeEndpoint(endNode, 'end'));
  }
  return items;
}

function floorSummary(portal) {
  const entry = formatFloor(portal.entryFloor);
  const exit = formatFloor(portal.exitFloor);
  if (entry && exit) {
    return entry === exit ? `(${entry})` : `${entry}→${exit}`;
  }
  if (entry || exit) {
    return `(${entry || exit})`;
  }
  return '';
}

function viaAriaLabel(via) {
  if (via === 'elevator') return '엘리베이터 이동';
  if (via === 'stair') return '계단 이동';
  if (via === 'slope') return '경사 이동';
  return '';
}

function ViaIcon({ via }) {
  if (via === 'elevator') {
    return (
      <span className="portal-via-badge elevator" aria-hidden="true">
        <svg width="11" height="11" viewBox="0 0 16 16" fill="none">
          <path
            d="M5.5 2.5v11M5.5 2.5L3.5 4.5M5.5 2.5l2 2M10.5 13.5v-11M10.5 13.5l-2-2M10.5 13.5l2-2"
            stroke="currentColor"
            strokeWidth="1.7"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </span>
    );
  }
  if (via === 'stair') {
    return (
      <span className="portal-via-badge stair" aria-hidden="true">
        <svg width="11" height="11" viewBox="0 0 16 16" fill="none">
          <path
            d="M2.5 12.5h3v-3h3v-3h3v-3h2"
            stroke="currentColor"
            strokeWidth="1.7"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </span>
    );
  }
  return null;
}

export default function PortalTimeline({ items, activeKey, onSelect }) {
  const buttonRefs = useRef(new Map());

  useEffect(() => {
    if (!activeKey) return;
    const node = buttonRefs.current.get(activeKey);
    node?.scrollIntoView({ behavior: 'smooth', inline: 'nearest', block: 'nearest' });
  }, [activeKey]);

  if (!items || items.length === 0) return null;

  const handleArrowMove = (event, index) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const nextIndex =
      event.key === 'ArrowRight'
        ? (index + 1) % items.length
        : (index - 1 + items.length) % items.length;
    const nextItem = items[nextIndex];
    buttonRefs.current.get(nextItem.key)?.focus();
    onSelect(nextItem);
  };

  return (
    <div className="portal-timeline-dock">
      <nav
        className="portal-timeline-track"
        aria-label="건물별 이동 타임라인"
        onWheel={(e) => {
          if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
            e.currentTarget.scrollLeft += e.deltaY;
          }
        }}
      >
        {items.map((item, index) => {
          const isActive = activeKey === item.key;
          const isPortal = item.kind === 'portal';
          const floors = isPortal ? floorSummary(item) : '';
          const viaText = isPortal ? viaAriaLabel(item.via) : '';
          const missingCoords = !item.anchor;

          const ariaLabel = isPortal
            ? [
                item.buildingName,
                floors.replace(/[()]/g, ''),
                viaText,
                missingCoords ? '좌표 정보 없음' : '',
              ]
                .filter(Boolean)
                .join(', ')
            : [
                item.label,
                item.role === 'start' ? '출발지' : '도착지',
                missingCoords ? '좌표 정보 없음' : '',
              ]
                .filter(Boolean)
                .join(', ');

          return (
            <div className="portal-timeline-step" key={item.key}>
              {index > 0 && (
                <span className="portal-timeline-arrow" aria-hidden="true">
                  →
                </span>
              )}
              <button
                ref={(el) => {
                  if (el) buttonRefs.current.set(item.key, el);
                  else buttonRefs.current.delete(item.key);
                }}
                type="button"
                className={[
                  'portal-chip',
                  isActive ? 'active' : '',
                  isPortal && item.via ? `via-${item.via}` : '',
                  missingCoords ? 'no-coords' : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
                aria-pressed={isActive}
                aria-label={ariaLabel}
                title={missingCoords ? '좌표 정보 없음' : undefined}
                onClick={() => onSelect(item)}
                onKeyDown={(e) => handleArrowMove(e, index)}
              >
                <span className="portal-chip-name">
                  {isPortal ? item.buildingName : item.label}
                </span>
                {isPortal && <ViaIcon via={item.via} />}
                {floors && <span className="portal-chip-floor">{floors}</span>}
              </button>
            </div>
          );
        })}
      </nav>
    </div>
  );
}
