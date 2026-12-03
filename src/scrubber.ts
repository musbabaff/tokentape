const SENSITIVE_HEADER_KEYS = new Set([
  "authorization",
  "proxy-authorization",
  "x-api-key",
  "api-key",
  "x-goog-api-key",
  "openai-organization",
  "cookie",
  "set-cookie",
]);

const SENSITIVE_QUERY_KEYS = new Set(["key", "api_key", "apikey", "token", "access_token"]);

const SECRET_PATTERNS: readonly RegExp[] = [
  /sk-ant-[A-Za-z0-9_-]{20,}/g,
  /sk-proj-[A-Za-z0-9_-]{20,}/g,
  /sk-[A-Za-z0-9]{20,}/g,
  /AIza[0-9A-Za-z_-]{35}/g,
  /ghp_[A-Za-z0-9]{36}/g,
  /github_pat_[A-Za-z0-9_]{22,}/g,
  /Bearer\s+[A-Za-z0-9._-]{20,}/g,
];

export interface ScrubOptions {
  readonly extraSecrets?: readonly string[];
  readonly extraHeaders?: readonly string[];
}

export function scrubHeaders(
  headers: Record<string, string>,
  options?: ScrubOptions,
): Record<string, string> {
  const blocked = new Set(SENSITIVE_HEADER_KEYS);
  for (const h of options?.extraHeaders ?? []) {
    blocked.add(h.toLowerCase());
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (blocked.has(k.toLowerCase())) {
      out[k] = "[REDACTED]";
    } else {
      out[k] = scrubText(v, options);
    }
  }
  return out;
}

export function scrubUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    for (const key of Array.from(u.searchParams.keys())) {
      if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
        u.searchParams.set(key, "REDACTED");
      }
    }
    return u.toString();
  } catch {
    return rawUrl;
  }
}

export function scrubText(text: string, options?: ScrubOptions): string {
  let result = text;
  for (const secret of options?.extraSecrets ?? []) {
    if (secret) {
      result = result.split(secret).join("[REDACTED]");
    }
  }
  for (const pattern of SECRET_PATTERNS) {
    result = result.replace(pattern, "[REDACTED]");
  }
  return result;
}

/** Recursively scrub string values while preserving the JSON-compatible shape. */
export function scrubValue<T>(value: T, options?: ScrubOptions): T {
  const seen = new WeakMap<object, unknown>();

  const visit = (current: unknown): unknown => {
    if (typeof current === "string") return scrubText(current, options);
    if (current === null || typeof current !== "object") return current;

    const previous = seen.get(current);
    if (previous !== undefined) return previous;

    if (Array.isArray(current)) {
      const output: unknown[] = [];
      seen.set(current, output);
      for (const item of current) output.push(visit(item));
      return output;
    }

    const output: Record<string, unknown> = {};
    seen.set(current, output);
    for (const [key, item] of Object.entries(current as Record<string, unknown>)) {
      Object.defineProperty(output, key, {
        value: visit(item),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return output;
  };

  return visit(value) as T;
}

export function detectLeakedSecrets(text: string): string[] {
  const hits: string[] = [];
  for (const pattern of SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      hits.push(match[0].slice(0, 12) + "...");
    }
  }
  return hits;
}
