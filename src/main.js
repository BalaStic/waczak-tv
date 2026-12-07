import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Channel, restorePosition } from './channel.js';
import { createCheckpointStore } from './checkpoint-store.js';
import { getConfigPath, loadConfig } from './config.js';
import { loadMediaSnapshot } from './media.js';
import { createHttpServer } from './server.js';

const applicationFolder = path.dirname(fileURLToPath(import.meta.url));
const publicFolder = path.resolve(applicationFolder, '..', 'public');
const checkpointIntervalMs = 5000;
const listenPort = Number(process.env.PORT || 4173);

const productionHost = {
  path,
  process,
  log: console,
  port: listenPort,
  publicFolder,
  setInterval,
  clearInterval,
  getConfigPath,
  loadConfig,
  loadMediaSnapshot,
  createCheckpointStore,
  restorePosition,
  createChannel: (items, options) => new Channel(items, options),
  createHttpServer,
};

export async function start({ host: hostOverrides = {} } = {}) {
  const host = { ...productionHost, ...hostOverrides };
  const configPath = host.getConfigPath(host.process.env);
  const config = await host.loadConfig(configPath, { env: host.process.env });

  const channels = [];
  for (const folder of config.mediaFolders) {
    const items = await host.loadMediaSnapshot(folder.mediaFolder, {
      onUnavailable(filename, reason) {
        host.log.error(`Skipping ${filename}: ${reason}`);
      },
    });

    const checkpointName = folder.urlPath ? `checkpoint-${folder.urlPath}.json` : 'checkpoint.json';
    const checkpointPath = host.path.join(config.dataFolder, checkpointName);
    const checkpointStore = host.createCheckpointStore(checkpointPath, host.log);
    let checkpoint = null;
    try {
      checkpoint = await checkpointStore.load();
    } catch (error) {
      host.log.warn(`Ignoring invalid playback checkpoint ${checkpointPath}: ${error.message}`);
    }
    const restored = host.restorePosition(items, checkpoint, host.log, checkpointPath);
    const channel = host.createChannel(items, {
      mediaFolder: folder.mediaFolder,
      checkpointPath,
      checkpointStore,
      log: host.log,
      index: restored.index,
      position: restored.position,
    });

    const route = folder.urlPath ? ` at /${folder.urlPath}` : '';
    host.log.log(
      `Loaded ${items.length} playable video file(s) from ${folder.mediaFolder}${route}.`,
    );
    if (restored.position > 0) {
      host.log.log(
        `Resuming ${items[restored.index].filename} at ${restored.position.toFixed(1)} seconds${route}.`,
      );
    }
    channels.push({ ...folder, channel });
  }

  const parsedPort = host.port;
  if (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
    throw new Error(
      `Invalid PORT value: ${host.process.env.PORT}. Use a port from 0 to 65535.`,
    );
  }

  const server = host.createHttpServer({ channels, publicFolder: host.publicFolder });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(parsedPort, '127.0.0.1', resolve);
  });

  const address = server.address();
  const url = `http://127.0.0.1:${address.port}/`;
  host.log.log(`waczak-tv is running at ${url}`);
  host.log.log('Press Ctrl+C to stop the channel.');

  let checkpointTimer;
  let shutdownPromise;
  const flushChannels = async () => {
    for (const { channel } of channels) {
      await channel.tick();
      await channel.writeCheckpoint();
    }
  };
  const shutdown = () => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      host.clearInterval(checkpointTimer);
      await flushChannels();
      await new Promise((resolve) => server.close(resolve));
      host.log.log('waczak-tv stopped.');
    })();
    return shutdownPromise;
  };

  checkpointTimer = host.setInterval(flushChannels, checkpointIntervalMs);
  checkpointTimer.unref();

  host.process.once('SIGINT', shutdown);
  host.process.once('SIGTERM', shutdown);
  return { server, channels, channel: channels[0]?.channel, shutdown, url };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  start().catch((error) => {
    console.error(`Startup failed: ${error.message}`);
    process.exitCode = 1;
  });
}
