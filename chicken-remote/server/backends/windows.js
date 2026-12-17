'use strict';
// Windows input backend. Browsers cannot move the OS mouse or press keys
// on their own computer, so this spawns a small helper (PowerShell + inline
// C#, both built into Windows 10/11) that calls the Win32 SendInput API.
// Commands are written to its stdin one per line; latency is well under 1 ms.

const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const path = require('path');
const readline = require('readline');

const HELPER = path.resolve(__dirname, '..', '..', 'host-tools', 'input-helper.ps1');

class WindowsBackend extends EventEmitter {
  constructor({ log = console.log } = {}) {
    super();
    this.name = 'windows';
    this.log = log;
    this.proc = null;
    this.ready = false;
    this.queue = [];
    this.closed = false;
    this.restarts = 0;
    this._start();
  }

  _start() {
    this.ready = false;
    const proc = spawn('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', HELPER,
    ], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.proc = proc;
    proc.stdin.setDefaultEncoding('utf8');
    readline.createInterface({ input: proc.stdout }).on('line', (line) => this._onLine(line.trim()));
    readline.createInterface({ input: proc.stderr }).on('line', (line) => this.log(`[input-helper] ${line}`));
    proc.on('error', (err) => this.log(`[input] could not start PowerShell helper: ${err.message}`));
    proc.on('exit', (code) => {
      if (this.proc === proc) this.proc = null;
      this.ready = false;
      if (this.closed) return;
      this.restarts++;
      const delay = Math.min(10_000, 500 * this.restarts);
      this.log(`[input] helper exited (code ${code}); restarting in ${delay} ms`);
      setTimeout(() => !this.closed && this._start(), delay);
    });
  }

  _onLine(line) {
    if (line === 'READY') {
      this.ready = true;
      this.restarts = 0;
      this.log('[input] Windows input helper ready');
      for (const l of this.queue.splice(0)) this._write(l);
    } else if (line === 'PANIC') {
      this.log('[input] PANIC hotkey pressed on host keyboard');
      this.emit('panic');
    } else if (line) {
      this.log(`[input-helper] ${line}`);
    }
  }

  _write(line) {
    if (this.proc && this.proc.stdin.writable) this.proc.stdin.write(line + '\n');
  }

  send(line) {
    if (this.ready) this._write(line);
    else if (this.queue.length < 200) this.queue.push(line);
  }

  close() {
    this.closed = true;
    if (this.proc) {
      this._write('Q');
      setTimeout(() => this.proc && this.proc.kill(), 500).unref();
    }
  }
}

module.exports = { WindowsBackend, HELPER };
