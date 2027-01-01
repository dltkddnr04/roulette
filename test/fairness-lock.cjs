const assert = require('node:assert/strict');

// Install after setup. This drives the public Web Locks boundary without
// depending on which internal component owns acquisition and release.
function installOriginLock(t, unavailable = () => false, beforeGrant) {
  let held = false;
  let conflicts = 0;
  const waiters = [];
  function next() {
    held = false;
    waiters.shift()?.();
  }
  const locks = {
    async request(_name, options, callback) {
      assert.equal(options.mode, 'exclusive');
      if (options.ifAvailable) {
        if (held || waiters.length || unavailable()) {
          conflicts++;
          return callback(null);
        }
      } else {
        const { signal } = options;
        signal.throwIfAborted();
        if (held || waiters.length)
          await new Promise((resolve, reject) => {
            const grant = () => {
              signal.removeEventListener('abort', abort);
              held = true;
              resolve();
            };
            const abort = () => {
              waiters.splice(waiters.indexOf(grant), 1);
              reject(signal.reason);
            };
            signal.addEventListener('abort', abort, { once: true });
            waiters.push(grant);
          });
      }
      if (beforeGrant) await beforeGrant();
      held = true;
      try {
        return await callback({});
      } finally {
        next();
      }
    },
  };
  for (const [key, value] of Object.entries({ window: new EventTarget(), navigator: { locks } })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else delete globalThis[key];
    });
  }
  return () => ({ held, conflicts });
}

module.exports = { installOriginLock };
