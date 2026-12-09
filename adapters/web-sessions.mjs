import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const sessionId = /^[0-9a-f-]{36}$/;

export function webSessions(stateDir, provider) {
  const directory = resolve(stateDir, 'web', provider);
  const path = id => {
    if (!sessionId.test(id)) throw new Error('Invalid session ID');
    return join(directory, id + '.json');
  };
  const read = id => JSON.parse(readFileSync(path(id), 'utf8'));
  return {
    read,
    save(id, session) {
      const file = path(id);
      mkdirSync(directory, { recursive: true });
      writeFileSync(file + '.tmp', JSON.stringify(session), { mode: 0o600 });
      renameSync(file + '.tmp', file);
    },
    list() {
      try {
        return readdirSync(directory).filter(name => name.endsWith('.json') && sessionId.test(name.slice(0, -5)))
          .map(name => name.slice(0, -5));
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return [];
      }
    },
  };
}
