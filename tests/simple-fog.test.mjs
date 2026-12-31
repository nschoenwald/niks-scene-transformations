import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { id, images, makeLevel, makeScene } from './env.mjs';

const plans = await import('../scripts/plans.js');
const { buildSceneUpdate } = await import('../scripts/scene-update.js');
const { extractScene, transformScene } = await import('../scripts/transform.js');
const { createBackup, restoreBackup } = await import('../scripts/backups.js');
const { FOG_ID, clipFogShape, mapFogShape } = await import('../scripts/simple-fog.js');

// Read the fog with Simple Fog's own code, which has to be next to this repo
const { getBounds, shapeContains } = await import('../../niks-simple-fog/scripts/geometry.mjs');
const { isRevealed, scaleWithScene } = await import('../../niks-simple-fog/scripts/history.mjs');

images.set('maps/map.webp', { width: 2000, height: 2000 });
const GROUND = id('ground');
const UPPER = id('upper');
const ALL = { t: 'a' };
const shapes = {
  line: { t: 'l', r: 60, p: [300, 200, 700, 500, 650, 900] },
  dot: { t: 'l', r: 80, p: [1500, 300] },
  polygon: { t: 'p', p: [1000, 900, 1700, 1000, 1300, 1200, 1500, 1600] },
  room: { t: 'p', r: 15, p: [200, 1200, 600, 1300, 500, 1700, 250, 1600] },
  rectangle: { t: 'r', p: [900, 100, 300, 500] },
  ellipse: { t: 'e', p: [1000, 1700, 350, 120] },
};
/** Shapes that reach over the edges of a 2000 × 1500 scene. */
const crossing = [
  { t: 'l', r: 70, p: [100, 100, 20, 700, 500, 900, 1300, 1490, 1700, 1300, 1980, 900] },
  { t: 'l', r: 90, p: [1000, 20] },
  { t: 'p', p: [1500, 100, 2300, 300, 1900, 500, 2200, 800] },
  { t: 'p', r: 40, p: [300, 1200, 700, 1200, 600, 1480, 350, 1470] },
  { t: 'r', p: [-100, 1000, 300, 200] },
  { t: 'e', p: [1900, 1400, 300, 200] },
];
/** Changes with keys, oldest first: `[1, shape, …]` reveals, `[0, shape, …]` covers. */
const entries = (...list) => Object.fromEntries(list.map(([m, ...s], i) => [`${String(i + 1).padStart(6, '0')}xabcdef`, { m, s }]));
const fogScene = (levels, data = {}, fog = {}) => makeScene({
  flags: { [FOG_ID]: { enabled: true, config: { gmOpacity: 0.4 }, levels, ...fog } }, ...data,
});
const levelsOf = scene => scene._source.flags[FOG_ID]?.levels;
const list = (scene, level = GROUND) => Object.entries(levelsOf(scene)?.[level] ?? {}).sort(([a], [b]) => (a < b ? -1 : 1));
const apply = (scene, plan) => {
  scene.updateSource(buildSceneUpdate(scene, plan).update);
  return scene;
};

/** Reads a scene's fog as it is now, at canvas coordinates. Null near an edge, where rounding may decide. */
function reader(scene, level) {
  const { x, y, width, height } = scene.dimensions.sceneRect;
  const saved = structuredClone(list(scene, level));
  const at = (px, py) => (px >= x) && (py >= y) && (px <= x + width) && (py <= y + height)
    && isRevealed(saved, px - x, py - y);
  return (px, py) => {
    const here = at(px, py);
    for ( let a = 0; a < 8; a++ ) if ( at(px + (4 * Math.cos(a)), py + (4 * Math.sin(a))) !== here ) return null;
    return here;
  };
}

/** Compare the fog of a scene before and after a plan, over the whole new scene. */
function assertFollows(scene, plan, level) {
  const before = reader(scene, level);
  const old = scene.dimensions.sceneRect;
  apply(scene, plan);
  const after = reader(scene, level);
  const { x, y, right, bottom } = plan.rect;
  const seen = { true: 0, false: 0 };
  const step = 37 * plan.scale;
  for ( let u = old.x - 700; u < old.right + 700; u += step ) {
    for ( let v = old.y - 700; v < old.bottom + 700; v += step ) {
      const p = plan.mapPoint(u, v);
      if ( (p.x < x + 5) || (p.y < y + 5) || (p.x > right - 5) || (p.y > bottom - 5) ) continue;
      const [expected, actual] = [before(u, v), after(p.x, p.y)];
      if ( (expected === null) || (actual === null) ) continue;
      assert.equal(actual, expected, `at ${u}, ${v}`);
      seen[expected]++;
    }
  }
  assert.ok(seen.true > 20 && seen.false > 20, `revealed ${seen.true}, covered ${seen.false}`);
}

describe('fog shapes', () => {
  const quarter = (x, y) => ({ x: 2000 - y, y: x });
  const turned = (x, y) => ({ x: (x - y) * Math.SQRT1_2, y: (x + y) * Math.SQRT1_2 });

  it('turns every shape by a quarter', () => {
    assert.deepEqual(mapFogShape(shapes.rectangle, quarter), { t: 'r', p: [1400, 900, 500, 300] });
    assert.deepEqual(mapFogShape(shapes.ellipse, quarter), { t: 'e', p: [300, 1000, 120, 350] });
    assert.deepEqual(mapFogShape(shapes.dot, quarter), { t: 'l', r: 80, p: [1700, 1500] });
    assert.deepEqual(mapFogShape(shapes.room, quarter), { t: 'p', r: 15, p: [800, 200, 700, 600, 300, 500, 400, 250] });
    assert.deepEqual(mapFogShape(ALL, quarter), ALL);
  });

  it('scales lines along', () => {
    const half = (x, y) => ({ x: x / 2, y: y / 2 });
    assert.deepEqual(mapFogShape(shapes.dot, half, 0.5), { t: 'l', r: 40, p: [750, 150] });
    assert.equal(mapFogShape({ t: 'l', r: 1, p: [0, 0] }, half, 0.1).r, 1);
  });

  for ( const [name, shape] of Object.entries(shapes) ) {
    it(`keeps a ${name} in place at 45 degrees`, () => {
      const mapped = mapFogShape(shape, turned);
      assert.equal(mapped.t, ['r', 'e'].includes(shape.t) ? 'p' : shape.t);
      assert.ok(mapped.p.every(Number.isInteger));
      for ( let x = 0; x < 2000; x += 13 ) for ( let y = 0; y < 2000; y += 13 ) {
        const inside = shapeContains(shape, x, y);
        const around = [[3, 0], [-3, 0], [0, 3], [0, -3]].every(([dx, dy]) => shapeContains(shape, x + dx, y + dy) === inside);
        const p = turned(x, y);
        if ( around ) assert.equal(shapeContains(mapped, p.x, p.y), inside, `at ${x}, ${y}`);
      }
    });
  }

  it('cuts shapes at an edge', () => {
    const limit = { x: 0, y: 0, width: 2000, height: 1500 };
    for ( const shape of crossing ) {
      const parts = clipFogShape(shape, limit);
      for ( const part of parts ) {
        const [left, top, right, bottom] = getBounds(part);
        assert.ok(left >= 0 && top >= 0 && right <= 2000 && bottom <= 1500);
        assert.ok(part.p.every(Number.isInteger));
      }
      for ( let x = 3; x < 2000; x += 13 ) for ( let y = 3; y < 1500; y += 13 ) {
        const inside = shapeContains(shape, x, y);
        const around = [[3, 0], [-3, 0], [0, 3], [0, -3]].every(([dx, dy]) => shapeContains(shape, x + dx, y + dy) === inside);
        if ( around ) assert.equal(parts.some(s => shapeContains(s, x, y)), inside, `${shape.t} at ${x}, ${y}`);
      }
    }
    assert.deepEqual(clipFogShape(shapes.dot, limit), [shapes.dot]);
    assert.deepEqual(clipFogShape({ t: 'e', p: [2200, 100, 50, 50] }, limit), []);
  });

  it('keeps the parts of a line that stay inside as one line', () => {
    const p = [500, 500, 400, 500, 300, 500, 20, 500, 20, 700, 300, 700, 400, 700];
    const parts = clipFogShape({ t: 'l', r: 50, p }, { x: 0, y: 0, width: 1000, height: 1000 });
    assert.deepEqual(parts.map(s => s.t), ['l', 'p', 'p', 'p', 'l']);
    assert.deepEqual(parts[0].p, p.slice(0, 6));
  });
});

describe('fog of a scene', () => {
  const operations = {
    'a quarter turn': s => plans.planRotation(s, 90),
    'a half turn': s => plans.planRotation(s, 180),
    'a quarter turn to the left': s => plans.planRotation(s, 270),
    'mirroring left to right': s => plans.planMirror(s, 'x'),
    'mirroring top to bottom': s => plans.planMirror(s, 'y'),
    'adding space': s => plans.planPadding(s, { left: 3, top: 2, right: 1, bottom: 4 }),
    'removing space': s => plans.planCrop(s, { left: 3, top: 2, right: 1, bottom: 4 }),
    'adding and removing space': s => plans.planResize(s, { left: -4, right: 5, top: 3 }),
    'a smaller grid': s => plans.planGridSize(s, 70),
    'a larger grid': s => plans.planGridSize(s, 137),
    'any other angle': s => {
      const { sceneRect: rect } = s.dimensions;
      const [cos, sin] = [Math.cos(0.5), Math.sin(0.5)];
      const mapPoint = (x, y) => {
        const [u, v] = [x - rect.center.x, y - rect.center.y];
        return { x: rect.center.x + (u * cos) - (v * sin), y: rect.center.y + (u * sin) + (v * cos) };
      };
      return { ...plans.planPadding(s, { left: 1 }), changes: {}, rect, mapPoint };
    },
  };
  const levels = () => ({
    [GROUND]: entries([1, ...Object.values(shapes)], [0, { t: 'e', p: [600, 500, 150, 60] }], [1, ...crossing]),
    [UPPER]: entries([1, shapes.dot], [1, ALL], [0, ...crossing, shapes.polygon]),
  });
  const upper = makeLevel({ _id: UPPER, name: 'Upper', elevation: { bottom: 20, top: 40 } });
  for ( const [name, plan] of Object.entries(operations) ) {
    for ( const level of [GROUND, UPPER] ) {
      it(`follows ${name} (${level === GROUND ? 'ground' : 'upper'} level)`, () => {
        const scene = fogScene(levels(), { width: 2000, height: 1500, shiftX: 13, shiftY: -21, levels: [makeLevel(), upper] });
        assertFollows(scene, plan(scene), level);
        const { enabled, config } = scene._source.flags[FOG_ID];
        assert.deepEqual([enabled, config], [true, { gmOpacity: 0.4 }]);
      });
    }
  }

  it('returns to the same data after four quarter turns and two mirrors', () => {
    const scene = fogScene(levels(), { width: 2050, height: 1730, shiftX: 13 });
    const before = JSON.stringify(levelsOf(scene));
    for ( let i = 0; i < 4; i++ ) apply(scene, plans.planRotation(scene, 90));
    for ( let i = 0; i < 2; i++ ) apply(scene, plans.planMirror(scene, 'x'));
    assert.equal(JSON.stringify(levelsOf(scene)), before);
  });

  it('keeps "everything" unless space is added', () => {
    const scene = fogScene({ [GROUND]: entries([1, ALL]) });
    for ( const plan of [plans.planRotation(scene, 90), plans.planGridSize(scene, 73), plans.planCrop(scene, { left: 2 })] ) {
      const { levels: mapped } = buildSceneUpdate(scene, plan).update.flags[FOG_ID];
      assert.deepEqual(Object.values(mapped[GROUND])[0].s, [ALL]);
    }
    apply(scene, plans.planPadding(scene, { left: 2 }));
    assert.deepEqual(list(scene)[0][1].s, [{ t: 'r', p: [200, 0, 2000, 2000] }]);
  });

  it('leaves out what ends up outside', () => {
    const scene = fogScene({ [GROUND]: entries([1, shapes.dot], [1, { t: 'r', p: [0, 0, 300, 300] }]) });
    apply(scene, plans.planCrop(scene, { left: 5 }));
    assert.deepEqual(list(scene).map(([key]) => key), ['000001xabcdef']);
  });

  it('is not changed again by Simple Fog', async () => {
    const scene = fogScene(levels(), { width: 2000, height: 1500 });
    const { update } = scene;
    scene.update = function(changes, options) {
      const before = JSON.stringify(changes.flags);
      scaleWithScene(this, changes, options);
      assert.equal(JSON.stringify(changes.flags), before);
      return update.call(this, changes, options);
    };
    await transformScene(scene, plans.planPadding(scene, { left: 1 }));
    assert.deepEqual(scene.operations, ['update']);
  });

  it('does not touch scenes without fog', async () => {
    for ( const flags of [{}, { [FOG_ID]: { enabled: true } }] ) {
      for ( const plan of Object.values(operations) ) {
        const scene = makeScene({ flags });
        assert.ok(!('flags' in buildSceneUpdate(scene, plan(scene)).update));
      }
      const { scene: copy } = await extractScene(makeScene({ flags }), { x: 0, y: 0, width: 5, height: 5 });
      assert.deepEqual(copy._source.flags, flags);
    }
  });

  it('comes along to an extracted scene', async () => {
    const scene = fogScene(levels());
    const before = JSON.stringify(scene);
    const { scene: copy } = await extractScene(scene, { x: 2, y: 1, width: 10, height: 10 });
    assert.equal(JSON.stringify(scene), before);
    assert.equal(copy._source.flags[FOG_ID].enabled, true);
    const [old, now] = [reader(scene), reader(copy)];
    const [from, to] = [scene.dimensions.sceneRect, copy.dimensions.sceneRect];
    for ( let x = 5; x < 995; x += 17 ) for ( let y = 5; y < 995; y += 17 ) {
      const [a, b] = [old(from.x + 200 + x, from.y + 100 + y), now(to.x + x, to.y + y)];
      if ( (a !== null) && (b !== null) ) assert.equal(b, a);
    }
  });
});

describe('fog of an attached scene', () => {
  const other = (levels, data, fog) => fogScene(levels, { _id: id('other'), name: 'Other', ...data }, fog);
  const over = { t: 'r', p: [-500, 100, 3000, 200] };

  it('comes along on the matching levels, in place and only on its own map', async () => {
    const scene = fogScene({ [GROUND]: entries([1, over]) });
    const attached = other({ [id('a')]: entries([1, ALL], [0, over]), [UPPER]: entries([1, { t: 'l', r: 40, p: [500, 500] }]) }, {
      grid: { type: 1, size: 50, distance: 5, units: 'ft' }, width: 1000, height: 1000,
      levels: [makeLevel({ _id: id('a') }), makeLevel({ _id: UPPER, name: 'Upper', elevation: { bottom: 20, top: 40 } })],
    });
    await transformScene(scene, plans.planStitch(scene, attached));
    const { x, y } = scene.dimensions.sceneRect;
    const ground = reader(scene);
    // This scene's stripe ends at its old edge; the attached one is revealed except for its own stripe
    assert.deepEqual([[1900, 150], [1900, 500], [2100, 150], [2100, 300], [2100, 1000]].map(p => ground(x + p[0], y + p[1])),
      [true, false, true, false, true]);
    const top = reader(scene, UPPER);
    assert.deepEqual([top(x + 3000, y + 1000), top(x + 3000, y + 1100), top(x + 1000, y + 1000)], [true, false, false]);
    assert.deepEqual(list(scene).map(([key]) => key.slice(0, 7)), ['000001x', '000002x', '000003x']);
  });

  it('starts covered without fog of its own', async () => {
    const scene = fogScene({ [GROUND]: entries([1, ALL]) });
    await transformScene(scene, plans.planStitch(scene, other({ [GROUND]: entries([1, ALL]) }, {}, { enabled: false })));
    const { x, y } = scene.dimensions.sceneRect;
    assert.deepEqual([reader(scene)(x + 1000, y + 1000), reader(scene)(x + 3000, y + 1000)], [true, false]);
  });

  it('is left behind with a warning when this scene has no fog', async () => {
    const scene = makeScene();
    const { warnings } = await transformScene(scene, plans.planStitch(scene, other({ [GROUND]: entries([1, ALL]) })));
    assert.ok(warnings.some(w => w.includes('AttachedFog')));
    assert.deepEqual(scene._source.flags, {});
  });
});

describe('fog in backups', () => {
  /** A scene whose `clone` works like the client's. */
  const withBackup = async scene => {
    scene.clone = async changes => makeScene(foundry.utils.mergeObject({ ...scene.toObject(), _id: id('backup') }, changes));
    return createBackup(scene, 'rotate');
  };

  it('comes back as it was, without later changes', async () => {
    const scene = fogScene({ [GROUND]: entries([1, shapes.dot], [1, shapes.room]) });
    const before = structuredClone(scene._source.flags);
    const backup = await withBackup(scene);
    assert.deepEqual(backup._source.flags[FOG_ID], before[FOG_ID]);
    apply(scene, plans.planRotation(scene, 90));
    scene.updateSource({ flags: { [FOG_ID]: { enabled: false, levels: { [GROUND]: { '000009xabcdef': { m: 1, s: [ALL] } } } } } });
    await restoreBackup(scene, backup);
    assert.deepEqual(scene._source.flags, before);
  });

  it('is removed if there was none', async () => {
    const scene = makeScene();
    const backup = await withBackup(scene);
    scene.updateSource({ flags: { [FOG_ID]: { enabled: true, levels: { [GROUND]: entries([1, ALL]) } } } });
    await restoreBackup(scene, backup);
    assert.deepEqual(scene._source.flags, {});
  });
});
