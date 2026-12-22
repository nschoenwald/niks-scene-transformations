export const MODULE_ID = 'niks-scene-transformations';

/** Id of the tab and template part added to Scene Configuration. */
export const TAB_ID = 'niksTransform';

/**
 * Localize a key of this module.
 * @param {string} key    The key without the module prefix.
 * @returns {string}
 */
export function loc(key) {
  return game.i18n.localize(`${MODULE_ID}.${key}`);
}

/** Embedded collections holding placeables, by Document name. */
export const PLACEABLES = {
  Token: 'tokens', Tile: 'tiles', Drawing: 'drawings', AmbientLight: 'lights', AmbientSound: 'sounds',
  Note: 'notes', Wall: 'walls', Region: 'regions',
};

/** Error with a message meant for the user. */
export class TransformError extends Error {}

/**
 * Is the file a video?
 * @param {string} src
 * @returns {boolean}
 */
export function isVideo(src) {
  return src.split('?')[0].split('.').pop().toLowerCase() in CONST.VIDEO_FILE_EXTENSIONS;
}
