import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  computeStats,
  CassetteStore,
  createMcpTape,
  createTapeFetch,
  detectLeakedSecrets,
  scrubText,
  startTapeProxy,
} from "../src/index.js";

describe("tokentape HTTP, SSE streaming, secret scrubbing, proxy & MCP", () => {
  it("redacts explicitly supplied short secrets", () => {
    assert.equal(scrubText("token=abc", { extraSecrets: ["abc"] }), "token=[REDACTED]");
  });
  it("preserves existing cassette permissions when saving", () => {
    if (process.platform === "win32") return;
    const dir = mkdtempSync(join(tmpdir(), "tokentape-permissions-"));
    const cassette = join(dir, "shared.json");
    try {
      writeFileSync(cassette, JSON.stringify({ schemaVersion: 1, name: "shared", createdAt: "2026-01-01", updatedAt: "2026-01-01", entries: [] }));
      chmodSync(cassette, 0o640);
      new CassetteStore(cassette).save();
      assert.equal(statSync(cassette).mode & 0o777, 0o640);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("records & deterministically replays JSON + SSE streaming responses while scrubbing secrets", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tokentape-test-"));
    const cassettePath = join(dir, "llm.cassette.json");

    let upstreamHits = 0;
    const mockUpstream = createServer((req, res) => {
      upstreamHits += 1;
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          model: string;
          stream?: boolean;
        };
        if (body.stream) {
          res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
          res.write('data: {"id":"chatcmpl-1","choices":[{"delta":{"content":"Hello"}}]}\n\n');
          res.write('data: {"id":"chatcmpl-1","choices":[{"delta":{"content":" world"}}],"usage":{"prompt_tokens":40,"completion_tokens":12}}\n\n');
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: "msg_01",
            model: body.model,
            content: [{ type: "text", text: "Deterministic response" }],
            usage: { input_tokens: 120, output_tokens: 35 },
          }),
        );
      });
    });

    await new Promise<void>((resolve) => mockUpstream.listen(0, "127.0.0.1", () => resolve()));
    const addr = mockUpstream.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const secretKey = "sk-ant-api03-SECRETTOKENVALUE1234567890ABCDEF";

      // 1. Record JSON + SSE calls in auto mode
      const rec = createTapeFetch({ cassettePath, mode: "auto", strategy: "canonical" });
      const r1 = await rec.fetch(`${baseUrl}/v1/messages`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": secretKey,
        },
        body: JSON.stringify({ model: "claude-sonnet-4-20250514", messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(r1.headers.get("x-tokentape-replay"), "RECORD");
      const json1 = (await r1.json()) as { content: Array<{ text: string }> };
      assert.equal(json1.content[0]?.text, "Deterministic response");

      const rStream = await rec.fetch(`${baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${secretKey}`,
        },
        body: JSON.stringify({ model: "gpt-4o", stream: true, messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(rStream.headers.get("x-tokentape-replay"), "RECORD");
      const streamText1 = await rStream.text();
      assert.match(streamText1, /Hello/);
      assert.match(streamText1, /\[DONE\]/);
      assert.equal(upstreamHits, 2);

      // 2. Verify secrets were scrubbed on disk
      const rawDisk = readFileSync(cassettePath, "utf8");
      assert.equal(rawDisk.includes(secretKey), false);
      assert.deepEqual(detectLeakedSecrets(rawDisk), []);

      // 3. Replay in strict replay mode with reordered JSON keys (canonical match) -> zero upstream calls
      const rep = createTapeFetch({ cassettePath, mode: "replay", strategy: "canonical" });
      const r2 = await rep.fetch(`${baseUrl}/v1/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messages: [{ content: "hi", role: "user" }], model: "claude-sonnet-4-20250514" }),
      });
      assert.equal(r2.headers.get("x-tokentape-replay"), "HIT");
      const json2 = (await r2.json()) as { content: Array<{ text: string }> };
      assert.equal(json2.content[0]?.text, "Deterministic response");

      const rStream2 = await rep.fetch(`${baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messages: [{ role: "user", content: "hi" }], stream: true, model: "gpt-4o" }),
      });
      assert.equal(rStream2.headers.get("x-tokentape-replay"), "HIT");
      assert.equal(await rStream2.text(), streamText1);
      assert.equal(upstreamHits, 2, "Replay must never hit upstream");

      // 4. Local proxy mode in replay mode
      const proxy = await startTapeProxy({
        cassettePath,
        port: 0,
        target: baseUrl,
        mode: "replay",
      });
      try {
        const pRes = await fetch(`${proxy.url}/v1/messages`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model: "claude-sonnet-4-20250514", messages: [{ role: "user", content: "hi" }] }),
        });
        assert.equal(pRes.status, 200);
        assert.equal(pRes.headers.get("x-tokentape-replay"), "HIT");
      } finally {
        await proxy.close();
      }

      // 5. MCP JSON-RPC record & replay
      let mcpCalls = 0;
      const mcpRec = createMcpTape({
        cassettePath,
        mode: "auto",
        upstream: async (req) => {
          mcpCalls += 1;
          return { jsonrpc: "2.0", id: req.id ?? null, result: { tools: [{ name: "search_docs" }] } };
        },
      });
      const mcp1 = await mcpRec.send({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
      assert.deepEqual(mcp1.result, { tools: [{ name: "search_docs" }] });
      assert.equal(mcpCalls, 1);

      const mcpRep = createMcpTape({ cassettePath, mode: "replay" });
      const mcp2 = await mcpRep.send({ jsonrpc: "2.0", id: 99, method: "tools/list", params: {} });
      assert.equal(mcp2.id, 99);
      assert.deepEqual(mcp2.result, { tools: [{ name: "search_docs" }] });

      // 6. Stats & savings calculation
      const stats = computeStats(dir);
      assert.equal(stats.httpEntries, 2);
      assert.equal(stats.mcpEntries, 1);
      assert.equal(stats.streamingEntries, 1);
      assert.equal(stats.totalTokens, 207);
      assert.ok(stats.estimatedSavedUsd > 0);
    } finally {
      await new Promise<void>((resolve) => mockUpstream.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("scrubs MCP parameters, results, and error data before writing them", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tokentape-mcp-scrub-"));
    const cassettePath = join(dir, "mcp.json");
    const secret = "sk-proj-MCPSECRET12345678901234567890";

    try {
      const tape = createMcpTape({
        cassettePath,
        mode: "record",
        upstream: async (request) => request.method === "tools/error"
          ? {
              jsonrpc: "2.0",
              id: request.id ?? null,
              error: { code: -32000, message: "failed", data: { credential: secret } },
            }
          : {
              jsonrpc: "2.0",
              id: request.id ?? null,
              result: { credential: secret },
            },
      });

      await tape.send({ jsonrpc: "2.0", id: 1, method: "tools/result", params: { credential: secret } });
      await tape.send({ jsonrpc: "2.0", id: 2, method: "tools/error", params: { credential: secret } });

      const raw = readFileSync(cassettePath, "utf8");
      assert.equal(raw.includes(secret), false);
      assert.match(raw, /\[REDACTED\]/);

      const replay = createMcpTape({ cassettePath, mode: "replay" });
      const result = await replay.send({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/result",
        params: { credential: secret },
      });
      const error = await replay.send({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/error",
        params: { credential: secret },
      });
      assert.deepEqual(result.result, { credential: "[REDACTED]" });
      assert.deepEqual(error.error?.data, { credential: "[REDACTED]" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
