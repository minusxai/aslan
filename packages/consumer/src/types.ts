export type IsolationTier = "tools_only" | "reads_host" | "controls_host";

export interface AslanModelInfo {
  id: string;
  label: string;
  options?: Record<string, string[]>;
}

export interface AslanProviderInfo {
  id: string;
  driver: string;
  displayName: string;
  isolationTier: IsolationTier;
  disclosures?: string[];
  models: AslanModelInfo[];
}

export interface AslanToolDefinition {
  name: string;
  description: string;
  access: "read" | "write";
  inputSchema: Record<string, unknown>;
  handler: (args: Record<string, unknown>, ctx: ToolCallContext) => Promise<unknown> | unknown;
}

export interface ToolCallContext {
  connectionId: string;
  threadId: string;
  turnId: string;
  callId: string;
}

export interface AslanPublicToolSpec {
  name: string;
  description: string;
  access: "read" | "write";
  inputSchema: Record<string, unknown>;
}

export interface AslanWellKnown {
  protocolVersion: "0.1";
  app: {
    id: string;
    name: string;
    origin: string;
  };
  endpoints: {
    pairStart: string;
    pairPoll: string;
    verificationUri: string;
    ws: string;
  };
  requestedCapabilities: {
    maxIsolationTier: IsolationTier;
    tools: AslanPublicToolSpec[];
  };
  maxSessionTtlSeconds?: number;
}

export interface AslanPendingPairing {
  deviceCode: string;
  userCode: string;
  bridgeName: string;
  platform: string;
  publicKey: string;
  proposedProviders: AslanProviderInfo[];
  status: "pending" | "approved" | "denied" | "expired" | "redeemed";
  createdAt: number;
  expiresAt: number;
  connectionId?: string;
  accountSubject?: string;
}

export interface AslanPendingPairingSummary {
  bridgeName: string;
  platform: string;
  proposedProviders: AslanProviderInfo[];
  createdAt: number;
  expiresAt: number;
}

export interface AslanConnectionRecord {
  connectionId: string;
  bridgeName: string;
  platform: string;
  accountSubject: string;
  publicKey: string;
  status: "active" | "revoked";
  createdAt: number;
  lastSeenAt: number;
  expiresAt?: number;
  revokedReason?: string;
  online: boolean;
  bridgeState: "online" | "paused" | "offline";
  activeTurns: number;
  providers: AslanProviderInfo[];
}

export type TurnEventType =
  | "turn.started"
  | "text.delta"
  | "tool.start"
  | "tool.end"
  | "turn.completed"
  | "turn.failed"
  | "turn.cancelled"
  | "turn.interrupted";

export interface AslanTurnEvent {
  threadId: string;
  turnId: string;
  seq: number;
  type: TurnEventType;
  ts: number;
  payload: Record<string, unknown>;
}

export interface AslanMessageRecord {
  id: string;
  role: "user" | "assistant";
  content: string;
  turnId?: string;
  status?: string;
  toolCalls?: Array<{
    callId: string;
    tool: string;
    arguments: Record<string, unknown>;
    result?: unknown;
    error?: string;
    status: "running" | "done" | "error";
  }>;
  createdAt: number;
}

export interface AslanThreadRecord {
  threadId: string;
  connectionId: string;
  providerId: string;
  model: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  lastSeq: number;
  messages: AslanMessageRecord[];
  events: AslanTurnEvent[];
}

export interface RedactedWireFrame {
  id: string;
  ts: number;
  direction: "bridge->consumer" | "consumer->bridge";
  connectionId?: string;
  method?: string;
  summary: Record<string, unknown>;
}

export interface BridgeRouter {
  register(
    connectionId: string,
    generation: number,
    send: (msg: unknown) => void,
    close: (code?: number, reason?: string) => void,
  ): boolean;
  unregister(connectionId: string, generation: number): void;
  send(connectionId: string, msg: unknown): boolean;
  isConnected(connectionId: string): boolean;
  getGeneration?(connectionId: string): number | undefined;
  disconnect(connectionId: string, code?: number, reason?: string): void;
}
