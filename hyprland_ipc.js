/**
 * Hyprland IPC Helper
 * ===================
 * Talks directly to Hyprland's UNIX control socket so Electron running under
 * native Wayland (`--ozone-platform=wayland`) can float, pin, position, drag,
 * query global cursor coordinates, and detect active apps with zero lag.
 */

const fs = require('fs');
const net = require('net');
const path = require('path');

class HyprlandIPC {
  constructor() {
    this.windowAddress = null;
    this.lastMovePos = { x: null, y: null };
    this.pendingMove = null;
    this.moveInFlight = false;
    this.cursorInFlight = false;
    this.lastCursorPos = null;
  }

  isAvailable() {
    return (
      process.platform === 'linux' &&
      Boolean(process.env.HYPRLAND_INSTANCE_SIGNATURE)
    );
  }

  isReady() {
    return this.isAvailable() && Boolean(this.windowAddress);
  }

  getSocketPath() {
    const sig = process.env.HYPRLAND_INSTANCE_SIGNATURE;
    if (!sig) return null;
    const uid = typeof process.getuid === 'function' ? process.getuid() : 1000;
    const runtimeDir = process.env.XDG_RUNTIME_DIR || `/run/user/${uid}`;
    return path.join(runtimeDir, 'hypr', sig, '.socket.sock');
  }

  sendCommand(command, timeoutMs = 800) {
    const sockPath = this.getSocketPath();
    if (!sockPath || !fs.existsSync(sockPath)) {
      return Promise.resolve(null);
    }

    return new Promise((resolve) => {
      let settled = false;
      const chunks = [];
      const client = net.createConnection(sockPath);

      const finish = (val) => {
        if (settled) return;
        settled = true;
        client.destroy();
        resolve(val);
      };

      const timer = setTimeout(() => finish(null), timeoutMs);

      client.on('connect', () => {
        client.write(command);
      });

      client.on('data', (chunk) => {
        chunks.push(chunk);
      });

      client.on('end', () => {
        clearTimeout(timer);
        finish(Buffer.concat(chunks).toString('utf-8'));
      });

      client.on('error', () => {
        clearTimeout(timer);
        finish(null);
      });
    });
  }

  async getJson(command) {
    const raw = await this.sendCommand(command);
    if (!raw) return null;
    try {
      return JSON.parse(raw);
    } catch (_err) {
      return null;
    }
  }

  async findOwnClient(pid = process.pid, title = 'Desktop Mascot Companion') {
    const clients = await this.getJson('j/clients');
    if (!Array.isArray(clients)) return null;
    return (
      clients.find((c) => c && c.pid === pid) ||
      clients.find((c) => c && c.title === title) ||
      null
    );
  }

  async initMascotWindow({ x, y, pid = process.pid, title = 'Desktop Mascot Companion' }) {
    if (!this.isAvailable()) return false;

    const client = await this.findOwnClient(pid, title);
    if (!client || !client.address) {
      return false;
    }

    this.windowAddress = client.address;
    const addr = `address:${this.windowAddress}`;
    const commands = [];

    if (!client.floating) {
      commands.push(`dispatch setfloating ${addr}`);
    }
    if (!client.pinned) {
      commands.push(`dispatch pin ${addr}`);
    }
    commands.push(`dispatch setprop ${addr} noborder 1`);
    commands.push(`dispatch setprop ${addr} noshadow 1`);
    commands.push(`dispatch setprop ${addr} noblur 1`);
    commands.push(`dispatch setprop ${addr} noanim 1`);

    if (typeof x === 'number' && typeof y === 'number') {
      const rx = Math.round(x);
      const ry = Math.round(y);
      this.lastMovePos = { x: rx, y: ry };
      commands.push(`dispatch movewindowpixel exact ${rx} ${ry},${addr}`);
    }

    await this.sendCommand(`[[BATCH]]${commands.join(';')}`);
    return true;
  }

  moveWindowExact(x, y) {
    if (!this.windowAddress) return;
    const rx = Math.round(x);
    const ry = Math.round(y);
    if (
      !this.pendingMove &&
      this.lastMovePos.x === rx &&
      this.lastMovePos.y === ry
    ) {
      return;
    }

    this.pendingMove = { x: rx, y: ry };
    if (!this.moveInFlight) {
      this._flushMoveQueue();
    }
  }

  async _flushMoveQueue() {
    this.moveInFlight = true;
    try {
      while (this.pendingMove && this.windowAddress) {
        const next = this.pendingMove;
        this.pendingMove = null;
        this.lastMovePos = next;
        await this.sendCommand(
          `dispatch movewindowpixel exact ${next.x} ${next.y},address:${this.windowAddress}`,
          400
        );
      }
    } finally {
      this.moveInFlight = false;
    }
  }

  async getCursorPos() {
    if (!this.isAvailable()) return null;
    if (this.cursorInFlight) return this.lastCursorPos;

    this.cursorInFlight = true;
    try {
      const raw = await this.sendCommand('cursorpos', 250);
      if (!raw) return this.lastCursorPos;
      const parts = raw.trim().split(',');
      if (parts.length >= 2) {
        const x = parseInt(parts[0].trim(), 10);
        const y = parseInt(parts[1].trim(), 10);
        if (!Number.isNaN(x) && !Number.isNaN(y)) {
          this.lastCursorPos = { x, y };
          return this.lastCursorPos;
        }
      }
      return this.lastCursorPos;
    } finally {
      this.cursorInFlight = false;
    }
  }

  async getActiveWindowClass() {
    if (!this.isAvailable()) return '';
    const active = await this.getJson('j/activewindow');
    if (!active) return '';
    return String(active.class || active.initialClass || '').trim().toLowerCase();
  }
}

module.exports = { HyprlandIPC };
