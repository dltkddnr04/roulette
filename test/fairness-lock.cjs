const assert = require('node:assert/strict');

// Install after setup. This drives the public Web Locks boundary without
// depending on which internal component owns acquisition and release.
function installOriginLock(t, unavailable = () => false, beforeGrant) {
  let held = false;
  let conflicts = 0;
  const locks = {
    async request(_name, options, callback) {
      assert.equal(options.ifAvailable, true);
      if (held || unavailable()) {
        conflicts++;
        return callback(null);
      }
      if (beforeGrant) await beforeGrant();
      held = true;
      try {
        return await callback({});
      } finally {
        held = false;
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
