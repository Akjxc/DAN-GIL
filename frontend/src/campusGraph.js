import campus from '../../data/campus.json';
import {
  buildRouteSegments,
  buildRouteVisualModel,
  buildSegmentArrows,
  routeExceptionLabel,
  SVG_VIEWBOX,
  svgPosition,
} from './routeOverlay.js';

export const places = campus.nodes;
export const byId = Object.fromEntries(places.map((n) => [n.id, n]));
export const position = svgPosition;
export const links = campus.edges.map((e) => ({ ...e, available: e.available !== false }));

export {
  buildRouteSegments,
  buildRouteVisualModel,
  buildSegmentArrows,
  routeExceptionLabel,
  SVG_VIEWBOX,
};

export function routeMapSegments(nodes, edges) {
  return buildRouteSegments(nodes, edges);
}
