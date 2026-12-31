import { pointsBounds } from './geometry.js';

/**
 * The fog of Nik's Simple Fog, which the GM reveals by hand. It is stored in the scene's flags:
 * `{ enabled, config, levels: { [levelId]: { [key]: { m: 1 reveals | 0 covers, s: [shape, …] } } } }`.
 * Sorting the keys (a number of 6 digits, "x" and a random part) gives the order; the newest change wins, and what
 * nothing reveals is covered. A shape is one of
 *   { t: "a" }                       the whole scene
 *   { t: "l", r, p: [x, y, …] }      a line with round ends, r = half its width
 *   { t: "p", p: [x, y, …], r? }     a polygon, optionally grown by r on all sides
 *   { t: "r", p: [x, y, w, h] }      a rectangle
 *   { t: "e", p: [x, y, rx, ry] }    an ellipse around x, y
 * in whole pixels from the top-left corner of the scene rectangle.
 *
 * Simple Fog scales its shapes itself only for updates with `options.autoReposition`, which this module never sets.
 */

export const FOG_ID = 'niks-simple-fog';

/** How far in pixels a polygon may be off the curve it stands for. */
const CURVE_TOLERANCE = 0.5;

/** Differences in pixels that come from rounding scene sizes. */
const ROUNDING = 2;

/** @typedef {{t: string, p?: number[], r?: number}} FogShape */
/** @typedef {{m: 0|1, s: FogShape[]}} FogEntry */
/** @typedef {{x: number, y: number, width: number, height: number}} Rect */

/** A scene's fog data, or undefined. */
export const getFog = scene => scene._source.flags?.[FOG_ID];

const box = (x, y, width, height) => ({ x, y, width, height });

/* -------------------------------------------- */
/*  Shapes                                      */
/* -------------------------------------------- */

/**
 * Bounds of a shape other than the whole scene.
 * @param {FogShape} shape
 * @returns {Rect}
 */
function fogBounds({ t, p, r = 0 }) {
  if ( t === 'r' ) return box(...p);
  if ( t === 'e' ) return box(p[0] - p[2], p[1] - p[3], 2 * p[2], 2 * p[3]);
  const b = pointsBounds(p.filter((_, i) => !(i % 2)), p.filter((_, i) => i % 2));
  return box(b.x - r, b.y - r, b.width + (2 * r), b.height + (2 * r));
}

const isInside = (b, limit) => (b.x >= limit.x) && (b.y >= limit.y)
  && (b.x + b.width <= limit.x + limit.width) && (b.y + b.height <= limit.y + limit.height);

const overlaps = (a, b) => (a.x < b.x + b.width) && (a.y < b.y + b.height)
  && (a.x + a.width > b.x) && (a.y + a.height > b.y);

/** Number of points for a curve of this radius. A multiple of 4, so it reaches its bounds. */
function curvePoints(radius) {
  if ( radius <= 1 ) return 8;
  return Math.max(8, 4 * Math.ceil(Math.PI / Math.acos(1 - (CURVE_TOLERANCE / radius)) / 4));
}

/**
 * Points of an ellipse given by its center and two half axes, which don't have to be horizontal and vertical.
 * @returns {number[]}
 */
function ellipsePoints(cx, cy, ax, ay, bx, by) {
  const n = curvePoints(Math.max(Math.hypot(ax, ay), Math.hypot(bx, by)));
  return Array.from({ length: n }, (_, i) => {
    const a = 2 * Math.PI * i / n;
    return [cx + (ax * Math.cos(a)) + (bx * Math.sin(a)), cy + (ay * Math.cos(a)) + (by * Math.sin(a))];
  }).flat();
}

/**
 * Map a fog shape. Rectangles and ellipses become polygons when they no longer line up with the axes.
 * @param {FogShape} shape
 * @param {(x: number, y: number) => {x: number, y: number}} mapPoint   Both from and to scene corner coordinates.
 * @param {number} [scale=1]    Factor for the width of lines.
 * @returns {FogShape}          In whole pixels. "Everything" and unknown shapes are returned as they are.
 */
export function mapFogShape(shape, mapPoint, scale = 1) {
  const { t, p, r } = shape;
  const at = (x, y) => {
    const m = mapPoint(x, y);
    return [m.x, m.y];
  };
  const isZero = n => Math.abs(n) < 1e-6;
  switch ( t ) {
    case 'r': {
      const [x, y, w, h] = p;
      const corners = [at(x, y), at(x + w, y), at(x + w, y + h), at(x, y + h)];
      const [dx, dy] = [corners[1][0] - corners[0][0], corners[1][1] - corners[0][1]];
      const points = corners.flat().map(Math.round);
      if ( !isZero(dx) && !isZero(dy) ) return { t: 'p', p: points };
      const b = fogBounds({ t: 'p', p: points });
      return { t: 'r', p: [b.x, b.y, b.width, b.height] };
    }
    case 'e': {
      const [cx, cy] = at(p[0], p[1]);
      const [ax, ay] = at(p[0] + p[2], p[1]).map((n, i) => n - [cx, cy][i]);
      const [bx, by] = at(p[0], p[1] + p[3]).map((n, i) => n - [cx, cy][i]);
      if ( isZero(ay) && isZero(bx) ) return { t: 'e', p: [cx, cy, Math.abs(ax), Math.abs(by)].map(Math.round) };
      if ( isZero(ax) && isZero(by) ) return { t: 'e', p: [cx, cy, Math.abs(bx), Math.abs(ay)].map(Math.round) };
      return { t: 'p', p: ellipsePoints(cx, cy, ax, ay, bx, by).map(Math.round) };
    }
    case 'l':
    case 'p': {
      const points = [];
      for ( let i = 0; i < p.length; i += 2 ) points.push(...at(p[i], p[i + 1]).map(Math.round));
      const mapped = { ...shape, p: points };
      if ( r ) mapped.r = Math.max(1, Math.round(r * scale));
      return mapped;
    }
    default:
      return shape;
  }
}

/* -------------------------------------------- */
/*  Clipping                                    */
/* -------------------------------------------- */

/** The part of a polygon inside a rectangle, or an empty list. (Sutherland–Hodgman clipping) */
function clipPolygon(p, limit) {
  const edges = [[0, limit.x, 1], [0, limit.x + limit.width, -1], [1, limit.y, 1], [1, limit.y + limit.height, -1]];
  for ( const [axis, edge, sign] of edges ) {
    const result = [];
    for ( let i = 0; i < p.length; i += 2 ) {
      const j = (i || p.length) - 2;
      const from = (p[j + axis] - edge) * sign;
      const to = (p[i + axis] - edge) * sign;
      if ( (from >= 0) !== (to >= 0) ) {
        const f = from / (from - to);
        result.push(p[j] + (f * (p[i] - p[j])), p[j + 1] + (f * (p[i + 1] - p[j + 1])));
      }
      if ( to >= 0 ) result.push(p[i], p[i + 1]);
    }
    p = result;
  }
  return p;
}

/** The outline of a line segment with round ends. */
function segmentPoints(x0, y0, x1, y1, r) {
  const n = curvePoints(r) / 2;
  const start = Math.atan2(y1 - y0, x1 - x0) - (Math.PI / 2);
  const points = [];
  for ( const [x, y, from] of [[x1, y1, start], [x0, y0, start + Math.PI]] ) {
    for ( let i = 0; i <= n; i++ ) {
      const a = from + (Math.PI * i / n);
      points.push(x + (r * Math.cos(a)), y + (r * Math.sin(a)));
    }
  }
  return points;
}

/**
 * The part of a fog shape inside a rectangle. Lines keep the segments that lie inside; those that cross the edge
 * become polygons.
 * @param {FogShape} shape    Any shape but "everything".
 * @param {Rect} limit        In whole pixels.
 * @returns {FogShape[]}
 */
export function clipFogShape(shape, limit) {
  const { t, p, r = 0 } = shape;
  const bounds = fogBounds(shape);
  if ( isInside(bounds, limit) ) return [shape];
  if ( !overlaps(bounds, limit) ) return [];
  if ( t === 'r' ) {
    const x = Math.max(p[0], limit.x);
    const y = Math.max(p[1], limit.y);
    return [{ t, p: [x, y, Math.min(p[0] + p[2], limit.x + limit.width) - x,
      Math.min(p[1] + p[3], limit.y + limit.height) - y] }];
  }

  const shapes = [];
  const addPolygon = points => {
    const clipped = clipPolygon(points, limit).map(Math.round);
    if ( clipped.length >= 6 ) shapes.push({ t: 'p', p: clipped });
  };
  if ( t === 'e' ) addPolygon(ellipsePoints(p[0], p[1], p[2], 0, 0, p[3]));
  if ( t === 'p' ) addPolygon(p);
  if ( !(r > 0) ) return shapes;

  // The line itself, or the outline that a polygon is grown by
  const points = t === 'p' ? [...p, p[0], p[1]] : p.length === 2 ? [...p, ...p] : p;
  let line = null;
  for ( let i = 2; i < points.length; i += 2 ) {
    const segment = points.slice(i - 2, i + 2);
    const b = fogBounds({ t: 'l', p: segment, r });
    if ( isInside(b, limit) ) {
      if ( line ) line.p.push(points[i], points[i + 1]);
      else shapes.push(line = { t: 'l', r, p: segment });
      continue;
    }
    line = null;
    if ( overlaps(b, limit) ) addPolygon(segmentPoints(...segment, r));
  }
  return shapes;
}

/* -------------------------------------------- */
/*  Scenes                                      */
/* -------------------------------------------- */

const sortedEntries = entries => Object.entries(entries ?? {}).filter(([, entry]) => Array.isArray(entry?.s))
  .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

/**
 * Move the fog of all Levels of a scene with a plan.
 *
 * Fog drawn beyond the edge of the scene shows nothing there. When the plan adds space, that would suddenly count, so
 * the fog is cut at the old edge first: added space starts covered. "Everything" then means the old scene, too.
 * Fog that ends up outside the new scene is left out.
 * @param {Scene} scene
 * @param {TransformPlan} plan
 * @returns {Record<string, [string, FogEntry][]>}    Keys and changes by Level id, oldest first.
 */
function mapFogLevels(scene, plan) {
  const from = scene.dimensions.sceneRect;
  const to = plan.rect;
  const mapPoint = (x, y) => {
    const m = plan.mapPoint(x + from.x, y + from.y);
    return { x: m.x - to.x, y: m.y - to.y };
  };
  const rect = box(0, 0, to.width, to.height);

  // Does the old scene cover all of the new one?
  const limit = box(0, 0, from.width, from.height);
  const frame = mapFogShape({ t: 'r', p: [0, 0, from.width, from.height] }, mapPoint);
  const b = fogBounds(frame);
  const grown = box(b.x - ROUNDING, b.y - ROUNDING, b.width + (2 * ROUNDING), b.height + (2 * ROUNDING));
  const hasNewSpace = (frame.t !== 'r') || !isInside(rect, grown);

  const mapShapes = shape => {
    if ( shape.t === 'a' ) return [hasNewSpace ? frame : shape];
    if ( !Array.isArray(shape.p) || !['l', 'p', 'r', 'e'].includes(shape.t) ) return [shape];
    return (hasNewSpace ? clipFogShape(shape, limit) : [shape])
      .map(s => mapFogShape(s, mapPoint, plan.scale ?? 1))
      .filter(s => overlaps(fogBounds(s), rect));
  };
  const levels = {};
  for ( const [levelId, entries] of Object.entries(getFog(scene)?.levels ?? {}) ) {
    levels[levelId] = sortedEntries(entries).map(([key, { m, s }]) => [key, { m, s: s.flatMap(mapShapes) }])
      .filter(([, entry]) => entry.s.length);
  }
  return levels;
}

/**
 * The fog of a scene after a plan. An attached scene's fog comes along if the fog of both scenes is on. Without its
 * own fog, the attached map starts covered.
 * @param {Scene} scene
 * @param {TransformPlan} plan
 * @param {Map<string, string>} [levelIds]    The Levels that those of an attached scene end up on.
 * @returns {{levels: Record<string, Record<string, FogEntry>>|null, attachedFogLost: boolean}}
 *   The new `levels` data, or null if the scene has no fog, and whether an attached scene's fog is left behind.
 */
export function buildFog(scene, plan, levelIds) {
  const fog = getFog(scene);
  const other = plan.source?.scene;
  const attachedFog = !!other && !!getFog(other)?.enabled;
  if ( !fog?.levels && !(fog?.enabled && attachedFog) ) return { levels: null, attachedFogLost: attachedFog };

  const levels = mapFogLevels(scene, plan);
  if ( attachedFog && fog.enabled ) {
    for ( const [otherId, entries] of Object.entries(mapFogLevels(other, plan.source.plan)) ) {
      const id = levelIds.get(otherId);
      if ( !id ) continue;
      const list = levels[id] ??= [];
      let n = Number.parseInt(list.at(-1)?.[0], 10) || 0;
      for ( const [, entry] of entries ) {
        list.push([`${String(++n).padStart(6, '0')}x${foundry.utils.randomID(6)}`, entry]);
      }
    }
  }
  return {
    levels: Object.fromEntries(Object.entries(levels).map(([id, list]) => [id, Object.fromEntries(list)])),
    attachedFogLost: attachedFog && !fog.enabled,
  };
}
