const checkpointIntervalMs = 5000;

function formatError(error) {
  return error instanceof Error ? error.message : String(error);
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      server.removeListener('error', onError);
      reject(error);
    };

    server.once('error', onError);
    try {
      server.listen(port, '127.0.0.1', () => {
        server.removeListener('error', onError);
        resolve();
      });
    } catch (error) {
      server.removeListener('error', onError);
      reject(error);
    }
  });
}

function close(server) {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

export async function startLifecycle({
  server,
  port,
  channels,
  process,
  setInterval,
  clearInterval,
  log,
}) {
  await listen(server, port);

  const address = server.address();
  const url = `http://127.0.0.1:${address.port}/`;
  log.log(`waczak-tv is running at ${url}`);
  log.log('Press Ctrl+C to stop the channel.');

  const flushChannels = async () => {
    for (const { channel } of channels) {
      await channel.tick();
      await channel.writeCheckpoint();
    }
  };
  let checkpointTimer;
  let shutdownPromise;
  const shutdown = () => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      clearInterval(checkpointTimer);

      let flushFailed = false;
      let flushError;
      try {
        await flushChannels();
      } catch (error) {
        flushFailed = true;
        flushError = error;
      }

      let closeFailed = false;
      let closeError;
      try {
        await close(server);
      } catch (error) {
        closeFailed = true;
        closeError = error;
      }

      if (flushFailed && closeFailed) {
        throw new AggregateError(
          [flushError, closeError],
          'Playback checkpoint flush and server close both failed during shutdown.',
        );
      }
      if (flushFailed) throw flushError;
      if (closeFailed) throw closeError;

      log.log('waczak-tv stopped.');
    })();
    return shutdownPromise;
  };

  checkpointTimer = setInterval(async () => {
    try {
      await flushChannels();
    } catch (error) {
      log.error(`Scheduled playback checkpoint flush failed: ${formatError(error)}`);
    }
  }, checkpointIntervalMs);
  checkpointTimer.unref();

  const handleSignal = () => {
    shutdown().catch((error) => {
      log.error(`Shutdown failed: ${formatError(error)}`);
    });
  };
  process.once('SIGINT', handleSignal);
  process.once('SIGTERM', handleSignal);

  return { url, shutdown };
}
