import { MODULE_ID } from './config.js';

/** Longest time in milliseconds to wait for the canvas to redraw after an update. */
const REDRAW_TIMEOUT = 20000;

/**
 * When the scene is on the canvas, the update makes core redraw the canvas without waiting for it. Resetting fog or
 * rendering the thumbnail during that redraw leaves the canvas black, so wait for it to finish.
 * Call before the update; the returned promise resolves once the canvas is ready again (or right away).
 * @param {Scene} scene
 * @returns {Promise<void>}
 */
export function canvasRedrawn(scene) {
  if ( canvas.scene !== scene ) return Promise.resolve();
  return new Promise(resolve => {
    const id = Hooks.once('canvasReady', () => {
      clearTimeout(timeout);
      resolve();
    });
    // Don't wait forever if the update didn't redraw the canvas or the redraw failed
    const timeout = setTimeout(() => {
      Hooks.off('canvasReady', id);
      resolve();
    }, REDRAW_TIMEOUT);
  });
}

/**
 * Reset fog and regenerate the thumbnail after the scene changed.
 * @param {Scene} scene
 * @param {object} options
 * @param {boolean} options.resetFog
 * @param {boolean} options.thumbnail
 */
export async function finishTransformation(scene, { resetFog, thumbnail }) {
  // Scenes in a compendium have no fog; their id could be that of a scene imported from it
  if ( resetFog && !scene.pack ) game.socket.emit('resetFog', scene.id);
  if ( thumbnail ) {
    try {
      const { thumb } = await scene.createThumbnail() ?? {};
      if ( thumb ) await scene.update({ thumb }, { diff: false });
    } catch(err) {
      console.warn(`${MODULE_ID} | Could not regenerate the thumbnail of scene "${scene.name}".`, err);
    }
  }
  // Last resort: redraw a canvas that didn't come back, which the GM would otherwise do with "View Scene"
  if ( (canvas.scene === scene) && !canvas.ready ) await canvas.draw();
}
