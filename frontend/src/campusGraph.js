import campus from '../../data/campus.json';
import { buildBuildingAnchors } from './reports.js';
import {
  buildRouteSegments,
  buildRouteVisualModel,
  buildSegmentArrows,
  routeExceptionLabel,
  SVG_VIEWBOX,
  svgPosition,
} from './routeOverlay.js';

const dataModules = import.meta.glob('../../data/*.json', { eager: true });

const allNodesMap = new Map();
for (const mod of Object.values(dataModules)) {
  const list = Array.isArray(mod?.default?.nodes) ? mod.default.nodes : [];
  for (const node of list) {
    if (!node?.id) continue;
    allNodesMap.set(node.id, { ...allNodesMap.get(node.id), ...node });
  }
}

const allEdgesMap = new Map();
for (const mod of Object.values(dataModules)) {
  const list = Array.isArray(mod?.default?.edges) ? mod.default.edges : [];
  for (const edge of list) {
    if (!edge?.id || allEdgesMap.has(edge.id)) continue;
    allEdgesMap.set(edge.id, edge);
  }
}

export const allNodes = Array.from(allNodesMap.values());
export const allNodesById = Object.fromEntries(allNodesMap.entries());
export const allEdges = Array.from(allEdgesMap.values());
export const allEdgesById = Object.fromEntries(allEdgesMap.entries());
export const buildingAnchors = buildBuildingAnchors(allNodes);

export const allEdgeNames = Object.fromEntries(
  allEdges
    .filter((edge) => edge?.id && edge?.name)
    .map((edge) => [edge.id, edge.name]),
);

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
