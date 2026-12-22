import { MODULE_ID, TransformError } from './config.js';

/**
 * Geometry shared by the transformations: turning angles, mapping footprints and Region shapes, bounds and clipping.
 * Nothing here reads or writes Documents.
 */

/**
 * Turn an angle of a placeable with the plan.
 * @param {TransformPlan} plan
 * @param {number} r                    The angle in degrees.
 * @param {"box"|"south"|"east"} kind   What the angle means: the rotation of a box that is symmetric along its axes
 *                                      (tiles, drawings, rectangles, ellipses), or a direction where 0° points
 *                                      south (tokens, lights) or east (cones, lines).
 * @returns {number}
 */
export function turn(plan, r, kind) {
  r ??= 0;
  const { mirror, angle } = plan;
  if ( !mirror ) return Math.normalizeDegrees(r + angle);
  if ( kind === 'box' ) return Math.normalizeDegrees(-r);
  const flipsToOpposite = (kind === 'south') === (mirror === 'y');
  return Math.normalizeDegrees(flipsToOpposite ? 180 - r : -r);
}

/**
 * Normalize a grid phase to the range (-size/2, size/2].
 * @param {number} phase
 * @param {number} size
 * @returns {number}
 */
export function normalizePhase(phase, size) {
  let n = ((phase % size) + size) % size;
  if ( n > (size / 2) ) n -= size;
  return n;
}

/**
 * Map a footprint given by its top-left corner and its size in grid spaces (tokens and token shapes).
 * The center is mapped, and width and height swap on a quarter turn.
 * @param {{x: number, y: number, width: number, height: number}} data
 * @param {TransformPlan} plan
 * @param {number} size     The grid size in pixels.
 * @returns {{x: number, y: number, width: number, height: number}}
 */
export function mapFootprint({ x, y, width, height }, plan, size) {
  const c = plan.mapPoint(x + (width * size / 2), y + (height * size / 2));
  if ( plan.angle % 180 ) [width, height] = [height, width];
  const newSize = size * (plan.scale ?? 1);
  return {
    x: Math.round(c.x - (width * newSize / 2)),
    y: Math.round(c.y - (height * newSize / 2)),
    width,
    height,
  };
}

/**
 * Map a Region shape. Shapes rotate around their origin; circles and rings have no rotation.
 * Pixel sizes scale with the grid; this includes grid-based shapes, whose sizes are in pixels too.
 * @param {object} shape        The shape source data.
 * @param {TransformPlan} plan
 * @param {BaseGrid} grid       The current grid.
 * @param {BaseGrid} newGrid    The grid after the transformation.
 * @returns {object}            The mapped shape source data.
 */
export function mapShape(shape, plan, grid, newGrid) {
  const { mapPoint, mirror } = plan;
  const k = plan.scale ?? 1;
  const s = foundry.utils.deepClone(shape);
  const scaleKeys = keys => {
    if ( k !== 1 ) for ( const key of keys ) s[key] *= k;
  };
  switch ( s.type ) {
    case 'rectangle':
      Object.assign(s, mapPoint(s.x, s.y));
      s.rotation = turn(plan, s.rotation, 'box');
      // Mirrored, the rectangle extends to the other side of its anchor
      if ( mirror === 'x' ) s.anchorX = 1 - (s.anchorX ?? 0);
      else if ( mirror === 'y' ) s.anchorY = 1 - (s.anchorY ?? 0);
      scaleKeys(['width', 'height']);
      break;
    case 'ellipse':
      Object.assign(s, mapPoint(s.x, s.y));
      s.rotation = turn(plan, s.rotation, 'box');
      scaleKeys(['radiusX', 'radiusY']);
      break;
    case 'cone':
    case 'line':
      Object.assign(s, mapPoint(s.x, s.y));
      s.rotation = turn(plan, s.rotation, 'east');
      scaleKeys(s.type === 'cone' ? ['radius'] : ['length', 'width']);
      break;
    case 'circle':
    case 'ring':
      Object.assign(s, mapPoint(s.x, s.y));
      scaleKeys(s.type === 'ring' ? ['radius', 'innerWidth', 'outerWidth'] : ['radius']);
      break;
    case 'emanation':
      s.base = mapShape(s.base, plan, grid, newGrid);
      scaleKeys(['radius']);
      break;
    case 'polygon':
      for ( let i = 0; i < s.points.length; i += 2 ) {
        const p = mapPoint(s.points[i], s.points[i + 1]);
        s.points[i] = p.x;
        s.points[i + 1] = p.y;
      }
      if ( s.origin ) s.origin = mapPoint(s.origin.x, s.origin.y);
      break;
    case 'token':
      Object.assign(s, mapFootprint(s, plan, grid.size));
      break;
    case 'grid':
      // Map the center of every grid space; the plans keep grid spaces aligned, so centers land on centers
      s.offsets = s.offsets.map(offset => {
        if ( typeof offset === 'string' ) {
          const [i, j] = offset.split('.').map(Number);
          offset = { i, j };
        }
        const c = grid.getCenterPoint(offset);
        const { i, j } = newGrid.getOffset(mapPoint(c.x, c.y));
        return { i, j };
      });
      if ( s.origin ) s.origin = mapPoint(s.origin.x, s.origin.y);
      break;
    default:
      throw new TransformError(game.i18n.format(`${MODULE_ID}.Warning.UnknownShape`, { type: s.type }));
  }
  return s;
}

/* -------------------------------------------- */
/*  Bounds                                      */
/* -------------------------------------------- */

/**
 * Axis-aligned bounds of a rotated box with the given anchor at (x, y).
 * @returns {{x: number, y: number, width: number, height: number}}
 */
export function frameBounds(x, y, width, height, anchorX, anchorY, rotation = 0) {
  const a = Math.toRadians(rotation ?? 0);
  const cos = Math.cos(a);
  const sin = Math.sin(a);
  const xs = [];
  const ys = [];
  for ( const [u, v] of [[0, 0], [1, 0], [0, 1], [1, 1]] ) {
    const ox = (u - anchorX) * width;
    const oy = (v - anchorY) * height;
    xs.push(x + (ox * cos) - (oy * sin));
    ys.push(y + (ox * sin) + (oy * cos));
  }
  return pointsBounds(xs, ys);
}

/** Bounds of a set of points. */
export function pointsBounds(xs, ys) {
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

/** Bounds around a circle. */
export function circleBounds(x, y, r) {
  return { x: x - r, y: y - r, width: 2 * r, height: 2 * r };
}

/** Bounds of several bounds. */
export function unionBounds(list) {
  return pointsBounds(list.flatMap(b => [b.x, b.x + b.width]), list.flatMap(b => [b.y, b.y + b.height]));
}

/**
 * Rough bounds of a mapped Region shape, large enough to contain it.
 * @param {object} s
 * @param {BaseGrid} grid       The grid the shape is on.
 * @param {number} size         The grid size in pixels.
 * @returns {{x: number, y: number, width: number, height: number}|null}
 */
export function shapeBounds(s, grid, size) {
  switch ( s.type ) {
    case 'rectangle': return frameBounds(s.x, s.y, s.width, s.height, s.anchorX ?? 0, s.anchorY ?? 0, s.rotation);
    case 'ellipse': return circleBounds(s.x, s.y, Math.max(s.radiusX, s.radiusY));
    case 'circle':
    case 'cone': return circleBounds(s.x, s.y, s.radius);
    case 'ring': return circleBounds(s.x, s.y, s.radius + (s.outerWidth ?? 0));
    case 'line': return circleBounds(s.x, s.y, s.length + s.width);
    case 'emanation': {
      const b = shapeBounds(s.base, grid, size);
      return b && { x: b.x - s.radius, y: b.y - s.radius, width: b.width + (2 * s.radius), height: b.height + (2 * s.radius) };
    }
    case 'polygon': return pointsBounds(s.points.filter((_, i) => !(i % 2)), s.points.filter((_, i) => i % 2));
    case 'token': return { x: s.x, y: s.y, width: s.width * size, height: s.height * size };
    case 'grid': {
      if ( !s.offsets.length ) return null;
      const centers = s.offsets.map(o => grid.getCenterPoint(o));
      const b = pointsBounds(centers.map(c => c.x), centers.map(c => c.y));
      return { x: b.x - (size / 2), y: b.y - (size / 2), width: b.width + size, height: b.height + size };
    }
    default: return null;
  }
}

/**
 * Do two rectangles overlap? Boxes that only touch don't, so a token next to the edge counts as outside. A point
 * (no width or height) counts when it lies inside or on the edge.
 * @returns {boolean}
 */
export function intersects(a, b) {
  const overlaps = (start, length, otherStart, otherLength) => (length
    ? (start < otherStart + otherLength) && (start + length > otherStart)
    : (start >= otherStart) && (start <= otherStart + otherLength));
  return overlaps(a.x, a.width, b.x, b.width) && overlaps(a.y, a.height, b.y, b.height);
}

/**
 * The part of a line segment inside a rectangle, or null. (Liang–Barsky clipping)
 * @param {{x: number, y: number}} a
 * @param {{x: number, y: number}} b
 * @param {{x: number, y: number, width: number, height: number}} r
 * @returns {[{x: number, y: number}, {x: number, y: number}]|null}
 */
export function clipSegment(a, b, r) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  let t0 = 0;
  let t1 = 1;
  const edges = [[-dx, a.x - r.x], [dx, r.x + r.width - a.x], [-dy, a.y - r.y], [dy, r.y + r.height - a.y]];
  for ( const [p, q] of edges ) {
    if ( p === 0 ) {
      if ( q < 0 ) return null;
      continue;
    }
    const t = q / p;
    if ( p < 0 ) t0 = Math.max(t0, t);
    else t1 = Math.min(t1, t);
    if ( t0 > t1 ) return null;
  }
  return [{ x: a.x + (t0 * dx), y: a.y + (t0 * dy) }, { x: a.x + (t1 * dx), y: a.y + (t1 * dy) }];
}

/**
 * Do the bounds lie entirely within a rectangle? Rounding errors don't count.
 * @returns {boolean}
 */
function contains(rect, b) {
  const e = 0.01;
  return (b.x >= rect.x - e) && (b.y >= rect.y - e)
    && (b.x + b.width <= rect.x + rect.width + e) && (b.y + b.height <= rect.y + rect.height + e);
}

/**
 * How an image is placed on the canvas: like a tile, it is sized to width × height, scaled (negative mirrors it) and
 * turned around its anchor, which sits at (x, y).
 * @typedef {{x: number, y: number, width: number, height: number, anchorX: number, anchorY: number, scaleX: number,
 *   scaleY: number, rotation: number}} Placement
 */

/**
 * @typedef CutRegion
 * The part of a placed image inside a rectangle.
 * @property {number} x             Center of the part on the canvas.
 * @property {number} y
 * @property {number} width         Size of the part before rotation.
 * @property {number} height
 * @property {boolean} flipX        Mirrored by a negative scale.
 * @property {boolean} flipY
 * @property {{x: number, y: number, width: number, height: number}} source   The part of the image, from 0 to 1.
 */

/**
 * The part of a placed image that lies inside a rectangle.
 * @param {Placement} p
 * @param {{x: number, y: number, width: number, height: number}} rect
 * @returns {CutRegion|"whole"|"none"|"unsupported"}    "unsupported" when it's turned by anything but quarter turns.
 */
export function cutRegion(p, rect) {
  const w = p.width * p.scaleX;
  const h = p.height * p.scaleY;
  // The image around its anchor, before rotation. A negative scale mirrors it to the other side of the anchor.
  const box = { x: Math.min(-p.anchorX * w, (1 - p.anchorX) * w), y: Math.min(-p.anchorY * h, (1 - p.anchorY) * h),
    width: Math.abs(w), height: Math.abs(h) };
  if ( !box.width || !box.height ) return 'none';
  const bounds = frameBounds(p.x, p.y, box.width, box.height, -box.x / box.width, -box.y / box.height, p.rotation);
  if ( contains(rect, bounds) ) return 'whole';
  if ( !intersects(bounds, rect) ) return 'none';

  const quarters = Math.normalizeDegrees(p.rotation ?? 0) / 90;
  if ( Math.abs(quarters - Math.round(quarters)) > 1e-6 ) return 'unsupported';
  const [cos, sin] = [[1, 0], [0, 1], [-1, 0], [0, -1]][Math.round(quarters) % 4];

  // Turn the rectangle back into the image's own directions and cut there
  const corners = [[rect.x, rect.y], [rect.x + rect.width, rect.y + rect.height]].map(([x, y]) => {
    const dx = x - p.x;
    const dy = y - p.y;
    return [(dx * cos) + (dy * sin), (dy * cos) - (dx * sin)];
  });
  const r = pointsBounds(corners.map(c => c[0]), corners.map(c => c[1]));
  const x = Math.max(box.x, r.x);
  const y = Math.max(box.y, r.y);
  const width = Math.min(box.x + box.width, r.x + r.width) - x;
  const height = Math.min(box.y + box.height, r.y + r.height) - y;
  if ( (width <= 0) || (height <= 0) ) return 'none';

  const flipX = w < 0;
  const flipY = h < 0;
  const source = { x: (x - box.x) / box.width, y: (y - box.y) / box.height,
    width: width / box.width, height: height / box.height };
  if ( flipX ) source.x = 1 - source.x - source.width;
  if ( flipY ) source.y = 1 - source.y - source.height;
  const cx = x + (width / 2);
  const cy = y + (height / 2);
  return { x: p.x + (cx * cos) - (cy * sin), y: p.y + (cx * sin) + (cy * cos), width, height, flipX, flipY, source };
}
