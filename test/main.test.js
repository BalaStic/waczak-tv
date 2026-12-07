import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import test from 'node:test';
import { start } from '../src/main.js';

function createHost(overrides = {}) {
  const signals = [];
  const logs = [];
  const warnings = [];
  const errors = [];
  const channels = [];
  const timers = [];
  const server = new EventEmitter();
  server.listen = (port, host, callback) => {
    server.listened = { port, host };
    queueMicrotask(callback);
  };
  server.address = () => ({ port: server.listened.port || 43210 });
  server.close = (callback) => queueMicrotask(callback);

  return {
    server,
    signals,
    logs,
    warnings,
    errors,
    channels,
    timers,
    host: {
      path,
      process: {
        env: { PORT: '4173' },
        once(signal, listener) {
          signals.push([signal, listener]);
        },
      },
      log: {
        log: (message) => logs.push(message),
        warn: (message) => warnings.push(message),
        error: (message) => errors.push(message),
      },
      port: 0,
      publicFolder: path.join('C:\\app', 'public'),
      setInterval(callback, intervalMs) {
        const timer = {
          callback,
          intervalMs,
          unref() {
            this.unrefCalled = true;
          },
        };
        timers.push(timer);
        return timer;
      },
      clearInterval() {},
      getConfigPath: () => path.join('C:\\app', 'config.json'),
      loadConfig: async () => ({
        dataFolder: path.join('C:\\data', 'waczak-tv'),
        mediaFolders: [{ mediaFolder: path.join('C:\\media'), urlPath: '' }],
      }),
      loadMediaSnapshot: async (mediaFolder) => [
        { id: '0', filename: 'video.mp4', path: path.join(mediaFolder, 'video.mp4'), duration: 10 },
      ],
      createCheckpointStore: () => ({ load: async () => null }),
      restorePosition: () => ({ index: 0, position: 0 }),
      createChannel(items, options) {
        const channel = {
          items,
          options,
          async tick() {},
          async writeCheckpoint() {},
        };
        channels.push(channel);
        return channel;
      },
      createHttpServer: () => server,
      ...overrides,
    },
  };
}

test('returns the public runtime interface and loopback URL', async (t) => {
  const fixture = createHost();
  const runtime = await start({ host: fixture.host });
  t.after(runtime.shutdown);

  assert.deepEqual(Object.keys(runtime), [
    'server',
    'channels',
    'channel',
    'shutdown',
    'url',
  ]);
  assert.equal(runtime.server, fixture.server);
  assert.equal(runtime.channels.length, 1);
  assert.equal(runtime.channel, runtime.channels[0].channel);
  assert.equal(runtime.url, 'http://127.0.0.1:43210/');
  assert.deepEqual(fixture.server.listened, { port: 0, host: '127.0.0.1' });
});

test('sets up media folders sequentially with per-folder checkpoint names', async (t) => {
  const fixture = createHost();
  const events = [];
  const folders = [
    { mediaFolder: path.join('C:\\first'), urlPath: 'first' },
    { mediaFolder: path.join('C:\\second'), urlPath: 'second' },
  ];
  let activeSnapshot = null;
  fixture.host.loadConfig = async () => ({
    dataFolder: path.join('C:\\data'),
    mediaFolders: folders,
  });
  fixture.host.loadMediaSnapshot = async (folder) => {
    assert.equal(activeSnapshot, null);
    activeSnapshot = folder;
    events.push(`snapshot:${folder}`);
    await Promise.resolve();
    activeSnapshot = null;
    return [{ id: '0', filename: 'video.mp4', path: '', duration: 10 }];
  };
  fixture.host.createCheckpointStore = (checkpointPath) => {
    events.push(`store:${checkpointPath}`);
    return {
      async load() {
        events.push(`load:${checkpointPath}`);
        return null;
      },
    };
  };
  fixture.host.restorePosition = (items, checkpoint, log, checkpointPath) => {
    events.push(`restore:${checkpointPath}`);
    return { index: 0, position: 0 };
  };
  fixture.host.createChannel = (items, options) => {
    events.push(`channel:${options.checkpointPath}`);
    return { tick: async () => {}, writeCheckpoint: async () => {} };
  };
  fixture.host.createHttpServer = ({ channels }) => {
    events.push(`server:${channels.length}`);
    return fixture.server;
  };

  const runtime = await start({ host: fixture.host });
  t.after(runtime.shutdown);

  const firstCheckpoint = path.join('C:\\data', 'checkpoint-first.json');
  const secondCheckpoint = path.join('C:\\data', 'checkpoint-second.json');
  assert.deepEqual(events, [
    `snapshot:${folders[0].mediaFolder}`,
    `store:${firstCheckpoint}`,
    `load:${firstCheckpoint}`,
    `restore:${firstCheckpoint}`,
    `channel:${firstCheckpoint}`,
    `snapshot:${folders[1].mediaFolder}`,
    `store:${secondCheckpoint}`,
    `load:${secondCheckpoint}`,
    `restore:${secondCheckpoint}`,
    `channel:${secondCheckpoint}`,
    'server:2',
  ]);
});

test('rejects a listen failure without starting the runtime timer', async () => {
  const fixture = createHost();
  const listenError = new Error('address in use');
  fixture.server.listen = () => queueMicrotask(() => fixture.server.emit('error', listenError));

  await assert.rejects(start({ host: fixture.host }), listenError);
  assert.equal(fixture.timers.length, 0);
  assert.equal(fixture.signals.length, 0);
});

test('rejects invalid Host ports as PORT errors', async () => {
  for (const port of [-1, 1.5, 65536, Number.NaN]) {
    const fixture = createHost({ port });
    await assert.rejects(start({ host: fixture.host }), /Invalid PORT value.*0 to 65535/);
    assert.equal(fixture.server.listened, undefined);
  }
});

test('creates an unrefed five-second timer that awaits tick before writing', async (t) => {
  const fixture = createHost();
  const events = [];
  fixture.host.loadConfig = async () => ({
    dataFolder: path.join('C:\\data'),
    mediaFolders: [
      { mediaFolder: 'one', urlPath: 'one' },
      { mediaFolder: 'two', urlPath: 'two' },
    ],
  });
  fixture.host.createChannel = (items, options) => ({
    async tick() {
      events.push(`tick:${options.mediaFolder}`);
      await Promise.resolve();
    },
    async writeCheckpoint() {
      events.push(`write:${options.mediaFolder}`);
    },
  });
  const runtime = await start({ host: fixture.host });
  t.after(runtime.shutdown);

  assert.equal(fixture.timers.length, 1);
  assert.equal(fixture.timers[0].intervalMs, 5000);
  assert.equal(fixture.timers[0].unrefCalled, true);
  await fixture.timers[0].callback();
  assert.deepEqual(events, ['tick:one', 'write:one', 'tick:two', 'write:two']);
});

test('warns and continues when loading a checkpoint fails', async (t) => {
  const fixture = createHost();
  fixture.host.createCheckpointStore = () => ({
    load: async () => {
      throw new Error('bad JSON');
    },
  });

  const runtime = await start({ host: fixture.host });
  t.after(runtime.shutdown);

  assert.equal(fixture.warnings.length, 1);
  assert.match(fixture.warnings[0], /Ignoring invalid playback checkpoint .*checkpoint\.json: bad JSON/);
});

test('shuts down once, flushing checkpoints before closing the server', async () => {
  const fixture = createHost();
  const events = [];
  fixture.host.clearInterval = (timer) => events.push(['clear', timer]);
  fixture.host.createChannel = () => ({
    async tick() {
      events.push(['tick']);
      await Promise.resolve();
    },
    async writeCheckpoint() {
      events.push(['write']);
    },
  });
  fixture.server.close = (callback) => {
    events.push(['close']);
    queueMicrotask(callback);
  };

  const runtime = await start({ host: fixture.host });
  const first = runtime.shutdown();
  const second = runtime.shutdown();
  assert.equal(first, second);
  await first;
  await runtime.shutdown();

  assert.deepEqual(events, [
    ['clear', fixture.timers[0]],
    ['tick'],
    ['write'],
    ['close'],
  ]);
  assert.equal(fixture.logs.at(-1), 'waczak-tv stopped.');
});

test('registers the shutdown callback for termination signals', async (t) => {
  const fixture = createHost();
  const runtime = await start({ host: fixture.host });
  t.after(runtime.shutdown);

  assert.deepEqual(
    fixture.signals.map(([signal]) => signal),
    ['SIGINT', 'SIGTERM'],
  );
  assert.ok(fixture.signals.every(([, listener]) => listener === runtime.shutdown));
});
