import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { getConfigPath, loadConfig, StartupError } from '../src/config.js';

async function temporaryDirectory() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'waczak-tv-config-'));
}

test('uses config.json in the application root unless overridden', () => {
  const applicationRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  assert.equal(getConfigPath({}), path.join(applicationRoot, 'config.json'));

  const override = path.join('custom', 'config.json');
  assert.equal(getConfigPath({ WACZAK_TV_CONFIG: override }), path.resolve(override));
});

test('loads a relative media folder from a valid config', async (t) => {
  const directory = await temporaryDirectory();
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const mediaFolder = path.join(directory, 'videos');
  await fs.mkdir(mediaFolder);
  const configPath = path.join(directory, 'config.json');
  await fs.writeFile(configPath, JSON.stringify({ mediaFolder: 'videos' }));

  const config = await loadConfig(configPath);
  assert.equal(config.mediaFolder, await fs.realpath(mediaFolder));
});

test('loads multiple media folders with unique URL paths', async (t) => {
  const directory = await temporaryDirectory();
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const firstFolder = path.join(directory, 'first');
  const secondFolder = path.join(directory, 'second');
  await fs.mkdir(firstFolder);
  await fs.mkdir(secondFolder);
  const configPath = path.join(directory, 'config.json');
  await fs.writeFile(
    configPath,
    JSON.stringify({
      mediaFolders: [
        { mediaFolder: 'first', urlPath: 'waczak-tv' },
        { mediaFolder: 'second', urlPath: 'other-channel' },
      ],
    }),
  );

  const config = await loadConfig(configPath);
  assert.deepEqual(config.mediaFolders, [
    { mediaFolder: await fs.realpath(firstFolder), urlPath: 'waczak-tv' },
    { mediaFolder: await fs.realpath(secondFolder), urlPath: 'other-channel' },
  ]);
});

test('loads BOM-prefixed JSON through an injected Host', async () => {
  const configPath = path.join('C:\\app', 'config.json');
  const canonicalFolder = path.join('C:\\app', 'canonical-videos');
  const host = {
    fs: {
      async readFile(actualPath, encoding) {
        assert.equal(actualPath, configPath);
        assert.equal(encoding, 'utf8');
        return '\uFEFF{"mediaFolder":"videos"}';
      },
      async realpath(mediaFolder) {
        assert.equal(mediaFolder, path.join('C:\\app', 'videos'));
        return canonicalFolder;
      },
      async stat(actualPath) {
        assert.equal(actualPath, canonicalFolder);
        return { isDirectory: () => true };
      },
      async readdir(actualPath) {
        assert.equal(actualPath, canonicalFolder);
        return [];
      },
    },
    env: { LOCALAPPDATA: path.join('C:\\data') },
    homedir: () => {
      throw new Error('homedir should not be used with LOCALAPPDATA');
    },
  };

  const config = await loadConfig(configPath, host);

  assert.equal(config.mediaFolder, canonicalFolder);
  assert.equal(config.dataFolder, path.join('C:\\data', 'waczak-tv'));
});

test('uses injected environment and home-directory lookup for the data folder', async () => {
  const configPath = path.join('C:\\app', 'config.json');
  const canonicalFolder = path.join('C:\\app', 'canonical-videos');
  const hostFs = {
    async readFile() {
      return '{"mediaFolder":"videos"}';
    },
    async realpath() {
      return canonicalFolder;
    },
    async stat() {
      return { isDirectory: () => true };
    },
    async readdir() {
      return [];
    },
  };
  const environmentFolder = path.join('D:\\local-data');
  const homeDirectory = path.join('C:\\users', 'host');

  const configured = await loadConfig(configPath, {
    fs: hostFs,
    env: { LOCALAPPDATA: environmentFolder },
    homedir: () => {
      throw new Error('homedir should not be used with LOCALAPPDATA');
    },
  });
  const fallback = await loadConfig(configPath, {
    fs: hostFs,
    env: {},
    homedir: () => homeDirectory,
  });

  assert.equal(configured.dataFolder, path.join(environmentFolder, 'waczak-tv'));
  assert.equal(fallback.dataFolder, path.join(homeDirectory, 'AppData', 'Local', 'waczak-tv'));
});

test('reports injected Host filesystem failures as StartupError with their causes', async () => {
  const configPath = path.join('C:\\app', 'config.json');
  const mediaFolder = path.join('C:\\app', 'videos');
  const unreadable = Object.assign(new Error('permission denied'), { code: 'EACCES' });
  const inaccessibleFolder = Object.assign(new Error('folder is inaccessible'), {
    code: 'EACCES',
  });

  async function expectFailure(fs, pattern, cause) {
    await assert.rejects(
      loadConfig(configPath, {
        fs,
        env: { LOCALAPPDATA: path.join('C:\\data') },
        homedir: () => path.join('C:\\users', 'host'),
      }),
      (error) => {
        assert.ok(error instanceof StartupError);
        assert.match(error.message, pattern);
        if (cause) {
          assert.equal(error.cause, cause);
        } else {
          assert.ok(error.cause instanceof Error);
          assert.equal(error.cause.message, 'the configured path is not a directory');
        }
        return true;
      },
    );
  }

  await expectFailure(
    {
      async readFile() {
        throw unreadable;
      },
    },
    /Cannot read configuration file .*permission denied/,
    unreadable,
  );

  await expectFailure(
    {
      async readFile() {
        return '{"mediaFolder":"videos"}';
      },
      async realpath() {
        throw inaccessibleFolder;
      },
    },
    /Configured media folder cannot be used: .*folder is inaccessible/,
    inaccessibleFolder,
  );

  await expectFailure(
    {
      async readFile() {
        return '{"mediaFolder":"videos"}';
      },
      async realpath() {
        return mediaFolder;
      },
      async stat() {
        return { isDirectory: () => false };
      },
    },
    /Configured media folder cannot be used: .*the configured path is not a directory/,
    undefined,
  );

  await expectFailure(
    {
      async readFile() {
        return '{"mediaFolder":"videos"}';
      },
      async realpath() {
        return mediaFolder;
      },
      async stat() {
        return { isDirectory: () => true };
      },
      async readdir() {
        throw unreadable;
      },
    },
    /Configured media folder cannot be used: .*permission denied/,
    unreadable,
  );
});

test('rejects empty, unsafe, and duplicate media folder URL paths', async (t) => {
  const directory = await temporaryDirectory();
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  await fs.mkdir(path.join(directory, 'videos'));
  const configPath = path.join(directory, 'config.json');
  for (const mediaFolders of [
    [{ mediaFolder: 'videos', urlPath: '' }],
    [{ mediaFolder: 'videos', urlPath: '../escape' }],
    [
      { mediaFolder: 'videos', urlPath: 'Channel' },
      { mediaFolder: 'videos', urlPath: 'channel' },
    ],
  ]) {
    await fs.writeFile(configPath, JSON.stringify({ mediaFolders }));
    await assert.rejects(loadConfig(configPath), /urlPath/);
  }
});

test('reports missing, malformed, and unusable configuration', async (t) => {
  const directory = await temporaryDirectory();
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const configPath = path.join(directory, 'config.json');

  await assert.rejects(loadConfig(configPath), /Configuration file not found/);
  await fs.writeFile(configPath, '{bad json');
  await assert.rejects(loadConfig(configPath), /not valid JSON/);
  await fs.writeFile(configPath, JSON.stringify({ mediaFolder: 'missing-folder' }));
  await assert.rejects(loadConfig(configPath), /Configured media folder cannot be used/);
});
