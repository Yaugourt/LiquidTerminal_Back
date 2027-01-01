/**
 * Jest's Node environment, which also turns off the async storages a test file leaves on.
 *
 * Node 22 keeps every `AsyncLocalStorage` that ran once in one list for the whole process, and walks it for each promise made
 * after. Jest makes one of them per test file (`jest-circus`) and ours are made again with each file's own modules, so in one
 * process (`--runInBand`) an `await` costs more after each file: 0.3 µs after the first file, 70 µs after the
 * 485th (2027-01-01). A test with many awaits then passes alone and meets the 5 second limit in the whole run.
 */
const { AsyncLocalStorage } = require('node:async_hooks');
const { TestEnvironment } = require('jest-environment-node');

/** The storages that ran since the last file ended. */
const used = new Set();
for (const method of ['run', 'enterWith']) {
  const original = AsyncLocalStorage.prototype[method];
  AsyncLocalStorage.prototype[method] = function (...args) {
    used.add(this);
    return original.apply(this, args);
  };
}

module.exports = class extends TestEnvironment {
  async teardown() {
    await super.teardown();
    for (const storage of used) storage.disable();
    used.clear();
  }
};
