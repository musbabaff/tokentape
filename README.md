<p align="center">
  <img src="./assets/banner.svg" alt="tokentape banner" width="100%" />
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/tokentape"><img src="https://img.shields.io/npm/v/tokentape.svg" alt="npm version" /></a>
  <a href="https://www.npmjs.com/package/tokentape"><img src="https://img.shields.io/npm/dm/tokentape.svg" alt="npm downloads" /></a>
  <a href="https://github.com/musbabaff/tokentape/actions/workflows/ci.yml"><img src="https://github.com/musbabaff/tokentape/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/node-%3E%3D20.0.0-brightgreen.svg" alt="Node >= 20" />
  <img src="https://img.shields.io/badge/dependencies-0-success.svg" alt="Zero Dependencies" />
  <img src="https://img.shields.io/badge/TypeScript-strict-3178c6.svg" alt="TypeScript Strict" />
</p>

**tokentape** records real LLM API interactions (OpenAI, Anthropic, Gemini — including **SSE streaming** and tool calls) and **Model Context Protocol (MCP) JSON-RPC** exchanges into clean, secret-scrubbed cassettes and replays them deterministically in milliseconds with **$0 API cost** in CI.

---

## Why tokentape?

| Capability | `tokentape` | Generic HTTP Mocks (`nock`/`msw`) | Live API in CI |
| :--- | :---: | :---: | :---: |
| Chunk-accurate SSE streaming replay (instant or real-time) | Yes | Manual | Slow & flaky |
| MCP JSON-RPC (`tools/list`, `tools/call`) cassettes | Yes | No | Requires live servers |
| Canonical & `messages`-only semantic matching | Yes | Exact match only | N/A |
| Automatic API key & bearer token scrubbing on disk | Yes | Manual | Risky in CI |
| Built-in `verify` gate to block leaked secrets in git | Yes | No | No |
| Token & estimated USD CI savings analytics (`stats`) | Yes | No | N/A |
| Transparent local proxy for Python / Go / Rust / JS | Yes | JS only | N/A |

---

## Quick Start

### 1. Drop-in `fetch` wrapper (OpenAI, Anthropic, Gemini, Vercel AI SDK)

```ts
import { createTapeFetch } from "tokentape";

const { fetch: tapeFetch } = createTapeFetch({
  cassettePath: "tests/__cassettes__/agent-loop.json",
  mode: process.env.CI ? "replay" : "auto", // auto records once, replays forever
  strategy: "canonical",                    // ignores JSON key order differences
  streamSpeed: "instant",                   // zero wait in CI, or pass 1.0 for real-time
});

// Pass directly into OpenAI, Anthropic, or Vercel AI SDK:
// const openai = new OpenAI({ fetch: tapeFetch });
// const anthropic = new Anthropic({ fetch: tapeFetch });
const res = await tapeFetch("https://api.openai.com/v1/chat/completions", {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
  },
  body: JSON.stringify({
    model: "gpt-4o",
    stream: true,
    messages: [{ role: "user", content: "Summarize release notes." }],
  }),
});
```

### 2. Transparent Local Proxy (Works with Python, Go, Rust, curl)

```bash
# Start proxy in auto mode (records first run, replays deterministically after)
npx tokentape proxy --cassette ./cassettes/e2e.json --port 4141 --mode auto

# Point ANY SDK at tokentape:
OPENAI_BASE_URL=http://127.0.0.1:4141/openai/v1 pytest
ANTHROPIC_BASE_URL=http://127.0.0.1:4141/anthropic npm test
```

### 3. Deterministic MCP (Model Context Protocol) Testing

```ts
import { createMcpTape } from "tokentape";

const mcp = createMcpTape({
  cassettePath: "tests/__cassettes__/mcp-tools.json",
  mode: process.env.CI ? "replay" : "auto",
  upstream: async (req) => realMcpClient.request(req),
});

const tools = await mcp.send({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
```

Wrap an existing newline-delimited stdio MCP server without changing application code:

```bash
# Record calls while proxying them to the real server.
tokentape mcp-wrap --cassette ./cassettes/filesystem.json --mode record -- npx @modelcontextprotocol/server-filesystem .

# Replay from the cassette. The command after -- is not spawned.
tokentape mcp-wrap --cassette ./cassettes/filesystem.json --mode replay -- npx @modelcontextprotocol/server-filesystem .
```

`mcp-wrap` defaults to `replay`, so it never starts a server or writes a cassette unless
you explicitly select `record`, `auto`, or `passthrough`. Known API-key formats are
redacted from recorded MCP parameters, results, and errors. Cassettes can still
contain prompts, file contents, and other application data, so review them before
committing or sharing them. The CLI scrub command does not sanitize MCP entries.
In `auto` mode the server runs and the whole session is recorded. Use `replay`
explicitly to answer only from the cassette without spawning the server.
Only one `mcp-wrap` recorder may use a cassette path at a time; a `.lock` file
prevents a second writer. Remove an orphaned lock only after checking that no
recorder still owns that cassette.

---

## Architecture

```mermaid
flowchart LR
    Test["Your App / Agent Test Suite"] --> Fetch["createTapeFetch / tokentape proxy"]
    Fetch --> Match["Canonical / Messages Fingerprint"]
    Match -->|Cassette HIT| Replay["Instant JSON or SSE Stream Replay (0 USD)"]
    Match -->|Record Mode| Upstream["OpenAI / Anthropic / Gemini / MCP"]
    Upstream --> Scrub["Secret Scrubber + Token Usage Extractor"]
    Scrub --> Disk["Git-Committed Cassette JSON"]
```

---

## CLI Reference

```bash
tokentape proxy --cassette <file.json> [--port 4141] [--mode auto|record|replay] [--strategy canonical|exact|messages] [--target <url>]
tokentape mcp-wrap --cassette <file.json> [--mode auto|record|replay|passthrough] -- <command> [args...]
tokentape stats <file-or-dir> [--json]      # Token counts & estimated USD saved per CI run
tokentape verify <file-or-dir> [--json]     # CI gate: validates schema & fails if any API key leaked
tokentape inspect <file.json> [--json]      # Inspect recorded HTTP/SSE/MCP entries
tokentape scrub <file.json> [--secret val]  # Re-scrub secrets from an existing cassette
```

---

## Contributing

We welcome PRs for new model pricing tables, streaming adapters, matching strategies, and MCP transport helpers. See [CONTRIBUTING.md](./CONTRIBUTING.md) and check out [`good first issue`](https://github.com/musbabaff/tokentape/labels/good%20first%20issue).

## License

MIT © [musbabaff](https://github.com/musbabaff)
