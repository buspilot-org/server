// Entry of the outside checks Worker (checks/README.md): the cron handler and
// the object that keeps the engine check's state. The checks are in index.js.

import { DurableObject } from 'cloudflare:workers';
import { run } from './index.js';

export default {
  async scheduled(controller, env, ctx) {
    const state = env.STATE ? stateStore(env.STATE, 'engine') : null;
    ctx.waitUntil(run(env, { cron: controller.cron, state }));
  },
};

/**
 * Remembers between runs whether the engine check is failing and whether it
 * has emailed (server#24). One SQLite-backed object: no namespace to create,
 * nothing to configure, and a read sees the last write.
 */
export class CheckState extends DurableObject {
  async read() {
    return (await this.ctx.storage.get('state')) ?? null;
  }
  async write(value) {
    await this.ctx.storage.put('state', value);
  }
}

function stateStore(namespace, name) {
  const stub = namespace.get(namespace.idFromName(name));
  return { get: () => stub.read(), put: (v) => stub.write(v) };
}
