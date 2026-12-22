import { MODULE_ID, isVideo, loc } from './config.js';
import { cutRegion } from './geometry.js';

/**
 * Cutting background and foreground images down when space is removed from a scene.
 *
 * Foundry draws tiles in the scene padding too, so an image that reaches past the new scene edge would still show
 * there. The part inside the scene is saved as a new image, and the tile is shrunk to it. This covers the tiles made
 * from Level images now and those made by earlier transformations, turned or mirrored or not.
 *
 * Levels with a fog overlay keep their images as Level textures; their background, foreground and overlay are cut
 * together, so the overlay keeps matching the background.
 *
 * Cutting takes a while (download, encode, upload), and the scene can change meanwhile. So it happens in two steps:
 * `cutImages` saves the files, and `applyCuts` puts them into a Scene update built right before saving it.
 *
 * Where the image goes: the folder of the "imageFolder" setting (an S3 URL picks that bucket), otherwise the same S3
 * bucket as the original image, otherwise `worlds/<world>/niks-scene-transformations`. Module and system folders are
 * never used, because updating the package would delete the files.
 */

/** Folders that belong to installed packages and are replaced when they update. */
const PACKAGE_FOLDER = /^(modules|systems)\//;

/**
 * @typedef ImageItem
 * Images of a Scene update that are cut together.
 * @property {string} key                       Identifies the item in a later build of the same update.
 * @property {string} name                      Name for the user.
 * @property {boolean} filled                   Do the images fill their frame ("fill" fit)?
 * @property {Placement} placement
 * @property {Record<string, string>} layers    Image paths by layer.
 * @property {(region: CutRegion, paths: Record<string, string>, rect: PIXI.Rectangle) => void} apply
 *                                              Put cut images into the update.
 */

/**
 * @typedef ImageCut
 * @property {string} signature                 The item's images and placement when they were cut.
 * @property {CutRegion} region
 * @property {Record<string, string>} paths     Paths of the new files by layer.
 */

/**
 * The background and foreground images in a Scene update.
 * @param {Scene} scene
 * @param {{update: object, keptLevels: KeptLevel[]}} built
 * @returns {ImageItem[]}
 */
function imageItems(scene, { update, keptLevels }) {
  const items = [];
  for ( const data of update.tiles ?? [] ) {
    const source = data._id ? scene.tiles.get(data._id)?._source : null;
    const flags = (source ?? data).flags?.[MODULE_ID];
    if ( !flags?.layer ) continue;
    const tile = { ...source, ...data };
    const texture = { ...source?.texture, ...data.texture };
    if ( !texture.src ) continue;
    items.push({
      key: data._id ?? `${flags.level}.${flags.layer}`,
      name: tile.name,
      filled: (texture.fit ?? 'fill') === 'fill',
      placement: placement(tile, texture, tile.rotation),
      layers: { image: texture.src },
      apply: (region, paths) => Object.assign(data, {
        texture: { ...data.texture, src: paths.image, anchorX: 0.5, anchorY: 0.5,
          scaleX: region.flipX ? -1 : 1, scaleY: region.flipY ? -1 : 1 },
        x: Math.round(region.x),
        y: Math.round(region.y),
        width: Math.max(1, Math.round(region.width)),
        height: Math.max(1, Math.round(region.height)),
      }),
    });
  }
  for ( const level of keptLevels ) {
    const data = update.levels?.find(l => l._id === level.level);
    if ( !data ) continue;
    items.push({
      key: level.level,
      name: level.name,
      filled: true,
      placement: placement(level, level, level.rotation),
      layers: Object.fromEntries(Object.entries(level.layers).filter(([, src]) => src)),
      apply: (region, paths, rect) => {
        for ( const [layer, path] of Object.entries(paths) ) data[`${layer}.src`] = path;
        // Level textures are sized to the scene rectangle and placed from its center
        Object.assign(data.textures, {
          anchorX: 0.5, anchorY: 0.5,
          offsetX: region.x - (rect.x + (rect.width / 2)),
          offsetY: region.y - (rect.y + (rect.height / 2)),
          scaleX: (region.flipX ? -1 : 1) * (region.width / rect.width),
          scaleY: (region.flipY ? -1 : 1) * (region.height / rect.height),
        });
      },
    });
  }
  return items;
}

/** The placement of a tile or kept Level texture, with defaults filled in. */
function placement({ x, y, width, height }, { anchorX, anchorY, scaleX, scaleY }, rotation) {
  return { x, y, width, height, anchorX: anchorX ?? 0.5, anchorY: anchorY ?? 0.5, scaleX: scaleX ?? 1,
    scaleY: scaleY ?? 1, rotation: rotation ?? 0 };
}

/** What a cut depends on, besides the scene rectangle. */
const signature = item => JSON.stringify([item.placement, item.layers]);

/**
 * Save the parts of the images inside the scene rectangle as new files. The update isn't changed, see
 * {@link applyCuts}. Videos, images turned by anything but quarter turns, images with another fit than "fill" and
 * images that can't be read or saved are left whole, with a warning.
 * @param {Scene} scene
 * @param {{update: object, keptLevels: KeptLevel[]}} built
 * @param {PIXI.Rectangle} rect             The new scene rectangle.
 * @param {string[]} warnings               Warnings for the user are added here.
 * @param {string} [sceneName]              Names the new files.
 * @returns {Promise<Map<string, ImageCut>>}
 */
export async function cutImages(scene, built, rect, warnings, sceneName = scene.name) {
  const cuts = new Map();
  const names = new Set();
  const stamp = timestamp(new Date());
  // Several images can have the same name, for example tiles of an attached scene: number them
  const fileName = (name, layer) => {
    const base = [slug(sceneName, 'scene'), slug(name, 'image'), ...(layer === 'image' ? [] : [layer]), stamp].join('-');
    let unique = base;
    for ( let i = 2; names.has(unique); i++ ) unique = `${base}-${i}`;
    names.add(unique);
    return `${unique}.webp`;
  };

  for ( const item of imageItems(scene, built) ) {
    const region = cutRegion(item.placement, rect);
    if ( (region === 'whole') || (region === 'none') ) continue;
    const images = {};
    try {
      if ( (region === 'unsupported') || !item.filled || Object.values(item.layers).some(isVideo) ) {
        throw new Error('unsupported');
      }
      for ( const [layer, src] of Object.entries(item.layers) ) images[layer] = await loadImage(src);
      // Core lays the overlay over the background only when both images have the same size. Otherwise it repeats the
      // overlay across the canvas, and a cut would show as seams.
      const { background, fog } = images;
      const repeated = fog && ((fog.width !== background?.width) || (fog.height !== background?.height));
      const paths = {};
      for ( const [layer, image] of Object.entries(images) ) {
        if ( (layer === 'fog') && repeated ) continue;
        const src = item.layers[layer];
        paths[layer] = await saveCut(image, region.source, uploadTarget(src, warnings), fileName(item.name, layer));
      }
      cuts.set(item.key, { signature: signature(item), region, paths });
    } catch(err) {
      console.warn(`${MODULE_ID} | Could not cut the images of "${item.name}".`, err);
      warnings.push(cropFailed(item));
    } finally {
      for ( const image of Object.values(images) ) image.close();
    }
  }
  return cuts;
}

/**
 * Put cut images into a Scene update. Images that were moved or replaced since they were cut stay whole.
 * @param {Scene} scene
 * @param {{update: object, keptLevels: KeptLevel[]}} built
 * @param {Map<string, ImageCut>} cuts
 * @param {PIXI.Rectangle} rect
 * @param {string[]} warnings
 */
export function applyCuts(scene, built, cuts, rect, warnings) {
  for ( const item of imageItems(scene, built) ) {
    const cut = cuts.get(item.key);
    if ( !cut ) continue;
    if ( cut.signature === signature(item) ) item.apply(cut.region, cut.paths, rect);
    else warnings.push(cropFailed(item));
  }
}

const cropFailed = item => game.i18n.format(`${MODULE_ID}.Warning.CropFailed`, { name: item.name });

/**
 * @param {string} src
 * @returns {Promise<ImageBitmap>}
 */
async function loadImage(src) {
  const response = await fetch(src);
  if ( !response.ok ) throw new Error(`HTTP ${response.status}`);
  return createImageBitmap(await response.blob());
}

/**
 * Save a part of an image as a new file, at the image's own resolution.
 * @param {ImageBitmap} image
 * @param {{x: number, y: number, width: number, height: number}} part    From 0 to 1.
 * @param {UploadTarget} target
 * @param {string} name
 * @returns {Promise<string>}   The path of the new file.
 */
async function saveCut(image, part, target, name) {
  const left = Math.round(part.x * image.width);
  const top = Math.round(part.y * image.height);
  const width = Math.max(1, Math.round(part.width * image.width));
  const height = Math.max(1, Math.round(part.height * image.height));
  const canvas = new OffscreenCanvas(width, height);
  canvas.getContext('2d').drawImage(image, left, top, width, height, 0, 0, width, height);
  const blob = await canvas.convertToBlob({ type: 'image/webp', quality: 0.92 });

  const file = new File([blob], name, { type: 'image/webp' });
  await ensureFolder(target);
  const FilePicker = foundry.applications.apps.FilePicker.implementation;
  const body = target.bucket ? { bucket: target.bucket } : {};
  const result = await FilePicker.upload(target.source, target.path, file, body, { notify: false });
  if ( !result?.path ) throw new Error(loc('Error.Upload'));
  return result.path;
}

/**
 * @typedef UploadTarget
 * @property {"data"|"s3"} source
 * @property {string} path          Folder within the source.
 * @property {string} [bucket]      S3 bucket.
 */

/**
 * Where to save a cut image.
 * @param {string} src              The original image.
 * @param {string[]} warnings       A warning is added if the folder setting can't be used.
 * @returns {UploadTarget}
 */
export function uploadTarget(src, warnings = []) {
  const FilePicker = foundry.applications.apps.FilePicker.implementation;
  const fallback = { source: 'data', path: `worlds/${game.world.id}/${MODULE_ID}` };
  const folder = String(game.settings.get(MODULE_ID, 'imageFolder') ?? '').trim().replace(/\/+$/, '');
  if ( folder ) {
    const s3 = FilePicker.matchS3URL(folder);
    if ( s3 ) return { source: 's3', bucket: s3.groups.bucket, path: s3.groups.key.replace(/\/+$/, '') };
    if ( !PACKAGE_FOLDER.test(folder) ) return { source: 'data', path: folder };
    const warning = game.i18n.format(`${MODULE_ID}.Warning.PackageFolder`, { folder });
    if ( !warnings.includes(warning) ) warnings.push(warning);
    return fallback;
  }
  const s3 = FilePicker.matchS3URL(src);
  if ( s3 ) return { source: 's3', bucket: s3.groups.bucket, path: MODULE_ID };
  return fallback;
}

/**
 * A file name part from a name, or the fallback if nothing is left of it.
 * @param {string} name
 * @param {string} fallback
 * @returns {string}
 */
function slug(name, fallback) {
  return String(name ?? '').slugify({ strict: true }) || fallback;
}

/**
 * A local date and time for file names, such as 2026-10-30-232315.
 * @param {Date} date
 * @returns {string}
 */
function timestamp(date) {
  const pad = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}-`
    + `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

/**
 * Create the folder for cut images, and any missing parent folders.
 * @param {UploadTarget} target
 */
async function ensureFolder({ source, path, bucket }) {
  const FilePicker = foundry.applications.apps.FilePicker.implementation;
  const options = bucket ? { bucket } : {};
  try {
    await FilePicker.browse(source, path, options);
    return;
  } catch {
    // Missing: create it below
  }
  let current = '';
  for ( const part of path.split('/').filter(Boolean) ) {
    current = current ? `${current}/${part}` : part;
    try {
      await FilePicker.browse(source, current, options);
    } catch {
      await FilePicker.createDirectory(source, current, options);
    }
  }
}
