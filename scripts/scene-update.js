import { mapScene } from './placeables.js';
import { buildStitch } from './stitch.js';

/**
 * @typedef SceneUpdateResult
 * @property {object} update                            The Scene update, with embedded documents.
 * @property {string[]} warnings                        Messages for the user.
 * @property {Record<string, string[]>} deletions       Ids of placeables to delete, by Document name. They aren't
 *                                                      part of the update.
 * @property {Record<string, object[]>} outside         Updates of the placeables to delete, by collection.
 * @property {Record<string, object[]>} creations       Placeables to create afterwards, by Document name, with ids.
 * @property {KeptLevel[]} keptLevels                   Level images kept as Level textures, for cutting them.
 */

/**
 * Build the Scene update for a plan, including all embedded documents. Nothing is saved.
 * @param {Scene} scene
 * @param {TransformPlan} plan
 * @returns {SceneUpdateResult}
 */
export function buildSceneUpdate(scene, plan) {
  const { update, warnings, deletions, outside, keptLevels } = mapScene(scene, plan);
  let creations = {};
  if ( plan.source ) {
    const stitch = buildStitch(scene, plan);
    creations = stitch.creations;
    warnings.push(...stitch.warnings);
    if ( stitch.levels.length ) {
      const levels = new Map((update.levels ?? []).map(l => [l._id, l]));
      for ( const level of stitch.levels ) levels.set(level._id, { ...levels.get(level._id), ...level });
      update.levels = Array.from(levels.values());
    }
  }
  return { update, warnings: Array.from(new Set(warnings)), deletions, outside, creations, keptLevels };
}

/**
 * Count the placeables a plan would delete because they end up outside the scene.
 * @param {Scene} scene
 * @param {TransformPlan} plan
 * @returns {number}
 */
export function countOutside(scene, plan) {
  const { deletions } = mapScene(scene, { ...plan, removeOutside: true });
  return Object.values(deletions).reduce((n, ids) => n + ids.length, 0);
}
