#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { startTapeProxy } from "./proxy.js";
import { runMcpWrap } from "./mcp-wrap.js";
import { detectLeakedSecrets, scrubHeaders, scrubText, scrubUrl } from "./scrubber.js";
import { collectCassetteFiles, computeStats } from "./store.js";
import type { CassetteFile, MatchStrategy, TapeMode } from "./types.js";

const VERSION = "0.1.0";

function printHelp(): void {
  console.log(`tokentape v${VERSION} — Deterministic LLM & MCP record/replay cassettes for zero-cost CI

Usage:
  tokentape proxy --cassette <file.json> [options]   Start local LLM HTTP/SSE record-replay proxy
  tokentape mcp-wrap --cassette <file.json> [--mode <mode>] -- <command> [args...]
                                                     Wrap a newline-delimited stdio MCP server
  tokentape stats <file-or-dir> [--json]             Calculate recorded tokens & estimated USD saved
  tokentape verify <file-or-dir> [--json]            Validate cassette schema & fail if secrets leaked
  tokentape inspect <file.json> [--json]             Inspect entries inside a cassette
  tokentape scrub <file.json> [--secret <val>]       Re-scrub secrets in an existing cassette in place

Proxy options:
  --port <num>           Port to bind (default: 4141)
  --host <addr>          Host to bind (default: 127.0.0.1)
  --target <url>         Default upstream base URL (also supports /openai, /anthropic, /gemini)
  --mode <mode>          auto | record | replay | passthrough (default: auto)
  --strategy <strategy>  canonical | exact | messages (default: canonical)
  --speed <instant|num>  SSE streaming replay speed (default: instant)
  -h, --help             Show help
  -v, --version          Show version
`);
}

function parseArgs(argv: string[]): { positionals: string[]; flags: Record<string, string | boolean> } {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "-h" || arg === "--help") flags.help = true;
    else if (arg === "-v" || arg === "--version") flags.version = true;
    else if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("-")) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

function strFlag(flags: Record<string, string | boolean>, key: string): string | undefined {
  const val = flags[key];
  return typeof val === "string" ? val : undefined;
}

async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2);
  const separatorIndex = rawArgs.indexOf("--");
  const tokentapeArgs = separatorIndex === -1 ? rawArgs : rawArgs.slice(0, separatorIndex);
  const wrappedCommand = separatorIndex === -1 ? [] : rawArgs.slice(separatorIndex + 1);
  const { positionals, flags } = parseArgs(tokentapeArgs);
  if (flags.version) {
    console.log(VERSION);
    return;
  }
  if (flags.help || positionals.length === 0) {
    printHelp();
    return;
  }

  const command = positionals[0]!;
  const jsonOut = flags.json === true;

  if (command === "stats") {
    const target = positionals[1] ?? ".";
    const stats = computeStats(target);
    if (jsonOut) {
      console.log(JSON.stringify(stats, null, 2));
      return;
    }
    console.log(`tokentape stats (${target})`);
    console.log(`  Cassettes       : ${stats.files}`);
    console.log(`  HTTP entries    : ${stats.httpEntries} (${stats.streamingEntries} streaming)`);
    console.log(`  MCP entries     : ${stats.mcpEntries}`);
    console.log(`  Tokens recorded : ${stats.totalTokens.toLocaleString()} (in=${stats.inputTokens.toLocaleString()}, out=${stats.outputTokens.toLocaleString()})`);
    console.log(`  Est. USD / run  : $${stats.estimatedSavedUsd.toFixed(6)}`);
    return;
  }

  if (command === "verify") {
    const target = positionals[1] ?? ".";
    const files = collectCassetteFiles(target);
    const findings: Array<{ file: string; errors: string[] }> = [];
    for (const file of files) {
      const errors: string[] = [];
      try {
        const raw = readFileSync(file, "utf8");
        const doc = JSON.parse(raw) as CassetteFile;
        if (doc.schemaVersion !== 1 || !Array.isArray(doc.entries)) {
          errors.push("Not a valid tokentape schemaVersion 1 cassette");
        }
        const leaks = detectLeakedSecrets(raw);
        if (leaks.length > 0) {
          errors.push(`Potential leaked secrets detected (${leaks.length} match(es)): ${leaks.join(", ")}`);
        }
      } catch (err) {
        errors.push(`Invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (errors.length > 0) findings.push({ file, errors });
    }
    if (jsonOut) {
      console.log(JSON.stringify({ checked: files.length, ok: findings.length === 0, findings }, null, 2));
    } else if (findings.length === 0) {
      console.log(`OK: verified ${files.length} cassette file(s) with zero leaked secrets.`);
    } else {
      for (const f of findings) {
        console.error(`FAIL ${f.file}:`);
        for (const e of f.errors) console.error(`  - ${e}`);
      }
    }
    if (findings.length > 0) process.exitCode = 1;
    return;
  }

  if (command === "inspect") {
    const file = positionals[1];
    if (!file) {
      console.error("Usage: tokentape inspect <cassette.json>");
      process.exitCode = 1;
      return;
    }
    const doc = JSON.parse(readFileSync(file, "utf8")) as CassetteFile;
    if (jsonOut) {
      console.log(JSON.stringify(doc, null, 2));
      return;
    }
    console.log(`Cassette: ${doc.name} (${doc.entries.length} HTTP, ${doc.mcpEntries?.length ?? 0} MCP)`);
    for (const entry of doc.entries) {
      const modeTag = entry.response.streaming ? `SSE(${entry.response.chunks?.length ?? 0} chunks)` : "JSON";
      const model = entry.usage?.model ?? "-";
      console.log(
        `  [${entry.id}] ${entry.request.method} ${entry.request.url} -> ${entry.response.status} ${modeTag} model=${model} (${entry.latencyMs}ms)`,
      );
    }
    for (const mcp of doc.mcpEntries ?? []) {
      console.log(`  [${mcp.id}] MCP ${mcp.method} fp=${mcp.fingerprint}`);
    }
    return;
  }

  if (command === "scrub") {
    const file = positionals[1];
    if (!file) {
      console.error("Usage: tokentape scrub <cassette.json> [--secret <value>]");
      process.exitCode = 1;
      return;
    }
    const extraSecret = strFlag(flags, "secret");
    const scrubOpts = extraSecret ? { extraSecrets: [extraSecret] } : undefined;
    const doc = JSON.parse(readFileSync(file, "utf8")) as CassetteFile;
    const cleaned: CassetteFile = {
      ...doc,
      updatedAt: new Date().toISOString(),
      entries: doc.entries.map((entry) => ({
        ...entry,
        request: {
          ...entry.request,
          url: scrubUrl(entry.request.url),
          headers: scrubHeaders(entry.request.headers, scrubOpts),
          body: entry.request.body ? scrubText(entry.request.body, scrubOpts) : undefined,
        },
        response: {
          ...entry.response,
          headers: scrubHeaders(entry.response.headers, scrubOpts),
          body: entry.response.body ? scrubText(entry.response.body, scrubOpts) : undefined,
          chunks: entry.response.chunks?.map((c) => ({
            ...c,
            data: scrubText(c.data, scrubOpts),
          })),
        },
      })),
    };
    writeFileSync(file, `${JSON.stringify(cleaned, null, 2)}\n`, "utf8");
    console.log(`Scrubbed ${file}`);
    return;
  }

  if (command === "proxy") {
    const cassettePath = strFlag(flags, "cassette") ?? ".tokentape/default.cassette.json";
    const mode = (strFlag(flags, "mode") ?? "auto") as TapeMode;
    const strategy = (strFlag(flags, "strategy") ?? "canonical") as MatchStrategy;
    const speedRaw = strFlag(flags, "speed") ?? "instant";
    const streamSpeed = speedRaw === "instant" ? "instant" : Number(speedRaw);

    const handle = await startTapeProxy({
      cassettePath,
      port: strFlag(flags, "port") ? Number(strFlag(flags, "port")) : 4141,
      host: strFlag(flags, "host") ?? "127.0.0.1",
      target: strFlag(flags, "target"),
      mode,
      strategy,
      streamSpeed,
      onEvent: (ev) => {
        console.log(`[tokentape] ${ev.type.toUpperCase()} fp=${ev.fingerprint} ${scrubUrl(ev.url)}`);
      },
    });
    console.log(`tokentape proxy listening on ${handle.url}`);
    console.log(`  Mode     : ${mode} (strategy=${strategy})`);
    console.log(`  Cassette : ${cassettePath}`);
    console.log(`  Routes   : /openai -> api.openai.com | /anthropic -> api.anthropic.com | /gemini -> generativelanguage.googleapis.com`);
    const shutdown = async () => {
      await handle.close();
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    return;
  }

  if (command === "mcp-wrap") {
    const cassettePath = strFlag(flags, "cassette");
    const mode = (strFlag(flags, "mode") ?? "replay") as TapeMode;
    const validModes: readonly TapeMode[] = ["auto", "record", "replay", "passthrough"];
    if (!cassettePath || wrappedCommand.length === 0) {
      console.error("Usage: tokentape mcp-wrap --cassette <file.json> [--mode <mode>] -- <command> [args...]");
      process.exitCode = 1;
      return;
    }
    if (!validModes.includes(mode)) {
      console.error(`Invalid mcp-wrap mode: ${mode}`);
      process.exitCode = 1;
      return;
    }
    if ("secret" in flags) {
      console.error("mcp-wrap does not accept --secret; review MCP cassette content before sharing it.");
      process.exitCode = 1;
      return;
    }

    await runMcpWrap({
      cassettePath,
      mode,
      command: wrappedCommand[0]!,
      args: wrappedCommand.slice(1),
    });
    return;
  }

  console.error(`Unknown command: ${command}`);
  printHelp();
  process.exitCode = 1;
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
