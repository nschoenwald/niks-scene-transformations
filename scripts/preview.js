import { MODULE_ID, isVideo } from './config.js';
import { renderAreaSelection } from './area-selector.js';
import { SIDES, gridStep } from './plans.js';
import { attachRender } from './scene-render.js';

/** The preview of the Transform tab. Everything it shows is read off the plan, so it matches what gets applied. */

/** Largest size of the preview in pixels. */
const PREVIEW = { width: 500, height: 220 };

/**
 * @typedef PreviewLayout
 * Where things are in the preview, in scene pixels from the new scene's top-left corner.
 * @property {{x: number, y: number, width: number, height: number}} bounds    The part shown.
 * @property {{x: number, y: number, width: number, height: number}} scene     The new scene.
 * @property {{x: number, y: number, width: number, height: number}} map       The current map, before turning it.
 * @property {string} transform                 CSS transform turning or mirroring the map around its center.
 * @property {{x: number, y: number, width: number, height: number}|null} other    An attached scene.
 * @property {Record<string, {x: number, y: number, width: number, height: number}>} cuts
 *                                              Parts of the map that are removed, from the map's corner, by side.
 * @property {boolean} adds                     Is space added?
 * @property {{width: number, height: number}} size       Size of the new scene.
 * @property {{x: number, y: number}} step      Its grid step, see {@link gridStep}.
 * @property {number} scale                     Preview pixels per scene pixel.
 */

/**
 * Lay out the preview for a plan.
 * @param {Scene} scene
 * @param {TransformPlan|null} plan     Null shows the scene as it is.
 * @returns {PreviewLayout}
 */
export function previewLayout(scene, plan) {
  const rect = scene.dimensions.sceneRect;
  const { width: W, height: H } = rect;
  const whole = { x: 0, y: 0, width: W, height: H };
  const layout = {
    bounds: whole, scene: whole, map: whole, transform: '', other: null, cuts: {}, adds: false,
    size: { width: W, height: H }, step: gridStep(scene.grid),
  };
  let fit = layout.bounds;
  if ( plan ) {
    const to = plan.rect;
    layout.size = { width: to.width, height: to.height };
    layout.step = gridStep(plan.grid);
    if ( plan.type !== 'extract' ) { // Extracting shows this scene, to choose the area on
      const k = plan.scale;
      const center = plan.mapPoint(rect.x + (W / 2), rect.y + (H / 2));
      const map = { x: center.x - to.x - (W * k / 2), y: center.y - to.y - (H * k / 2), width: W * k, height: H * k };
      Object.assign(layout, { scene: { x: 0, y: 0, ...layout.size }, map });
      if ( plan.mirror ) layout.transform = plan.mirror === 'x' ? 'scaleX(-1)' : 'scaleY(-1)';
      else if ( plan.angle ) layout.transform = `rotate(${plan.angle}deg)`;
      layout.bounds = layout.scene;
      if ( plan.type === 'pad' ) {
        // Space that is removed stays visible, shaded, outside the new scene's edge
        const x = Math.min(0, map.x);
        const y = Math.min(0, map.y);
        layout.bounds = { x, y, width: Math.max(to.width, map.x + W) - x, height: Math.max(to.height, map.y + H) - y };
        layout.cuts = cutStrips(map, to);
        layout.adds = (layout.bounds.width > W) || (layout.bounds.height > H);
      }
      if ( plan.source ) {
        const r = plan.source.rect;
        layout.other = { x: r.x - to.x, y: r.y - to.y, width: r.width, height: r.height };
      }
    }
    // Sized to the larger of the two when the grid size changes, so the map visibly grows or shrinks
    fit = plan.type === 'grid' ? { width: Math.max(W, to.width), height: Math.max(H, to.height) } : layout.bounds;
  }
  layout.scale = Math.min(PREVIEW.width / fit.width, PREVIEW.height / fit.height);
  return layout;
}

/** The parts of the map outside the new scene: up to four strips around the part that is kept. */
function cutStrips(map, { width, height }) {
  const { width: W, height: H } = map;
  const left = Math.max(0, -map.x);
  const top = Math.max(0, -map.y);
  const right = Math.min(W, width - map.x);
  const bottom = Math.min(H, height - map.y);
  const strips = {
    top: { x: 0, y: 0, width: W, height: top },
    bottom: { x: 0, y: bottom, width: W, height: H - bottom },
    left: { x: 0, y: top, width: left, height: bottom - top },
    right: { x: right, y: top, width: W - right, height: bottom - top },
  };
  return Object.fromEntries(Object.entries(strips).filter(([, r]) => (r.width > 0) && (r.height > 0)));
}

/**
 * Show a layout in the tab.
 * @param {HTMLElement} tab
 * @param {Scene} scene
 * @param {PreviewLayout} layout
 * @param {object} options
 * @param {Scene|null} options.other            The scene to attach.
 * @param {GridArea|null} options.area          The area to extract, while choosing one.
 */
export function renderPreview(tab, scene, layout, { other, area }) {
  const { bounds, map, scale } = layout;
  const container = tab.querySelector('.nst-preview-area');
  container.style.width = `${Math.round(bounds.width * scale)}px`;
  container.style.height = `${Math.round(bounds.height * scale)}px`;
  position(tab.querySelector('.nst-preview-scene'), layout.scene, bounds);

  // The background image shows right away; the rendered map with its tiles replaces it once ready
  const mapElement = tab.querySelector('.nst-preview-map:not(.nst-preview-other)');
  placeMap(mapElement, scene, map, bounds);
  mapElement.style.transform = layout.transform;
  const otherElement = tab.querySelector('.nst-preview-other');
  otherElement.hidden = !layout.other;
  if ( layout.other ) placeMap(otherElement, other, layout.other, bounds);

  for ( const strip of tab.querySelectorAll('[data-nst-cut]') ) {
    const rect = layout.cuts[strip.dataset.nstCut];
    strip.hidden = !rect;
    if ( rect ) position(strip, rect, { x: 0, y: 0, width: map.width, height: map.height });
  }

  container.classList.toggle('nst-selecting', !!area);
  tab.querySelector('.nst-preview-select').hidden = !area;
  tab.querySelector('[data-nst-select-hint]').hidden = !area;
  if ( area ) renderAreaSelection(tab, scene, area, scale);
  else tab.querySelector('.nst-preview-grid').hidden = true;

  const removes = SIDES.some(s => s in layout.cuts);
  tab.querySelector('[data-nst-legend]').hidden = !removes && !layout.adds;
  tab.querySelector('[data-nst-legend="added"]').hidden = !layout.adds;
  tab.querySelector('[data-nst-legend="removed"]').hidden = !removes;

  const describe = ({ width, height }, step) => game.i18n.format(`${MODULE_ID}.Size.Value`, {
    width, height, columns: Math.round(width / step.x), rows: Math.round(height / step.y),
  });
  tab.querySelector('[data-nst-size="current"]').textContent = describe(scene.dimensions.sceneRect, gridStep(scene.grid));
  tab.querySelector('[data-nst-size="new"]').textContent = describe(layout.size, layout.step);
}

/** Position an element in percent of an outer rectangle. */
function position(element, rect, outer) {
  Object.assign(element.style, {
    left: `${((rect.x - outer.x) / outer.width) * 100}%`,
    top: `${((rect.y - outer.y) / outer.height) * 100}%`,
    width: `${(rect.width / outer.width) * 100}%`,
    height: `${(rect.height / outer.height) * 100}%`,
  });
}

/** Position a scene's map and show its picture. */
function placeMap(element, scene, rect, outer) {
  position(element, rect, outer);
  const src = previewImage(scene);
  element.style.backgroundImage = src ? `url(${JSON.stringify(src)})` : '';
  element.classList.toggle('no-image', !src);
  attachRender(element, scene);
}

/**
 * The background image of the Level the scene opens on, unless it is a video.
 * @param {Scene} scene
 * @returns {string|null}
 */
function previewImage(scene) {
  const level = (scene.isView && (canvas.level?.parent === scene)) ? canvas.level : scene.initialLevel;
  const src = level?._source.background?.src;
  return src && !isVideo(src) ? src : null;
}
