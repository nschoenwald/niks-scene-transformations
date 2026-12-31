import { existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * Runs the module's scripts in Node against Foundry's own shared document classes (`common/`), without a server.
 * Foundry's source isn't part of this repo: set FOUNDRY_PATH, or keep it as `FoundryVTT-Node-<version>` next to it.
 */

const github = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const newest = () => readdirSync(github).filter(name => /^FoundryVTT-Node-14\.\d+$/.test(name))
  .sort((a, b) => Number(b.split('.')[1]) - Number(a.split('.')[1]))[0];
const foundryPath = process.env.FOUNDRY_PATH ?? join(github, newest() ?? 'FoundryVTT-Node-14');
if ( !existsSync(join(foundryPath, 'common')) ) throw new Error(`No Foundry source in ${foundryPath}. Set FOUNDRY_PATH.`);
const common = path => import(pathToFileURL(join(foundryPath, 'common', path)).href);

const server = await common('server.mjs');
await common('primitives/_module.mjs');

class Rectangle {
  constructor(x, y, width, height) {
    Object.assign(this, { x, y, width, height });
  }

  get right() { return this.x + this.width; }

  get bottom() { return this.y + this.height; }

  get center() { return { x: this.x + (this.width / 2), y: this.y + (this.height / 2) }; }
}

/** Uploaded files, by path: the size of the image. */
export const uploads = new Map();
/** Sizes of the images `fetch` can load, by path. */
export const images = new Map();

const FilePicker = {
  implementation: {
    matchS3URL: () => null,
    browse: async () => ({}),
    createDirectory: async () => ({}),
    upload: async (source, folder, file) => {
      const path = `${folder}/${file.name}`;
      uploads.set(path, JSON.parse(await file.text()));
      return { path };
    },
  },
};

Object.assign(globalThis, {
  CONST: server.CONST,
  PIXI: { Rectangle },
  CONFIG: { Token: { movement: { actions: { walk: {} } } } },
  foundry: { ...globalThis.foundry, ...server, applications: { apps: { FilePicker } } },
  Hooks: { once: () => 1, on() {}, off() {} },
  canvas: { scene: null },
  _loc: key => key,
  _del: new server.data.operators.ForcedDeletion(),
  _replace: server.data.operators.ForcedReplacement.create,
  game: {
    user: { isGM: true, id: 'user000000000000', color: { css: '#ff0000' } },
    system: { id: 'test', version: '1.0.0', grid: { type: 1, size: 100, distance: 5, units: 'ft' } },
    release: { version: '14.371', generation: 14 },
    world: { id: 'test-world' },
    i18n: { lang: 'en', localize: key => key, format: (key, data) => `${key} ${Object.values(data).join(' ')}` },
    settings: { get: () => '' },
    socket: { emit() {} },
    scenes: [],
  },
  fetch: async src => ({ ok: images.has(src), status: 404, blob: async () => images.get(src) }),
  createImageBitmap: async size => ({ ...size, close() {} }),
  OffscreenCanvas: class {
    constructor(width, height) {
      Object.assign(this, { width, height });
    }

    getContext() {
      return { drawImage: (image, x, y) => { this.from = { x, y }; } };
    }

    async convertToBlob() {
      return new Blob([JSON.stringify({ width: this.width, height: this.height, ...this.from })]);
    }
  },
});

/** A Scene measured like the client's, whose database operations change it directly and are recorded. */
export class Scene extends server.documents.BaseScene {
  static created = 0;

  static async create(data) {
    return new this(data);
  }

  operations = [];

  _initialize(options) {
    super._initialize(options);
    Scene.created++;
    const { type, size, distance, units } = this._source.grid;
    const { GridlessGrid, SquareGrid, HexagonalGrid } = server.grid;
    const config = { size, distance, units, diagonals: 0 };
    if ( type === 0 ) this.grid = new GridlessGrid(config);
    else if ( type === 1 ) this.grid = new SquareGrid(config);
    else this.grid = new HexagonalGrid({ ...config, columns: type >= 4, even: (type === 3) || (type === 5) });
    const d = this.grid.calculateDimensions(this.width, this.height, this.padding);
    this.dimensions = { ...d, sceneX: d.x - this.shiftX, sceneY: d.y - this.shiftY,
      sceneRect: new Rectangle(d.x - this.shiftX, d.y - this.shiftY, this.width, this.height) };
  }

  getFlag(scope, key) {
    return foundry.utils.getProperty(this.flags[scope] ?? {}, key);
  }

  async update(changes) {
    this.operations.push('update');
    this.updateSource(changes);
  }

  async deleteEmbeddedDocuments(name, ids) {
    this.operations.push(`delete ${name}`);
    const collection = this.constructor.metadata.embedded[name];
    this.updateSource({ [collection]: _replace(this._source[collection].filter(d => !ids.includes(d._id))) });
  }

  async createEmbeddedDocuments(name, data, { keepId } = {}) {
    this.operations.push(`create ${name}`);
    this.updateSource({ [this.constructor.metadata.embedded[name]]:
      data.map(d => (keepId ? d : { ...d, _id: foundry.utils.randomID() })) });
  }

  async createThumbnail() {
    return null;
  }

  async delete() {
    this.operations.push('delete');
  }
}
globalThis.getDocumentClass = () => Scene;

/** A valid document id starting with the given text. */
export const id = text => text.padEnd(16, '0');

/** A 20 × 20 scene with one Level, whose padding puts the map's corner at (500, 500). */
export function makeScene(data = {}) {
  return new Scene({
    _id: id('scene'), name: 'Dungeon', width: 2000, height: 2000, padding: 0.25,
    grid: { type: 1, size: 100, distance: 5, units: 'ft' }, levels: [makeLevel()], ...data,
  });
}

export function makeLevel(data = {}) {
  return { _id: id('ground'), name: 'Ground', elevation: { bottom: 0, top: 20 }, background: { src: 'maps/map.webp' },
    ...data };
}
