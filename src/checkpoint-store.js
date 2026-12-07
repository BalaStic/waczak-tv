import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export function createCheckpointStore(checkpointPath, log = console) {
  return {
    async load() {
      try {
        const raw = await fs.readFile(checkpointPath, 'utf8');
        return JSON.parse(raw);
      } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
      }
    },

    async save(checkpoint) {
      const temporaryPath = `${checkpointPath}.${process.pid}.${randomUUID()}.tmp`;
      try {
        await fs.mkdir(path.dirname(checkpointPath), { recursive: true });
        await fs.writeFile(temporaryPath, `${JSON.stringify(checkpoint, null, 2)}\n`, 'utf8');
        await fs.rename(temporaryPath, checkpointPath);
      } catch (error) {
        try {
          await fs.unlink(temporaryPath);
        } catch (cleanupError) {
          if (cleanupError.code !== 'ENOENT') {
            log.error(
              `Cannot remove temporary checkpoint ${temporaryPath}: ${cleanupError.message}`,
            );
          }
        }
        throw error;
      }
    },
  };
}
