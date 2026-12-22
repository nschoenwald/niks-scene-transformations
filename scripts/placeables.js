import { MODULE_ID, PLACEABLES, TransformError, isVideo, loc } from './config.js';
import { clipSegment, frameBounds, intersects, mapFootprint, mapShape, shapeBounds, turn, unionBounds } from './geometry.js';

/**
 * Moving everything on a scene with a plan: one update per placeable, and the Level images, which either move as
 * Level textures or become tiles.
 */

/**
 * @typedef MappedScene
 * @property {object} update                            The Scene update, with the placeables that are kept.
 * @property {string[]} warnings                        Messages for the user.
 * @property {Record<string, string[]>} deletions       Ids of placeables the plan deletes, by Document name.
 * @property {Record<string, object[]>} outside         Updates of those placeables, by collection.
 * @property {KeptLevel[]} keptLevels                   Level images kept as Level textures, for cutting them.
 */

/**
 * Map a scene's fields, placeables and Levels with a plan.
 * @param {Scene} scene
 * @param {TransformPlan} plan
 * @returns {MappedScene}
 */
export function mapScene(scene, plan) {
  const { mapPoint, angle, mirror } = plan;
  const k = plan.scale ?? 1;
  const grid = scene.grid;
  const newGrid = plan.grid ?? grid;
  const warnings = [];
  const deletions = {};
  const outside = {};
  const box = r => turn(plan, r, 'box');
  const facing = r => turn(plan, r, 'south');
  const scaleInt = (n, min = 0) => Math.max(min, Math.round(n * k));
  const mapRounded = (x, y) => {
    const p = mapPoint(x, y);
    return { x: Math.round(p.x), y: Math.round(p.y) };
  };

  // Placeables entirely outside the new scene rectangle are deleted, if the plan asks for it
  const rect = plan.rect;
  const remove = (documentName, data) => {
    (deletions[documentName] ??= []).push(data._id);
    (outside[PLACEABLES[documentName]] ??= []).push(data);
    return null;
  };
  const isOutside = bounds => !!plan.removeOutside && !!rect && !intersects(bounds, rect);
  const keep = (documentName, data, bounds) => (isOutside(bounds) ? remove(documentName, data) : data);

  const update = foundry.utils.deepClone(plan.changes);

  // Initial view position
  const initial = scene._source.initial;
  if ( Number.isFinite(initial?.x) && Number.isFinite(initial?.y) ) {
    update.initial = { ...initial, ...mapRounded(initial.x, initial.y) };
    if ( (k !== 1) && Number.isFinite(initial.scale) ) update.initial.scale = initial.scale / k;
  }

  // Tokens: keep the footprint on the same grid spaces and turn the art with the map
  const newSize = grid.size * k;
  update.tokens = scene.tokens.map(token => {
    const src = token._source;
    let { x, y, width, height } = mapFootprint(src, plan, grid.size);
    // Only padding snaps tokens, and it keeps the grid, so the token can be snapped with the current one
    if ( plan.snapTokens && isSnapped(token) ) ({ x, y } = token.getSnappedPosition({ x, y, width, height }));
    const data = {
      _id: token.id, x, y, width, height,
      rotation: src.lockRotation ? src.rotation : facing(src.rotation),
      _movementHistory: null,
    };
    if ( plan.dropTokens ) return remove('Token', data);
    return keep('Token', data, { x, y, width: width * newSize, height: height * newSize });
  }).filter(Boolean);

  // Tiles rotate around their anchor point at (x, y)
  const mapTile = (src, extra = {}) => {
    let { x, y } = src;
    const data = { ...extra };
    if ( mirror ) {
      // A negative scale flips the image around its anchor, but the tile frame doesn't flip with it. With the anchor
      // in the center both match, so move the anchor there first.
      const t = src.texture ?? {};
      const ax = t.anchorX ?? 0.5;
      const ay = t.anchorY ?? 0.5;
      if ( (ax !== 0.5) || (ay !== 0.5) ) {
        const a = Math.toRadians(src.rotation ?? 0);
        const ox = (0.5 - ax) * src.width;
        const oy = (0.5 - ay) * src.height;
        x += (ox * Math.cos(a)) - (oy * Math.sin(a));
        y += (ox * Math.sin(a)) + (oy * Math.cos(a));
      }
      const key = mirror === 'x' ? 'scaleX' : 'scaleY';
      data.texture = { ...extra.texture, anchorX: 0.5, anchorY: 0.5, [key]: -(t[key] ?? 1) };
    }
    Object.assign(data, mapRounded(x, y), { rotation: box(src.rotation) });
    if ( k !== 1 ) Object.assign(data, { width: scaleInt(src.width, 1), height: scaleInt(src.height, 1) });
    return data;
  };
  const tileBounds = (data, src) => frameBounds(data.x, data.y, data.width ?? src.width, data.height ?? src.height,
    data.texture?.anchorX ?? src.texture?.anchorX ?? 0.5, data.texture?.anchorY ?? src.texture?.anchorY ?? 0.5,
    data.rotation);
  update.tiles = scene.tiles.map(tile => {
    const data = mapTile(tile._source, { _id: tile.id });
    return keep('Tile', data, tileBounds(data, tile._source));
  }).filter(Boolean);

  // Level background and foreground images
  let keptLevels = [];
  if ( plan.convertLevelTextures ) {
    const { tiles, levels, kept, fogLost } = levelTexturesToTiles(scene, plan);
    for ( const tile of tiles ) {
      const data = mapTile(tile, tile);
      if ( !isOutside(tileBounds(data, tile)) ) update.tiles.push(data);
    }
    if ( levels.length ) update.levels = levels;
    keptLevels = kept;
    // A fog overlay the size of the background copies the background's placement, which a tile doesn't have
    if ( fogLost ) warnings.push(loc('Warning.FogOverlay'));
  } else if ( angle || mirror ) {
    // Half turns and mirrors keep the image's size, so a turned or flipped Level texture works and stays a background
    update.levels = scene.levels.map(level => {
      const t = level._source.textures;
      const textures = { rotation: box(t.rotation) };
      if ( angle ) Object.assign(textures, { offsetX: -t.offsetX, offsetY: -t.offsetY });
      else if ( mirror === 'x' ) Object.assign(textures, { offsetX: -t.offsetX, scaleX: -t.scaleX });
      else Object.assign(textures, { offsetY: -t.offsetY, scaleY: -t.scaleY });
      return { _id: level.id, textures };
    });
  } else if ( k !== 1 ) {
    // Level textures are drawn at the size of the scene rectangle, which scales with the grid; only offsets change
    update.levels = scene.levels.map(level => {
      const t = level._source.textures;
      return { _id: level.id, textures: { offsetX: t.offsetX * k, offsetY: t.offsetY * k } };
    });
  }

  // Drawings rotate around the center of their shape
  update.drawings = scene.drawings.map(drawing => {
    const src = drawing._source;
    const w = src.shape.width ?? 0;
    const h = src.shape.height ?? 0;
    const c = mapPoint(src.x + (w / 2), src.y + (h / 2));
    const data = { _id: drawing.id, rotation: box(src.rotation) };
    const nw = (k !== 1) && w ? scaleInt(w, 1) : w;
    const nh = (k !== 1) && h ? scaleInt(h, 1) : h;
    if ( (k !== 1) || mirror ) {
      let points = (src.shape.points ?? []).map(n => n * k);
      // Points are relative to the top-left corner of the shape box
      if ( mirror ) points = points.map((n, i) => ((i % 2) === (mirror === 'x' ? 0 : 1) ? (mirror === 'x' ? nw : nh) - n : n));
      data.shape = { points };
    }
    if ( k !== 1 ) {
      Object.assign(data.shape, { width: nw, height: nh });
      if ( src.shape.radius ) data.shape.radius = scaleInt(src.shape.radius, 1);
      // A line that rounds to nothing would make the drawing invisible
      data.strokeWidth = src.strokeWidth ? scaleInt(src.strokeWidth, 1) : 0;
      data.fontSize = Math.clamp(Math.round(src.fontSize * k), 8, 256);
    }
    Object.assign(data, { x: c.x - (nw / 2), y: c.y - (nh / 2) });
    return keep('Drawing', data, frameBounds(c.x, c.y, nw, nh, 0.5, 0.5, data.rotation));
  }).filter(Boolean);

  const point = p => ({ x: p.x, y: p.y, width: 0, height: 0 });
  update.lights = scene.lights.map(light => {
    const data = { _id: light.id, ...mapRounded(light._source.x, light._source.y), rotation: facing(light._source.rotation) };
    return keep('AmbientLight', data, point(data));
  }).filter(Boolean);
  update.sounds = scene.sounds.map(sound => {
    const data = { _id: sound.id, ...mapRounded(sound._source.x, sound._source.y) };
    return keep('AmbientSound', data, point(data));
  }).filter(Boolean);
  update.notes = scene.notes.map(note => {
    const src = note._source;
    const data = { _id: note.id, ...mapRounded(src.x, src.y) };
    if ( k !== 1 ) {
      data.iconSize = scaleInt(src.iconSize, 32);
      data.fontSize = Math.clamp(Math.round(src.fontSize * k), 8, 128);
    }
    return keep('Note', data, point(data));
  }).filter(Boolean);

  // Walls keep their endpoint order, so the left/right direction of one-way walls is preserved by a rotation.
  // A mirror swaps left and right, and turns doors the other way.
  update.walls = scene.walls.map(wall => {
    const src = wall._source;
    const [x0, y0, x1, y1] = src.c;
    const a = mapRounded(x0, y0);
    const b = mapRounded(x1, y1);
    const data = { _id: wall.id, c: [a.x, a.y, b.x, b.y] };
    if ( mirror ) {
      const { LEFT, RIGHT } = CONST.EDGE_DIRECTIONS;
      if ( src.dir === LEFT ) data.dir = RIGHT;
      else if ( src.dir === RIGHT ) data.dir = LEFT;
      if ( src.animation ) {
        data.animation = { flip: !src.animation.flip };
        if ( src.animation.type === 'swing' ) data.animation.direction = -(src.animation.direction ?? 1);
      }
    }
    if ( plan.removeOutside && rect ) {
      const clipped = clipSegment(a, b, rect);
      // Walls only touching the edge are outside too
      const length = clipped ? Math.hypot(clipped[1].x - clipped[0].x, clipped[1].y - clipped[0].y) : 0;
      if ( length < 1 ) {
        return remove('Wall', data);
      }
      if ( plan.clipWalls ) {
        const [p, q] = clipped.map(pt => ({ x: Math.round(pt.x), y: Math.round(pt.y) }));
        data.c = [p.x, p.y, q.x, q.y];
      }
    }
    return data;
  }).filter(Boolean);

  update.regions = scene.regions.map(region => {
    const shapes = region._source.shapes.map(shape => {
      try {
        return mapShape(shape, plan, grid, newGrid);
      } catch(err) {
        if ( !(err instanceof TransformError) ) throw err;
        warnings.push(err.message);
        return shape;
      }
    });
    const bounds = shapes.map(s => shapeBounds(s, newGrid, newSize)).filter(Boolean);
    const data = { _id: region.id, shapes, _shapeConstraints: null };
    return bounds.length ? keep('Region', data, unionBounds(bounds)) : data;
  }).filter(Boolean);

  return { update, warnings, deletions, outside, keptLevels };
}

/**
 * Full data of a scene's Documents with updates from {@link mapScene} applied. Documents without an update are left
 * out; updates without an `_id` are new Documents and come last.
 * @param {Iterable<Document>} documents
 * @param {object[]} updates
 * @returns {object[]}
 */
export function applyChanges(documents, updates) {
  const changes = new Map();
  const added = [];
  for ( const data of updates ) {
    if ( data._id ) changes.set(data._id, data);
    else added.push(data);
  }
  const changed = [];
  for ( const doc of documents ) {
    const change = changes.get(doc.id);
    if ( !change ) continue;
    const data = foundry.utils.mergeObject(doc.toObject(), foundry.utils.deepClone(change));
    if ( data._movementHistory === null ) data._movementHistory = [];
    changed.push(data);
  }
  return [...changed, ...foundry.utils.deepClone(added)];
}

/**
 * Is the token at its snapped grid position?
 * @param {TokenDocument} token
 * @returns {boolean}
 */
function isSnapped(token) {
  const { x, y } = token._source;
  const snapped = token.getSnappedPosition({ x, y });
  return (Math.round(snapped.x) === x) && (Math.round(snapped.y) === y);
}

/**
 * @typedef KeptLevel
 * A Level whose images stay Level textures through a transformation, placed on the new canvas.
 * @property {string} level         Level id.
 * @property {string} name          Level name.
 * @property {number} x             Anchor point of the images on the new canvas.
 * @property {number} y
 * @property {number} width         Size of the images on the canvas, before scale and rotation.
 * @property {number} height
 * @property {number} scaleX        Negative when mirrored.
 * @property {number} scaleY
 * @property {number} anchorX
 * @property {number} anchorY
 * @property {number} rotation
 * @property {{background?: string, foreground?: string, fog?: string}} layers   Image paths.
 */

/**
 * Turn the background and foreground images of all Levels into tiles that look the same, so the image stays put
 * while the scene changes size or turns. Tiles are returned in the current canvas coordinates.
 * A Level texture is drawn like a tile with the scene rectangle's size, anchored at the rectangle's center plus the
 * texture offset, so the conversion copies anchor, fit, scale and rotation as they are.
 *
 * Levels with a fog overlay image keep their images as Level textures when they fill the scene ("fill" fit): the
 * overlay copies the background's placement only while there is a Level background. Their offset, scale and
 * rotation are changed instead, so the images stay where they are on the new canvas.
 * @param {Scene} scene
 * @param {TransformPlan} plan
 * @returns {{tiles: object[], levels: object[], kept: KeptLevel[], fogLost: boolean}}
 *   Tile creation data, Level updates (clearing converted images or moving kept ones), the kept Levels, and whether a
 *   fog overlay can no longer follow its background.
 */
function levelTexturesToTiles(scene, plan) {
  const rect = scene.dimensions.sceneRect;
  const to = plan.rect;
  const keepFog = (plan.keepFogLevels !== false) && !!to;
  const kept = [];
  let fogLost = false;
  const sorts = scene.tiles.map(t => t._source.sort);
  let minSort = Math.min(0, ...sorts);
  let maxSort = Math.max(0, ...sorts);
  const tiles = [];
  const levels = [];

  for ( const level of scene.levels ) {
    const src = level._source;
    const layers = ['background', 'foreground'].filter(k => src[k]?.src);
    if ( !layers.length ) continue;
    const t = src.textures;
    const { bottom, top } = imageElevations(scene, src.elevation);
    const visibleIn = Array.from(new Set([level.id, ...(src.visibility?.levels ?? [])]));

    if ( src.fog?.src ) {
      if ( keepFog && ((t.fit ?? 'fill') === 'fill') ) {
        // With "fill", the image is the scene rectangle's size times the scale: compensate the new rectangle's size
        const p = plan.mapPoint(rect.x + (rect.width / 2) + t.offsetX, rect.y + (rect.height / 2) + t.offsetY);
        const scaleX = t.scaleX * (rect.width / to.width);
        const scaleY = t.scaleY * (rect.height / to.height);
        const rotation = turn(plan, t.rotation, 'box');
        levels.push({ _id: level.id, textures: {
          offsetX: p.x - (to.x + (to.width / 2)), offsetY: p.y - (to.y + (to.height / 2)), scaleX, scaleY, rotation,
        } });
        kept.push({
          level: level.id, name: src.name, x: p.x, y: p.y,
          width: rect.width, height: rect.height, scaleX: t.scaleX, scaleY: t.scaleY,
          anchorX: t.anchorX ?? 0.5, anchorY: t.anchorY ?? 0.5, rotation,
          layers: { background: src.background?.src, foreground: src.foreground?.src, fog: src.fog.src },
        });
        continue;
      }
      // The copies of an attached scene don't take its fog overlay along, so nothing is lost there
      if ( plan.keepFogLevels !== false ) fogLost = true;
    }

    for ( const layer of layers ) {
      const isBackground = layer === 'background';
      tiles.push({
        name: game.i18n.format(`${MODULE_ID}.Tile.${layer}`, { level: src.name }),
        texture: {
          src: src[layer].src,
          anchorX: t.anchorX,
          anchorY: t.anchorY,
          fit: t.fit,
          scaleX: t.scaleX,
          scaleY: t.scaleY,
          tint: src[layer].tint,
          alphaThreshold: src[layer].alphaThreshold,
        },
        x: rect.x + (rect.width / 2) + t.offsetX,
        y: rect.y + (rect.height / 2) + t.offsetY,
        width: rect.width,
        height: rect.height,
        rotation: t.rotation,
        elevation: isBackground ? bottom : top,
        levels: visibleIn,
        sort: isBackground ? --minSort : ++maxSort,
        locked: true,
        restrictions: { light: isBackground, weather: isBackground },
        occlusion: { modes: isBackground ? [] : [CONST.OCCLUSION_MODES.SURFACE] },
        // Core plays a Level's video at full volume (times the ambient volume, like a tile's)
        video: { autoplay: true, loop: true, volume: isVideo(src[layer].src) ? 1 : 0 },
        flags: { [MODULE_ID]: { level: level.id, layer } },
      });
    }
    levels.push({ _id: level.id, ...Object.fromEntries(layers.map(k => [`${k}.src`, null])) });
  }
  return { tiles, levels, kept, fogLost };
}

/**
 * Elevations for the tiles showing a Level's background and foreground. A Level without a lower or upper limit draws
 * them below or above everything; tiles need a number, so they go below or above everything placed on the scene.
 * @param {Scene} scene
 * @param {{bottom: number|null, top: number|null}} elevation   Source data, where null means no limit.
 * @returns {{bottom: number, top: number}}
 */
function imageElevations(scene, { bottom, top }) {
  if ( Number.isFinite(bottom) && Number.isFinite(top) ) return { bottom, top };
  const placed = [scene.tokens, scene.tiles, scene.drawings]
    .flatMap(collection => collection.map(d => d._source.elevation)).filter(Number.isFinite);
  if ( !Number.isFinite(bottom) ) bottom = Math.min(0, top ?? 0, ...placed);
  if ( !Number.isFinite(top) ) top = Math.max(0, bottom, ...placed) + (4 * scene.grid.distance);
  return { bottom, top };
}
