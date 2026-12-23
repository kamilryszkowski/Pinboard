import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const cliPath = path.join(repoRoot, "bin", "pinboard.mjs");

const ONE_BY_ONE_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

describe("Pinboard Revision Rounds & Live Agent Watchers", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pinboard-rounds-"));
  const homeDir = path.join(tmpDir, "home");
  const testPort = 16300 + Math.floor(Math.random() * 500);
  const baseUrl = `http://127.0.0.1:${testPort}`;
  const pngPath = path.join(tmpDir, "screen.png");

  const baseEnv = {
    ...process.env,
    PINBOARD_HOME: homeDir,
    PINBOARD_PORT: String(testPort),
    PINBOARD_HOST: "127.0.0.1",
    PINBOARD_NO_OPEN: "1",
  };

  function runCli(args, opts = {}) {
    const out = execFileSync(process.execPath, [cliPath, ...args], {
      cwd: opts.cwd || tmpDir,
      env: baseEnv,
      encoding: "utf8",
    });
    return opts.json ? JSON.parse(out) : out;
  }

  function spawnCli(args, opts = {}) {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd: opts.cwd || tmpDir,
      env: baseEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    const done = new Promise((resolve) => {
      child.on("close", (code, signal) => {
        resolve({ code, signal, stdout, stderr });
      });
    });
    return { child, done };
  }

  async function openSseCollector() {
    const controller = new AbortController();
    const res = await fetch(`${baseUrl}/api/events`, { signal: controller.signal });
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    const events = [];
    let buf = "";

    const pump = (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const frames = buf.split("\n\n");
          buf = frames.pop() || "";
          for (const frame of frames) {
            const eventLine = frame.split("\n").find((l) => l.startsWith("event:"));
            const dataLine = frame.split("\n").find((l) => l.startsWith("data:"));
            if (eventLine && dataLine) {
              events.push({
                event: eventLine.slice(6).trim(),
                data: JSON.parse(dataLine.slice(5).trim()),
              });
            }
          }
        }
      } catch {
        // expected on abort
      }
    })();

    async function waitFor(predicate, timeoutMs = 4000) {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        const hit = events.find(predicate);
        if (hit) return hit;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`Timed out waiting for SSE event. Captured: ${JSON.stringify(events)}`);
    }

    return {
      events,
      waitFor,
      close: async () => {
        controller.abort();
        await pump;
      },
    };
  }

  before(() => {
    fs.writeFileSync(pngPath, Buffer.from(ONE_BY_ONE_PNG_B64, "base64"));
    runCli(["start"]);
  });

  after(() => {
    try {
      runCli(["stop"]);
    } catch {
      // ignore
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("freezes comment lists per round, isolates later comments, and supports idempotent retry reads", async () => {
    const up = runCli(
      ["upload", pngPath, "--project", "rounds-demo", "--page", "checkout", "--slot", "hero", "--json"],
      { json: true }
    );
    const pageId = up.page.id;
    const itemId = up.items[0].id;

    const c1 = runCli(
      [
        "comments",
        "add",
        "--project",
        "rounds-demo",
        "--page",
        "checkout",
        "--item",
        itemId,
        "--x",
        "20",
        "--y",
        "30",
        "--body",
        "Fix header spacing",
        "--json",
      ],
      { json: true }
    ).comment;

    const c2 = runCli(
      [
        "comments",
        "add",
        "--project",
        "rounds-demo",
        "--page",
        "checkout",
        "--item",
        itemId,
        "--x",
        "60",
        "--y",
        "70",
        "--body",
        "Increase CTA contrast",
        "--json",
      ],
      { json: true }
    ).comment;

    // Submit Round #1 via HTTP API
    const r1Res = await fetch(`${baseUrl}/api/pages/${encodeURIComponent(pageId)}/rounds`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ actor: "Kamil", actorType: "human" }),
    });
    assert.equal(r1Res.status, 201);
    const { round: r1 } = await r1Res.json();
    assert.equal(r1.number, 1);
    assert.equal(r1.status, "submitted");
    assert.deepEqual(r1.commentIds, [c1.id, c2.id]);

    // Submitting again when all open comments are already frozen should fail cleanly (400)
    const dupRes = await fetch(`${baseUrl}/api/pages/${encodeURIComponent(pageId)}/rounds`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ actor: "Kamil", actorType: "human" }),
    });
    assert.equal(dupRes.status, 400);

    // Add comment #3 AFTER Round #1 was submitted -> must NOT leak into Round #1
    const c3 = runCli(
      [
        "comments",
        "add",
        "--project",
        "rounds-demo",
        "--page",
        "checkout",
        "--item",
        itemId,
        "--x",
        "40",
        "--y",
        "50",
        "--body",
        "Follow-up footer typo",
        "--json",
      ],
      { json: true }
    ).comment;

    // Submit Round #2 -> freezes ONLY comment #3
    const r2 = runCli(
      ["rounds", "submit", "--project", "rounds-demo", "--page", "checkout", "--json"],
      { json: true }
    ).round;
    assert.equal(r2.number, 2);
    assert.deepEqual(r2.commentIds, [c3.id]);

    // Idempotent retry read via `pinboard comments list --round <id>` returns exact frozen set + crops
    const retryRead = runCli(["comments", "list", "--round", r1.id, "--json"], { json: true });
    assert.equal(retryRead.round.id, r1.id);
    assert.deepEqual(
      retryRead.comments.map((c) => c.id),
      [c1.id, c2.id]
    );
    assert.ok(retryRead.comments[0].cropFilePath, "Expected auto-crop path on round comments");

    // Pre-queued round claim: watcher started AFTER submission immediately claims Round #1, then Round #2
    const w1 = runCli(
      [
        "comments",
        "watch",
        "--project",
        "rounds-demo",
        "--page",
        "checkout",
        "--timeout",
        "5s",
        "--author",
        "AI (Claude Code)",
        "--json",
      ],
      { json: true }
    );
    assert.equal(w1.status, "round");
    assert.equal(w1.round.id, r1.id);
    assert.equal(w1.round.status, "claimed");
    assert.deepEqual(
      w1.comments.map((c) => c.id),
      [c1.id, c2.id]
    );

    // While Round #1 is claimed and Round #2 is queued (submitted), agent upload & resolve surface `pendingRounds`
    const uploadWhileQueued = runCli(
      [
        "upload",
        pngPath,
        "--project",
        "rounds-demo",
        "--page",
        "checkout",
        "--slot",
        "hero",
        "--revision-label",
        "WIP",
        "--json",
      ],
      { json: true }
    );
    assert.equal(uploadWhileQueued.pendingRounds?.length, 1);
    assert.equal(uploadWhileQueued.pendingRounds[0].id, r2.id);

    const resolveWhileQueued = runCli(
      ["comments", "reply", c1.id, "--body", "Fixed in v2", "--resolve", "--json"],
      { json: true }
    );
    assert.equal(resolveWhileQueued.pendingRounds?.length, 1);
    assert.equal(resolveWhileQueued.pendingRounds[0].id, r2.id);

    const w2 = runCli(
      [
        "comments",
        "watch",
        "--project",
        "rounds-demo",
        "--page",
        "checkout",
        "--timeout",
        "5s",
        "--author",
        "AI (Claude Code)",
        "--json",
      ],
      { json: true }
    );
    assert.equal(w2.status, "round");
    assert.equal(w2.round.id, r2.id);
    assert.deepEqual(
      w2.comments.map((c) => c.id),
      [c3.id]
    );

    // Resolving remaining comment in Round #1 auto-completes Round #1 without extra CLI call
    runCli(["comments", "resolve", c2.id]);
    const r1After = await (await fetch(`${baseUrl}/api/rounds/${encodeURIComponent(r1.id)}`)).json();
    assert.equal(r1After.round.status, "completed");

    // Cancelling Round #2 returns open comment #3 back to the unsubmitted pool so it can be re-submitted
    runCli(["rounds", "cancel", r2.id]);
    const r3 = runCli(
      ["rounds", "submit", "--project", "rounds-demo", "--page", "checkout", "--json"],
      { json: true }
    ).round;
    assert.equal(r3.number, 3);
    assert.deepEqual(r3.commentIds, [c3.id]);
    runCli(["rounds", "cancel", r3.id]);
  });

  it("wakes exactly one watcher under concurrent watchers, broadcasts presence, and exits 124 on timeout", async () => {
    const up = runCli(
      ["upload", pngPath, "--project", "rounds-live", "--page", "billing", "--slot", "main", "--json"],
      { json: true }
    );
    const pageId = up.page.id;
    const itemId = up.items[0].id;

    const c1 = runCli(
      [
        "comments",
        "add",
        "--project",
        "rounds-live",
        "--page",
        "billing",
        "--item",
        itemId,
        "--x",
        "50",
        "--y",
        "50",
        "--body",
        "Align pricing table",
        "--json",
      ],
      { json: true }
    ).comment;

    const sse = await openSseCollector();
    try {
      await sse.waitFor((e) => e.event === "connected");

      // Spawn TWO concurrent watchers on the same page
      const wA = spawnCli([
        "comments",
        "watch",
        "--project",
        "rounds-live",
        "--page",
        "billing",
        "--timeout",
        "2s",
        "--author",
        "AI (Agent A)",
        "--json",
      ]);
      const wB = spawnCli([
        "comments",
        "watch",
        "--project",
        "rounds-live",
        "--page",
        "billing",
        "--timeout",
        "2s",
        "--author",
        "AI (Agent B)",
        "--json",
      ]);

      // Browser SSE sees both watchers live on the page
      await sse.waitFor(
        (e) =>
          e.event === "update" &&
          e.data.type === "watchers:changed" &&
          e.data.pageId === pageId &&
          e.data.watcherCount === 2
      );

      // Page detail includes live watchers array
      const detail = await (await fetch(`${baseUrl}/api/pages/${encodeURIComponent(pageId)}`)).json();
      assert.equal(detail.watchers.length, 2);

      // Submit ONE round -> exactly ONE watcher must win the atomic claim; the other times out cleanly with 124
      const submitRes = await fetch(`${baseUrl}/api/pages/${encodeURIComponent(pageId)}/rounds`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ actor: "Kamil", actorType: "human" }),
      });
      assert.equal(submitRes.status, 201);

      const [resA, resB] = await Promise.all([wA.done, wB.done]);
      const results = [resA, resB];
      const winners = results.filter((r) => r.code === 0);
      const timedOut = results.filter((r) => r.code === 124);

      assert.equal(winners.length, 1, `Expected exactly 1 watcher to claim round, got: ${JSON.stringify(results)}`);
      assert.equal(timedOut.length, 1, `Expected 1 watcher to time out with 124, got: ${JSON.stringify(results)}`);

      const winnerJson = JSON.parse(winners[0].stdout);
      assert.equal(winnerJson.status, "round");
      assert.deepEqual(
        winnerJson.comments.map((c) => c.id),
        [c1.id]
      );

      const timeoutJson = JSON.parse(timedOut[0].stdout);
      assert.equal(timeoutJson.status, "timeout");

      // After both watchers exit, SSE broadcasts watcherCount === 0
      await sse.waitFor(
        (e) =>
          e.event === "update" &&
          e.data.type === "watchers:changed" &&
          e.data.pageId === pageId &&
          e.data.watcherCount === 0
      );
    } finally {
      await sse.close();
    }
  });

  it("skips queued rounds whose comments were all deleted before claim and fails fast on missing page", async () => {
    const up = runCli(
      ["upload", pngPath, "--project", "rounds-edge", "--page", "settings", "--slot", "s1", "--json"],
      { json: true }
    );
    const c1 = runCli(
      [
        "comments",
        "add",
        "--project",
        "rounds-edge",
        "--page",
        "settings",
        "--item",
        up.items[0].id,
        "--x",
        "10",
        "--y",
        "10",
        "--body",
        "Temporary note",
        "--json",
      ],
      { json: true }
    ).comment;

    const r1 = runCli(
      ["rounds", "submit", "--project", "rounds-edge", "--page", "settings", "--json"],
      { json: true }
    ).round;
    assert.equal(r1.status, "submitted");

    // Delete the only comment in the queued round -> round auto-completes and watcher does NOT fire on empty round
    runCli(["comments", "delete", c1.id]);
    const watcher = spawnCli([
      "comments",
      "watch",
      "--project",
      "rounds-edge",
      "--page",
      "settings",
      "--timeout",
      "300ms",
      "--json",
    ]);
    const res = await watcher.done;
    assert.equal(res.code, 124);
    assert.equal(JSON.parse(res.stdout).status, "timeout");

    // Non-existent page fails fast with exit code 1
    const bad = spawnCli([
      "comments",
      "watch",
      "--project",
      "rounds-edge",
      "--page",
      "does-not-exist",
      "--timeout",
      "1s",
      "--json",
    ]);
    const badRes = await bad.done;
    assert.equal(badRes.code, 1);
  });
});
