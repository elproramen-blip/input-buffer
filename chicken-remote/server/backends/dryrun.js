'use strict';
// Records commands instead of moving the real mouse. Used on non-Windows
// machines and in automated tests (INPUT_BACKEND=dryrun).
const { EventEmitter } = require('events');

class DryRunBackend extends EventEmitter {
  constructor({ verbose = false, log = console.log } = {}) {
    super();
    this.name = 'dryrun';
    this.verbose = verbose;
    this.log = log;
    this.history = [];
  }
  send(line) {
    this.history.push(line);
    if (this.history.length > 5000) this.history.splice(0, 1000);
    if (this.verbose) this.log(`[dryrun] ${line}`);
    this.emit('command', line);
  }
  close() {}
}

module.exports = { DryRunBackend };
