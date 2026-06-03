/**
 * Terminal Session Manager for NarratorIDE
 * Manages spawned shell processes (no node-pty dependency)
 */

const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const os = require('os');
const path = require('path');

// Env vars to scrub from spawned shell environments so secrets don't leak to users
const SECRET_ENV_KEYS = /^(ANTHROPIC_API_KEY|ELEVENLABS_API_KEY|OPENAI_API_KEY|APP_API_KEY|REDIS_URL|DATABASE_URL|SECRET|TOKEN|PASSWORD|PRIVATE_KEY)/i;

const MAX_SESSIONS = parseInt(process.env.TERMINAL_MAX_SESSIONS || '10', 10);

class TerminalManager extends EventEmitter {
  constructor(workspaceRoot) {
    super();
    this.workspaceRoot = workspaceRoot || process.cwd();
    /** @type {Map<string, {process: ChildProcess, sessionId: string, cwd: string, cols: number, rows: number, createdAt: Date}>} */
    this.sessions = new Map();
  }

  _safeCwd(requested) {
    if (!requested) return this.workspaceRoot;
    const resolved = path.resolve(this.workspaceRoot, requested);
    const root = this.workspaceRoot.endsWith(path.sep)
      ? this.workspaceRoot
      : this.workspaceRoot + path.sep;
    if (resolved !== this.workspaceRoot && !resolved.startsWith(root)) {
      return this.workspaceRoot;
    }
    return resolved;
  }

  _safeEnv(cols, rows) {
    const env = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (!SECRET_ENV_KEYS.test(k)) env[k] = v;
    }
    env.COLUMNS = String(cols);
    env.LINES = String(rows);
    return env;
  }

  createSession(sessionId, options = {}) {
    if (this.sessions.has(sessionId)) {
      return { sessionId, cwd: this.sessions.get(sessionId).cwd, createdAt: this.sessions.get(sessionId).createdAt };
    }

    if (this.sessions.size >= MAX_SESSIONS) {
      throw new Error(`Terminal session limit (${MAX_SESSIONS}) reached`);
    }

    const cwd = this._safeCwd(options.cwd);
    const cols = options.cols || 80;
    const rows = options.rows || 24;

    const shell = os.platform() === 'win32' ? 'powershell.exe' : 'bash';
    const shellArgs = os.platform() === 'win32' ? [] : ['--norc'];

    const proc = spawn(shell, shellArgs, {
      cwd,
      env: this._safeEnv(cols, rows),
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const session = {
      process: proc,
      sessionId,
      cwd,
      cols,
      rows,
      createdAt: new Date(),
    };

    // stdout → output event
    proc.stdout.on('data', (data) => {
      this.emit('output', sessionId, data.toString());
    });

    // stderr → output event (wrapped in red ANSI)
    proc.stderr.on('data', (data) => {
      this.emit('output', sessionId, '\x1b[38;5;196m' + data.toString() + '\x1b[0m');
    });

    proc.on('error', (err) => {
      this.emit('error', sessionId, err);
    });

    proc.on('close', (code) => {
      this.sessions.delete(sessionId);
      this.emit('exit', sessionId, code);
    });

    this.sessions.set(sessionId, session);

    return { sessionId, cwd, createdAt: session.createdAt };
  }

  /**
   * Write data to a session's stdin
   * @param {string} sessionId
   * @param {string} data
   */
  write(sessionId, data) {
    const session = this.sessions.get(sessionId);
    if (!session) {
      this.emit('error', sessionId, new Error(`Session ${sessionId} not found`));
      return;
    }
    if (session.process.stdin.writable) {
      session.process.stdin.write(data);
    }
  }

  /**
   * Store new dimensions for a session (cannot resize a raw spawn, but track it)
   * @param {string} sessionId
   * @param {number} cols
   * @param {number} rows
   */
  resize(sessionId, cols, rows) {
    const session = this.sessions.get(sessionId);
    if (session) {
      session.cols = cols;
      session.rows = rows;
    }
  }

  /**
   * Destroy a single session
   * @param {string} sessionId
   */
  destroySession(sessionId) {
    const session = this.sessions.get(sessionId);
    if (session) {
      session.process.kill();
      this.sessions.delete(sessionId);
    }
  }

  /**
   * Destroy all active sessions
   */
  destroyAll() {
    for (const [id, session] of this.sessions) {
      session.process.kill();
    }
    this.sessions.clear();
  }

  /**
   * List active sessions
   * @returns {Array<{sessionId:string, cwd:string, cols:number, rows:number, createdAt:Date}>}
   */
  getSessions() {
    return Array.from(this.sessions.values()).map((s) => ({
      sessionId: s.sessionId,
      cwd: s.cwd,
      cols: s.cols,
      rows: s.rows,
      createdAt: s.createdAt,
    }));
  }
}

module.exports = TerminalManager;
