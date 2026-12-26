export interface RedisEyeProfile {
  id: string;
  label?: string | Partial<Record<"fa" | "en" | "ar", string>>;
  url?: string;
  host?: string;
  port?: number;
  socketPath?: string;
  username?: string;
  password?: string;
  database?: number;
  tls?: boolean;
  ca?: string;
  cert?: string;
  key?: string;
  prefix?: string;
  writable?: boolean;
  writePrefixes?: string[];
  shortcuts?: { label: Record<"fa" | "en" | "ar", string>; pattern: string }[];
}
export interface RedisEyePermissions {
  read: boolean;
  create: boolean;
  update: boolean;
  delete: boolean;
}
export type RedisEyeIdentity =
  | { subject: string; write?: boolean; permissions?: RedisEyePermissions }
  | Response
  | null;
export interface AuditEvent {
  time: string;
  profile: string;
  subject: string;
  operation: string;
  keyHash: string;
  outcome: "ok" | "failed" | "unknownOutcome";
}
export interface RedisEyeOptions {
  profiles: RedisEyeProfile[];
  basePath?: string;
  backPath?: string;
  language?: "fa" | "en" | "ar";
  origin: string;
  authorize: (request: Request) => RedisEyeIdentity | Promise<RedisEyeIdentity>;
  audit?: (event: AuditEvent) => void | Promise<void>;
}
export type KeyType = "string" | "hash" | "list" | "set" | "zset" | "stream";
export interface Search {
  action: "scan";
  mode?: "name" | "exact" | "glob" | "value";
  type?: KeyType | "";
  text?: string;
  ttl?: "" | "persistent" | "expiring" | "soon";
  cursor?: string;
}
export type Mutation = { action: "write"; key: string; confirm: string } & (
  | { op: "create"; value: string }
  | ({ version: string } & (
      | { op: "update"; value: string }
      | { op: "expire"; seconds: number }
      | { op: "delete" | "persist" }
      | { op: "put"; field: string; value?: string }
      | { op: "remove"; field: string }
    ))
);
export type Operation =
  | Search
  | Mutation
  | { action: "inspect"; key: string; cursor?: string }
  | { action: "overview" }
  | { action: "query"; command: string };
export type RedisEyeRequest =
  | { action: "config" }
  | ({ profile: string } & (Operation | { action: "history" }));
export type Cell = string | number | null | { base64: string } | Cell[];
export interface KeySummary {
  key: string;
  type: string;
  ttl: number;
  bytes: number | null;
}
export interface Inspection extends KeySummary {
  encoding: Cell;
  idle: number | null;
  next: string;
  size?: number;
  version?: string;
  truncated?: boolean;
  value?: Cell;
  rows?: Cell[][];
}
export interface SearchResult {
  rows: KeySummary[];
  cursor: string;
  partial: number;
}
export interface Overview {
  database: number;
  count: number | null;
  latency: number;
  [metric: string]: string | number | null;
}
