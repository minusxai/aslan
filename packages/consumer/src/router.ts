import type { BridgeRouter } from "./types.js";

interface ActiveSocket {
  generation: number;
  send: (msg: unknown) => void;
  close: (code?: number, reason?: string) => void;
}

/**
 * Default single-instance BridgeRouter with monotonic generation fencing.
 * Clustered consumers (e.g. multi-replica web apps) supply a Redis/Postgres-backed BridgeRouter.
 */
export class InMemoryBridgeRouter implements BridgeRouter {
  private sockets = new Map<string, ActiveSocket>();
  private maxGenerations = new Map<string, number>();

  register(
    connectionId: string,
    generation: number,
    send: (msg: unknown) => void,
    close: (code?: number, reason?: string) => void,
  ): boolean {
    const highWater = this.maxGenerations.get(connectionId);
    if (highWater !== undefined && generation <= highWater) {
      return false;
    }
    const existing = this.sockets.get(connectionId);
    if (existing) {
      if (generation <= existing.generation) {
        return false;
      }
      try {
        existing.close(4009, "superseded");
      } catch {
        // Ignore close errors on superseded socket.
      }
    }
    this.maxGenerations.set(connectionId, generation);
    this.sockets.set(connectionId, { generation, send, close });
    return true;
  }

  unregister(connectionId: string, generation: number): void {
    const existing = this.sockets.get(connectionId);
    if (existing && existing.generation === generation) {
      this.sockets.delete(connectionId);
    }
    // Preserve maxGenerations[connectionId] across disconnects so stale generations remain fenced.
  }

  send(connectionId: string, msg: unknown): boolean {
    const existing = this.sockets.get(connectionId);
    if (!existing) return false;
    existing.send(msg);
    return true;
  }

  isConnected(connectionId: string): boolean {
    return this.sockets.has(connectionId);
  }

  getGeneration(connectionId: string): number | undefined {
    return this.sockets.get(connectionId)?.generation;
  }

  disconnect(connectionId: string, code = 4003, reason = "connection_revoked"): void {
    const existing = this.sockets.get(connectionId);
    if (!existing) return;
    this.sockets.delete(connectionId);
    try {
      existing.close(code, reason);
    } catch {
      // Ignore close error.
    }
  }
}
