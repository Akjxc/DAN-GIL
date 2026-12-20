import { useEffect, useRef, useState } from 'react';
import { places } from '../campusGraph';
import { isValidCoordinatePair, normalizeHeading } from '../location';
import { hasCoordinates } from '../portals';
import { buildRouteVisualModel, buildSegmentArrows } from '../routeOverlay';
import {
  countSegmentSelectedEdges,
  describeSegmentLabel,
  isSegmentSelected,
} from '../segmentSelection';
import { loadKakaoMapSdk } from '../services/mapService';

function placementAnchors(placement) {
  switch (placement) {
    case 'top':
      return { xAnchor: 0.5, yAnchor: 1, offsetStyle: 'transform:translateY(-14px);' };
    case 'bottom':
      return { xAnchor: 0.5, yAnchor: 0, offsetStyle: 'transform:translateY(14px);' };
    case 'right':
      return { xAnchor: 0, yAnchor: 0.5, offsetStyle: 'transform:translateX(14px);' };
    case 'left':
      return { xAnchor: 1, yAnchor: 0.5, offsetStyle: 'transform:translateX(-14px);' };
    case 'center':
    default:
      return { xAnchor: 0.5, yAnchor: 0.5, offsetStyle: '' };
  }
}

function createBadgeElement(badge, onBadgeClick) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = [
    'kakao-route-badge',
    `is-${badge.kind}`,
    badge.role === 'end' ? 'is-end' : '',
    badge.isActive ? 'is-active' : '',
  ]
    .filter(Boolean)
    .join(' ');
  button.dataset.badgeId = badge.id;
  button.setAttribute('aria-label', badge.subLabel ? `${badge.label}, ${badge.subLabel}` : badge.label);
  const { offsetStyle } = placementAnchors(badge.placement);
  if (offsetStyle) button.setAttribute('style', offsetStyle);

  if (badge.kind === 'endpoint') {
    const letter = document.createElement('span');
    letter.className = 'kakao-badge-letter';
    letter.textContent = badge.badgeLetter || 'A';
    const label = document.createElement('span');
    label.textContent = badge.label;
    button.append(letter, label);
  } else {
    if (badge.kind === 'floor-change' || badge.kind === 'portal-combined-elevator') {
      const icon = document.createElement('span');
      icon.className = 'kakao-badge-icon elevator';
      icon.setAttribute('aria-hidden', 'true');
      icon.innerHTML =
        '<svg width="10" height="10" viewBox="0 0 16 16" fill="none"><path d="M5.5 2.5v11M5.5 2.5L3.5 4.5M5.5 2.5l2 2M10.5 13.5v-11M10.5 13.5l-2-2M10.5 13.5l2-2" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>';
      button.appendChild(icon);
    } else if (badge.kind === 'entrance') {
      const icon = document.createElement('span');
      icon.className = 'kakao-badge-icon door';
      icon.setAttribute('aria-hidden', 'true');
      icon.innerHTML =
        '<svg width="10" height="10" viewBox="0 0 16 16" fill="none"><rect x="3" y="2" width="10" height="12" rx="1.5" stroke="currentColor" stroke-width="1.5"/><circle cx="10" cy="8" r="1" fill="currentColor"/></svg>';
      button.appendChild(icon);
    }
    const textWrap = document.createElement('span');
    textWrap.className = 'kakao-badge-text';
    const title = document.createElement('span');
    title.textContent = badge.label;
    textWrap.appendChild(title);
    if (badge.subLabel) {
      const sub = document.createElement('span');
      sub.className = 'kakao-badge-sub';
      sub.textContent = badge.subLabel;
      textWrap.appendChild(sub);
    }
    button.appendChild(textWrap);
  }

  button.onclick = () => onBadgeClick(badge);
  return button;
}

export default function LiveMap({
  isMobile,
  route,
  routeNames,
  edgeNames = {},
  activeItem,
  focusRequest,
  start,
  end,
  showEntrances,
  routeColor,
  exceptionColor,
  pendingExcludedIds = [],
  activeChooserSegmentId = null,
  blockMarkers = [],
  userLocation = null,
  locationTracking = false,
  locationNonce = 0,
  onPick,
  onPickBlockMarker,
  onSelectPortal,
  onSelectSegment,
  onError,
}) {
  const el = useRef(null);
  const fittedRouteRef = useRef(null);
  const overlaysRef = useRef([]);
  const locationOverlayRef = useRef(null);
  const listenersRef = useRef([]);
  const callbacksRef = useRef({ onPick, onPickBlockMarker, onSelectPortal, onSelectSegment, onError });
  callbacksRef.current = { onPick, onPickBlockMarker, onSelectPortal, onSelectSegment, onError };
  const [map, setMap] = useState(null);
  const [zoomLevel, setZoomLevel] = useState(3);

  useEffect(() => {
    let cancelled = false;
    let syncLevel = null;
    let mapInstance = null;
    let kakaoMaps = null;

    loadKakaoMapSdk()
      .then((m) => {
        if (cancelled || !el.current) return;
        const instance = new m.Map(el.current, { center: new m.LatLng(37.3214, 127.1276), level: 3 });
        kakaoMaps = m;
        mapInstance = instance;
        if (m.event?.addListener) {
          syncLevel = () => {
            const next = instance.getLevel();
            setZoomLevel((prev) => (prev === next ? prev : next));
          };
          m.event.addListener(instance, 'zoom_changed', syncLevel);
          m.event.addListener(instance, 'idle', syncLevel);
        }
        setZoomLevel(instance.getLevel());
        setMap({ m, instance });
      })
      .catch((error) => {
        if (!cancelled) callbacksRef.current.onError?.(error);
      });

    return () => {
      cancelled = true;
      if (kakaoMaps?.event?.removeListener && mapInstance && syncLevel) {
        kakaoMaps.event.removeListener(mapInstance, 'zoom_changed', syncLevel);
        kakaoMaps.event.removeListener(mapInstance, 'idle', syncLevel);
      }
    };
  }, []);

  useEffect(() => {
    if (!map || isMobile) return;
    const { m, instance } = map;
    const control = new m.ZoomControl();
    instance.addControl(control, m.ControlPosition.RIGHT);
    return () => instance.removeControl(control);
  }, [map, isMobile]);

  useEffect(() => {
    if (!map) return;
    if (!route) {
      fittedRouteRef.current = null;
      return;
    }
    if (fittedRouteRef.current === route) return;
    fittedRouteRef.current = route;

    const { m, instance } = map;
    if (route.mapSegments?.length) {
      const bounds = new m.LatLngBounds();
      for (const { nodes } of route.mapSegments) {
        nodes.forEach((n) => bounds.extend(new m.LatLng(n.latitude, n.longitude)));
      }
      instance.setBounds(bounds);
      setZoomLevel(instance.getLevel());
      return;
    }

    const firstMapped = route.nodes?.find((n) => hasCoordinates(n));
    if (firstMapped) {
      instance.setLevel(2);
      instance.setCenter(new m.LatLng(firstMapped.latitude, firstMapped.longitude));
      setZoomLevel(2);
    }
  }, [map, route]);

  useEffect(() => {
    if (!map || !hasCoordinates(focusRequest?.anchor)) return;
    const { m, instance } = map;
    const { latitude, longitude } = focusRequest.anchor;
    instance.setLevel(2);
    instance.panTo(new m.LatLng(latitude, longitude));
    setZoomLevel(2);
  }, [map, focusRequest]);

  useEffect(() => {
    if (locationOverlayRef.current) {
      locationOverlayRef.current.setMap(null);
      locationOverlayRef.current = null;
    }
    if (
      !map ||
      !locationTracking ||
      !userLocation ||
      !isValidCoordinatePair(userLocation.latitude, userLocation.longitude)
    ) {
      return undefined;
    }
    const { m, instance } = map;
    const validHeading = normalizeHeading(userLocation.heading);

    const wrap = document.createElement('div');
    wrap.className = 'kakao-user-location';
    wrap.dataset.testid = 'kakao-user-location';
    wrap.setAttribute('role', 'img');
    wrap.setAttribute(
      'aria-label',
      validHeading !== null ? `현재 위치 (방향 ${Math.round(validHeading)}도)` : '현재 위치',
    );

    if (validHeading !== null) {
      const headingEl = document.createElement('div');
      headingEl.className = 'kakao-user-heading';
      headingEl.dataset.testid = 'kakao-user-heading';
      headingEl.dataset.heading = String(validHeading);
      headingEl.style.transform = `translate(-50%, -50%) rotate(${validHeading}deg)`;
      headingEl.innerHTML =
        '<svg width="64" height="64" viewBox="-32 -32 64 64" aria-hidden="true"><path d="M0 0 L-12 -30 A32 32 0 0 1 12 -30 Z" fill="rgba(37, 99, 235, 0.30)"/></svg>';
      wrap.appendChild(headingEl);
    }

    const pulse = document.createElement('span');
    pulse.className = 'kakao-user-pulse';
    pulse.setAttribute('aria-hidden', 'true');

    const dot = document.createElement('span');
    dot.className = 'kakao-user-dot';
    dot.setAttribute('aria-hidden', 'true');

    wrap.append(pulse, dot);

    const overlay = new m.CustomOverlay({
      map: instance,
      position: new m.LatLng(userLocation.latitude, userLocation.longitude),
      content: wrap,
      xAnchor: 0.5,
      yAnchor: 0.5,
      zIndex: 35,
    });
    locationOverlayRef.current = overlay;

    return () => {
      overlay.setMap(null);
      if (locationOverlayRef.current === overlay) {
        locationOverlayRef.current = null;
      }
    };
  }, [map, locationTracking, userLocation]);

  useEffect(() => {
    if (
      !map ||
      !locationTracking ||
      locationNonce <= 0 ||
      !userLocation ||
      !isValidCoordinatePair(userLocation.latitude, userLocation.longitude)
    ) {
      return;
    }
    const { m, instance } = map;
    instance.panTo(new m.LatLng(userLocation.latitude, userLocation.longitude));
  }, [map, locationTracking, locationNonce, userLocation]);

  useEffect(() => {
    if (!map) return undefined;
    const { m, instance } = map;

    // Guarantee previous overlays and polyline listeners are cleared before rendering new ones.
    listenersRef.current.forEach(({ target, type, handler }) => {
      if (m.event?.removeListener) m.event.removeListener(target, type, handler);
    });
    listenersRef.current = [];
    overlaysRef.current.forEach((o) => o.setMap(null));
    overlaysRef.current = [];
    const overlays = [];
    const listeners = [];

    if (!route) {
      places
        .filter((n) => Number.isFinite(n.latitude) && Number.isFinite(n.longitude))
        .filter((n) => [start, end].includes(n.id) || showEntrances)
        .forEach((n) => {
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'live-pin';
          if (n.kind === 'outdoorPath' && ![start, end].includes(n.id)) {
            button.classList.add('junction-pin');
            const dot = document.createElement('span');
            dot.className = 'junction-dot';
            button.appendChild(dot);
          }
          const label = document.createElement('span');
          label.textContent = n.id === start ? 'A · ' + n.name : n.id === end ? 'B · ' + n.name : n.name;
          button.appendChild(label);
          button.onclick = () => callbacksRef.current.onPick?.(n.id);
          overlays.push(
            new m.CustomOverlay({
              map: instance,
              position: new m.LatLng(n.latitude, n.longitude),
              content: button,
              yAnchor: button.classList.contains('junction-pin') ? 0.5 : 1,
              xAnchor: button.classList.contains('junction-pin') ? 0 : 0.5,
              zIndex: [start, end].includes(n.id) ? 10 : 5,
            }),
          );
        });
    } else {
      const projection = typeof instance.getProjection === 'function' ? instance.getProjection() : null;
      const projectToScreen = (node) => {
        if (projection && typeof projection.containerPointFromCoords === 'function') {
          const pt = projection.containerPointFromCoords(new m.LatLng(node.latitude, node.longitude));
          if (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
            return { x: pt.x, y: pt.y };
          }
        }
        const metersPerPx = 0.45 * Math.pow(2, Math.max(0, (zoomLevel ?? 3) - 1));
        return {
          x: ((node.longitude - 127.125) * 88800) / metersPerPx,
          y: ((37.3235 - node.latitude) * 111000) / metersPerPx,
        };
      };

      const routeVisual = buildRouteVisualModel({
        route,
        startId: start,
        endId: end,
        activeItem,
        isZoomedIn: zoomLevel <= 2,
        showEntrances,
        projectToScreen,
        routeNames,
      });

      const segmentById = new Map(routeVisual.segments.map((seg) => [seg.id, seg]));
      for (const seg of routeVisual.segments) {
        const path = seg.nodes.map((n) => new m.LatLng(n.latitude, n.longitude));
        const isIndoor = seg.kind === 'indoor';
        const isPending = isSegmentSelected(seg, pendingExcludedIds);
        const isChooserOpen = activeChooserSegmentId === seg.id;
        const color = isPending || seg.highlightedException
          ? exceptionColor
          : isIndoor
            ? '#7c3aed'
            : routeColor;
        const casingColor = isPending
          ? '#fecaca'
          : isChooserOpen
            ? '#bfdbfe'
            : '#ffffff';
        const hitLine = new m.Polyline({
          map: instance,
          path,
          strokeWeight: isIndoor ? 18 : 20,
          strokeColor: color,
          strokeOpacity: 0.01,
          strokeStyle: 'solid',
          zIndex: 5,
        });
        if (m.event?.addListener && seg.edgeIds?.length) {
          const handleClick = () => callbacksRef.current.onSelectSegment?.(seg);
          m.event.addListener(hitLine, 'click', handleClick);
          listeners.push({ target: hitLine, type: 'click', handler: handleClick });
        }
        overlays.push(
          new m.Polyline({
            map: instance,
            path,
            strokeWeight: isPending ? (isIndoor ? 11 : 13) : isIndoor ? 8 : 10,
            strokeColor: casingColor,
            strokeOpacity: 0.94,
            strokeStyle: 'solid',
            zIndex: 2,
          }),
          new m.Polyline({
            map: instance,
            path,
            strokeWeight: isPending ? (isIndoor ? 5.5 : 7) : isIndoor ? 4.5 : 6,
            strokeColor: color,
            strokeOpacity: 0.96,
            strokeStyle: isIndoor ? 'shortdot' : 'solid',
            zIndex: 3,
          }),
          hitLine,
        );
      }

      const arrows = buildSegmentArrows(routeVisual.segments, projectToScreen, 18);
      const renderedTriggerSegments = new Set();
      for (const arrow of arrows) {
        const segId = arrow.id.replace(/-arrow-\d+$/, '');
        const seg = segmentById.get(segId);
        const isFirstForSegment = seg && seg.edgeIds?.length > 0 && !renderedTriggerSegments.has(segId);
        if (isFirstForSegment) renderedTriggerSegments.add(segId);

        const isPending = seg ? isSegmentSelected(seg, pendingExcludedIds) : false;
        const isChooserOpen = seg ? activeChooserSegmentId === seg.id : false;
        const arrowColor = isPending || arrow.highlightedException
          ? exceptionColor
          : arrow.kind === 'indoor'
            ? '#6d28d9'
            : routeColor;

        if (isFirstForSegment) {
          const trigger = document.createElement('button');
          trigger.type = 'button';
          trigger.className = [
            'kakao-route-arrow',
            'kakao-segment-trigger',
            isPending ? 'is-pending' : '',
            isChooserOpen ? 'is-chooser-open' : '',
          ]
            .filter(Boolean)
            .join(' ');
          const selectedCount = countSegmentSelectedEdges(seg, pendingExcludedIds);
          const segLabel = describeSegmentLabel(seg, route, edgeNames, routeNames);
          const statusText =
            seg.edgeIds.length > 1
              ? selectedCount > 0
                ? `${selectedCount}개 제외 선택됨 · 세부 구간 선택`
                : '세부 구간 선택'
              : isPending
                ? '제외 선택됨'
                : '제외 선택';
          trigger.setAttribute('aria-label', `${segLabel} (${statusText})`);
          if (seg.edgeIds.length === 1) {
            trigger.setAttribute('aria-pressed', String(isPending));
          } else {
            trigger.setAttribute('aria-expanded', String(isChooserOpen));
          }
          trigger.dataset.segmentId = seg.id;
          trigger.dataset.edgeIds = seg.edgeIds.join(',');
          trigger.innerHTML = `<svg width="10" height="10" viewBox="-6 -6 12 12" aria-hidden="true" style="transform:rotate(${arrow.angleDeg.toFixed(1)}deg)"><path d="M-3.5 -4 L4.5 0 L-3.5 4 L-1.5 0 Z" fill="${arrowColor}"/></svg>`;
          trigger.onclick = () => callbacksRef.current.onSelectSegment?.(seg);
          overlays.push(
            new m.CustomOverlay({
              map: instance,
              position: new m.LatLng(arrow.latitude, arrow.longitude),
              content: trigger,
              xAnchor: 0.5,
              yAnchor: 0.5,
              zIndex: isPending ? 12 : 8,
            }),
          );
        } else {
          const arrowEl = document.createElement('div');
          arrowEl.className = 'kakao-route-arrow';
          arrowEl.setAttribute('aria-hidden', 'true');
          arrowEl.innerHTML = `<svg width="10" height="10" viewBox="-6 -6 12 12" style="transform:rotate(${arrow.angleDeg.toFixed(1)}deg)"><path d="M-3.5 -4 L4.5 0 L-3.5 4 L-1.5 0 Z" fill="${arrowColor}"/></svg>`;
          overlays.push(
            new m.CustomOverlay({
              map: instance,
              position: new m.LatLng(arrow.latitude, arrow.longitude),
              content: arrowEl,
              xAnchor: 0.5,
              yAnchor: 0.5,
              zIndex: 6,
            }),
          );
        }
      }

      for (const seg of routeVisual.segments) {
        if (!seg.edgeIds?.length || renderedTriggerSegments.has(seg.id)) continue;
        const mapped = (seg.nodes || []).filter(hasCoordinates);
        if (mapped.length < 2) continue;
        const na = mapped[0];
        const nb = mapped.at(-1);
        const isPending = isSegmentSelected(seg, pendingExcludedIds);
        const isChooserOpen = activeChooserSegmentId === seg.id;
        const trigger = document.createElement('button');
        trigger.type = 'button';
        trigger.className = [
          'kakao-route-arrow',
          'kakao-segment-trigger',
          'is-compact',
          isPending ? 'is-pending' : '',
          isChooserOpen ? 'is-chooser-open' : '',
        ]
          .filter(Boolean)
          .join(' ');
        const selectedCount = countSegmentSelectedEdges(seg, pendingExcludedIds);
        const segLabel = describeSegmentLabel(seg, route, edgeNames, routeNames);
        const statusText =
          seg.edgeIds.length > 1
            ? selectedCount > 0
              ? `${selectedCount}개 제외 선택됨 · 세부 구간 선택`
              : '세부 구간 선택'
            : isPending
              ? '제외 선택됨'
              : '제외 선택';
        trigger.setAttribute('aria-label', `${segLabel} (${statusText})`);
        if (seg.edgeIds.length === 1) {
          trigger.setAttribute('aria-pressed', String(isPending));
        } else {
          trigger.setAttribute('aria-expanded', String(isChooserOpen));
        }
        trigger.dataset.segmentId = seg.id;
        trigger.dataset.edgeIds = seg.edgeIds.join(',');
        trigger.innerHTML = '<span class="kakao-segment-dot" aria-hidden="true"></span>';
        trigger.onclick = () => callbacksRef.current.onSelectSegment?.(seg);
        overlays.push(
          new m.CustomOverlay({
            map: instance,
            position: new m.LatLng((na.latitude + nb.latitude) / 2, (na.longitude + nb.longitude) / 2),
            content: trigger,
            xAnchor: 0.5,
            yAnchor: 0.5,
            zIndex: isPending ? 12 : 8,
          }),
        );
      }

      if (activeItem?.kind === 'portal' && hasCoordinates(activeItem.anchor)) {
        const wrap = document.createElement('div');
        wrap.className = 'portal-focus-overlay';
        wrap.setAttribute('style', 'transform:none;');
        const ring = document.createElement('span');
        ring.className = 'portal-focus-ring';
        wrap.appendChild(ring);
        overlays.push(
          new m.CustomOverlay({
            map: instance,
            position: new m.LatLng(activeItem.anchor.latitude, activeItem.anchor.longitude),
            content: wrap,
            xAnchor: 0.5,
            yAnchor: 0.5,
            zIndex: 7,
          }),
        );
      }

      const routeNodeButtons = [
        ...routeVisual.junctions.map((j) => ({
          ...j,
          nodeRole: j.kind === 'entrance' ? 'entrance' : 'junction',
        })),
        ...[route.nodes[0], route.nodes.at(-1)]
          .filter((n, idx, arr) => n && hasCoordinates(n) && (idx === 0 || n.id !== arr[0].id))
          .map((n) => ({
            ...n,
            nodeRole: n.id === start ? 'start' : 'end',
          })),
      ];

      for (const node of routeNodeButtons) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = [
          'kakao-route-node',
          node.nodeRole === 'entrance'
            ? 'is-entrance'
            : node.nodeRole === 'start' || node.nodeRole === 'end'
              ? 'is-endpoint'
              : 'is-junction',
          node.nodeRole === 'end' ? 'is-end' : '',
        ]
          .filter(Boolean)
          .join(' ');
        const floorSuffix = node.floor != null ? ` (${node.floor}층)` : '';
        const rolePrefix =
          node.nodeRole === 'start' ? '출발지 ' : node.nodeRole === 'end' ? '도착지 ' : '';
        btn.setAttribute('aria-label', `${rolePrefix}${node.name}${floorSuffix}`);
        btn.onclick = () => callbacksRef.current.onPick?.(node.id);

        const dot = document.createElement('span');
        dot.className = 'kakao-route-node-dot';
        const tip = document.createElement('span');
        tip.className = 'kakao-node-tooltip';
        tip.textContent = `${node.name}${node.floor != null ? ` (${node.floor}F)` : ''}`;
        btn.append(dot, tip);

        overlays.push(
          new m.CustomOverlay({
            map: instance,
            position: new m.LatLng(node.latitude, node.longitude),
            content: btn,
            xAnchor: 0.5,
            yAnchor: 0.5,
            zIndex: node.nodeRole === 'start' || node.nodeRole === 'end' ? 14 : 9,
          }),
        );
      }

      for (const badge of routeVisual.badges) {
        const { xAnchor, yAnchor } = placementAnchors(badge.placement);
        const badgeEl = createBadgeElement(badge, (clicked) => {
          if (
            clicked.portalKey &&
            callbacksRef.current.onSelectPortal &&
            (clicked.kind === 'floor-change' || clicked.kind === 'portal-combined-elevator')
          ) {
            callbacksRef.current.onSelectPortal(clicked.portalKey);
            return;
          }
          if (clicked.nodeId) callbacksRef.current.onPick?.(clicked.nodeId);
        });
        overlays.push(
          new m.CustomOverlay({
            map: instance,
            position: new m.LatLng(badge.coordNode.latitude, badge.coordNode.longitude),
            content: badgeEl,
            xAnchor,
            yAnchor,
            zIndex: badge.isActive ? 24 : badge.kind === 'endpoint' ? 22 : 16,
          }),
        );
      }
    }

    for (const marker of blockMarkers) {
      if (!Number.isFinite(marker.latitude) || !Number.isFinite(marker.longitude)) continue;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = [
        'kakao-block-marker',
        marker.isBuildingLevel ? 'is-building-level' : '',
        marker.count > 1 ? 'is-multi' : '',
        marker.isAdvisoryOnly ? 'is-advisory' : '',
      ]
        .filter(Boolean)
        .join(' ');
      btn.dataset.blockMarkerKey = marker.key;
      btn.dataset.buildingLevel = marker.isBuildingLevel ? 'true' : 'false';
      btn.dataset.targetIds = marker.items.map((i) => i.target_id).join(',');
      btn.dataset.markerPhase = marker.hasActive ? 'active' : 'advisory';
      btn.setAttribute('aria-label', marker.ariaLabel);

      const icon = document.createElement('span');
      icon.className = 'kakao-block-icon';
      icon.setAttribute('aria-hidden', 'true');
      icon.innerHTML =
        '<svg width="11" height="11" viewBox="0 0 16 16" fill="none"><path d="M8 2.2 14.2 13.2H1.8L8 2.2Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M8 6.1v3.3M8 11.4h.01" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';

      const textWrap = document.createElement('span');
      textWrap.className = 'kakao-block-text';
      const title = document.createElement('span');
      title.textContent = marker.shortLabel;
      textWrap.appendChild(title);
      if (marker.subLabel) {
        const sub = document.createElement('span');
        sub.className = 'kakao-block-sub';
        sub.textContent = marker.subLabel;
        textWrap.appendChild(sub);
      }

      btn.append(icon, textWrap);
      btn.onclick = () => callbacksRef.current.onPickBlockMarker?.(marker);
      overlays.push(
        new m.CustomOverlay({
          map: instance,
          position: new m.LatLng(marker.latitude, marker.longitude),
          content: btn,
          xAnchor: 0.5,
          yAnchor: 1,
          zIndex: 30,
        }),
      );
    }

    overlaysRef.current = overlays;
    listenersRef.current = listeners;
    const resize = new ResizeObserver(() => instance.relayout());
    if (el.current) resize.observe(el.current);
    return () => {
      listeners.forEach(({ target, type, handler }) => {
        if (m.event?.removeListener) m.event.removeListener(target, type, handler);
      });
      listenersRef.current = [];
      overlays.forEach((o) => o.setMap(null));
      overlaysRef.current = [];
      resize.disconnect();
    };
  }, [
    map,
    route,
    routeNames,
    edgeNames,
    activeItem,
    zoomLevel,
    start,
    end,
    showEntrances,
    routeColor,
    exceptionColor,
    pendingExcludedIds,
    activeChooserSegmentId,
    blockMarkers,
  ]);

  return <div className="live-map" ref={el} />;
}
