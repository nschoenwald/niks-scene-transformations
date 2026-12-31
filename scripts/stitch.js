import { MODULE_ID, PLACEABLES } from './config.js';
import { applyChanges, mapScene } from './placeables.js';

/**
 * Attaching a scene: copies of its placeables, map images and, if wanted, the Levels this scene doesn't have.
 */

/**
 * @typedef StitchData
 * @property {Record<string, object[]>} creations    Creation data for the copies, by Document name. They have ids, so
 *                                                   create them with `keepId`.
 * @property {object[]} levels                       Level updates: new Levels, and the order of the existing ones.
 * @property {Map<string, string>} levelIds          The Levels that those of the attached scene end up on.
 * @property {string[]} warnings
 */

/**
 * Creation data for the copies of the attached scene's placeables and images.
 * @param {Scene} scene
 * @param {TransformPlan} plan
 * @returns {StitchData}
 */
export function buildStitch(scene, plan) {
  const { scene: other, plan: sourcePlan, tokens, createLevels, distanceScale } = plan.source;
  const { update, warnings } = mapScene(other, sourcePlan);
  const matches = matchLevels(other, scene);
  const missing = createLevels ? other.levels.filter(l => !matches.has(l.id)) : [];
  // A missing Level's id is free in this scene, otherwise it would have matched. So new Levels keep theirs.
  for ( const level of missing ) matches.set(level.id, level.id);
  const levelId = id => matches.get(id) ?? fallbackLevel(other, scene, id);

  const sorts = scene.tiles.map(t => t._source.sort);
  const minSort = Math.min(0, ...sorts) - 1;
  const maxSort = Math.max(0, ...sorts) + 1;

  // Regions attached to a token that isn't copied would stay behind without it
  const copied = {};
  for ( const [documentName, collection] of Object.entries(PLACEABLES) ) {
    if ( (documentName === 'Token') && !tokens ) copied.Token = [];
    else copied[documentName] = applyChanges(other[collection], update[collection] ?? []);
  }
  if ( !tokens ) copied.Region = copied.Region.filter(r => !other.tokens.has(r.attachment?.token));

  const ids = newIds(scene, copied);
  const levelIds = new Map(other.levels.map(level => [level.id, levelId(level.id)]));
  for ( const [from, to] of levelIds ) ids.set(from, to);
  const refs = value => remapReferences(value, ids, other.uuid, scene.uuid);

  for ( const [documentName, list] of Object.entries(copied) ) {
    for ( const d of list ) {
      if ( d._id ) d._id = ids.get(d._id);
      else {
        // Images of the attached scene's Levels sit with this scene's background or foreground
        d.sort = d.flags?.[MODULE_ID]?.layer === 'foreground' ? maxSort : minSort;
        d._id = foundry.utils.randomID();
      }
      delete d._movementHistory;
      delete d._shapeConstraints;
      delete d._regions;
      if ( d.delta?._id ) d.delta._id = d._id;
      if ( Array.isArray(d.levels) ) d.levels = Array.from(new Set(d.levels.map(levelId)));
      if ( typeof d.level === 'string' ) d.level = levelId(d.level);
      for ( const key of ['attachment', 'behaviors', 'flags'] ) if ( d[key] ) d[key] = refs(d[key]);
      if ( distanceScale !== 1 ) scaleRanges(documentName, d, distanceScale);
    }
  }
  return { creations: copied, levels: newLevels(scene, missing, levelId), levelIds, warnings };
}

/* -------------------------------------------- */
/*  Ids                                         */
/* -------------------------------------------- */

/**
 * Ids for the copies. Each keeps its id unless this scene already uses it, for example because one scene was made
 * from the other.
 * @param {Scene} scene
 * @param {Record<string, object[]>} copied
 * @returns {Map<string, string>}
 */
function newIds(scene, copied) {
  const taken = new Set(Object.values(PLACEABLES).flatMap(collection => scene[collection].map(d => d.id)));
  const ids = new Map();
  for ( const { _id: id } of Object.values(copied).flat() ) {
    if ( id && !ids.has(id) ) ids.set(id, taken.has(id) ? foundry.utils.randomID() : id);
  }
  return ids;
}

/**
 * Point references between placeables of the attached scene at their copies: plain ids, relative UUIDs (which core
 * stores for destinations of teleporters within a scene) and UUIDs through the attached scene. References to
 * anything else stay as they are.
 * @param {*} value
 * @param {Map<string, string>} ids
 * @param {string} fromUuid     UUID of the attached scene.
 * @param {string} toUuid       UUID of this scene.
 * @returns {*}
 */
export function remapReferences(value, ids, fromUuid, toUuid) {
  if ( Array.isArray(value) ) return value.map(v => remapReferences(v, ids, fromUuid, toUuid));
  if ( value && (typeof value === 'object') ) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, remapReferences(v, ids, fromUuid, toUuid)]));
  }
  if ( typeof value !== 'string' ) return value;
  if ( ids.has(value) ) return ids.get(value);

  // The rest is "<id>…" for a sibling, or "<Document name>.<id>…"
  const remap = rest => {
    const parts = rest.split('.');
    const i = ids.has(parts[0]) ? 0 : 1;
    if ( (i === 1) && !(parts[0] in PLACEABLES) && (parts[0] !== 'Level') ) return null;
    if ( !ids.has(parts[i]) ) return null;
    parts[i] = ids.get(parts[i]);
    return parts.join('.');
  };
  const [, prefix, rest] = value.match(/^(\.+)(.+)$/) ?? [];
  if ( rest ) {
    const mapped = remap(rest);
    return mapped === null ? value : prefix + mapped;
  }
  if ( value.startsWith(`${fromUuid}.`) ) {
    const mapped = remap(value.slice(fromUuid.length + 1));
    return mapped === null ? value : `${toUuid}.${mapped}`;
  }
  return value;
}

/* -------------------------------------------- */
/*  Levels                                      */
/* -------------------------------------------- */

/** Bottom of a Level, for ordering. */
const bottomOf = level => level._source.elevation.bottom ?? -Infinity;

/** A scene's Levels from the bottom up. */
const fromBottom = scene => scene.levels.contents.sort((a, b) => (bottomOf(a) - bottomOf(b)) || 0);

/**
 * Match the Levels of one scene to the Levels of another, each to a different one: the same id, otherwise the same
 * bottom elevation, otherwise the same place counted from the bottom.
 * @param {Scene} from
 * @param {Scene} to
 * @returns {Map<string, string>}   Levels without a counterpart are missing.
 */
export function matchLevels(from, to) {
  const matches = new Map();
  const used = new Set();
  const source = fromBottom(from);
  const target = fromBottom(to);
  const match = find => {
    source.forEach((level, i) => {
      if ( matches.has(level.id) ) return;
      const found = find(level, i);
      if ( !found || used.has(found.id) ) return;
      matches.set(level.id, found.id);
      used.add(found.id);
    });
  };
  match(level => target.find(t => t.id === level.id));
  match(level => target.find(t => !used.has(t.id) && (bottomOf(t) === bottomOf(level))));
  match((level, i) => target[i]);
  return matches;
}

/**
 * Levels of a scene that attaching it to another would have to create.
 * @param {Scene} other
 * @param {Scene} scene
 * @returns {Level[]}
 */
export function missingLevels(other, scene) {
  const matches = matchLevels(other, scene);
  return other.levels.filter(l => !matches.has(l.id));
}

/** Where things on an unmatched Level go if it isn't created: the same place from the bottom, or the top Level. */
function fallbackLevel(from, to, id) {
  const target = fromBottom(to);
  const i = fromBottom(from).findIndex(l => l.id === id);
  return target[Math.clamp(i, 0, target.length - 1)]?.id ?? id;
}

/**
 * Level updates that add copies of Levels, sorted in among the existing ones by elevation. Their images become tiles
 * like those of the attached scene's other Levels.
 * @param {Scene} scene
 * @param {Level[]} missing
 * @param {(id: string) => string} levelId
 * @returns {object[]}
 */
function newLevels(scene, missing, levelId) {
  if ( !missing.length ) return [];
  const order = scene.levels.contents.sort((a, b) => a._source.sort - b._source.sort);
  for ( const level of missing ) order.splice(order.findLastIndex(l => bottomOf(l) <= bottomOf(level)) + 1, 0, level);
  return order.map((level, i) => {
    const sort = (i + 1) * CONST.SORT_INTEGER_DENSITY;
    if ( !missing.includes(level) ) return { _id: level.id, sort };
    const data = level.toObject();
    delete data.textures;
    delete data._stats;
    for ( const layer of ['background', 'foreground', 'fog'] ) data[layer] = { ...data[layer], src: null };
    const levels = new Set((data.visibility?.levels ?? []).map(levelId));
    levels.delete(level.id);
    data.visibility = { ...data.visibility, levels: Array.from(levels) };
    data.sort = sort;
    return data;
  });
}

/* -------------------------------------------- */
/*  Ranges                                      */
/* -------------------------------------------- */

/**
 * Keep ranges given in grid units the same number of grid spaces long when the scenes measure them differently.
 * @param {string} documentName
 * @param {object} data
 * @param {number} factor
 */
function scaleRanges(documentName, data, factor) {
  const scale = (object, ...keys) => {
    for ( const key of keys ) {
      if ( Number.isFinite(object?.[key]) ) object[key] = Math.round(object[key] * factor * 100) / 100;
    }
  };
  switch ( documentName ) {
    case 'AmbientLight':
      scale(data.config, 'dim', 'bright');
      break;
    case 'AmbientSound':
      scale(data, 'radius');
      break;
    case 'Token':
      scale(data.light, 'dim', 'bright');
      scale(data.sight, 'range');
      scale(data.occludable, 'radius');
      for ( const mode of Object.values(data.detectionModes ?? {}) ) scale(mode, 'range');
      break;
    case 'Wall':
      scale(data.threshold, 'light', 'sight', 'sound');
      break;
  }
}
