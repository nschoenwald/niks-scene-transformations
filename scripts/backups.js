import { MODULE_ID, PLACEABLES, TransformError, loc } from './config.js';
import { canvasRedrawn, finishTransformation } from './canvas-sync.js';
import { FOG_ID, getFog } from './simple-fog.js';

/** Backup copies of scenes: made before a transformation, flagged with the scene they belong to. */

/**
 * Save a copy of a scene. A scene in a compendium is copied within that compendium.
 * @param {Scene} scene
 * @param {string} type     The type of transformation about to be applied.
 * @returns {Promise<Scene>}
 */
export function createBackup(scene, type) {
  return scene.clone({
    name: game.i18n.format(`${MODULE_ID}.Backup.Name`, {
      name: scene.name,
      time: new Date().toLocaleTimeString(game.i18n.lang, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }),
    }),
    active: false,
    navigation: false,
    flags: { [MODULE_ID]: { backup: { of: scene.id, type, time: Date.now() } } },
  }, { save: true });
}

/**
 * The newest entry that is a backup of a scene.
 * @param {Iterable<Scene|object>} entries    Scenes or compendium index entries.
 * @param {string} sceneId
 */
function newest(entries, sceneId) {
  let latest = null;
  let time = -Infinity;
  for ( const entry of entries ) {
    const info = entry.flags?.[MODULE_ID]?.backup;
    if ( (info?.of !== sceneId) || (latest && !(info.time > time)) ) continue;
    latest = entry;
    time = info.time;
  }
  return latest;
}

/**
 * The most recent backup copy of a scene in the world. For scenes in a compendium, use {@link loadBackup}.
 * @param {Scene} scene
 * @returns {Scene|null}
 */
export function findBackup(scene) {
  return scene.pack ? null : newest(game.scenes, scene.id);
}

/**
 * The most recent backup copy of a scene, also for scenes in a compendium.
 * @param {Scene} scene
 * @returns {Promise<Scene|null>}
 */
export async function loadBackup(scene) {
  if ( !scene.pack ) return findBackup(scene);
  const pack = game.packs.get(scene.pack);
  if ( !pack ) return null;
  const index = await pack.getIndex({ fields: [`flags.${MODULE_ID}.backup`] });
  const entry = newest(index, scene.id);
  return entry ? ((await pack.getDocument(entry._id)) ?? null) : null;
}

/**
 * Restore a scene from a backup copy and delete the copy. The scene keeps its id, name, folder and navigation, so
 * links, combats and journal pins pointing at it keep working, and placeables get back the ids they had.
 * @param {Scene} scene
 * @param {Scene} backup
 * @param {object} [options]
 * @param {boolean} [options.resetFog=true]
 * @param {boolean} [options.thumbnail=true]
 * @returns {Promise<Scene>}
 */
export async function restoreBackup(scene, backup, { resetFog = true, thumbnail = true } = {}) {
  if ( !game.user.isGM ) throw new TransformError(loc('Error.NotGM'));
  if ( backup?.getFlag(MODULE_ID, 'backup')?.of !== scene.id ) throw new TransformError(loc('Error.NoBackup'));

  const data = backup.toObject();
  for ( const key of ['_id', 'name', 'navName', 'active', 'navigation', 'navOrder', 'folder', 'sort', 'ownership',
    '_stats', 'thumb'] ) delete data[key];
  delete data.flags?.[MODULE_ID]?.backup;

  // Replace the embedded collections as a whole: placeables added since are removed, and none are deleted and
  // created again, so no token leaves its combat
  for ( const collection of [...Object.values(PLACEABLES), 'levels'] ) {
    if ( collection in data ) data[collection] = _replace(data[collection]);
  }
  // The same for the fog of Nik's Simple Fog, or changes made since would stay among the restored ones
  if ( data.flags?.[FOG_ID] ) data.flags[FOG_ID] = _replace(data.flags[FOG_ID]);
  else if ( getFog(scene) ) (data.flags ??= {})[FOG_ID] = _del;
  const redrawn = canvasRedrawn(scene);
  await scene.update(data, { [MODULE_ID]: { type: 'restore' } });
  await redrawn;
  await backup.delete();
  await finishTransformation(scene, { resetFog, thumbnail });
  return scene;
}
