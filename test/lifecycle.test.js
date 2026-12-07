import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { startLifecycle } from '../src/lifecycle.js';

function createLifecycle(overrides = {}) {
  const events = [];
  const logs = [];
  const errors = [];
  const signals = [];
  const timers = [];
  const server = new EventEmitter();
  server.listen = (port, host, callback) => {
    server.listened = { port, host };
    queueMicrotask(callback);
  };
  server.address = () => ({ port: server.listened.port || 43210 });
  server.close = (callback) => {
    events.push('close');
    queueMicrotask(callback);
  };

  const channels = [{
    channel: {
      async tick() {
        events.push('tick');
      },
      async writeCheckpoint() {
        events.push('write');
      },
    },
  }];
  const runtimeOptions = {
    server,
    port: 4173,
    channels,
    process: {
      once(signal, listener) {
        signals.push([signal, listener]);
      },
    },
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
    clearInterval(timer) {
      events.push(['clear', timer]);
    },
    log: {
      log: (message) => logs.push(message),
      error: (message) => errors.push(message),
    },
    ...overrides,
  };

  return { runtimeOptions, server, channels, events, logs, errors, signals, timers };
}

test('listens before scheduling unrefed five-second sequential checkpoint flushes', async (t) => {
  const fixture = createLifecycle();
  const runtime = await startLifecycle(fixture.runtimeOptions);
  t.after(runtime.shutdown);

  assert.deepEqual(fixture.server.listened, { port: 4173, host: '127.0.0.1' });
  assert.equal(runtime.url, 'http://127.0.0.1:4173/');
  assert.equal(fixture.timers.length, 1);
  assert.equal(fixture.timers[0].intervalMs, 5000);
  assert.equal(fixture.timers[0].unrefCalled, true);

  await fixture.timers[0].callback();
  assert.deepEqual(fixture.events, ['tick', 'write']);
});

test('rejects listen failures without scheduling or registering signals', async () => {
  const fixture = createLifecycle();
  const listenError = new Error('address in use');
  fixture.server.listen = () => queueMicrotask(() => fixture.server.emit('error', listenError));

  await assert.rejects(startLifecycle(fixture.runtimeOptions), listenError);
  assert.equal(fixture.timers.length, 0);
  assert.equal(fixture.signals.length, 0);
});

test('shutdown is idempotent and flushes before closing the server', async () => {
  const fixture = createLifecycle();
  const runtime = await startLifecycle(fixture.runtimeOptions);
  const first = runtime.shutdown();
  const second = runtime.shutdown();
  assert.equal(first, second);
  await first;
  await runtime.shutdown();

  assert.deepEqual(fixture.events, [
    ['clear', fixture.timers[0]],
    'tick',
    'write',
    'close',
  ]);
  assert.equal(fixture.logs.at(-1), 'waczak-tv stopped.');
});

test('closes the server after a final flush fails and preserves the flush error', async () => {
  const fixture = createLifecycle();
  const flushError = new Error('checkpoint write failed');
  fixture.channels[0].channel.tick = async () => {
    fixture.events.push('tick');
    throw flushError;
  };
  const runtime = await startLifecycle(fixture.runtimeOptions);

  await assert.rejects(runtime.shutdown(), flushError);
  assert.deepEqual(fixture.events, [
    ['clear', fixture.timers[0]],
    'tick',
    'close',
  ]);
  assert.notEqual(fixture.logs.at(-1), 'waczak-tv stopped.');
});

test('reports periodic flush failures and handles later intervals', async () => {
  const fixture = createLifecycle();
  const flushError = new Error('checkpoint write failed');
  let shouldFail = true;
  fixture.channels[0].channel.tick = async () => {
    if (shouldFail) {
      shouldFail = false;
      throw flushError;
    }
  };
  const runtime = await startLifecycle(fixture.runtimeOptions);

  await assert.doesNotReject(fixture.timers[0].callback());
  assert.match(fixture.errors[0], /Scheduled playback checkpoint flush failed: checkpoint write failed/);
  await assert.doesNotReject(fixture.timers[0].callback());
  assert.equal(fixture.events.at(-1), 'write');
  await runtime.shutdown();
});

test('reports both final flush and server close failures', async () => {
  const fixture = createLifecycle();
  const flushError = new Error('checkpoint write failed');
  const closeError = new Error('server close failed');
  fixture.channels[0].channel.tick = async () => {
    throw flushError;
  };
  fixture.server.close = (callback) => queueMicrotask(() => callback(closeError));
  const runtime = await startLifecycle(fixture.runtimeOptions);

  await assert.rejects(runtime.shutdown(), (error) => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors, [flushError, closeError]);
    return true;
  });
});

test('reports shutdown failures triggered by termination signals', async () => {
  const fixture = createLifecycle();
  const flushError = new Error('checkpoint write failed');
  fixture.channels[0].channel.tick = async () => {
    throw flushError;
  };
  const runtime = await startLifecycle(fixture.runtimeOptions);

  fixture.signals[0][1]();
  await assert.rejects(runtime.shutdown(), flushError);
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(fixture.errors[0], /Shutdown failed: checkpoint write failed/);
});

test('routes both termination signals through the shared shutdown operation', async () => {
  const fixture = createLifecycle();
  const runtime = await startLifecycle(fixture.runtimeOptions);

  assert.deepEqual(
    fixture.signals.map(([signal]) => signal),
    ['SIGINT', 'SIGTERM'],
  );
  fixture.signals[0][1]();
  await runtime.shutdown();
  assert.equal(fixture.events.at(-1), 'close');
});
