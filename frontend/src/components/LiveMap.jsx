import { useEffect, useRef, useState } from 'react';
import { places } from '../campusGraph';
import { loadKakaoMapSdk } from '../services/mapService';

export default function LiveMap({
  route,
  start,
  end,
  showEntrances,
  filter,
  routeColor,
  exceptionColor,
  onPick,
  onError,
}) {
  const el = useRef(null);
  const [map, setMap] = useState(null);
  useEffect(() => {
    let cancelled = false;
    loadKakaoMapSdk()
      .then((m) => {
        if (cancelled) return;
        const instance = new m.Map(el.current, { center: new m.LatLng(37.3214, 127.1276), level: 3 });
        instance.addControl(new m.ZoomControl(), m.ControlPosition.RIGHT);
        setMap({ m, instance });
      })
      .catch(onError);
    return () => {
      cancelled = true;
    };
  }, []);
  useEffect(() => {
    if (!map) return;
    const { m, instance } = map;
    const overlays = [];
    const candidates = route ? route.nodes : places;
    candidates
      .filter((n) => Number.isFinite(n.latitude) && Number.isFinite(n.longitude))
      .filter(
        (n) =>
          [start, end].includes(n.id) ||
          (showEntrances &&
            (filter === 'all' ||
              (filter === 'entrance' ? n.kind === 'entrance' : n.kind === 'outdoorPath'))),
      )
      .forEach((n) => {
        const button = document.createElement('button');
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
        button.onclick = () => onPick(n.id);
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
    if (route?.mapSegments.length) {
      const bounds = new m.LatLngBounds();
      for (const { nodes, highlightedException } of route.mapSegments) {
        const path = nodes.map((n) => new m.LatLng(n.latitude, n.longitude));
        overlays.push(
          new m.Polyline({
            map: instance,
            path,
            strokeWeight: 6,
            strokeColor: highlightedException ? exceptionColor : routeColor,
            strokeOpacity: 1,
          }),
        );
        path.forEach((p) => bounds.extend(p));
      }
      instance.setBounds(bounds);
    }
    if (route) {
      const mappedNodes = route.nodes.filter(
        (n) => Number.isFinite(n.latitude) && Number.isFinite(n.longitude),
      );
      mappedNodes.slice(1, -1).forEach((node, index) => {
        const position = new m.LatLng(node.latitude, node.longitude);

        const marker = document.createElement('div');
        marker.className = 'route-turn-marker';
        const dot = document.createElement('span');
        dot.className = 'route-turn-dot';
        const label = document.createElement('button');
        label.className = 'route-turn-label';
        label.textContent = node.name;
        label.onclick = () => onPick(node.id);
        marker.append(dot, label);
        overlays.push(
          new m.CustomOverlay({
            map: instance,
            position,
            content: marker,
            xAnchor: 0,
            yAnchor: 0.5,
            zIndex: 12,
          }),
        );
      });
    }
    const resize = new ResizeObserver(() => instance.relayout());
    resize.observe(el.current);
    return () => {
      overlays.forEach((o) => o.setMap(null));
      resize.disconnect();
    };
  }, [map, route, start, end, showEntrances, filter, routeColor, exceptionColor, onPick]);
  return <div className="live-map" ref={el} />;
}
