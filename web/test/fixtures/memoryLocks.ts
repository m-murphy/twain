import type { LeaseLockManager } from "../../src/lib/runLease";

/**
 * In-memory Web Locks shared by several simulated tabs. Each `tab()` is one tab's
 * `navigator.locks`; `kill()` drops every lock that tab holds, like closing it.
 */
export function memoryLockRegistry() {
  const held = new Map<string, number>();
  const releasers = new Map<number, Map<string, () => void>>();
  let nextTab = 0;

  const tab = (): LeaseLockManager & { kill(): void } => {
    const id = nextTab++;
    const mine = new Map<string, () => void>();
    releasers.set(id, mine);
    return {
      async request(name, _options, callback) {
        if (held.has(name)) return callback(null);
        held.set(name, id);
        let killed!: () => void;
        const death = new Promise<void>((r) => (killed = r));
        mine.set(name, killed);
        try {
          return await Promise.race([callback({ name }), death]);
        } finally {
          if (held.get(name) === id) held.delete(name);
          mine.delete(name);
        }
      },
      async query() {
        return { held: [...held.keys()].map((name) => ({ name })) };
      },
      kill() {
        for (const [name, release] of [...mine]) {
          held.delete(name);
          release();
        }
      },
    };
  };
  return { tab, heldNames: () => [...held.keys()] };
}
