/**
 * SandboxManager — Docker container pool for isolated terminal sessions.
 *
 * Architecture: pre-warmed Alpine containers + per-session exec isolation.
 * No cold-start latency. Each exec session gets an ephemeral tmpfs /workspace.
 * On release: workspace is wiped, container returns to pool.
 *
 * Requires: Docker daemon running and narrator-ide-sandbox image built.
 * See Dockerfile.sandbox for the image definition.
 * Gracefully disables itself if Docker is unavailable.
 */

const { EventEmitter } = require('events');

const IMAGE_NAME = process.env.SANDBOX_IMAGE || 'narrator-ide-sandbox:latest';
const POOL_SIZE = parseInt(process.env.SANDBOX_POOL_SIZE || '3', 10);

class SandboxManager extends EventEmitter {
  constructor() {
    super();
    this.available = [];
    this.sessions = new Map();   // wsId → { container, exec }
    this.enabled = false;
    this._docker = null;
  }

  async initialize() {
    try {
      const Docker = require('dockerode');
      this._docker = new Docker({ socketPath: process.env.DOCKER_SOCKET || '/var/run/docker.sock' });
      await this._docker.ping();
    } catch (err) {
      console.warn('[Sandbox] Docker unavailable — terminal sessions will use local pty:', err.message);
      return;
    }

    try {
      await this._docker.getImage(IMAGE_NAME).inspect();
    } catch (_) {
      console.warn(`[Sandbox] Image ${IMAGE_NAME} not found. Run: docker build -f Dockerfile.sandbox -t ${IMAGE_NAME} .`);
      return;
    }

    for (let i = 0; i < POOL_SIZE; i++) {
      try {
        const c = await this._createContainer();
        await c.start();
        this.available.push(c);
      } catch (err) {
        console.warn('[Sandbox] Failed to warm container:', err.message);
      }
    }

    this.enabled = this.available.length > 0;
    console.log(`[Sandbox] Pool ready: ${this.available.length}/${POOL_SIZE} containers warm`);
  }

  async _createContainer() {
    return this._docker.createContainer({
      Image: IMAGE_NAME,
      Cmd: ['tail', '-f', '/dev/null'],   // Keep container alive
      HostConfig: {
        SecurityOpt: ['no-new-privileges:true'],
        CapDrop: ['ALL'],
        NetworkMode: 'none',
        Memory: 1 * 1024 * 1024 * 1024,  // 1 GB RAM
        PidsLimit: 256,
        Tmpfs: { '/workspace': 'rw,noexec,nosuid,size=256m' },  // RAM-backed ephemeral workspace
      },
    });
  }

  /**
   * Acquire a container from the pool and open an isolated exec shell.
   * Returns { stream } where stream is a Docker hijacked duplex stream suitable for node-pty bridging.
   * Returns null if sandbox is disabled.
   */
  async acquire(wsId) {
    if (!this.enabled) return null;

    let container = this.available.pop();
    if (!container) {
      console.warn('[Sandbox] Pool exhausted. Spawning on-demand container...');
      try {
        container = await this._createContainer();
        await container.start();
      } catch (err) {
        console.error('[Sandbox] Failed to create on-demand container:', err.message);
        return null;
      }
    }

    try {
      const exec = await container.exec({
        Cmd: ['/bin/sh'],
        AttachStdin: true,
        AttachStdout: true,
        AttachStderr: true,
        Tty: true,
        WorkingDir: '/workspace',
      });
      const stream = await exec.start({ hijack: true, stdin: true });
      this.sessions.set(wsId, { container, exec, stream });
      return stream;
    } catch (err) {
      console.error('[Sandbox] Exec failed:', err.message);
      this.available.push(container);
      return null;
    }
  }

  /**
   * Release a session: wipe workspace and return container to pool.
   */
  async release(wsId) {
    const session = this.sessions.get(wsId);
    if (!session) return;
    this.sessions.delete(wsId);

    try {
      session.stream.end();
    } catch (_) {}

    try {
      const wipe = await session.container.exec({
        Cmd: ['sh', '-c', 'find /workspace -mindepth 1 -delete 2>/dev/null; true'],
      });
      await wipe.start({ Detach: true });
      this.available.push(session.container);
    } catch (err) {
      console.error('[Sandbox] Cleanup failed, destroying container:', err.message);
      try { await session.container.remove({ force: true }); } catch (_) {}
      // Replenish pool asynchronously — capture container ref before start() so it isn't lost
      this._createContainer().then(c => c.start().then(() => this.available.push(c))).catch(() => {});
    }
  }

  async destroyAll() {
    for (const [wsId] of this.sessions) await this.release(wsId);
    for (const c of this.available) {
      try { await c.remove({ force: true }); } catch (_) {}
    }
    this.available = [];
    this.enabled = false;
  }
}

module.exports = SandboxManager;
