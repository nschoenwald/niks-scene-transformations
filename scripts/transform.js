import { MODULE_ID, PLACEABLES, TransformError, loc } from './config.js';
import { createBackup } from './backups.js';
import { canvasRedrawn, finishTransformation } from './canvas-sync.js';
import { applyCuts, cutImages } from './image-crop.js';
import { applyChanges } from './placeables.js';
import { planExtract, sceneShape } from './plans.js';
import { buildSceneUpdate } from './scene-update.js';

/**
 * Saving scene transformations.
 *
 * A plan (plans.js) is applied to every placeable in a single Scene update (scene-update.js), the same way Foundry's
 * own "reposition objects on resize" works, so the canvas redraws once and no token movement workflow (animation,
 * wall collision, region events) runs.
 */

/**
 * A plan holds for the size and grid the scenes had when it was made. Refuse to apply it after they changed.
 * @param {Scene} scene
 * @param {TransformPlan} plan
 */
function assertCurrent(scene, plan) {
  const { shape, source } = plan;
  if ( (shape && (shape !== sceneShape(scene))) || (source?.shape && (source.shape !== sceneShape(source.scene))) ) {
    throw new TransformError(loc('Error.SceneChanged'));
  }
}

/**
 * Transform a scene according to a plan.
 * @param {Scene} scene
 * @param {TransformPlan} plan
 * @param {object} [options]
 * @param {boolean} [options.backup=false]      Save a copy of the untransformed scene first.
 * @param {boolean} [options.resetFog=true]     Reset fog exploration, which no longer matches the map.
 * @param {boolean} [options.thumbnail=true]    Regenerate the scene thumbnail.
 * @returns {Promise<{scene: Scene, backup: Scene|null, warnings: string[]}>}
 */
export async function transformScene(scene, plan, { backup = false, resetFog = true, thumbnail = true } = {}) {
  if ( !game.user.isGM ) throw new TransformError(loc('Error.NotGM'));
  assertCurrent(scene, plan);

  // The slow steps come first. The update is built after them, from the scene as it is then, so tokens moved and
  // placeables added in the meantime are transformed too. Nothing may be awaited between building and saving.
  const warnings = [];
  const cuts = plan.cropImages ? await cutImages(scene, buildSceneUpdate(scene, plan), plan.rect, warnings) : null;
  const copy = backup ? await createBackup(scene, plan.type) : null;
  let built;
  try {
    assertCurrent(scene, plan);
    built = buildSceneUpdate(scene, plan);
  } catch(err) {
    await copy?.delete();
    throw err;
  }
  if ( cuts ) applyCuts(scene, built, cuts, plan.rect, warnings);
  const { update, deletions, outside, creations } = built;
  warnings.push(...built.warnings);

  // Placeables to delete move along first and are deleted after the update went through. If it fails, nothing is lost.
  for ( const [collection, data] of Object.entries(outside) ) update[collection] = [...update[collection], ...data];
  const redrawn = canvasRedrawn(scene);
  await scene.update(update, { [MODULE_ID]: { type: plan.type, angle: plan.angle, mirror: plan.mirror } });
  await redrawn;

  // Regions before tokens: core deletes the Regions attached to a deleted token by itself
  for ( const documentName of Object.keys(PLACEABLES).reverse() ) {
    const ids = (deletions[documentName] ?? []).filter(id => scene[PLACEABLES[documentName]].has(id));
    if ( ids.length ) await scene.deleteEmbeddedDocuments(documentName, ids);
  }

  // Copies are created as documents of their own, so creation hooks and Region behaviors run as usual. Tokens come
  // first, because Regions can be attached to them.
  for ( const [documentName, data] of Object.entries(creations) ) {
    if ( data.length ) await scene.createEmbeddedDocuments(documentName, data, { keepId: true });
  }

  await finishTransformation(scene, { resetFog, thumbnail });
  return { scene, backup: copy, warnings: Array.from(new Set(warnings)) };
}

/**
 * Create a new scene from an area of a scene. The scene itself isn't changed. The new scene is put together first and
 * created once, so nothing outside the area is ever sent to players or triggers Region behaviors.
 * @param {Scene} scene
 * @param {{x: number, y: number, width: number, height: number}} area   In grid spaces, see {@link extractGrid}.
 * @param {object} [options]
 * @param {string} [options.name]           Name of the new scene.
 * @param {boolean} [options.tokens=true]   Copy tokens in the area.
 * @returns {Promise<{scene: Scene, warnings: string[]}>}
 */
export async function extractScene(scene, area, { name, tokens = true } = {}) {
  if ( !game.user.isGM ) throw new TransformError(loc('Error.NotGM'));
  const plan = planExtract(scene, area, { tokens });
  name = name?.trim() || game.i18n.format(`${MODULE_ID}.Extract.DefaultName`, { name: scene.name });

  const warnings = [];
  const cuts = await cutImages(scene, buildSceneUpdate(scene, plan), plan.rect, warnings, name);
  assertCurrent(scene, plan);
  const built = buildSceneUpdate(scene, plan);
  applyCuts(scene, built, cuts, plan.rect, warnings);
  warnings.push(...built.warnings);

  const copy = await getDocumentClass('Scene').create(extractData(scene, built.update, name));
  // Core makes a thumbnail on creation only for scenes with a Level background
  await finishTransformation(copy, { resetFog: false, thumbnail: !copy.thumb });
  return { scene: copy, warnings: Array.from(new Set(warnings)) };
}

/**
 * Creation data for a scene cut down by an extract update. It keeps all scene settings and the ids of placeables.
 * @param {Scene} scene
 * @param {object} update
 * @param {string} name
 * @returns {object}
 */
export function extractData(scene, update, name) {
  const { levels, ...changes } = update;
  const data = scene.toObject();
  for ( const key of ['_id', '_stats', 'thumb', 'navOrder', 'sort'] ) delete data[key];
  delete data.flags?.[MODULE_ID]?.backup;
  for ( const collection of Object.values(PLACEABLES) ) {
    data[collection] = applyChanges(scene[collection], changes[collection] ?? []);
    delete changes[collection];
  }
  const levelChanges = new Map((levels ?? []).map(l => [l._id, l]));
  for ( const level of data.levels ) foundry.utils.mergeObject(level, levelChanges.get(level._id) ?? {});
  // The fog of Nik's Simple Fog comes as a replacement of the old one
  foundry.utils.mergeObject(data, changes, { applyOperators: true });

  // Regions go with the token they're attached to, as when a token is deleted
  const has = (collection, id) => data[collection].some(d => d._id === id);
  data.regions = data.regions.filter(r => !r.attachment?.token || has('tokens', r.attachment.token));
  for ( const token of data.tokens ) token._regions = (token._regions ?? []).filter(id => has('regions', id));
  return Object.assign(data, { name, active: false, navigation: false });
}
