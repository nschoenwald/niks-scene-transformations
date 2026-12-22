import { MODULE_ID, PLACEABLES, TAB_ID, TransformError, loc } from './config.js';
import { readArea, wireAreaSelector } from './area-selector.js';
import { loadBackup, restoreBackup } from './backups.js';
import {
  MIRRORS, SIDES, canExtract, canRotate, planExtract, planGridSize, planMirror, planResize, planRotation, planStitch,
} from './plans.js';
import { previewLayout, renderPreview } from './preview.js';
import { buildSceneUpdate, countOutside } from './scene-update.js';
import { missingLevels } from './stitch.js';
import { extractScene, transformScene } from './transform.js';

/**
 * The "Transform" tab of Scene Configuration.
 *
 * Its inputs have no `name`, so they are never submitted with the scene form. Their change events are stopped at the
 * tab, because SceneConfig#_onChangeForm syncs all inputs sharing the changed input's name, which would include every
 * unnamed input. The tab applies its transformation directly with its own button.
 */

/** Width of the Scene Configuration window, which core sizes (600px) to fit only its own six tabs in one row. */
const SHEET_WIDTH = 680;

/**
 * Add the tab and its template part to SceneConfig.
 */
export function registerSceneConfigTab() {
  addTab(foundry.applications.sheets.SceneConfig);
  Hooks.once('setup', addTabToSceneSheets);
  Hooks.once('i18nInit', shortenMiscLabel);
  Hooks.on('renderSceneConfig', onRenderSceneConfig);
}

/**
 * Add the tab to Scene sheets of systems and modules that subclass SceneConfig. Such a subclass can copy core's
 * PARTS (or TABS, DEFAULT_OPTIONS) when its script loads, before this module's `init`, so the change to core's class
 * doesn't reach it. Daggerheart's sheet, for example, copies PARTS but shares core's TABS: it showed the tab button
 * with no content. Runs on `setup`, after every package has registered its sheets in `init`.
 */
function addTabToSceneSheets() {
  const SceneConfig = foundry.applications.sheets.SceneConfig;
  const sheets = Object.values(CONFIG.Scene.sheetClasses ?? {}).flatMap(byId => Object.values(byId));
  for ( const { cls } of sheets ) {
    if ( (cls !== SceneConfig) && (cls?.prototype instanceof SceneConfig) ) addTab(cls);
  }
}

/**
 * Add the tab's part, tab entry and window width to a SceneConfig class, where missing.
 * @param {typeof foundry.applications.sheets.SceneConfig} cls
 */
function addTab(cls) {
  if ( !(TAB_ID in cls.PARTS) ) {
    const part = { template: `modules/${MODULE_ID}/templates/scene-config-tab.hbs`, scrollable: [''] };
    const { footer, ...parts } = cls.PARTS;
    cls.PARTS = footer ? { ...parts, [TAB_ID]: part, footer } : { ...parts, [TAB_ID]: part };
  }
  const tabs = cls.TABS?.sheet?.tabs;
  if ( tabs && !tabs.some(t => t.id === TAB_ID) ) {
    tabs.push({ id: TAB_ID, icon: 'fa-solid fa-arrows-rotate', label: `${MODULE_ID}.Tab.Label` });
  }
  const position = cls.DEFAULT_OPTIONS.position;
  if ( position && !(position.width >= SHEET_WIDTH) ) position.width = SHEET_WIDTH;
}

/**
 * Use a shorter label for core's "Miscellaneous" tab, to leave room for the Transform tab. Only in languages that
 * have the short label: the others keep core's translation instead of falling back to English.
 */
function shortenMiscLabel() {
  const key = `${MODULE_ID}.Tab.Misc`;
  if ( !game.i18n.has(key, false) ) return;
  const misc = foundry.applications.sheets.SceneConfig.TABS.sheet.tabs.find(t => t.id === 'misc');
  if ( misc ) misc.label = key;
}

/**
 * Set the tab up after each render that included it, once it is first shown. Its preview loads the scene's full-size
 * map images, which would be wasted when the window is opened for something else.
 * @param {SceneConfig} app
 * @param {HTMLElement} element
 */
function onRenderSceneConfig(app, element) {
  const tab = element.querySelector(`.tab[data-tab="${TAB_ID}"]`);
  if ( !tab || tab.dataset.nstReady ) return;
  tab.dataset.nstReady = 'true';
  const isActive = () => tab.classList.contains('active');
  if ( isActive() ) return setupTab(app, tab);
  const observer = new MutationObserver(() => {
    if ( !isActive() ) return;
    observer.disconnect();
    setupTab(app, tab);
  });
  observer.observe(tab, { attributes: true, attributeFilter: ['class'] });
}

/**
 * Fill in the inputs, attach the event handlers and show the preview.
 * @param {SceneConfig} app
 * @param {HTMLElement} tab
 */
function setupTab(app, tab) {
  const scene = app.document;

  if ( !canRotate(scene) ) {
    tab.querySelector('[data-nst="mode"] option[value="rotate"]').disabled = true;
    tab.querySelector('[data-nst-hex]').hidden = false;
  }
  if ( !canExtract(scene) ) tab.querySelector('[data-nst="mode"] option[value="extract"]').disabled = true;
  field(tab, 'exName').value = game.i18n.format(`${MODULE_ID}.Extract.DefaultName`, { name: scene.name });
  const gridSize = field(tab, 'gridSize');
  gridSize.min = CONST.GRID_MIN_SIZE;
  gridSize.value = scene._source.grid.size;

  // Scenes that can be attached, sorted by name
  const other = field(tab, 'other');
  const scenes = game.scenes.filter(s => s.id !== scene.id).sort((a, b) => a.name.localeCompare(b.name, game.i18n.lang));
  for ( const s of scenes ) {
    const option = document.createElement('option');
    option.value = s.id;
    option.textContent = s.name;
    other.append(option);
  }

  showBackup(app, tab).catch(err => {
    console.warn(`${MODULE_ID} | Could not look for a backup of scene "${scene.name}".`, err);
  });

  const updateOutside = foundry.utils.debounce(() => refreshOutside(tab, scene), 200);
  const updateSummary = foundry.utils.debounce(() => refreshSummary(tab, scene), 200);
  const onChange = event => {
    event.stopPropagation();
    const side = event.target.dataset.nst;
    if ( SIDES.includes(side) && field(tab, 'linked').checked ) {
      for ( const s of SIDES ) if ( s !== side ) field(tab, s).value = event.target.value;
    }
    refresh(app, tab);
    updateOutside();
    updateSummary();
  };
  if ( canExtract(scene) ) {
    wireAreaSelector(tab, scene, () => {
      refresh(app, tab);
      updateSummary();
    });
  }
  tab.addEventListener('change', onChange);
  tab.addEventListener('input', onChange);
  tab.addEventListener('keydown', event => {
    if ( (event.key === 'Enter') && (event.target.tagName === 'INPUT') ) event.preventDefault();
  });
  tab.querySelector('[data-nst-apply]').addEventListener('click', event => apply(app, tab, event.currentTarget));

  refresh(app, tab);
  updateSummary();
}

/**
 * Offer undoing the last transformation, if it kept a backup copy.
 * @param {SceneConfig} app
 * @param {HTMLElement} tab
 */
async function showBackup(app, tab) {
  const backup = await loadBackup(app.document);
  if ( !backup || !app.isEditable ) return;
  const time = backup.getFlag(MODULE_ID, 'backup').time;
  tab.querySelector('[data-nst-restore]').hidden = false;
  tab.querySelector('[data-nst-backup-info]').textContent = game.i18n.format(`${MODULE_ID}.Restore.Info`, {
    name: backup.name, time: new Date(time).toLocaleString(game.i18n.lang),
  });
  tab.querySelector('[data-nst-restore-button]').addEventListener('click',
    event => restore(app, backup, tab, event.currentTarget));
}

/**
 * @param {HTMLElement} tab
 * @param {string} key
 * @returns {HTMLInputElement|HTMLSelectElement}
 */
function field(tab, key) {
  return tab.querySelector(`[data-nst="${key}"]`);
}

/**
 * Read the tab's inputs.
 * @param {HTMLElement} tab
 */
function readState(tab) {
  const int = key => Math.trunc(Number(field(tab, key).value) || 0);
  const angle = field(tab, 'angle').value;
  return {
    mode: field(tab, 'mode').value,
    angle: MIRRORS.includes(angle) ? 0 : Number(angle),
    mirror: MIRRORS.includes(angle) ? angle : null,
    padding: Object.fromEntries(SIDES.map(s => [s, int(s)])),
    removeOutside: field(tab, 'removeOutside').checked,
    cropImages: field(tab, 'cropImages').checked,
    gridSize: Math.round(Number(field(tab, 'gridSize').value) || 0),
    other: game.scenes.get(field(tab, 'other').value) ?? null,
    stitch: {
      side: field(tab, 'side').value,
      align: field(tab, 'align').value,
      gap: Math.max(0, int('gap')),
      offset: int('offset'),
      tokens: field(tab, 'tokens').checked,
      createLevels: field(tab, 'createLevels').checked,
    },
    extract: {
      area: readArea(tab),
      name: field(tab, 'exName').value,
      tokens: field(tab, 'exTokens').checked,
      open: field(tab, 'exOpen').checked,
    },
    backup: field(tab, 'backup').checked,
    resetFog: field(tab, 'resetFog').checked,
  };
}

/**
 * Build the plan for the current inputs.
 * @param {Scene} scene
 * @param {ReturnType<readState>} state
 * @returns {TransformPlan}
 */
function buildPlan(scene, state) {
  switch ( state.mode ) {
    case 'rotate': return state.mirror ? planMirror(scene, state.mirror) : planRotation(scene, state.angle);
    case 'grid': return planGridSize(scene, state.gridSize);
    case 'stitch': return planStitch(scene, state.other, state.stitch);
    case 'extract': return planExtract(scene, state.extract.area, { tokens: state.extract.tokens });
    default: return planResize(scene, state.padding,
      { removeOutside: state.removeOutside, cropImages: state.cropImages });
  }
}

/** Does the state remove space from any side? */
const crops = state => SIDES.some(s => state.padding[s] < 0);

/**
 * Update sections, preview, sizes and the apply button from the current inputs.
 * @param {SceneConfig} app
 * @param {HTMLElement} tab
 */
function refresh(app, tab) {
  const scene = app.document;
  const state = readState(tab);
  const extracting = state.mode === 'extract';
  for ( const section of tab.querySelectorAll('[data-nst-section]') ) {
    section.hidden = section.dataset.nstSection !== state.mode;
  }
  tab.querySelector('[data-nst-crop]').hidden = !crops(state);
  // Extracting leaves this scene as it is, so backup and fog options don't apply
  tab.querySelector('[data-nst-options]').hidden = extracting;
  tab.querySelector('[data-nst-apply-label]').textContent = loc(extracting ? 'Extract.Create' : 'Apply');

  const stitching = (state.mode === 'stitch') && !!state.other;
  const missing = stitching ? missingLevels(state.other, scene) : [];
  tab.querySelector('[data-nst-levels]').hidden = !missing.length;
  tab.querySelector('[data-nst-missing-levels]').textContent = missing.map(l => l.name).join(', ');

  let plan = null;
  let error = '';
  try {
    plan = buildPlan(scene, state);
  } catch(err) {
    if ( !(err instanceof TransformError) ) throw err;
    error = err.message;
  }
  const stitchError = tab.querySelector('[data-nst-stitch-error]');
  stitchError.hidden = !stitching || !error;
  stitchError.textContent = error;

  renderPreview(tab, scene, previewLayout(scene, plan), {
    other: state.other, area: extracting && canExtract(scene) ? state.extract.area : null,
  });
  tab.querySelector('[data-nst-apply]').disabled = !plan || (!extracting && !app.isEditable);
}

/**
 * Show how many placeables end up outside the scene when space is removed.
 * @param {HTMLElement} tab
 * @param {Scene} scene
 */
function refreshOutside(tab, scene) {
  const output = tab.querySelector('[data-nst-outside]');
  if ( !output?.isConnected ) return;
  const state = readState(tab);
  let count = 0;
  if ( (state.mode === 'pad') && crops(state) ) {
    try {
      count = countOutside(scene, planResize(scene, state.padding));
    } catch(err) {
      if ( !(err instanceof TransformError) ) throw err;
    }
  }
  output.textContent = count ? game.i18n.format(`${MODULE_ID}.Crop.OutsideCount`, { count }) : '';
}

/**
 * List what an extracted area would contain, below the preview.
 * @param {HTMLElement} tab
 * @param {Scene} scene
 */
function refreshSummary(tab, scene) {
  const output = tab.querySelector('[data-nst-summary]');
  if ( !output?.isConnected ) return;
  const state = readState(tab);
  output.hidden = state.mode !== 'extract';
  if ( output.hidden ) return;
  let update;
  try {
    ({ update } = buildSceneUpdate(scene, planExtract(scene, state.extract.area, { tokens: state.extract.tokens })));
  } catch(err) {
    if ( !(err instanceof TransformError) ) throw err;
    output.hidden = true;
    return;
  }
  const parts = [];
  for ( const documentName of SUMMARY ) {
    const count = (update[PLACEABLES[documentName]] ?? []).filter(d => d._id).length;
    if ( count ) parts.push(`${game.i18n.localize(getDocumentClass(documentName).metadata.labelPlural)} ${count}`);
  }
  const images = (update.tiles ?? []).filter(d => !d._id).length;
  if ( images ) parts.push(`${loc('Extract.Images')} ${images}`);
  output.textContent = parts.length
    ? game.i18n.format(`${MODULE_ID}.Extract.Summary`, { list: parts.join(' · ') })
    : loc('Extract.Empty');
}

/** Placeables listed in the extract summary, by Document name, in this order. */
const SUMMARY = ['Token', 'Wall', 'AmbientLight', 'AmbientSound', 'Tile', 'Drawing', 'Note', 'Region'];

/**
 * The confirmation question for a plan.
 * @param {TransformPlan} plan
 * @param {ReturnType<readState>} state
 * @returns {string}
 */
function confirmText(plan, state) {
  switch ( plan.type ) {
    case 'rotate': return loc('Confirm.Rotate');
    case 'mirror': return loc('Confirm.Mirror');
    case 'grid': return loc('Confirm.Grid');
    case 'stitch': return game.i18n.format(`${MODULE_ID}.Confirm.Stitch`, { name: foundry.utils.escapeHTML(state.other.name) });
    default: return loc(crops(state) ? 'Confirm.Crop' : 'Confirm.Pad');
  }
}

/**
 * Confirm and run the transformation, then close the window so the transformed scene can be seen.
 * @param {SceneConfig} app
 * @param {HTMLElement} tab
 * @param {HTMLButtonElement} button
 */
async function apply(app, tab, button) {
  const scene = app.document;
  const state = readState(tab);
  if ( state.mode === 'extract' ) return extract(app, state, button);
  let plan;
  try {
    plan = buildPlan(scene, state);
  } catch(err) {
    if ( !(err instanceof TransformError) ) throw err;
    ui.notifications.warn(err.message);
    return;
  }

  const lines = [confirmText(plan, state)];
  if ( plan.removeOutside ) {
    const count = countOutside(scene, plan);
    if ( count ) lines.push(game.i18n.format(`${MODULE_ID}.Confirm.Delete`, { count }));
  }
  lines.push(loc('Confirm.Unsaved'));
  if ( !state.backup ) lines.push(loc('Confirm.NoBackup'));
  const confirmed = await foundry.applications.api.DialogV2.confirm({
    window: { title: 'niks-scene-transformations.Confirm.Title', icon: 'fa-solid fa-arrows-rotate' },
    content: lines.map(l => `<p>${l}</p>`).join(''),
    rejectClose: false,
  });
  if ( !confirmed ) return;

  button.disabled = true;
  try {
    const result = await transformScene(scene, plan, { backup: state.backup, resetFog: state.resetFog });
    await app.close();
    ui.notifications.info(game.i18n.format(`${MODULE_ID}.Notify.Success`, { name: scene.name }));
    if ( result.backup ) {
      ui.notifications.info(game.i18n.format(`${MODULE_ID}.Notify.Backup`, { name: result.backup.name }));
    }
    for ( const warning of result.warnings ) ui.notifications.warn(warning);
  } catch(err) {
    console.error(`${MODULE_ID} | Transforming scene "${scene.name}" failed.`, err);
    ui.notifications.error(err instanceof TransformError ? err.message
      : game.i18n.format(`${MODULE_ID}.Error.Failed`, { error: err.message }));
  } finally {
    if ( button.isConnected ) button.disabled = false;
  }
}

/**
 * Create a new scene from the selected area. Nothing is changed here, so there's no confirmation; the window closes
 * only when the new scene is opened.
 * @param {SceneConfig} app
 * @param {ReturnType<readState>} state
 * @param {HTMLButtonElement} button
 */
async function extract(app, state, button) {
  const scene = app.document;
  const { area, name, tokens, open } = state.extract;
  button.disabled = true;
  try {
    const result = await extractScene(scene, area, { name, tokens });
    ui.notifications.info(game.i18n.format(`${MODULE_ID}.Notify.Extracted`, { name: result.scene.name }));
    for ( const warning of result.warnings ) ui.notifications.warn(warning);
    if ( open ) {
      await app.close();
      await result.scene.view();
    }
  } catch(err) {
    console.error(`${MODULE_ID} | Extracting an area of scene "${scene.name}" failed.`, err);
    ui.notifications.error(err instanceof TransformError ? err.message
      : game.i18n.format(`${MODULE_ID}.Error.ExtractFailed`, { error: err.message }));
  } finally {
    if ( button.isConnected ) button.disabled = false;
  }
}

/**
 * Confirm and restore the scene from its latest backup copy, then close the window.
 * @param {SceneConfig} app
 * @param {Scene} backup
 * @param {HTMLElement} tab
 * @param {HTMLButtonElement} button
 */
async function restore(app, backup, tab, button) {
  const scene = app.document;
  const name = foundry.utils.escapeHTML(backup.name);
  const confirmed = await foundry.applications.api.DialogV2.confirm({
    window: { title: 'niks-scene-transformations.Restore.Legend', icon: 'fa-solid fa-clock-rotate-left' },
    content: [game.i18n.format(`${MODULE_ID}.Confirm.Restore`, { name }), loc('Confirm.Unsaved')]
      .map(l => `<p>${l}</p>`).join(''),
    rejectClose: false,
  });
  if ( !confirmed ) return;

  button.disabled = true;
  try {
    await restoreBackup(scene, backup, { resetFog: field(tab, 'resetFog').checked });
    await app.close();
    ui.notifications.info(game.i18n.format(`${MODULE_ID}.Notify.Restored`, { name: scene.name }));
  } catch(err) {
    console.error(`${MODULE_ID} | Restoring scene "${scene.name}" failed.`, err);
    ui.notifications.error(err instanceof TransformError ? err.message
      : game.i18n.format(`${MODULE_ID}.Error.RestoreFailed`, { error: err.message }));
  } finally {
    if ( button.isConnected ) button.disabled = false;
  }
}
