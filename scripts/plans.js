import { MODULE_ID, TransformError, loc } from './config.js';
import { normalizePhase } from './geometry.js';

/**
 * Plans: each transformation is described by the new scene size and grid shift, and a function that maps a point of
 * the old canvas to the new canvas. Building a plan changes nothing and doesn't look at placeables, so it is cheap
 * enough to run on every input of the Transform tab, which draws its preview from it.
 */

/** Rotation angles supported by {@link planRotation}, clockwise in degrees. */
export const ROTATIONS = [90, 180, 270];

/** Mirror axes supported by {@link planMirror}: "x" mirrors left to right, "y" top to bottom. */
export const MIRRORS = ['x', 'y'];

/** Sides a scene can be attached to by {@link planStitch}. */
export const SIDES = ['top', 'right', 'bottom', 'left'];

/**
 * Can this scene be rotated or mirrored? Hexagonal grids change orientation or stagger, which isn't supported.
 * @param {Scene} scene
 * @returns {boolean}
 */
export function canRotate(scene) {
  return !scene.grid.isHexagonal;
}

/**
 * Size of one grid space in pixels along each axis, used to turn "grid spaces" of padding into pixels.
 * On hexagonal grids the rows (or columns) overlap by a quarter.
 * @param {BaseGrid} grid
 * @returns {{x: number, y: number}}
 */
export function gridStep(grid) {
  let x = grid.sizeX;
  let y = grid.sizeY;
  if ( grid.isHexagonal ) {
    if ( grid.columns ) x *= 0.75;
    else y *= 0.75;
  }
  return { x, y };
}

/**
 * The scene as it would be measured with the given changes, without its placeables or Levels. Core's own
 * `Scene#getDimensions` does the measuring, which also covers old hexagonal scenes (`flags.core.legacyHex`).
 *
 * This is not `scene.clone(changes)`: that copies every placeable, which takes a large part of a second on a big
 * scene, and writes `active: false` and `navigation: false` into the changes it's given.
 * @param {Scene} scene
 * @param {object} changes
 * @returns {Scene}   An unsaved scene, only good for its `grid` and `dimensions`.
 */
export function measure(scene, changes) {
  const { name, width, height, padding, shiftX, shiftY, grid, flags } = scene._source;
  const data = { name, width, height, padding, shiftX, shiftY, grid: { ...grid }, active: false, navigation: false };
  if ( flags?.core?.legacyHex ) data.flags = { core: { legacyHex: true } };
  return new scene.constructor(foundry.utils.mergeObject(data, foundry.utils.deepClone(changes)));
}

/**
 * Everything about a scene a plan depends on. A plan no longer fits a scene once this changed.
 * @param {Scene} scene
 * @returns {string}
 */
export function sceneShape(scene) {
  const { width, height, padding, shiftX, shiftY, grid } = scene._source;
  return JSON.stringify([width, height, padding, shiftX, shiftY, grid.type, grid.size, grid.distance]);
}

/* -------------------------------------------- */
/*  Plans                                       */
/* -------------------------------------------- */

/**
 * @typedef TransformPlan
 * @property {"rotate"|"mirror"|"pad"|"grid"|"stitch"|"extract"} type
 * @property {number} angle                         Clockwise rotation in degrees (0 unless rotating).
 * @property {"x"|"y"|null} mirror                  Mirror axis, if mirroring.
 * @property {number} scale                         Factor by which pixel sizes change (1 unless the grid size does).
 * @property {object} changes                       Scene field changes (width, height, shiftX, shiftY, grid.size).
 * @property {BaseGrid} grid                        The grid after the transformation.
 * @property {PIXI.Rectangle} rect                  The scene rectangle after the transformation.
 * @property {(x: number, y: number) => {x: number, y: number}} mapPoint    Maps an old canvas point to the new canvas.
 * @property {boolean} convertLevelTextures         Turn Level background and foreground images into tiles.
 * @property {boolean} [keepFogLevels=true]         Keep the images of Levels with a fog overlay as Level textures
 *                                                  instead, so the overlay keeps following the background.
 * @property {boolean} snapTokens                   Re-snap tokens that were snapped to the grid before.
 * @property {boolean} [removeOutside]              Delete placeables that end up entirely outside the scene.
 * @property {boolean} [clipWalls]                  Cut walls crossing the scene edge at the edge.
 * @property {boolean} [dropTokens]                 Delete all tokens.
 * @property {boolean} [cropImages]                 Cut images turned into tiles to the new scene rectangle.
 * @property {StitchSource} [source]                The scene attached by a stitch plan.
 * @property {string} [shape]                       The scene's size and grid when planned, see {@link sceneShape}.
 */

/**
 * @typedef StitchSource
 * @property {Scene} scene                  The attached scene.
 * @property {TransformPlan} plan           Maps the attached scene's canvas onto the new canvas.
 * @property {PIXI.Rectangle} rect          The attached scene's rectangle on the new canvas.
 * @property {boolean} tokens               Copy its tokens too.
 * @property {boolean} createLevels         Create Levels for those without a counterpart in this scene.
 * @property {string} shape                 Its size and grid when planned, see {@link sceneShape}.
 * @property {number} distanceScale         Factor for ranges given in grid units (lights, sounds, vision).
 */

/**
 * Plan a clockwise rotation of the scene by 90, 180 or 270 degrees.
 * @param {Scene} scene
 * @param {number} angle
 * @returns {TransformPlan}
 */
export function planRotation(scene, angle) {
  angle = Math.normalizeDegrees(angle);
  if ( !ROTATIONS.includes(angle) ) throw new TransformError(loc('Error.InvalidAngle'));
  if ( !canRotate(scene) ) throw new TransformError(loc('Error.HexRotation'));

  const { width: W, height: H, shiftX, shiftY } = scene._source;
  const quarter = angle !== 180;
  const size = scene.grid.size;

  // Grid lines sit at local scene coordinates u ≡ shiftX and v ≡ shiftY (mod grid size). Rotate that phase along with
  // the scene so the grid still runs through the same spots of the map, and placeables stay aligned to it.
  let phase;
  if ( angle === 90 ) phase = [H - shiftY, shiftX];
  else if ( angle === 180 ) phase = [W - shiftX, H - shiftY];
  else phase = [shiftY, W - shiftX];
  const changes = {
    width: quarter ? H : W,
    height: quarter ? W : H,
    shiftX: normalizePhase(phase[0], size),
    shiftY: normalizePhase(phase[1], size),
  };

  const from = scene.dimensions.sceneRect;
  const to = measure(scene, changes).dimensions.sceneRect;
  const mapPoint = (x, y) => {
    const u = x - from.x;
    const v = y - from.y;
    let p;
    if ( angle === 90 ) p = [H - v, u];
    else if ( angle === 180 ) p = [W - u, H - v];
    else p = [v, W - u];
    return { x: to.x + p[0], y: to.y + p[1] };
  };

  return {
    type: 'rotate', angle, mirror: null, scale: 1, changes, grid: scene.grid, rect: to, mapPoint,
    shape: sceneShape(scene),
    convertLevelTextures: quarter, snapTokens: false,
  };
}

/**
 * Plan mirroring the scene left to right ("x") or top to bottom ("y").
 * @param {Scene} scene
 * @param {"x"|"y"} axis
 * @returns {TransformPlan}
 */
export function planMirror(scene, axis) {
  if ( !MIRRORS.includes(axis) ) throw new TransformError(loc('Error.InvalidMirror'));
  if ( !canRotate(scene) ) throw new TransformError(loc('Error.HexRotation'));

  const { width: W, height: H, shiftX, shiftY } = scene._source;
  const size = scene.grid.size;
  const changes = {
    width: W,
    height: H,
    shiftX: axis === 'x' ? normalizePhase(W - shiftX, size) : shiftX,
    shiftY: axis === 'y' ? normalizePhase(H - shiftY, size) : shiftY,
  };

  const from = scene.dimensions.sceneRect;
  const to = measure(scene, changes).dimensions.sceneRect;
  const mapPoint = (x, y) => {
    const u = x - from.x;
    const v = y - from.y;
    return { x: to.x + (axis === 'x' ? W - u : u), y: to.y + (axis === 'y' ? H - v : v) };
  };

  // Level images stay backgrounds: a mirrored Level texture is the same image flipped around its anchor
  return {
    type: 'mirror', angle: 0, mirror: axis, scale: 1, changes, grid: scene.grid, rect: to, mapPoint,
    shape: sceneShape(scene),
    convertLevelTextures: false, snapTokens: false,
  };
}

/**
 * Plan adding or removing space around the scene. Amounts are whole grid spaces per side: positive adds space,
 * negative removes it.
 * @param {Scene} scene
 * @param {{top?: number, right?: number, bottom?: number, left?: number}} amounts
 * @param {object} [options]
 * @param {boolean} [options.removeOutside=false]   Delete placeables that end up entirely outside the scene.
 * @param {boolean} [options.cropImages=true]       Cut background and foreground images to the new scene.
 * @returns {TransformPlan}
 */
export function planResize(scene, { top = 0, right = 0, bottom = 0, left = 0 } = {},
  { removeOutside = false, cropImages = true } = {}) {
  const amounts = [top, right, bottom, left];
  if ( amounts.some(n => !Number.isInteger(n)) ) throw new TransformError(loc('Error.InvalidPadding'));
  if ( amounts.every(n => n === 0) ) throw new TransformError(loc('Error.NoPadding'));

  const grid = scene.grid;
  const step = gridStep(grid);
  const px = { top: Math.round(top * step.y), right: Math.round(right * step.x),
    bottom: Math.round(bottom * step.y), left: Math.round(left * step.x) };
  const changes = {
    width: scene._source.width + px.left + px.right,
    height: scene._source.height + px.top + px.bottom,
  };
  if ( (changes.width < step.x) || (changes.height < step.y) ) throw new TransformError(loc('Error.TooSmall'));

  const from = scene.dimensions.sceneRect;
  const to = measure(scene, changes).dimensions.sceneRect;
  let dx = to.x + px.left - from.x;
  let dy = to.y + px.top - from.y;

  // On hex grids, round the offset to the distance between two hex centers so the map stays aligned to the grid.
  // Square offsets are whole grid spaces already, because the scene origin is always snapped to the grid size.
  if ( grid.isHexagonal ) {
    const ref = grid.getCenterPoint(grid.getOffset(from.center));
    const target = grid.getCenterPoint(grid.getOffset({ x: ref.x + dx, y: ref.y + dy }));
    dx = Math.round(target.x - ref.x);
    dy = Math.round(target.y - ref.y);
  }

  const crops = amounts.some(n => n < 0);
  return {
    type: 'pad',
    angle: 0,
    mirror: null,
    scale: 1,
    changes,
    grid,
    rect: to,
    shape: sceneShape(scene),
    mapPoint: (x, y) => ({ x: x + dx, y: y + dy }),
    convertLevelTextures: true,
    snapTokens: grid.isHexagonal,
    removeOutside: crops && removeOutside,
    cropImages: crops && cropImages,
  };
}

/**
 * Plan adding empty space around the scene. Amounts are whole grid spaces of 0 or more.
 * @param {Scene} scene
 * @param {{top?: number, right?: number, bottom?: number, left?: number}} padding
 * @returns {TransformPlan}
 */
export function planPadding(scene, padding = {}) {
  if ( Object.values(padding).some(n => n < 0) ) throw new TransformError(loc('Error.InvalidPadding'));
  return planResize(scene, padding);
}

/**
 * Plan removing space from the sides of the scene. Amounts are whole grid spaces of 0 or more.
 * @param {Scene} scene
 * @param {{top?: number, right?: number, bottom?: number, left?: number}} crop
 * @param {object} [options]    See {@link planResize}.
 * @returns {TransformPlan}
 */
export function planCrop(scene, crop = {}, options) {
  if ( Object.values(crop).some(n => n < 0) ) throw new TransformError(loc('Error.InvalidPadding'));
  return planResize(scene, Object.fromEntries(Object.entries(crop).map(([k, n]) => [k, -n])), options);
}

/**
 * The grid spaces covering a scene, for choosing an area to extract. Columns and rows are counted from the grid space
 * holding the scene's top-left corner, and include grid spaces only partly on the scene.
 * @param {Scene} scene
 * @returns {{size: number, column: number, row: number, columns: number, rows: number, rect: PIXI.Rectangle}}
 *   `column` and `row` are the grid offsets of the first grid space; `rect` is the scene rectangle.
 */
export function extractGrid(scene) {
  const size = scene.grid.size;
  const rect = scene.dimensions.sceneRect;
  const column = Math.floor((rect.x / size) + 1e-6);
  const row = Math.floor((rect.y / size) + 1e-6);
  return {
    size, column, row, rect,
    columns: Math.ceil(((rect.x + rect.width) / size) - 1e-6) - column,
    rows: Math.ceil(((rect.y + rect.height) / size) - 1e-6) - row,
  };
}

/**
 * Can an area of this scene be extracted? Hexagonal grids aren't supported.
 * @param {Scene} scene
 * @returns {boolean}
 */
export function canExtract(scene) {
  return !scene.grid.isHexagonal;
}

/**
 * Plan cutting a scene down to an area of whole grid spaces. Applied to a copy of a scene, this extracts the area:
 * placeables entirely outside are deleted, walls are cut at the new edge and images are cut to the area.
 * @param {Scene} scene
 * @param {{x: number, y: number, width: number, height: number}} area   In grid spaces, see {@link extractGrid}.
 * @param {object} [options]
 * @param {boolean} [options.tokens=true]   Keep tokens in the area.
 * @returns {TransformPlan}
 */
export function planExtract(scene, area, { tokens = true } = {}) {
  if ( !canExtract(scene) ) throw new TransformError(loc('Error.ExtractHex'));
  const g = extractGrid(scene);
  const { x, y, width, height } = area ?? {};
  const valid = [x, y, width, height].every(Number.isInteger) && (x >= 0) && (y >= 0) && (width >= 1)
    && (height >= 1) && (x + width <= g.columns) && (y + height <= g.rows);
  if ( !valid ) throw new TransformError(loc('Error.ExtractArea'));

  // The area starts on a grid line; with no shift, the new scene rectangle does too, so the grid stays on the map
  const selection = { x: (g.column + x) * g.size, y: (g.row + y) * g.size };
  const changes = { width: width * g.size, height: height * g.size, shiftX: 0, shiftY: 0 };
  const to = measure(scene, changes).dimensions.sceneRect;
  const dx = to.x - selection.x;
  const dy = to.y - selection.y;
  return {
    type: 'extract',
    angle: 0,
    mirror: null,
    scale: 1,
    changes,
    grid: scene.grid,
    rect: to,
    shape: sceneShape(scene),
    mapPoint: (px, py) => ({ x: px + dx, y: py + dy }),
    convertLevelTextures: true,
    snapTokens: false,
    removeOutside: true,
    clipWalls: true,
    cropImages: true,
    dropTokens: !tokens,
  };
}

/**
 * Plan changing the size of a grid space in pixels. Everything on the scene grows or shrinks with the grid, so the
 * scene keeps its size in grid spaces and each placeable stays on the same grid spaces.
 * @param {Scene} scene
 * @param {number} size     The new grid size in pixels.
 * @returns {TransformPlan}
 */
export function planGridSize(scene, size) {
  if ( !Number.isInteger(size) || (size < CONST.GRID_MIN_SIZE) ) {
    throw new TransformError(game.i18n.format(`${MODULE_ID}.Error.InvalidGridSize`, { min: CONST.GRID_MIN_SIZE }));
  }
  const src = scene._source;
  if ( size === src.grid.size ) throw new TransformError(loc('Error.SameGridSize'));

  const k = size / src.grid.size;
  const changes = {
    width: Math.max(1, Math.round(src.width * k)),
    height: Math.max(1, Math.round(src.height * k)),
    shiftX: Math.round(src.shiftX * k),
    shiftY: Math.round(src.shiftY * k),
    grid: { size },
  };
  const target = measure(scene, changes);
  const grid = target.grid;

  // Grid lines sit at multiples of the grid size from the canvas origin, on every grid type, so scaling around the
  // origin maps grid spaces onto grid spaces. The padding usually scales along exactly; if rounding the scene size
  // changed the number of padding spaces, move everything by whole grid spaces to make up for it.
  const from = scene.dimensions;
  const to = target.dimensions;
  let dx = (to.sceneX + changes.shiftX) - (k * (from.sceneX + src.shiftX));
  let dy = (to.sceneY + changes.shiftY) - (k * (from.sceneY + src.shiftY));
  if ( dx || dy ) {
    const ref = grid.getCenterPoint(grid.getOffset({ x: k * from.sceneRect.center.x, y: k * from.sceneRect.center.y }));
    const moved = grid.getCenterPoint(grid.getOffset({ x: ref.x + dx, y: ref.y + dy }));
    dx = moved.x - ref.x;
    dy = moved.y - ref.y;
  }

  return {
    type: 'grid',
    angle: 0,
    mirror: null,
    scale: k,
    changes,
    grid,
    rect: to.sceneRect,
    shape: sceneShape(scene),
    mapPoint: (x, y) => ({ x: (k * x) + dx, y: (k * y) + dy }),
    convertLevelTextures: false,
    snapTokens: false,
  };
}

/**
 * Plan attaching another scene to one side of this one. The scene grows to fit both, and the other scene's map and
 * placeables are copied in, scaled to this scene's grid size and aligned to its grid. The other scene isn't changed.
 * @param {Scene} scene
 * @param {Scene} other
 * @param {object} [options]
 * @param {"top"|"right"|"bottom"|"left"} [options.side="right"]
 * @param {"start"|"center"|"end"} [options.align="start"]    Alignment along that side.
 * @param {number} [options.gap=0]          Empty grid spaces between the two scenes.
 * @param {number} [options.offset=0]       Grid spaces to move the other scene along the side.
 * @param {boolean} [options.tokens=true]   Copy the other scene's tokens.
 * @param {boolean} [options.createLevels=true]   Create Levels for those of the other scene without a counterpart here.
 * @returns {TransformPlan}
 */
export function planStitch(scene, other, { side = 'right', align = 'start', gap = 0, offset = 0, tokens = true,
  createLevels = true } = {}) {
  if ( !other || (other === scene) || (other.id === scene.id) ) throw new TransformError(loc('Error.StitchSame'));
  if ( !SIDES.includes(side) ) throw new TransformError(loc('Error.StitchSide'));
  if ( scene.grid.isHexagonal || other.grid.isHexagonal ) throw new TransformError(loc('Error.StitchHex'));
  if ( ![gap, offset].every(Number.isInteger) || (gap < 0) ) throw new TransformError(loc('Error.StitchGap'));

  const size = scene.grid.size;
  const k = size / other.grid.size;
  const R = scene.dimensions.sceneRect;
  const S = other.dimensions.sceneRect;
  const sw = S.width * k;
  const sh = S.height * k;
  const horizontal = (side === 'left') || (side === 'right');

  // Where the other scene's rectangle should go, before snapping
  const along = (start, length, own) => {
    let p = start;
    if ( align === 'center' ) p += (length - own) / 2;
    else if ( align === 'end' ) p += length - own;
    return p + (offset * size);
  };
  let x;
  let y;
  if ( horizontal ) {
    x = side === 'right' ? R.right + (gap * size) : R.x - (gap * size) - sw;
    y = along(R.y, R.height, sh);
  } else {
    y = side === 'bottom' ? R.bottom + (gap * size) : R.y - (gap * size) - sh;
    x = along(R.x, R.width, sw);
  }

  // Scaled to this grid size, the other scene's grid lines sit at multiples of the grid size too. Moving it by whole
  // grid spaces keeps both grids aligned. Round away from this scene on the attached side, so the two never overlap.
  const up = v => Math.ceil((v / size) - 1e-6) * size;
  const down = v => Math.floor((v / size) + 1e-6) * size;
  const nearest = v => Math.round(v / size) * size;
  const tx = (side === 'right' ? up : side === 'left' ? down : nearest)(x - (S.x * k));
  const ty = (side === 'bottom' ? up : side === 'top' ? down : nearest)(y - (S.y * k));
  const placed = { x: (S.x * k) + tx, y: (S.y * k) + ty, width: sw, height: sh };

  // Grow this scene by whole grid spaces until both rectangles fit
  const spaces = n => Math.max(0, Math.ceil((n / size) - 1e-6));
  const amounts = {
    left: spaces(R.x - placed.x),
    top: spaces(R.y - placed.y),
    right: spaces((placed.x + sw) - R.right),
    bottom: spaces((placed.y + sh) - R.bottom),
  };
  const plan = planResize(scene, amounts);
  plan.type = 'stitch';

  const sourcePlan = {
    type: 'stitch',
    angle: 0,
    mirror: null,
    scale: k,
    changes: {},
    grid: plan.grid,
    rect: plan.rect,
    mapPoint: (px, py) => plan.mapPoint((k * px) + tx, (k * py) + ty),
    convertLevelTextures: true,
    keepFogLevels: false, // Copies become tiles; the other scene's fog overlay isn't copied
    snapTokens: false,
  };
  const a = plan.mapPoint(placed.x, placed.y);
  plan.source = {
    scene: other,
    plan: sourcePlan,
    rect: new PIXI.Rectangle(a.x, a.y, sw, sh),
    tokens,
    createLevels,
    shape: sceneShape(other),
    distanceScale: scene.grid.distance / other.grid.distance,
  };
  return plan;
}
