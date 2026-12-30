import fs from "node:fs";
import path from "node:path";
import type { AslanConnectionRecord, AslanThreadRecord } from "./types.js";

export interface AslanConsumerStore {
  getConnection(id: string): AslanConnectionRecord | undefined;
  listConnections(): AslanConnectionRecord[];
  saveConnection(conn: AslanConnectionRecord): void;
  revokeConnection?(id: string, reason?: string): AslanConnectionRecord | undefined;
  getThread(threadId: string): AslanThreadRecord | undefined;
  listThreads(connectionId?: string): AslanThreadRecord[];
  saveThread(thread: AslanThreadRecord): void;
  flush?(): void;
}

export class MemoryConsumerStore implements AslanConsumerStore {
  protected connections = new Map<string, AslanConnectionRecord>();
  protected threads = new Map<string, AslanThreadRecord>();

  getConnection(id: string): AslanConnectionRecord | undefined {
    return this.connections.get(id);
  }
  listConnections(): AslanConnectionRecord[] {
    return [...this.connections.values()].sort((a, b) => b.createdAt - a.createdAt);
  }
  saveConnection(conn: AslanConnectionRecord): void {
    this.connections.set(conn.connectionId, conn);
  }
  revokeConnection(id: string, reason = "connection_revoked"): AslanConnectionRecord | undefined {
    const conn = this.connections.get(id);
    if (!conn) return undefined;
    conn.status = "revoked";
    conn.revokedReason = reason;
    conn.online = false;
    conn.bridgeState = "offline";
    conn.activeTurns = 0;
    this.saveConnection(conn);
    return conn;
  }
  getThread(threadId: string): AslanThreadRecord | undefined {
    return this.threads.get(threadId);
  }
  listThreads(connectionId?: string): AslanThreadRecord[] {
    return [...this.threads.values()]
      .filter((t) => !connectionId || t.connectionId === connectionId)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }
  saveThread(thread: AslanThreadRecord): void {
    this.threads.set(thread.threadId, thread);
  }
}

export class FileConsumerStore extends MemoryConsumerStore {
  private readonly filePath: string;
  private persistTimer: NodeJS.Timeout | undefined;
  private dirty = false;
  private writing = false;
  private writeSeq = 0;
  private flushEpoch = 0;

  constructor(filePath: string) {
    super();
    this.filePath = filePath;
    this.load();
  }

  private load(): void {
    let text: string;
    try {
      text = fs.readFileSync(this.filePath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return;
      }
      throw err;
    }
    let raw: {
      connections?: AslanConnectionRecord[];
      threads?: AslanThreadRecord[];
    };
    try {
      raw = JSON.parse(text) as {
        connections?: AslanConnectionRecord[];
        threads?: AslanThreadRecord[];
      };
    } catch (err) {
      const message = `Failed to parse Aslan consumer state file ${this.filePath}: ${(err as Error).message}`;
      console.error(message);
      throw new Error(message, { cause: err });
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      const message = `Invalid Aslan consumer state file ${this.filePath}: expected JSON object`;
      console.error(message);
      throw new Error(message);
    }
    for (const c of raw.connections ?? []) {
      this.connections.set(c.connectionId, { ...c, online: false, bridgeState: "offline", activeTurns: 0 });
    }
    for (const t of raw.threads ?? []) {
      this.threads.set(t.threadId, t);
    }
  }

  private serialize(): string {
    return JSON.stringify(
      {
        connections: [...this.connections.values()],
        threads: [...this.threads.values()],
      },
      null,
      2,
    );
  }

  private schedulePersist(): void {
    this.dirty = true;
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined;
      void this.persistAsync();
    }, 50);
    this.persistTimer.unref();
  }

  private async persistAsync(): Promise<void> {
    if (!this.dirty || this.writing) return;
    this.writing = true;
    try {
      while (this.dirty) {
        this.dirty = false;
        const epoch = this.flushEpoch;
        const payload = this.serialize();
        const tmp = `${this.filePath}.tmp.${process.pid}.${++this.writeSeq}`;
        await fs.promises.mkdir(path.dirname(this.filePath), { recursive: true });
        await fs.promises.writeFile(tmp, payload, { mode: 0o600 });
        if (epoch !== this.flushEpoch) {
          await fs.promises.unlink(tmp).catch(() => {});
          continue;
        }
        await fs.promises.rename(tmp, this.filePath);
        if (epoch !== this.flushEpoch) {
          this.dirty = true;
        }
      }
    } catch (err) {
      console.error(`Failed to persist Aslan consumer state to ${this.filePath}:`, err);
    } finally {
      this.writing = false;
      if (this.dirty && !this.persistTimer) {
        this.schedulePersist();
      }
    }
  }

  persistSync(): void {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = undefined;
    }
    this.dirty = false;
    this.flushEpoch++;
    const payload = this.serialize();
    const tmp = `${this.filePath}.tmp.${process.pid}.${++this.writeSeq}`;
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    fs.writeFileSync(tmp, payload, { mode: 0o600 });
    fs.renameSync(tmp, this.filePath);
  }

  flush(): void {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = undefined;
    }
    if (!this.dirty && !this.writing) return;
    this.persistSync();
  }

  override saveConnection(conn: AslanConnectionRecord): void {
    super.saveConnection(conn);
    this.persistSync();
  }

  override revokeConnection(id: string, reason = "connection_revoked"): AslanConnectionRecord | undefined {
    const conn = this.connections.get(id);
    if (!conn) return undefined;
    conn.status = "revoked";
    conn.revokedReason = reason;
    conn.online = false;
    conn.bridgeState = "offline";
    conn.activeTurns = 0;
    super.saveConnection(conn);
    this.persistSync();
    return conn;
  }

  override saveThread(thread: AslanThreadRecord): void {
    super.saveThread(thread);
    this.schedulePersist();
  }
}
