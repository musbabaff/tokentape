import { randomBytes } from "node:crypto";
import { computeMcpFingerprint } from "./matcher.js";
import { scrubValue, type ScrubOptions } from "./scrubber.js";
import { CassetteStore } from "./store.js";
import type { McpCassetteEntry, TapeMode } from "./types.js";

export interface JsonRpcRequest {
  readonly jsonrpc: "2.0";
  readonly id?: string | number | null;
  readonly method: string;
  readonly params?: unknown;
}

export interface JsonRpcResponse {
  readonly jsonrpc: "2.0";
  readonly id: string | number | null;
  readonly result?: unknown;
  readonly error?: {
    readonly code: number;
    readonly message: string;
    readonly data?: unknown;
  };
}

export type McpTransportHandler = (request: JsonRpcRequest) => Promise<JsonRpcResponse>;

export interface McpTapeOptions {
  readonly cassettePath: string;
  readonly mode?: TapeMode;
  readonly upstream?: McpTransportHandler;
  readonly scrub?: ScrubOptions;
}

export interface McpTapeHandle {
  readonly store: CassetteStore;
  send(request: JsonRpcRequest): Promise<JsonRpcResponse>;
}

export function createMcpTape(options: McpTapeOptions): McpTapeHandle {
  const store = new CassetteStore(options.cassettePath);
  const mode: TapeMode = options.mode ?? "auto";

  return {
    store,
    async send(request: JsonRpcRequest): Promise<JsonRpcResponse> {
      const reqId = request.id ?? null;

      if (mode === "passthrough") {
        if (!options.upstream) {
          throw new Error("[tokentape/mcp] Upstream handler required in passthrough mode.");
        }
        return options.upstream(request);
      }

      const fingerprint = computeMcpFingerprint(request.method, request.params);

      if (mode === "replay" || mode === "auto") {
        const hit = store.findNextMcp(fingerprint);
        if (hit) {
          if (hit.error) {
            return { jsonrpc: "2.0", id: reqId, error: hit.error };
          }
          return { jsonrpc: "2.0", id: reqId, result: hit.result };
        }
        if (mode === "replay") {
          throw new Error(
            `[tokentape/mcp] Cassette miss in replay mode for MCP method "${request.method}" (fingerprint=${fingerprint}).`,
          );
        }
      }

      if (!options.upstream) {
        throw new Error(
          `[tokentape/mcp] No recorded entry for "${request.method}" and no upstream handler configured.`,
        );
      }

      const response = await options.upstream(request);
      const entry: McpCassetteEntry = {
        id: `mcp_${randomBytes(6).toString("hex")}`,
        fingerprint,
        recordedAt: new Date().toISOString(),
        method: request.method,
        params: scrubValue(request.params, options.scrub),
        result: scrubValue(response.result, options.scrub),
        error: scrubValue(response.error, options.scrub),
      };
      store.addMcp(entry);
      return { ...response, id: reqId };
    },
  };
}
