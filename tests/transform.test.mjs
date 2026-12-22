import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { Scene, id, images, makeLevel, makeScene, uploads } from './env.mjs';

const plans = await import('../scripts/plans.js');
const { buildSceneUpdate, countOutside } = await import('../scripts/scene-update.js');
const { extractScene, transformScene } = await import('../scripts/transform.js');
const { missingLevels, remapReferences } = await import('../scripts/stitch.js');
const { findBackup, loadBackup } = await import('../scripts/backups.js');
const { cutRegion } = await import('../scripts/geometry.js');
const { previewLayout } = await import('../scripts/preview.js');

const MAP = 'maps/map.webp';
const apply = (scene, plan) => scene.updateSource(buildSceneUpdate(scene, plan).update);
const only = collection => collection.contents[0]._source;

beforeEach(() => {
  uploads.clear();
  images.clear();
  images.set(MAP, { width: 2000, height: 2000 });
});

describe('moving placeables', () => {
  const placed = () => makeScene({
    width: 2050, height: 1730, shiftX: 13, shiftY: -21,
    tokens: [{ _id: id('token'), name: 'T', x: 700, y: 800, width: 2, height: 1, rotation: 30 }],
    walls: [{ _id: id('wall'), c: [601, 702, 1003, 1104], dir: 1 }],
    lights: [{ _id: id('light'), x: 650, y: 750, rotation: 45 }],
    regions: [{ _id: id('region'), name: 'R', shapes: [{ type: 'rectangle', x: 700, y: 700, width: 200, height: 100 }] }],
  });
  const state = scene => {
    const { tokens, walls, lights, regions, width, height, shiftX, shiftY } = scene.toObject();
    return { tokens: tokens.map(({ x, y, width: w, height: h, rotation }) => ({ x, y, w, h, rotation })),
      walls: walls.map(w => [w.c, w.dir]), lights: lights.map(l => [l.x, l.y, l.rotation]), width, height, shiftX, shiftY,
      regions: regions.map(r => r.shapes.map(s => [s.x, s.y, s.width, s.height, s.rotation, s.anchorX, s.anchorY])) };
  };
  for ( const [name, plan, times] of [
    ['four quarter turns', s => plans.planRotation(s, 90), 4],
    ['two half turns', s => plans.planRotation(s, 180), 2],
    ['mirroring twice left to right', s => plans.planMirror(s, 'x'), 2],
    ['mirroring twice top to bottom', s => plans.planMirror(s, 'y'), 2],
  ] ) {
    it(`returns everything to its place after ${name}`, () => {
      const scene = placed();
      const before = state(scene);
      apply(scene, plan(scene));
      assert.notDeepEqual(state(scene), before);
      for ( let i = 1; i < times; i++ ) apply(scene, plan(scene));
      assert.deepEqual(state(scene), before);
    });
  }

  it('keeps thin lines visible when the grid shrinks', () => {
    const scene = makeScene({ drawings: [{ _id: id('drawing'), author: game.user.id, x: 700, y: 700,
      shape: { type: 'r', width: 200, height: 100 }, strokeWidth: 1, strokeAlpha: 1 }] });
    apply(scene, plans.planGridSize(scene, 40));
    assert.equal(only(scene.drawings).strokeWidth, 1);
    assert.equal(only(scene.drawings).shape.width, 80);
  });

  it('measures plans without copying the scene', () => {
    const scene = makeScene({ walls: Array.from({ length: 50 }, (_, i) => ({ _id: id(`w${i}x`), c: [i, 0, i, 100] })) });
    for ( const plan of [plans.planPadding(scene, { left: 1 }), plans.planExtract(scene, { x: 0, y: 0, width: 2, height: 2 })] ) {
      assert.ok(plan.rect.width > 0);
    }
    assert.equal(plans.measure(scene, {}).walls.size, 0);
    assert.deepEqual({ ...plans.measure(scene, {}).dimensions.sceneRect }, { ...scene.dimensions.sceneRect });
  });
});

describe('Level images', () => {
  const tiles = level => {
    const scene = makeScene({ levels: [makeLevel(level)], tokens: [{ _id: id('token'), name: 'T', x: 700, y: 700, elevation: 30 }],
      tiles: [{ _id: id('tile'), x: 700, y: 700, width: 100, height: 100, elevation: -10 }] });
    return Object.fromEntries(buildSceneUpdate(scene, plans.planPadding(scene, { left: 1 })).update.tiles
      .filter(t => !t._id).map(t => [t.flags['niks-scene-transformations'].layer, t]));
  };

  it('puts a roof without an upper limit above everything', () => {
    const { foreground, background } = tiles({ elevation: { bottom: 0, top: null }, foreground: { src: 'maps/roof.webp' } });
    assert.ok(foreground.elevation > 30);
    assert.equal(background.elevation, 0);
  });

  it('puts a map without a lower limit below everything', () => {
    assert.ok(tiles({ elevation: { bottom: null, top: 20 } }).background.elevation <= -10);
  });

  it('keeps the sound of videos', () => {
    assert.equal(tiles({ background: { src: 'maps/map.webm' } }).background.video.volume, 1);
  });
});

describe('cutting images', () => {
  it('cuts the map tile of an earlier transformation', async () => {
    const scene = makeScene();
    await transformScene(scene, plans.planPadding(scene, { left: 1 }));
    const { warnings } = await transformScene(scene, plans.planCrop(scene, { left: 6 }));
    const tile = only(scene.tiles);
    const rect = scene.dimensions.sceneRect;
    assert.deepEqual(warnings, []);
    assert.deepEqual([tile.width, tile.height, tile.x, tile.y], [1500, 2000, rect.center.x, rect.center.y]);
    assert.deepEqual(uploads.get(tile.texture.src), { width: 1500, height: 2000, x: 500, y: 0 });
  });

  it('cuts a turned map tile in its own directions', async () => {
    const scene = makeScene();
    apply(scene, plans.planRotation(scene, 90));
    const { scene: copy, warnings } = await extractScene(scene, { x: 0, y: 0, width: 5, height: 4 });
    const tile = only(copy.tiles);
    assert.deepEqual(warnings, []);
    assert.deepEqual([copy.width, copy.height, tile.width, tile.height, tile.rotation], [500, 400, 400, 500, 90]);
    // The top-left corner of the turned map is the bottom-left corner of the image
    assert.deepEqual(uploads.get(tile.texture.src), { width: 400, height: 500, x: 0, y: 1500 });
  });

  it('cuts mirrored images from the other side', () => {
    const image = { x: 500, y: 500, width: 1000, height: 1000, anchorX: 0.5, anchorY: 0.5, scaleX: -1, scaleY: 1, rotation: 0 };
    const region = cutRegion(image, { x: 0, y: 0, width: 200, height: 1000 });
    assert.deepEqual([region.x, region.width, region.source.x, region.flipX], [100, 200, 0.8, true]);
    assert.equal(cutRegion({ ...image, rotation: 30 }, { x: 0, y: 0, width: 200, height: 1000 }), 'unsupported');
    assert.equal(cutRegion(image, { x: 0, y: 0, width: 1000, height: 1000 }), 'whole');
    assert.equal(cutRegion(image, { x: 2000, y: 0, width: 10, height: 10 }), 'none');
  });

  for ( const [name, size, cut] of [['matching', 2000, true], ['repeating', 512, false]] ) {
    it(`${cut ? 'cuts' : 'leaves'} a ${name} fog overlay`, async () => {
      images.set('maps/fog.webp', { width: size, height: size });
      const scene = makeScene({ levels: [makeLevel({ fog: { src: 'maps/fog.webp' } })] });
      await transformScene(scene, plans.planCrop(scene, { right: 5 }));
      const level = only(scene.levels);
      assert.notEqual(level.background.src, MAP);
      assert.equal(level.fog.src !== 'maps/fog.webp', cut);
      assert.deepEqual([level.textures.scaleX, level.textures.offsetX], [1, 0]);
    });
  }

  it('names files of images with the same name differently', async () => {
    const other = makeScene({ _id: id('other') });
    const scene = makeScene();
    await transformScene(scene, plans.planStitch(scene, other));
    await transformScene(scene, plans.planResize(scene, { top: -2 }));
    assert.equal(uploads.size, 2);
  });
});

describe('saving', () => {
  const lit = () => makeScene({ lights: [{ _id: id('outside'), x: 501, y: 501 }, { _id: id('inside'), x: 1500, y: 1500 }] });

  it('deletes only after the update went through', async () => {
    const scene = lit();
    const plan = plans.planCrop(scene, { left: 2 }, { removeOutside: true, cropImages: false });
    assert.equal(countOutside(scene, plan), 1);
    await transformScene(scene, plan);
    assert.deepEqual(scene.operations, ['update', 'delete AmbientLight']);
    assert.deepEqual(scene.lights.map(l => l.id), [id('inside')]);
  });

  it('loses nothing when the update fails', async () => {
    const scene = lit();
    scene.update = async () => { throw new Error('refused'); };
    await assert.rejects(transformScene(scene, plans.planCrop(scene, { left: 2 }, { removeOutside: true, cropImages: false })));
    assert.equal(scene.lights.size, 2);
  });

  it('transforms tokens from where they are after the backup', async () => {
    const scene = makeScene({ tokens: [{ _id: id('token'), name: 'T', x: 700, y: 700 }] });
    const plan = plans.planPadding(scene, { left: 1 });
    scene.clone = async () => {
      scene.updateSource({ tokens: [{ _id: id('token'), x: 1200 }] });
      return makeScene();
    };
    const expected = plan.mapPoint(1200, 700).x;
    await transformScene(scene, plan, { backup: true });
    assert.equal(only(scene.tokens).x, expected);
  });

  it('refuses a plan for a scene that was resized since, and removes the backup', async () => {
    const scene = makeScene();
    const backup = makeScene();
    const plan = plans.planPadding(scene, { left: 1 });
    scene.clone = async () => {
      scene.updateSource({ width: 3000 });
      return backup;
    };
    await assert.rejects(transformScene(scene, plan, { backup: true }), /SceneChanged/);
    assert.deepEqual([scene.operations, backup.operations], [[], ['delete']]);
  });
});

describe('extracting', () => {
  it('creates the finished scene in one step', async () => {
    const scene = makeScene({
      tokens: [{ _id: id('token'), name: 'T', x: 700, y: 700 }, { _id: id('far'), name: 'F', x: 2000, y: 2000 }],
      walls: [{ _id: id('wall'), c: [600, 600, 1500, 600] }],
      regions: [{ _id: id('aura'), name: 'Aura', attachment: { token: id('token') }, shapes: [{ type: 'circle', x: 750, y: 750, radius: 100 }] }],
    });
    const before = JSON.stringify(scene);
    const { scene: copy } = await extractScene(scene, { x: 0, y: 0, width: 5, height: 5 }, { name: 'Room' });
    assert.equal(JSON.stringify(scene), before);
    assert.deepEqual([copy.name, copy.width, copy.height, copy.operations], ['Room', 500, 500, []]);
    assert.deepEqual([copy.tokens.map(t => t.id), copy.regions.size], [[id('token')], 1]);
    const { sceneRect } = copy.dimensions;
    assert.deepEqual(only(copy.walls).c, [sceneRect.x + 100, sceneRect.y + 100, sceneRect.right, sceneRect.y + 100]);
    assert.equal(only(copy.levels).background.src, null);
    assert.equal(only(copy.tiles).width, 500);

    const { scene: empty } = await extractScene(scene, { x: 0, y: 0, width: 5, height: 5 }, { tokens: false });
    assert.deepEqual([empty.tokens.size, empty.regions.size], [0, 0]);
  });
});

describe('attaching', () => {
  const upper = makeLevel({ _id: id('upper'), name: 'Upper', elevation: { bottom: 20, top: 40 }, background: { src: 'maps/upper.webp' },
    visibility: { levels: [id('ground')] } });
  const cellar = makeLevel({ _id: id('cellar'), name: 'Cellar', elevation: { bottom: -20, top: 0 }, background: {} });
  const other = data => makeScene({
    _id: id('other'), name: 'Other', levels: [makeLevel(), upper, cellar],
    tokens: [{ _id: id('token'), name: 'T', x: 700, y: 700, level: id('upper'), light: { dim: 40, bright: 20 },
      sight: { enabled: true, range: 60 }, _regions: [id('aura')] }],
    regions: [{ _id: id('aura'), name: 'Aura', attachment: { token: id('token') }, levels: [id('upper')],
      shapes: [{ type: 'circle', x: 750, y: 750, radius: 100 }] }],
    ...data,
  });

  it('creates missing levels in order of their elevation', async () => {
    const scene = makeScene();
    assert.deepEqual(missingLevels(other(), scene).map(l => l.name).sort(), ['Cellar', 'Upper']);
    await transformScene(scene, plans.planStitch(scene, other()));
    const sorted = scene.levels.contents.sort((a, b) => a.sort - b.sort);
    assert.deepEqual(sorted.map(l => l.name), ['Cellar', 'Ground', 'Upper']);
    assert.equal(scene.levels.get(id('upper'))._source.background.src, null);
    assert.deepEqual([...scene.levels.get(id('upper')).visibility.levels], [id('ground')]);
    assert.equal(only(scene.tokens).level, id('upper'));
    const map = scene.tiles.find(t => t._source.texture.src === 'maps/upper.webp');
    assert.ok(map._source.levels.includes(id('upper')));
  });

  it('puts everything on existing levels when missing ones are not wanted', async () => {
    const scene = makeScene();
    await transformScene(scene, plans.planStitch(scene, other(), { createLevels: false }));
    assert.equal(scene.levels.size, 1);
    assert.equal(only(scene.tokens).level, id('ground'));
  });

  it('matches levels by elevation when their ids differ', () => {
    const scene = makeScene({ levels: [makeLevel({ _id: id('a') }), makeLevel({ _id: id('b'), elevation: { bottom: 20, top: 40 } })] });
    assert.deepEqual(missingLevels(other(), scene).map(l => l.name), ['Cellar']);
  });

  it('keeps auras on their tokens, also when ids are taken', async () => {
    const scene = makeScene();
    await transformScene(scene, plans.planStitch(scene, other()));
    await transformScene(scene, plans.planStitch(scene, other(), { side: 'bottom' }));
    assert.deepEqual([scene.tokens.size, scene.regions.size], [2, 2]);
    assert.deepEqual(scene.regions.map(r => r._source.attachment.token).sort(), scene.tokens.map(t => t.id).sort());
  });

  it('leaves out auras of tokens that are not copied', async () => {
    const scene = makeScene();
    await transformScene(scene, plans.planStitch(scene, other(), { tokens: false }));
    assert.deepEqual([scene.tokens.size, scene.regions.size], [0, 0]);
  });

  it('converts token light and vision between grid distances', () => {
    const scene = makeScene();
    const far = other({ grid: { type: 1, size: 100, distance: 10, units: 'ft' } });
    const { light, sight } = buildSceneUpdate(scene, plans.planStitch(scene, far)).creations.Token[0];
    assert.deepEqual([light.dim, light.bright, sight.range], [20, 10, 30]);
  });

  it('points references at the copies only', () => {
    const ids = new Map([['a', 'A']]);
    const remap = value => remapReferences(value, ids, 'Scene.from', 'Scene.to');
    assert.deepEqual(remap({ x: ['.a', '..Region.a.RegionBehavior.b', 'Scene.from.Region.a', 'a'] }),
      { x: ['.A', '..Region.A.RegionBehavior.b', 'Scene.to.Region.A', 'A'] });
    const others = ['Scene.third.Region.a', '....third.Region.a', 'Actor.a', '.z', 'Scene.from.Region.z', 'text', null, 5];
    assert.deepEqual(remap(others), others);
  });
});

describe('backups', () => {
  const flags = (of, time) => ({ 'niks-scene-transformations': { backup: { of, time, type: 'pad' } } });

  it('finds the newest backup in the world', () => {
    game.scenes = [{ flags: flags(id('scene'), 1) }, { flags: flags(id('scene'), 3), n: 1 }, { flags: flags(id('x'), 9) }, { flags: {} }];
    assert.equal(findBackup(makeScene()).n, 1);
    game.scenes = [];
  });

  it('finds the newest backup in a compendium', async () => {
    const index = [{ _id: 'old', flags: flags(id('scene'), 1) }, { _id: 'new', flags: flags(id('scene'), 2) }];
    game.packs = new Map([['pack', { getIndex: async () => index, getDocument: async key => key }]]);
    assert.equal(await loadBackup({ id: id('scene'), pack: 'pack' }), 'new');
  });
});

describe('preview', () => {
  const layout = (plan, scene = makeScene()) => previewLayout(scene, plan?.(scene) ?? null);

  it('shows removed and added space', () => {
    const { bounds, scene, map, cuts, adds } = layout(s => plans.planResize(s, { left: -5, right: 2 }));
    assert.deepEqual([bounds, map.x, scene.width, adds], [{ x: -500, y: 0, width: 2200, height: 2000 }, -500, 1700, true]);
    assert.deepEqual(cuts, { left: { x: 0, y: 0, width: 500, height: 2000 } });
  });

  it('centers a turned map in the new scene', () => {
    const { map, bounds, transform } = layout(s => plans.planRotation(s, 90), makeScene({ height: 1000 }));
    assert.deepEqual([map.x, map.y, bounds.width, bounds.height, transform], [-500, 500, 1000, 2000, 'rotate(90deg)']);
  });

  it('places an attached scene and shows the scene as it is without a plan', () => {
    const { map, other } = layout(s => plans.planStitch(s, makeScene({ _id: id('other') }), { side: 'left', gap: 1 }));
    assert.deepEqual([map.x, other.x, other.width], [2100, 0, 2000]);
    assert.deepEqual(layout(null).bounds, { x: 0, y: 0, width: 2000, height: 2000 });
  });

  it('shows the offset actually used on hexagonal grids', () => {
    const scene = makeScene({ grid: { type: 2, size: 100, distance: 5, units: 'ft' } });
    const plan = plans.planPadding(scene, { top: 1 });
    const { sceneRect } = scene.dimensions;
    const used = plan.mapPoint(sceneRect.x, sceneRect.y).y - plan.rect.y;
    assert.ok(Math.abs(previewLayout(scene, plan).map.y - used) < 0.001);
  });
});

it('keeps the number of scenes built for a preview constant', () => {
  const scene = makeScene();
  Scene.created = 0;
  previewLayout(scene, plans.planPadding(scene, { left: 1 }));
  assert.equal(Scene.created, 1);
});
