import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import { createMcpTape, type JsonRpcRequest, type JsonRpcResponse, type McpTransportHandler } from "./mcp.js";
import type { ScrubOptions } from "./scrubber.js";
import type { TapeMode } from "./types.js";

const SHUTDOWN_GRACE_MS = 1_500;
const TERMINATE_GRACE_MS = 1_000;
const KILL_GRACE_MS = 500;
const REQUEST_DRAIN_MS = 30_000;

export interface McpWrapOptions {
  readonly cassettePath: string;
  readonly mode?: TapeMode;
  readonly command: string;
  readonly args?: readonly string[];
  readonly scrub?: ScrubOptions;
}

interface PendingResponse {
  readonly resolve: (response: JsonRpcResponse) => void;
  readonly reject: (error: Error) => void;
}

interface ChildTransport {
  readonly send: McpTransportHandler;
  forward(message: unknown): Promise<void>;
  close(): Promise<void>;
}

function lockCassette(path: string): () => void {
  const lockPath = `${resolve(path)}.lock`;
  mkdirSync(dirname(lockPath), { recursive: true });
  let fd: number;
  try {
    fd = openSync(lockPath, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error(`[tokentape/mcp-wrap] Cassette is already in use for recording: ${path}`);
    }
    throw error;
  }
  try {
    writeFileSync(fd, `${process.pid}\n`);
  } catch (error) {
    closeSync(fd);
    unlinkSync(lockPath);
    throw error;
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    closeSync(fd);
    unlinkSync(lockPath);
  };
}

function responseKey(id: string | number | null): string {
  return `${typeof id}:${String(id)}`;
}

function isJsonRpcRequest(value: unknown): value is JsonRpcRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const request = value as Record<string, unknown>;
  return request.jsonrpc === "2.0" && typeof request.method === "string";
}

function isJsonRpcResponse(value: unknown): value is JsonRpcResponse {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const response = value as Record<string, unknown>;
  return response.jsonrpc === "2.0" && "id" in response && !("method" in response);
}

function writeResponse(response: JsonRpcResponse): void {
  process.stdout.write(`${JSON.stringify(response)}\n`);
}

async function settlesWithin(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
    timer.unref();
  });
  try {
    return await Promise.race([promise.then(() => true), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function createChildTransport(command: string, args: readonly string[]): ChildTransport {
  const child = spawn(command, [...args], {
    stdio: ["pipe", "pipe", "inherit"],
    windowsHide: true,
    detached: process.platform !== "win32",
  });
  const pending = new Map<string, PendingResponse>();
  let terminalError: Error | undefined;
  let writeTail = Promise.resolve();
  let closePromise: Promise<void> | undefined;

  let resolveStarted!: () => void;
  let rejectStarted!: (error: Error) => void;
  const started = new Promise<void>((resolve, reject) => {
    resolveStarted = resolve;
    rejectStarted = reject;
  });
  // A transport can be closed before its first write, so always observe rejection.
  void started.catch(() => {});

  let resolveClosed!: () => void;
  const childClosed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });

  let resolveStdoutDrained!: () => void;
  const stdoutDrained = new Promise<void>((resolve) => {
    resolveStdoutDrained = resolve;
  });

  const rejectPending = (error: Error): void => {
    for (const item of pending.values()) item.reject(error);
    pending.clear();
  };

  child.once("spawn", resolveStarted);
  child.once("error", (error) => {
    const wrapped = new Error(`[tokentape/mcp-wrap] Failed to start child process: ${error.message}`);
    terminalError = wrapped;
    rejectStarted(wrapped);
    rejectPending(wrapped);
  });
  child.once("exit", (code, signal) => {
    const reason = signal ? `signal ${signal}` : `code ${code ?? "unknown"}`;
    terminalError ??= new Error(`[tokentape/mcp-wrap] Child process exited with ${reason}.`);
    // Do not reject here: stdout can still contain the final response.
  });
  child.once("close", resolveClosed);
  child.stdin.on("error", (error) => {
    terminalError ??= new Error(`[tokentape/mcp-wrap] Child stdin failed: ${error.message}`);
  });

  const childLines = createInterface({ input: child.stdout, crlfDelay: Infinity, terminal: false });
  childLines.on("line", (line) => {
    if (!line.trim()) return;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      process.stderr.write("[tokentape/mcp-wrap] Ignoring non-JSON line from child stdout.\n");
      return;
    }

    if (isJsonRpcResponse(message)) {
      const key = responseKey(message.id);
      const waiter = pending.get(key);
      if (waiter) {
        pending.delete(key);
        waiter.resolve(message);
        return;
      }
    }

    // Forward server-initiated requests, notifications, and unmatched responses.
    process.stdout.write(`${line}\n`);
  });
  childLines.once("close", () => {
    const error = terminalError ?? new Error("[tokentape/mcp-wrap] Child stdout closed before responding.");
    rejectPending(error);
    resolveStdoutDrained();
  });

  const enqueueWrite = (message: unknown): Promise<void> => {
    const operation = writeTail.then(async () => {
      await started;
      if (terminalError) throw terminalError;
      if (child.stdin.destroyed || child.stdin.writableEnded) {
        throw new Error("[tokentape/mcp-wrap] Cannot write to closed child stdin.");
      }
      await new Promise<void>((resolve, reject) => {
        child.stdin.write(`${JSON.stringify(message)}\n`, (error) => {
          if (error) reject(error);
          else resolve();
        });
      });
    });
    writeTail = operation.catch(() => {});
    return operation;
  };

  const send: McpTransportHandler = (request) => {
    const id = request.id ?? null;
    const key = responseKey(id);
    if (pending.has(key)) {
      return Promise.reject(
        new Error(`[tokentape/mcp-wrap] Duplicate in-flight JSON-RPC id ${String(id)}.`),
      );
    }

    return new Promise<JsonRpcResponse>((resolve, reject) => {
      pending.set(key, { resolve, reject });
      void enqueueWrite(request).catch((error: unknown) => {
        const waiter = pending.get(key);
        if (!waiter) return;
        pending.delete(key);
        waiter.reject(error instanceof Error ? error : new Error(String(error)));
      });
    });
  };

  const close = (): Promise<void> => {
    closePromise ??= (async () => {
      const terminateTree = (force: boolean): void => {
        if (!child.pid) return;
        if (process.platform === "win32") {
          const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
            stdio: "ignore", windowsHide: true,
          });
          killer.on("error", () => { child.kill(); });
        } else {
          try { process.kill(-child.pid, force ? "SIGKILL" : "SIGTERM"); }
          catch { child.kill(force ? "SIGKILL" : "SIGTERM"); }
        }
      };
      await started.catch(() => {});
      const writesFlushed = await settlesWithin(writeTail, SHUTDOWN_GRACE_MS);
      if (writesFlushed && !child.stdin.destroyed && !child.stdin.writableEnded) {
        child.stdin.end();
      } else if (!writesFlushed) {
        terminateTree(false);
      }

      if (!(await settlesWithin(childClosed, SHUTDOWN_GRACE_MS))) terminateTree(false);
      if (!(await settlesWithin(childClosed, TERMINATE_GRACE_MS))) terminateTree(true);
      if (!(await settlesWithin(childClosed, KILL_GRACE_MS))) {
        const error = new Error("[tokentape/mcp-wrap] Child process did not terminate after SIGKILL.");
        terminalError = error;
        rejectPending(error);
        throw error;
      }

      // `close` follows stdio closure, but await the line reader explicitly so
      // buffered final responses are dispatched before unresolved calls fail.
      await stdoutDrained;
    })();
    return closePromise;
  };

  return { send, forward: enqueueWrite, close };
}

export async function runMcpWrap(options: McpWrapOptions): Promise<void> {
  const requestedMode = options.mode ?? "replay";
  let releaseLock: (() => void) | undefined;
  // A live auto session records every exchange. Mixing cached and live replies
  // cannot preserve a stateful server's session state.
  const mode: TapeMode = requestedMode === "auto" ? "record" : requestedMode;
  let transport: ChildTransport | undefined;

  const upstream: McpTransportHandler = async (request) => {
    if (!transport) throw new Error("[tokentape/mcp-wrap] Live MCP transport is unavailable.");
    return transport.send(request);
  };

  // Cassette parsing happens before the child exists. An invalid cassette can
  // therefore never leave an unowned server process behind.
  let tape: ReturnType<typeof createMcpTape>;
  const inputLines = createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
  const inFlight = new Set<Promise<void>>();
  let interrupted = false;
  let resolveSignal!: () => void;
  const signalReceived = new Promise<void>((resolve) => { resolveSignal = resolve; });
  const stopForSignal = (exitCode: number): void => {
    if (interrupted) return;
    interrupted = true;
    process.exitCode = exitCode;
    inputLines.close();
    resolveSignal();
  };
  const onSigint = (): void => stopForSignal(130);
  const onSigterm = (): void => stopForSignal(143);
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);

  const track = (operation: Promise<void>): void => {
    inFlight.add(operation);
    void operation.finally(() => inFlight.delete(operation)).catch(() => {});
  };

  const handleRequest = async (request: JsonRpcRequest): Promise<void> => {
    try {
      writeResponse(await tape.send(request));
    } catch (error) {
      writeResponse({
        jsonrpc: "2.0",
        id: request.id ?? null,
        error: {
          code: -32603,
          message: error instanceof Error ? error.message : String(error),
        },
      });
    }
  };

  try {
    if (mode === "record") releaseLock = lockCassette(options.cassettePath);
    tape = createMcpTape({ cassettePath: options.cassettePath, mode, upstream, scrub: options.scrub });
    if (interrupted) return;
    if (mode !== "replay") transport = createChildTransport(options.command, options.args ?? []);

    for await (const line of inputLines) {
      if (!line.trim()) continue;

      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        writeResponse({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
        continue;
      }

      if (isJsonRpcResponse(message)) {
        if (transport) track(transport.forward(message));
        continue;
      }
      if (!isJsonRpcRequest(message)) {
        writeResponse({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
        continue;
      }

      if (!("id" in message)) {
        if (transport) track(transport.forward(message));
        continue;
      }

      // Do not await here. Reading must continue so responses to server-initiated
      // requests can reach the child while another client request is pending.
      track(handleRequest(message));
    }

    const pendingAtEof = Promise.allSettled([...inFlight]);
    if (!interrupted) await settlesWithin(Promise.race([pendingAtEof, signalReceived]), REQUEST_DRAIN_MS);
  } finally {
    let childStopped = false;
    try {
      await transport?.close();
      childStopped = true;
    } finally {
      await Promise.allSettled([...inFlight]);
      try {
        // Keep the lock if shutdown could not confirm child termination.
        if (childStopped) releaseLock?.();
      } finally {
        process.removeListener("SIGINT", onSigint);
        process.removeListener("SIGTERM", onSigterm);
      }
    }
  }
}
