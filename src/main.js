import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Channel, restorePosition } from './channel.js';
import { createCheckpointStore } from './checkpoint-store.js';
import { getConfigPath, loadConfig } from './config.js';
import { startLifecycle } from './lifecycle.js';
import { loadMediaSnapshot } from './media.js';
import { createHttpServer } from './server.js';

const applicationFolder = path.dirname(fileURLToPath(import.meta.url));
const publicFolder = path.resolve(applicationFolder, '..', 'public');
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
  const lifecycle = await startLifecycle({
    server,
    port: parsedPort,
    channels,
    process: host.process,
    setInterval: host.setInterval,
    clearInterval: host.clearInterval,
    log: host.log,
  });

  return {
    server,
    channels,
    channel: channels[0]?.channel,
    shutdown: lifecycle.shutdown,
    url: lifecycle.url,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  start().catch((error) => {
    console.error(`Startup failed: ${error.message}`);
    process.exitCode = 1;
  });
}
