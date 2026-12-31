import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { decodePngToRgba, encodeRgbaToPng, resolveCommentCrop } from "../src/server/image-crop.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const CLI = path.join(ROOT, "bin", "pinboard.mjs");

function makeSolidPng(width, height, r, g, b) {
  const rgba = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    rgba[i * 4] = r;
    rgba[i * 4 + 1] = g;
    rgba[i * 4 + 2] = b;
    rgba[i * 4 + 3] = 255;
  }
  return encodeRgbaToPng(rgba, width, height);
}

describe("Evidence-backed outcomes, verification gate, rounds check, archive, public URL, migration & marked crops", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pinboard-outcomes-"));
  const homeDir = path.join(tmpDir, "home");
  const port = 17000 + Math.floor(Math.random() * 2000);
  const baseUrl = `http://localhost:${port}`;

  const pngBlue = path.join(tmpDir, "blue.png");
  const pngGreen = path.join(tmpDir, "green.png");
  const pngYellow = path.join(tmpDir, "yellow.png");
  const pngPurple = path.join(tmpDir, "purple.png");

  const runCli = (args, opts = {}) => {
    const res = spawnSync(process.execPath, [CLI, ...args], {
      cwd: opts.cwd || tmpDir,
      input: opts.input,
      encoding: "utf8",
      env: {
        ...process.env,
        PINBOARD_HOME: homeDir,
        PINBOARD_PORT: String(port),
        ...(opts.env || {}),
      },
    });
    if (!opts.allowFail && res.status !== 0) {
      throw new Error(
        `CLI failed (${res.status}): pinboard ${args.join(" ")}\nSTDOUT: ${res.stdout}\nSTDERR: ${res.stderr}`
      );
    }
    return {
      status: res.status,
      stdout: res.stdout,
      stderr: res.stderr,
      json: opts.json && res.stdout.trim() ? JSON.parse(res.stdout) : null,
    };
  };

  before(() => {
    fs.writeFileSync(pngBlue, makeSolidPng(400, 300, 30, 80, 210));
    fs.writeFileSync(pngGreen, makeSolidPng(400, 300, 30, 190, 90));
    fs.writeFileSync(pngYellow, makeSolidPng(400, 300, 220, 190, 30));
    fs.writeFileSync(pngPurple, makeSolidPng(400, 300, 140, 60, 200));
    runCli(["start"]);
  });

  after(() => {
    try {
      runCli(["stop"], { allowFail: true });
    } catch {
      // ignore
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("enforces server-side resolve gate across every path, atomic reply+resolve, staleness, identical re-upload, and human override", async () => {
    const up1 = runCli(
      ["upload", pngBlue, "--project", "GateApp", "--page", "checkout", "--slot", "hero", "--title", "Hero", "--json"],
      { json: true }
    ).json;
    const pageId = up1.page.id;
    const item = up1.items[0];
    const v1RevId = item.revisions[0].id;

    // Human creates a comment on v1
    const cRes = await (
      await fetch(`${baseUrl}/api/pages/${pageId}/comments`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          itemId: item.id,
          x: 50,
          y: 50,
          body: "Fix button contrast",
          author: "Alex",
          authorType: "human",
        }),
      })
    ).json();
    const c1 = cRes.comment;

    // 1. Refused resolve through every non-human path without outcome/verification
    const patchRefused = await fetch(`${baseUrl}/api/comments/${c1.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "resolved", actor: "AI (Claude)", actorType: "ai" }),
    });
    assert.equal(patchRefused.status, 409);
    assert.match((await patchRefused.json()).error, /missing outcome/i);

    const cliResolveFail = runCli(["comments", "resolve", c1.id, "--author", "AI (Claude)"], { allowFail: true });
    assert.notEqual(cliResolveFail.status, 0);

    // Atomic reply --resolve: refused AND reply must NOT be posted
    const replyResolveFail = runCli(
      ["comments", "reply", c1.id, "--body", "Claimed fixed without proof", "--resolve", "--author", "AI (Claude)"],
      { allowFail: true }
    );
    assert.notEqual(replyResolveFail.status, 0);
    const afterAtomicFail = await (await fetch(`${baseUrl}/api/comments/${c1.id}`)).json();
    assert.equal(afterAtomicFail.comment.status, "open");
    assert.equal(afterAtomicFail.comment.replies.length, 0, "Atomic reply+resolve must not post reply when resolve is refused");

    // 2. Older revision (v1) rejected as evidence
    const oldRevOut = await fetch(`${baseUrl}/api/comments/${c1.id}/outcomes`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        outcome: "done",
        explanation: "Trying to cite v1",
        evidenceRevisionId: v1RevId,
        author: "AI (Coder)",
        actorType: "ai",
      }),
    });
    assert.equal(oldRevOut.status, 409);
    assert.match((await oldRevOut.json()).error, /before or at the same time/i);

    // 3. Identical-content re-upload to another slot rejected as evidence
    const upIdentical = runCli(
      ["upload", pngBlue, "--project", "GateApp", "--page", "checkout", "--slot", "hero-copy", "--title", "Hero Copy", "--json"],
      { json: true }
    ).json;
    const identicalRevId = upIdentical.items[0].revisions[0].id;
    const identicalOut = await fetch(`${baseUrl}/api/comments/${c1.id}/outcomes`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        outcome: "done",
        explanation: "Re-uploaded identical PNG",
        evidenceRevisionId: identicalRevId,
        author: "AI (Coder)",
        actorType: "ai",
      }),
    });
    assert.equal(identicalOut.status, 409);
    assert.match((await identicalOut.json()).error, /identical content/i);

    // 4. Upload real v2 revision, record done outcome -> still refused without verification
    const up2 = runCli(
      ["upload", pngGreen, "--project", "GateApp", "--page", "checkout", "--slot", "hero", "--revision-label", "Fixed contrast", "--json"],
      { json: true }
    ).json;
    const v2RevId = up2.items[0].revisions[1].id;

    const outDone = await fetch(`${baseUrl}/api/comments/${c1.id}/outcomes`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        outcome: "done",
        explanation: "Increased contrast ratio to 7:1 in v2",
        evidenceRevisionId: v2RevId,
        author: "AI (Coder)",
        actorType: "ai",
      }),
    });
    assert.equal(outDone.status, 201);

    const noVerResolve = await fetch(`${baseUrl}/api/comments/${c1.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "resolved", actor: "AI (Coder)", actorType: "ai" }),
    });
    assert.equal(noVerResolve.status, 409);
    assert.match((await noVerResolve.json()).error, /verification/i);

    // 5. Failed verification keeps comment open and blocks resolve
    const verFail = await fetch(`${baseUrl}/api/comments/${c1.id}/verifications`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        verdict: "fail",
        observation: "Still looks too faint on hover",
        evidenceRevisionId: v2RevId,
        resolve: true,
        author: "AI (Verifier)",
        actorType: "ai",
      }),
    });
    assert.equal(verFail.status, 201);
    const verFailData = await verFail.json();
    assert.equal(verFailData.comment.status, "open");
    assert.equal(verFailData.verification.isIndependent, true);

    // 6. Passing verification, then staleness when a human replies -> blocks resolve!
    const verPass = await fetch(`${baseUrl}/api/comments/${c1.id}/verifications`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        verdict: "pass",
        resolve: false,
        observation: "Contrast is crisp in v2 after crop",
        evidenceRevisionId: v2RevId,
        author: "AI (Verifier)",
        actorType: "ai",
      }),
    });
    assert.equal(verPass.status, 201);
    assert.equal((await verPass.json()).comment.status, "open");

    // Human replies -> marks outcome & verification stale
    await fetch(`${baseUrl}/api/comments/${c1.id}/replies`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ body: "Also check disabled state", author: "Alex", authorType: "human" }),
    });
    const staleResolve = await fetch(`${baseUrl}/api/comments/${c1.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "resolved", actor: "AI (Coder)", actorType: "ai" }),
    });
    assert.equal(staleResolve.status, 409);
    assert.match((await staleResolve.json()).error, /stale/i);

    // 7. Fresh outcome on v2, then upload v3 to evidence slot -> marks stale -> blocks resolve!
    await fetch(`${baseUrl}/api/comments/${c1.id}/outcomes`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        outcome: "done",
        explanation: "Checked disabled state on v2",
        evidenceRevisionId: v2RevId,
        author: "AI (Coder)",
        actorType: "ai",
      }),
    });
    await fetch(`${baseUrl}/api/comments/${c1.id}/verifications`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        verdict: "pass",
        observation: "Looks good on v2",
        evidenceRevisionId: v2RevId,
        author: "AI (Coder)",
        actorType: "ai",
      }),
    });
    const up3 = runCli(
      ["upload", pngYellow, "--project", "GateApp", "--page", "checkout", "--slot", "hero", "--revision-label", "v3 tweak", "--json"],
      { json: true }
    ).json;
    const v3RevId = up3.items[0].revisions[2].id;
    const staleAfterV3 = await fetch(`${baseUrl}/api/comments/${c1.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "resolved", actor: "AI (Coder)", actorType: "ai" }),
    });
    assert.equal(staleAfterV3.status, 409);
    assert.match((await staleAfterV3.json()).error, /stale/i);

    // 8. Fresh outcome + independent passing verification on v3 -> atomic reply --resolve SUCCEEDS!
    await fetch(`${baseUrl}/api/comments/${c1.id}/outcomes`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        outcome: "done",
        explanation: "Fixed contrast + disabled state in v3",
        evidenceRevisionId: v3RevId,
        author: "AI (Coder)",
        actorType: "ai",
      }),
    });
    await fetch(`${baseUrl}/api/comments/${c1.id}/verifications`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        verdict: "pass",
        resolve: false,
        observation: "Verified both states in v3 crop",
        evidenceRevisionId: v3RevId,
        author: "AI (Reviewer)",
        actorType: "ai",
      }),
    });
    const okResolve = runCli(
      ["comments", "reply", c1.id, "--body", "Verified in v3", "--resolve", "--author", "AI (Coder)", "--json"],
      { json: true }
    ).json;
    assert.equal(okResolve.comment.status, "resolved");
    assert.equal(okResolve.comment.resolvedByType, "ai");
    assert.ok(okResolve.comment.acceptedAt);
    assert.equal(okResolve.comment.acceptedBy, "AI (Reviewer)");

    // Simulate upgrading an existing AI resolution that was waiting for manual acceptance.
    const upgradeHome = path.join(tmpDir, "upgrade");
    fs.mkdirSync(upgradeHome);
    const original = new DatabaseSync(path.join(homeDir, "pinboard.db"));
    const copy = path.join(upgradeHome, "pinboard.db");
    original.prepare("VACUUM INTO ?").run(copy);
    original.close();
    const prior = new DatabaseSync(copy);
    prior.prepare("UPDATE comments SET accepted_at = NULL, accepted_by = NULL WHERE id = ?").run(c1.id);
    prior.exec("DELETE FROM settings WHERE key = 'migration_independent_review_acceptance'");
    prior.close();
    const env = { PINBOARD_HOME: upgradeHome, PINBOARD_PORT: String(port + 1) };
    runCli(["start"], { env });
    try {
      const url = `http://localhost:${port + 1}/api/comments/${c1.id}`;
      const migrated = (await (await fetch(url)).json()).comment;
      assert.ok(migrated.acceptedAt);
      assert.equal(migrated.acceptedBy, "AI (Reviewer)");
      assert.equal(migrated.resolvedBy, "AI (Coder)");
    } finally {
      runCli(["stop"], { env });
    }

    // Human accepts it
    const accRes = await (
      await fetch(`${baseUrl}/api/comments/${c1.id}/accept`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ actor: "Alex", actorType: "human" }),
      })
    ).json();
    assert.ok(accRes.comment.acceptedAt);

    // Human can reopen and resolve freely without AI outcome
    const reopened = await (
      await fetch(`${baseUrl}/api/comments/${c1.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "open", actor: "Alex", actorType: "human" }),
      })
    ).json();
    assert.equal(reopened.comment.status, "open");
    assert.equal(reopened.comment.currentOutcome.isStale, true);

    const humanResolved = await (
      await fetch(`${baseUrl}/api/comments/${c1.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "resolved", actor: "Alex", actorType: "human" }),
      })
    ).json();
    assert.equal(humanResolved.comment.status, "resolved");
    assert.equal(humanResolved.comment.resolvedByType, "human");
    assert.ok(humanResolved.comment.acceptedAt);
  });

  it("enforces bulk validation atomicity, applies-everywhere coverage, round states (handed_back, no force-complete), rounds check exit codes, and queue without watcher", async () => {
    const upA = runCli(
      ["upload", pngBlue, "--project", "BulkApp", "--page", "sprint-1", "--slot", "desktop", "--title", "Desktop", "--json"],
      { json: true }
    ).json;
    runCli(
      ["upload", pngPurple, "--project", "BulkApp", "--page", "sprint-1", "--slot", "mobile", "--title", "Mobile", "--json"],
      { json: true }
    );
    const pageId = upA.page.id;
    const desktopId = upA.items[0].id;

    // Comment #1: applies everywhere
    const c1 = runCli(
      [
        "comments", "add", "--project", "BulkApp", "--page", "sprint-1",
        "--item", desktopId, "--x", "30", "--y", "30",
        "--body", "Use rounded-lg on all primary buttons",
        "--applies-everywhere",
        "--author", "Alex", "--actor-type", "human", "--json",
      ],
      { json: true }
    ).json.comment;
    assert.equal(c1.appliesEverywhere, true);

    // Comment #2: normal comment that will get "question"
    const c2 = runCli(
      [
        "comments", "add", "--project", "BulkApp", "--page", "sprint-1",
        "--item", desktopId, "--x", "70", "--y", "70",
        "--body", "Should footer stick to bottom?",
        "--author", "Alex", "--actor-type", "human", "--json",
      ],
      { json: true }
    ).json.comment;

    // Verify CLI comments list shows [APPLIES EVERYWHERE]
    const listText = runCli(["comments", "list", "--project", "BulkApp", "--page", "sprint-1"]).stdout;
    assert.match(listText, /APPLIES EVERYWHERE/);

    // Page with no rounds: `rounds check` works and exits non-zero
    const checkNoRounds = runCli(["rounds", "check", "--project", "BulkApp", "--page", "sprint-1", "--json"], {
      allowFail: true,
      json: true,
    });
    assert.equal(checkNoRounds.status, 1);
    assert.equal(checkNoRounds.json.allResolved, false);
    assert.equal(checkNoRounds.json.totals.unanswered, 2);

    // Send without a watcher -> queues round #1, surfaced in comments list, claimable via CLI
    const round1 = (
      await (
        await fetch(`${baseUrl}/api/pages/${pageId}/rounds`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ actor: "Alex", actorType: "human" }),
        })
      ).json()
    ).round;
    assert.equal(round1.status, "submitted");

    const listWithPending = runCli(
      ["comments", "list", "--project", "BulkApp", "--page", "sprint-1", "--json"],
      { json: true }
    ).json;
    assert.equal(listWithPending.pendingRounds.length, 1);
    assert.equal(listWithPending.pendingRounds[0].id, round1.id);

    const claimed = runCli(
      ["rounds", "claim", "--project", "BulkApp", "--page", "sprint-1", "--author", "AI (Worker)", "--json"],
      { json: true }
    ).json;
    assert.equal(claimed.round.id, round1.id);
    assert.equal(claimed.round.status, "claimed");

    // AI cannot force-complete an unfinished round
    const forceComplete = await fetch(`${baseUrl}/api/rounds/${round1.id}/complete`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ actor: "AI (Worker)", actorType: "ai" }),
    });
    assert.equal(forceComplete.status, 409);

    // Upload v2 for desktop
    const upV2 = runCli(
      ["upload", pngGreen, "--project", "BulkApp", "--page", "sprint-1", "--slot", "desktop", "--json"],
      { json: true }
    ).json;
    const v2RevId = upV2.items[0].revisions[1].id;

    // Bulk outcomes atomicity: #1 misses "mobile" slot coverage, #2 is valid -> BOTH must abort!
    const badManifest = JSON.stringify([
      {
        comment: 1,
        outcome: "done",
        explanation: "Updated button radius",
        evidenceRevisionId: v2RevId,
        slotsChecked: [{ slotKey: "desktop", note: "Updated" }],
      },
      {
        comment: 2,
        outcome: "question",
        explanation: "Sticky on short viewports only or always?",
      },
    ]);
    const badBulk = runCli(
      ["comments", "outcomes", "--project", "BulkApp", "--page", "sprint-1", "--manifest", "-", "--author", "AI (Worker)"],
      { input: badManifest, allowFail: true }
    );
    assert.notEqual(badBulk.status, 0);
    assert.match(badBulk.stderr, /mobile/i);
    // Verify #2 was NOT written (atomicity!)
    const c2AfterAbort = await (await fetch(`${baseUrl}/api/comments/${c2.id}`)).json();
    assert.equal(c2AfterAbort.comment.currentOutcome, null);

    // Dry run with complete slotsChecked succeeds without writing
    const goodManifest = JSON.stringify([
      {
        comment: 1,
        outcome: "done",
        explanation: "Updated button radius across all slots",
        evidenceRevisionId: v2RevId,
        slotsChecked: [
          { slotKey: "desktop", note: "Updated in v2" },
          { slotKey: "mobile", note: "Already rounded-lg" },
        ],
      },
      {
        comment: 2,
        outcome: "question",
        explanation: "Sticky on short viewports only or always?",
      },
    ]);
    const dryRes = runCli(
      ["comments", "outcomes", "--project", "BulkApp", "--page", "sprint-1", "--manifest", "-", "--dry-run", "--author", "AI (Worker)", "--json"],
      { input: goodManifest, json: true }
    ).json;
    assert.equal(dryRes.dryRun, true);
    assert.equal((await (await fetch(`${baseUrl}/api/comments/${c1.id}`)).json()).comment.currentOutcome, null);

    // Apply outcomes atomically
    const applyOut = runCli(
      ["comments", "outcomes", "--project", "BulkApp", "--page", "sprint-1", "--manifest", "-", "--author", "AI (Worker)", "--json"],
      { input: goodManifest, json: true }
    ).json;
    assert.equal(applyOut.results.length, 2);

    // Bulk verify + resolve #1 -> now #1 is resolved and #2 is "question" -> round #1 transitions to handed_back!
    const verManifest = JSON.stringify([
      {
        comment: 1,
        verdict: "pass",
        observation: "Verified rounded-lg on desktop v2 and mobile",
        evidenceRevisionId: v2RevId,
      },
    ]);
    const applyVer = runCli(
      ["comments", "verify", "--project", "BulkApp", "--page", "sprint-1", "--manifest", "-", "--author", "AI (Reviewer)", "--json"],
      { input: verManifest, json: true }
    ).json;
    assert.equal(applyVer.results[0].resolved, true);
    assert.ok(applyVer.results[0].comment.acceptedAt);
    assert.equal(applyVer.results[0].comment.acceptedBy, "AI (Reviewer)");
    assert.equal(applyVer.results[0].verification.isIndependent, true);

    const roundAfterHandback = await (await fetch(`${baseUrl}/api/rounds/${round1.id}`)).json();
    assert.equal(roundAfterHandback.round.status, "handed_back");

    // Because round1 is handed_back, #2 can now be submitted into round #2!
    const round2 = (
      await (
        await fetch(`${baseUrl}/api/pages/${pageId}/rounds`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ actor: "Alex", actorType: "human" }),
        })
      ).json()
    ).round;
    assert.equal(round2.number, 2);
    assert.deepEqual(round2.commentIds, [c2.id]);

    // `rounds check` on round #1 exits 1 (question still open) and produces readable markdown
    const checkR1 = runCli(["rounds", "check", round1.id], { allowFail: true });
    assert.equal(checkR1.status, 1);
    assert.match(checkR1.stdout, /Question \(needs human\)/);

    // Human resolves #2 -> round #2 completes and `rounds check` exits 0!
    await fetch(`${baseUrl}/api/comments/${c2.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "resolved", actor: "Alex", actorType: "human" }),
    });
    const checkAllDone = runCli(["rounds", "check", round1.id, "--json"], { json: true });
    assert.equal(checkAllDone.status, 0);
    assert.equal(checkAllDone.json.allResolved, true);
  });

  it("supports repeat feedback ('Raised before'), archive/restore/permanent delete, unidentified API writes, and public URL config", async () => {
    const upOld = runCli(
      ["upload", pngBlue, "--project", "LinksApp", "--page", "page-a", "--slot", "s1", "--json"],
      { json: true }
    ).json;
    runCli(
      ["upload", pngGreen, "--project", "LinksApp", "--page", "page-b", "--slot", "s2", "--json"],
      { json: true }
    );

    // 1. Unidentified API write must NOT be recorded as "You"/"human" and must obey AI resolve gate
    const unidCreate = await (
      await fetch(`${baseUrl}/api/pages/${upOld.page.id}/comments`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ x: 20, y: 20, body: "Unidentified API pin" }),
      })
    ).json();
    assert.equal(unidCreate.comment.authorType, "ai");
    assert.notEqual(unidCreate.comment.author, "You");

    const unidResolve = await fetch(`${baseUrl}/api/comments/${unidCreate.comment.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "resolved" }),
    });
    assert.equal(unidResolve.status, 409);

    // Human resolves earlier comment on page-a
    await fetch(`${baseUrl}/api/comments/${unidCreate.comment.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "resolved", actor: "Alex", actorType: "human" }),
    });

    // 2. Repeat feedback: create comment on page-b linked to earlier comment on page-a -> reopens earlier comment!
    const linked = runCli(
      [
        "comments", "add", "--project", "LinksApp", "--page", "page-b",
        "--x", "40", "--y", "40",
        "--body", "This spacing bug regressed again",
        "--raised-before", unidCreate.comment.id,
        "--author", "Alex", "--actor-type", "human", "--json",
      ],
      { json: true }
    ).json.comment;
    assert.equal(linked.raisedBeforeCommentId, unidCreate.comment.id);
    assert.equal(linked.raisedBefore.id, unidCreate.comment.id);

    const earlierAfterLink = await (await fetch(`${baseUrl}/api/comments/${unidCreate.comment.id}`)).json();
    assert.equal(earlierAfterLink.comment.status, "open", "Linking raised-before must reopen resolved earlier comment");
    assert.equal(earlierAfterLink.comment.raisedAgainBy.length, 1);
    assert.equal(earlierAfterLink.comment.raisedAgainBy[0].id, linked.id);

    // 3. Archive page-a, verify hidden from normal list, reject upload into archived page ID, allow slug reuse, restore with disambiguation, permanent delete
    const archRes = runCli(["page", "delete", "--project", "LinksApp", "--page", "page-a", "--json"], { json: true }).json;
    assert.equal(archRes.archived, true);

    const activeList = runCli(["page", "list", "--project", "LinksApp", "--json"], { json: true }).json;
    assert.ok(!activeList.pages.some((p) => p.id === upOld.page.id));
    const archivedList = runCli(["page", "list", "--project", "LinksApp", "--archived", "--json"], { json: true }).json;
    assert.ok(archivedList.pages.some((p) => p.id === upOld.page.id));

    // Direct upload to archived page ID is rejected (409)
    const uploadToArchived = await fetch(`${baseUrl}/api/pages/${upOld.page.id}/items/upload`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        dataBase64: fs.readFileSync(pngYellow).toString("base64"),
        filename: "yellow.png",
        actor: "AI",
        actorType: "ai",
      }),
    });
    assert.equal(uploadToArchived.status, 409);

    // Slug reuse creates a brand new active page without touching the archived page
    const reused = runCli(
      ["upload", pngYellow, "--project", "LinksApp", "--page", "page-a", "--slot", "fresh", "--json"],
      { json: true }
    ).json;
    assert.notEqual(reused.page.id, upOld.page.id);

    // Permanent delete on active page is refused (409)
    const permActive = await fetch(`${baseUrl}/api/pages/${reused.page.id}?permanent=1`, { method: "DELETE" });
    assert.equal(permActive.status, 409);

    // Restore archived page-a -> auto-renames slug cleanly since "page-a" is now taken, comments preserved!
    const restored = runCli(["page", "restore", upOld.page.id, "--json"], { json: true }).json;
    assert.equal(restored.page.archivedAt, null);
    assert.ok(restored.renamedSlug, "Should disambiguate slug when original slug is taken");
    const restoredComments = await (await fetch(`${baseUrl}/api/pages/${upOld.page.id}/comments`)).json();
    assert.equal(restoredComments.comments.length, 1);

    // Archive again and permanently delete
    runCli(["page", "archive", upOld.page.id]);
    const permRes = runCli(["page", "delete", upOld.page.id, "--permanent", "--json"], { json: true }).json;
    assert.equal(permRes.permanent, true);
    assert.equal((await fetch(`${baseUrl}/api/pages/${upOld.page.id}`)).status, 404);

    // 4. Public URL config (persisted + env var + http/https validation)
    const badUrl = runCli(["config", "set", "public-url", "javascript:alert(1)"], { allowFail: true });
    assert.notEqual(badUrl.status, 0);

    runCli(["config", "set", "public-url", "https://pin.example.com:8443/"]);
    const upPublic = runCli(
      ["upload", pngPurple, "--project", "LinksApp", "--page", "page-b", "--slot", "s3", "--json"],
      { json: true }
    ).json;
    assert.ok(upPublic.url.startsWith("https://pin.example.com:8443/p/"), `Expected public URL, got ${upPublic.url}`);

    // Env var overrides persisted public-url
    const upEnv = runCli(
      ["page", "list", "--project", "LinksApp"],
      { env: { PINBOARD_PUBLIC_URL: "http://env-host.local:9000" } }
    ).stdout;
    assert.match(upEnv, /http:\/\/env-host\.local:9000\/p\//);

    runCli(["config", "unset", "public-url"]);
  });

  it("migrates an old-schema SQLite database safely and marks pre-existing resolved comments as accepted", async () => {
    const legacyHome = path.join(tmpDir, "legacy-home");
    fs.mkdirSync(legacyHome, { recursive: true });
    const legacyDbPath = path.join(legacyHome, "pinboard.db");

    // Create a genuine old-schema DB (matching b4bd6e4 before our migrations)
    const raw = new DatabaseSync(legacyDbPath);
    raw.exec(`
      CREATE TABLE projects (
        id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
        repo_path TEXT, description TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE pages (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, parent_id TEXT,
        slug TEXT NOT NULL, title TEXT NOT NULL, description TEXT,
        sort_order INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX idx_pages_project_parent_slug ON pages(project_id, COALESCE(parent_id, ''), slug);
      CREATE TABLE sections (
        id TEXT PRIMARY KEY, page_id TEXT NOT NULL, slug TEXT NOT NULL, title TEXT NOT NULL,
        description TEXT, color TEXT NOT NULL DEFAULT '#2563EB',
        x REAL NOT NULL DEFAULT 0, y REAL NOT NULL DEFAULT 0,
        width REAL NOT NULL DEFAULT 900, height REAL NOT NULL DEFAULT 600,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE items (
        id TEXT PRIMARY KEY, page_id TEXT NOT NULL, section_id TEXT, slot_key TEXT,
        kind TEXT NOT NULL DEFAULT 'image', title TEXT NOT NULL, caption TEXT,
        source_path TEXT, badge TEXT, pair_group TEXT,
        x REAL NOT NULL DEFAULT 0, y REAL NOT NULL DEFAULT 0,
        width REAL NOT NULL DEFAULT 600, height REAL NOT NULL DEFAULT 420,
        current_revision_id TEXT, note_body TEXT, note_color TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE item_revisions (
        id TEXT PRIMARY KEY, item_id TEXT NOT NULL, version INTEGER NOT NULL,
        asset_filename TEXT NOT NULL, mime_type TEXT NOT NULL, byte_size INTEGER NOT NULL,
        natural_width INTEGER NOT NULL, natural_height INTEGER NOT NULL,
        label TEXT, uploaded_by TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE TABLE comments (
        id TEXT PRIMARY KEY, page_id TEXT NOT NULL, item_id TEXT, revision_id TEXT,
        number INTEGER NOT NULL, x REAL NOT NULL, y REAL NOT NULL,
        author TEXT NOT NULL, author_type TEXT NOT NULL DEFAULT 'human',
        body TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open',
        resolved_by TEXT, resolved_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE comment_replies (
        id TEXT PRIMARY KEY, comment_id TEXT NOT NULL, author TEXT NOT NULL,
        author_type TEXT NOT NULL DEFAULT 'human', body TEXT NOT NULL,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE comment_attachments (
        id TEXT PRIMARY KEY, comment_id TEXT NOT NULL, reply_id TEXT,
        asset_filename TEXT NOT NULL, original_name TEXT NOT NULL, mime_type TEXT NOT NULL,
        byte_size INTEGER NOT NULL, natural_width INTEGER NOT NULL, natural_height INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE history_events (
        id TEXT PRIMARY KEY, project_id TEXT, page_id TEXT, entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL, action TEXT NOT NULL, actor TEXT NOT NULL,
        actor_type TEXT NOT NULL DEFAULT 'human', summary TEXT NOT NULL,
        payload_json TEXT, created_at TEXT NOT NULL
      );
      CREATE TABLE revision_rounds (
        id TEXT PRIMARY KEY, page_id TEXT NOT NULL, number INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'submitted', comment_ids_json TEXT NOT NULL,
        submitted_by TEXT NOT NULL, submitted_at TEXT NOT NULL,
        claimed_by TEXT, claimed_at TEXT, completed_at TEXT
      );
      INSERT INTO projects VALUES ('proj_old', 'old-app', 'Old App', NULL, NULL, '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z');
      INSERT INTO pages VALUES ('page_old', 'proj_old', NULL, 'home', 'Home', NULL, 0, '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z');
      INSERT INTO comments VALUES ('cmt_resolved', 'page_old', NULL, NULL, 1, 10, 10, 'You', 'human', 'Old resolved', 'resolved', 'AI', '2025-01-02T00:00:00.000Z', '2025-01-01T00:00:00.000Z', '2025-01-02T00:00:00.000Z');
      INSERT INTO comments VALUES ('cmt_open', 'page_old', NULL, NULL, 2, 20, 20, 'You', 'human', 'Old open', 'open', NULL, NULL, '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z');
    `);
    raw.close();

    // Start bundled Pinboard server against legacyHome -> runs additive migrations
    const legacyPort = port + 50;
    const legacyEnv = { PINBOARD_HOME: legacyHome, PINBOARD_PORT: String(legacyPort) };
    runCli(["start"], { env: legacyEnv });
    try {
      const legacyUrl = `http://localhost:${legacyPort}`;
      const { comments } = await (await fetch(`${legacyUrl}/api/pages/page_old/comments`)).json();
      assert.equal(comments.length, 2);
      const oldResolved = comments.find((c) => c.id === "cmt_resolved");
      const oldOpen = comments.find((c) => c.id === "cmt_open");
      assert.ok(oldResolved?.acceptedAt, "Pre-existing resolved comment must be migrated as accepted");
      assert.equal(oldOpen?.acceptedAt, null, "Open comment must not be marked accepted");

      // Can archive old page and reuse its slug!
      runCli(["page", "archive", "page_old"], { env: legacyEnv });
      const created = runCli(
        ["page", "ensure", "--project", "old-app", "--page", "home", "--json"],
        { env: legacyEnv, json: true }
      ).json;
      assert.notEqual(created.page.id, "page_old");
    } finally {
      runCli(["stop"], { env: legacyEnv, allowFail: true });
    }
  });

  it("draws visible pin/area markers on PNG and JPEG crops without hiding target, busts old cache, and generates multi-file overview PNG sheets", () => {
    const assetsDir = path.join(tmpDir, "crop-assets");
    const cropsDir = path.join(tmpDir, "crop-out");
    fs.mkdirSync(assetsDir, { recursive: true });
    fs.mkdirSync(cropsDir, { recursive: true });

    // PNG crop with pin marker
    const solidPngName = "solid-blue.png";
    fs.writeFileSync(path.join(assetsDir, solidPngName), makeSolidPng(400, 300, 30, 80, 210));
    const pngPinCrop = resolveCommentCrop({
      assetsDir,
      cropsDir,
      assetFilename: solidPngName,
      mimeType: "image/png",
      naturalWidth: 400,
      naturalHeight: 300,
      x: 50,
      y: 50,
    });
    assert.ok(pngPinCrop.cropFilePath && path.basename(pngPinCrop.cropFilePath).startsWith("crop-m2-"));
    const decodedPin = decodePngToRgba(fs.readFileSync(pngPinCrop.cropFilePath));
    assert.ok(decodedPin);
    const pinLocalX = 200 - pngPinCrop.cropBounds.x;
    const pinLocalY = 150 - pngPinCrop.cropBounds.y;
    // Center target pixel must remain original blue (unobscured!)
    const centerOff = (pinLocalY * decodedPin.width + pinLocalX) * 4;
    assert.ok(decodedPin.rgba[centerOff + 2] > 180 && decodedPin.rgba[centerOff] < 60, "Center target pixel must not be hidden");
    // Ring pixel at radius 13 must be red marker!
    const ringOff = (pinLocalY * decodedPin.width + (pinLocalX + 13)) * 4;
    assert.equal(decodedPin.rgba[ringOff], 239);
    assert.equal(decodedPin.rgba[ringOff + 1], 68);

    // JPEG crop with area box outline (using ffmpeg if available)
    const jpegPath = path.join(assetsDir, "solid-green.jpg");
    const ff = spawnSync("ffmpeg", ["-v", "error", "-y", "-i", pngGreen, jpegPath], { stdio: "ignore" });
    if (ff.status === 0 && fs.existsSync(jpegPath)) {
      const jpgAreaCrop = resolveCommentCrop({
        assetsDir,
        cropsDir,
        assetFilename: "solid-green.jpg",
        mimeType: "image/jpeg",
        naturalWidth: 400,
        naturalHeight: 300,
        x: 25,
        y: 25,
        width: 25,
        height: 25,
      });
      assert.ok(jpgAreaCrop.cropFilePath && fs.existsSync(jpgAreaCrop.cropFilePath));
      const decodedArea = decodePngToRgba(fs.readFileSync(jpgAreaCrop.cropFilePath));
      assert.ok(decodedArea);
      const boxX = 100 - jpgAreaCrop.cropBounds.x;
      const boxY = 75 - jpgAreaCrop.cropBounds.y;
      // Interior pixel must remain green (unobscured)
      const insideOff = ((boxY + 10) * decodedArea.width + (boxX + 10)) * 4;
      assert.ok(decodedArea.rgba[insideOff + 1] > 140, "Area box interior must remain unobscured");
      // Border pixel 1px outside top edge must be red
      const borderOff = ((boxY - 1) * decodedArea.width + (boxX + 10)) * 4;
      assert.equal(decodedArea.rgba[borderOff], 239);
    }

    // Overview PNG sheets split into multiple files via CLI
    const upSheet = runCli(
      ["upload", pngBlue, "--project", "SheetApp", "--page", "many-pins", "--slot", "main", "--json"],
      { json: true }
    ).json;
    const itemId = upSheet.items[0].id;
    for (let i = 1; i <= 5; i++) {
      runCli([
        "comments", "add", "--project", "SheetApp", "--page", "many-pins",
        "--item", itemId, "--x", String(15 * i), "--y", String(15 * i),
        "--body", `Pin #${i}`, "--author", "Alex", "--actor-type", "human",
      ]);
    }
    const sheetsOutDir = path.join(tmpDir, "exported-sheets");
    const sheetRes = runCli(
      [
        "rounds", "sheet", "--project", "SheetApp", "--page", "many-pins",
        "--max-per-sheet", "2", "--out-dir", sheetsOutDir, "--json",
      ],
      { json: true }
    ).json;
    assert.equal(sheetRes.sheetPaths.length, 3, "5 comments with max-per-sheet=2 should produce 3 numbered sheets");
    for (const sp of sheetRes.sheetPaths) {
      assert.ok(fs.existsSync(sp), `Overview sheet should exist: ${sp}`);
      const dec = decodePngToRgba(fs.readFileSync(sp));
      assert.ok(dec && dec.width > 600 && dec.height > 200);
    }
  });

  it("enforces review-hardening rules 1-10: human-only accept/edit/delete/clear, reply & pin staleness, cascade guards, idempotent re-resolve, handed_back completion, cross-slot identical evidence, and archived evidence rejection", async () => {
    const upA = runCli(
      ["upload", pngBlue, "--project", "HardApp", "--page", "review-rules", "--slot", "slot-a", "--title", "Slot A", "--json"],
      { json: true }
    ).json;
    const upB = runCli(
      ["upload", pngPurple, "--project", "HardApp", "--page", "review-rules", "--slot", "slot-b", "--title", "Slot B", "--json"],
      { json: true }
    ).json;
    const pageId = upA.page.id;
    const projectId = upA.project.id;
    const itemA = upA.items[0];
    const itemB = upB.items[0];

    // Human creates comment #1 (appliesEverywhere) on slot-a
    const c1 = (
      await (
        await fetch(`${baseUrl}/api/pages/${pageId}/comments`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            itemId: itemA.id,
            x: 30,
            y: 30,
            body: "Human original feedback",
            appliesEverywhere: true,
            author: "Alex",
            authorType: "human",
          }),
        })
      ).json()
    ).comment;

    // Human adds a reply
    const humanRep = (
      await (
        await fetch(`${baseUrl}/api/comments/${c1.id}/replies`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ body: "Human follow-up detail", author: "Alex", authorType: "human" }),
        })
      ).json()
    ).reply;

    // AI creates its own comment #2 (no human replies) and #3 (with human reply)
    const cAiSolo = runCli(
      ["comments", "add", "--project", "HardApp", "--page", "review-rules", "--x", "10", "--y", "10", "--body", "AI solo note", "--author", "AI (Bot)", "--json"],
      { json: true }
    ).json.comment;
    const cAiWithHumanReply = runCli(
      ["comments", "add", "--project", "HardApp", "--page", "review-rules", "--x", "15", "--y", "15", "--body", "AI note", "--author", "AI (Bot)", "--json"],
      { json: true }
    ).json.comment;
    await fetch(`${baseUrl}/api/comments/${cAiWithHumanReply.id}/replies`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ body: "Human replied here", author: "Alex", authorType: "human" }),
    });

    // (2) Non-human cannot delete human comment (API + CLI), nor AI comment with human reply, nor human reply; CAN delete own solo comment
    const aiDelHumanApi = await fetch(`${baseUrl}/api/comments/${c1.id}`, {
      method: "DELETE",
      headers: { "X-Pinboard-Actor": "AI (Bot)", "X-Pinboard-Actor-Type": "ai" },
    });
    assert.equal(aiDelHumanApi.status, 403);
    const aiDelHumanCli = runCli(["comments", "delete", c1.id, "--author", "AI (Bot)"], { allowFail: true });
    assert.notEqual(aiDelHumanCli.status, 0);
    assert.match(aiDelHumanCli.stderr, /outcome|reply/i);
    assert.equal((await fetch(`${baseUrl}/api/comments/${c1.id}`)).status, 200, "Human comment must remain intact");

    const aiDelThreadWithHuman = await fetch(`${baseUrl}/api/comments/${cAiWithHumanReply.id}`, {
      method: "DELETE",
      headers: { "X-Pinboard-Actor": "AI (Bot)", "X-Pinboard-Actor-Type": "ai" },
    });
    assert.equal(aiDelThreadWithHuman.status, 403);
    assert.equal((await fetch(`${baseUrl}/api/comments/${cAiWithHumanReply.id}`)).status, 200);

    const aiDelHumanReply = await fetch(`${baseUrl}/api/replies/${humanRep.id}`, {
      method: "DELETE",
      headers: { "X-Pinboard-Actor": "AI (Bot)", "X-Pinboard-Actor-Type": "ai" },
    });
    assert.equal(aiDelHumanReply.status, 403);

    // AI CAN delete its own comment with no human replies
    const aiDelOwn = runCli(["comments", "delete", cAiSolo.id, "--author", "AI (Bot)", "--json"], { json: true });
    assert.equal(aiDelOwn.status, 0);

    // (3) Non-human cannot edit human comment body (API + CLI) or human reply body
    const aiEditCommentApi = await fetch(`${baseUrl}/api/comments/${c1.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ body: "Rewritten by AI", actor: "AI (Bot)", actorType: "ai" }),
    });
    assert.equal(aiEditCommentApi.status, 403);
    const aiEditCommentCli = runCli(
      ["comments", "edit", c1.id, "--body", "Rewritten by CLI", "--author", "AI (Bot)"],
      { allowFail: true }
    );
    assert.notEqual(aiEditCommentCli.status, 0);
    assert.match(aiEditCommentCli.stderr, /reply|outcome/i);
    assert.equal((await (await fetch(`${baseUrl}/api/comments/${c1.id}`)).json()).comment.body, "Human original feedback");

    const aiEditHumanReply = await fetch(`${baseUrl}/api/replies/${humanRep.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ body: "Tampered reply", actor: "AI (Bot)", actorType: "ai" }),
    });
    assert.equal(aiEditHumanReply.status, 403);
    const c1AfterEditFail = (await (await fetch(`${baseUrl}/api/comments/${c1.id}`)).json()).comment;
    assert.equal(c1AfterEditFail.replies.find((r) => r.id === humanRep.id).body, "Human follow-up detail");

    // (4) Non-human cannot clear appliesEverywhere on a comment
    const aiClearEverywhere = await fetch(`${baseUrl}/api/comments/${c1.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ appliesEverywhere: false, actor: "AI (Bot)", actorType: "ai" }),
    });
    assert.equal(aiClearEverywhere.status, 403);
    assert.equal((await (await fetch(`${baseUrl}/api/comments/${c1.id}`)).json()).comment.appliesEverywhere, true);

    // (6) Non-human cannot cascade-delete item/project/page containing human feedback
    const aiDelItem = await fetch(`${baseUrl}/api/items/${itemA.id}`, {
      method: "DELETE",
      headers: { "X-Pinboard-Actor": "AI (Bot)", "X-Pinboard-Actor-Type": "ai" },
    });
    assert.equal(aiDelItem.status, 403);
    assert.match((await aiDelItem.json()).error, /pinboard item archive/i);
    assert.equal((await fetch(`${baseUrl}/api/comments/${c1.id}`)).status, 200);

    const aiDelProject = await fetch(`${baseUrl}/api/projects/${projectId}`, {
      method: "DELETE",
      headers: { "X-Pinboard-Actor": "AI (Bot)", "X-Pinboard-Actor-Type": "ai" },
    });
    assert.equal(aiDelProject.status, 403);

    // (9) Cross-slot identical-content re-upload rejected, while legitimate revert to older version is allowed
    // Upload green then purple to slot-b (pre-comment slot-b was purple; now after comment slot-b gets green, then re-uploads purple!)
    const upBGreen = runCli(
      ["upload", pngGreen, "--project", "HardApp", "--page", "review-rules", "--slot", "slot-b", "--json"],
      { json: true }
    ).json;
    const slotBGreenRevId = upBGreen.items[0].revisions[1].id;
    const upBPurpleAgain = runCli(
      ["upload", pngPurple, "--project", "HardApp", "--page", "review-rules", "--slot", "slot-b", "--json"],
      { json: true }
    ).json;
    const slotBPurpleAgainRevId = upBPurpleAgain.items[0].revisions[2].id;
    // slot-b's pre-comment latest revision was purple -> re-uploading purple on slot-b is identical to slot-b's pre-comment revision -> 409!
    const crossSlotIdentical = await fetch(`${baseUrl}/api/comments/${c1.id}/outcomes`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        outcome: "done",
        explanation: "Trying identical pre-comment hash on another slot",
        evidenceRevisionId: slotBPurpleAgainRevId,
        slotsChecked: ["slot-a", "slot-b"],
        author: "AI (Bot)",
        actorType: "ai",
      }),
    });
    assert.equal(crossSlotIdentical.status, 409);
    assert.match((await crossSlotIdentical.json()).error, /identical content/i);

    // Legitimate revert: comment on slot-b green (v2), then revert to purple (v3 == v1 != v2) -> ALLOWED!
    const cOnGreen = (
      await (
        await fetch(`${baseUrl}/api/pages/${pageId}/comments`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            itemId: itemB.id,
            revisionId: slotBGreenRevId,
            x: 50,
            y: 50,
            body: "Revert green back to purple",
            author: "Alex",
            authorType: "human",
          }),
        })
      ).json()
    ).comment;
    // Upload yellow then purple so purple is created AFTER cOnGreen
    runCli(["upload", pngYellow, "--project", "HardApp", "--page", "review-rules", "--slot", "slot-b", "--json"], { json: true });
    const upBRevert = runCli(
      ["upload", pngPurple, "--project", "HardApp", "--page", "review-rules", "--slot", "slot-b", "--json"],
      { json: true }
    ).json;
    const revertRevId = upBRevert.items[0].revisions[upBRevert.items[0].revisions.length - 1].id;
    const revertOutcome = await fetch(`${baseUrl}/api/comments/${cOnGreen.id}/outcomes`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        outcome: "done",
        explanation: "Reverted to purple as requested",
        evidenceRevisionId: revertRevId,
        author: "AI (Bot)",
        actorType: "ai",
      }),
    });
    assert.equal(revertOutcome.status, 201, "Legitimate revert to an older version must be allowed as evidence");

    // (10) evidenceRevisionId on an archived item is rejected (409)
    const upArchSlot = runCli(
      ["upload", pngYellow, "--project", "HardApp", "--page", "review-rules", "--slot", "retired-slot", "--json"],
      { json: true }
    ).json;
    const archRevId = upArchSlot.items[0].revisions[0].id;
    runCli(["item", "archive", "--project", "HardApp", "--page", "review-rules", "--slot", "retired-slot"]);
    const archivedEvRes = await fetch(`${baseUrl}/api/comments/${c1.id}/outcomes`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        outcome: "done",
        explanation: "Citing archived item",
        evidenceRevisionId: archRevId,
        slotsChecked: ["slot-a", "slot-b"],
        author: "AI (Bot)",
        actorType: "ai",
      }),
    });
    assert.equal(archivedEvRes.status, 409);
    assert.match((await archivedEvRes.json()).error, /archived item/i);

    // (5) Staleness on human reply edit, human reply delete, and human pin move/area change
    const upA2 = runCli(
      ["upload", pngGreen, "--project", "HardApp", "--page", "review-rules", "--slot", "slot-a", "--json"],
      { json: true }
    ).json;
    const a2RevId = upA2.items[0].revisions[1].id;
    const recordFreshPass = async (reviewer = "AI (Verifier)") => {
      assert.equal(
        (
          await fetch(`${baseUrl}/api/comments/${c1.id}/outcomes`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              outcome: "done",
              explanation: "Fixed on slot-a and verified slot-b",
              evidenceRevisionId: a2RevId,
              slotsChecked: ["slot-a", "slot-b"],
              author: "AI (Coder)",
              actorType: "ai",
            }),
          })
        ).status,
        201
      );
      assert.equal(
        (
          await fetch(`${baseUrl}/api/comments/${c1.id}/verifications`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              verdict: "pass",
              resolve: false,
              observation: "Verified in crop",
              evidenceRevisionId: a2RevId,
              author: reviewer,
              actorType: "ai",
            }),
          })
        ).status,
        201
      );
    };

    // 5a. Human edits existing reply -> stale -> AI resolve refused (409)
    await recordFreshPass();
    assert.equal(
      (
        await fetch(`${baseUrl}/api/replies/${humanRep.id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ body: "Human edited follow-up", actor: "Alex", actorType: "human" }),
        })
      ).status,
      200
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/comments/${c1.id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ status: "resolved", actor: "AI (Coder)", actorType: "ai" }),
        })
      ).status,
      409
    );

    // 5b. Human deletes reply -> stale -> AI resolve refused (409)
    await recordFreshPass();
    assert.equal(
      (
        await fetch(`${baseUrl}/api/replies/${humanRep.id}`, {
          method: "DELETE",
          headers: { "X-Pinboard-Actor": "Alex", "X-Pinboard-Actor-Type": "human" },
        })
      ).status,
      200
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/comments/${c1.id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ status: "resolved", actor: "AI (Coder)", actorType: "ai" }),
        })
      ).status,
      409
    );

    // 5c. Human moves pin / changes area -> stale -> AI resolve refused (409)
    await recordFreshPass();
    assert.equal(
      (
        await fetch(`${baseUrl}/api/comments/${c1.id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ x: 42, y: 48, actor: "Alex", actorType: "human" }),
        })
      ).status,
      200
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/comments/${c1.id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ status: "resolved", actor: "AI (Coder)", actorType: "ai" }),
        })
      ).status,
      409
    );

    // (1) & (7) AI resolves c1; AI cannot accept (403); human accepts; AI re-sending resolve or reply --resolve leaves resolvedBy & acceptedAt untouched!
    await recordFreshPass("AI (Coder)");
    assert.equal(
      (
        await fetch(`${baseUrl}/api/comments/${c1.id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ status: "resolved", actor: "AI (Coder)", actorType: "ai" }),
        })
      ).status,
      200
    );

    const aiAcceptSingle = await fetch(`${baseUrl}/api/comments/${c1.id}/accept`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ actor: "AI (Coder)", actorType: "ai" }),
    });
    assert.equal(aiAcceptSingle.status, 403);

    const aiAcceptAll = await fetch(`${baseUrl}/api/pages/${pageId}/comments/accept-all`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ actor: "AI (Coder)", actorType: "ai" }),
    });
    assert.equal(aiAcceptAll.status, 403);
    assert.equal((await (await fetch(`${baseUrl}/api/comments/${c1.id}`)).json()).comment.acceptedAt, null);

    // Human accepts
    const humanAcc = (
      await (
        await fetch(`${baseUrl}/api/comments/${c1.id}/accept`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ actor: "Alex", actorType: "human" }),
        })
      ).json()
    ).comment;
    assert.ok(humanAcc.acceptedAt);
    const origResolvedBy = humanAcc.resolvedBy;
    const origAcceptedAt = humanAcc.acceptedAt;

    // AI re-sends resolve and reply --resolve -> must leave resolvedBy & acceptedAt untouched!
    runCli(["comments", "resolve", c1.id, "--author", "AI (OtherBot)"]);
    runCli(["comments", "reply", c1.id, "--body", "Extra note", "--resolve", "--author", "AI (OtherBot)"]);
    const afterReResolve = (await (await fetch(`${baseUrl}/api/comments/${c1.id}`)).json()).comment;
    assert.equal(afterReResolve.resolvedBy, origResolvedBy);
    assert.equal(afterReResolve.acceptedAt, origAcceptedAt);

    // (8) handed_back round transitions to completed once its remaining comments are later resolved
    const cHand = (
      await (
        await fetch(`${baseUrl}/api/pages/${pageId}/comments`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ x: 60, y: 60, body: "Needs clarification", author: "Alex", authorType: "human" }),
        })
      ).json()
    ).comment;
    const hbRound = (
      await (
        await fetch(`${baseUrl}/api/pages/${pageId}/rounds`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ commentIds: [cHand.id], actor: "Alex", actorType: "human" }),
        })
      ).json()
    ).round;
    runCli(["rounds", "claim", "--project", "HardApp", "--page", "review-rules", "--author", "AI (Bot)"]);
    await fetch(`${baseUrl}/api/comments/${cHand.id}/outcomes`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ outcome: "question", explanation: "Clarify spacing?", author: "AI (Bot)", actorType: "ai" }),
    });
    assert.equal((await (await fetch(`${baseUrl}/api/rounds/${hbRound.id}`)).json()).round.status, "handed_back");

    // Human resolves cHand -> handed_back round must now become completed!
    await fetch(`${baseUrl}/api/comments/${cHand.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "resolved", actor: "Alex", actorType: "human" }),
    });
    assert.equal((await (await fetch(`${baseUrl}/api/rounds/${hbRound.id}`)).json()).round.status, "completed");
  });
});
