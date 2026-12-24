import crypto from "node:crypto";
import path from "node:path";

export function id(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;
}

export function sha256(value: unknown): string {
  return crypto.createHash("sha256")
    .update(JSON.stringify(value))
    .digest("hex");
}

export function redactHeaders(headers: Record<string, string> | undefined): Record<string, string> {
  if (!headers) return {};
  const redacted = new Set(["authorization", "cookie", "set-cookie", "x-api-key"]);
  return Object.fromEntries(
    Object.entries(headers).map(([key, value]) => [
      key,
      redacted.has(key.toLowerCase()) ? "[REDACTED]" : value,
    ]),
  );
}

export function isWithinRoot(candidate: string, root: string): boolean {
  const resolvedCandidate = path.resolve(candidate);
  const resolvedRoot = path.resolve(root);
  return resolvedCandidate === resolvedRoot
    || resolvedCandidate.startsWith(`${resolvedRoot}${path.sep}`);
}

export function safeJson(value: unknown): string {
  return JSON.stringify(value, (_key, nested) => {
    if (typeof nested === "string" && nested.length > 10_000) {
      return `${nested.slice(0, 10_000)}...[truncated]`;
    }
    return nested;
  }, 2);
}

// The original request is needed for execution; never echo sensitive fields to events or the UI.
export function redact<T>(value: T): T {
  if (value === undefined) return value;
  return JSON.parse(JSON.stringify(value,(key,val) => {
    if (/^(authorization|cookie|set-cookie|x-api-key|api[_-]?key|password|secret|access[_-]?token|refresh[_-]?token|token|env)$/i.test(key)) return "[REDACTED]";
    if (typeof val === "string") return val.replace(/\bBearer\s+[^\s,;]+/ig,"Bearer [REDACTED]")
      .replace(/([?&](?:key|token|api[_-]?key|access_token)=)[^&#\s]*/gi,"$1[REDACTED]")
      .replace(/((?:api[_-]?key|authorization|cookie|password|token|secret)\s*[:=]\s*)[^\s,;]+/ig,"$1[REDACTED]");
    return val;
  })) as T;
}
