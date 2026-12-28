import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const cliBin = path.join(repoRoot, "bin", "pinboard.mjs");

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
    srv.on("error", reject);
  });
}

function makeSolidPng(width, height, colorAtRow) {
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const [r, g, b] = colorAtRow(y);
    const off = y * (stride + 1);
    raw[off] = 0;
    for (let x = 0; x < width; x++) {
      raw[off + 1 + x * 3] = r;
      raw[off + 1 + x * 3 + 1] = g;
      raw[off + 1 + x * 3 + 2] = b;
    }
  }
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2; // RGB
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type, "ascii");
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(Buffer.concat([t, data])) >>> 0, 0);
    return Buffer.concat([len, t, data, crc]);
  };
  return Buffer.concat([
    sig,
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function makeSolidJpeg(width, height, colorAtBlock) {
  const seg = (marker, payload) => {
    const out = Buffer.alloc(4 + payload.length);
    out[0] = 0xff;
    out[1] = marker;
    out.writeUInt16BE(payload.length + 2, 2);
    payload.copy(out, 4);
    return out;
  };
  const dqt = Buffer.alloc(65, 1);
  dqt[0] = 0;
  const sof = Buffer.alloc(15);
  sof[0] = 8;
  sof.writeUInt16BE(height, 1);
  sof.writeUInt16BE(width, 3);
  sof[5] = 3;
  for (let c = 0; c < 3; c++) {
    sof[6 + c * 3] = c + 1;
    sof[7 + c * 3] = 0x11;
    sof[8 + c * 3] = 0;
  }
  const dcCounts = Buffer.alloc(16, 0);
  dcCounts[3] = 12;
  const dcVals = Buffer.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  const dhtDc = Buffer.concat([Buffer.from([0x00]), dcCounts, dcVals]);
  const acCounts = Buffer.alloc(16, 0);
  acCounts[0] = 1;
  const dhtAc = Buffer.concat([Buffer.from([0x10]), acCounts, Buffer.from([0x00])]);
  const sos = Buffer.from([3, 1, 0x00, 2, 0x00, 3, 0x00, 0, 63, 0]);

  const bytes = [];
  let bitBuf = 0;
  let bitCnt = 0;
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) {
      bitBuf = (bitBuf << 1) | ((val >>> i) & 1);
      bitCnt++;
      if (bitCnt === 8) {
        bytes.push(bitBuf);
        if (bitBuf === 0xff) bytes.push(0x00);
        bitBuf = 0;
        bitCnt = 0;
      }
    }
  };
  const encodeDiff = (diff) => {
    if (diff === 0) {
      pushBits(0, 4);
      return;
    }
    const abs = Math.abs(diff);
    let cat = 0;
    let tmp = abs;
    while (tmp > 0) {
      cat++;
      tmp >>= 1;
    }
    pushBits(cat, 4);
    const amp = diff > 0 ? diff : diff + ((1 << cat) - 1);
    pushBits(amp, cat);
  };

  const bw = Math.ceil(width / 8);
  const bh = Math.ceil(height / 8);
  const pred = [0, 0, 0];
  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      const [r, g, b] = colorAtBlock(bx, by);
      const Y = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
      const Cb = Math.round(128 - 0.168736 * r - 0.331264 * g + 0.5 * b);
      const Cr = Math.round(128 + 0.5 * r - 0.418688 * g - 0.081312 * b);
      const comps = [Y, Cb, Cr];
      for (let c = 0; c < 3; c++) {
        const dc = (comps[c] - 128) * 8;
        encodeDiff(dc - pred[c]);
        pred[c] = dc;
        pushBits(0, 1);
      }
    }
  }
  if (bitCnt > 0) {
    bitBuf = (bitBuf << (8 - bitCnt)) | ((1 << (8 - bitCnt)) - 1);
    bytes.push(bitBuf);
    if (bitBuf === 0xff) bytes.push(0x00);
  }

  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    seg(0xdb, dqt),
    seg(0xc0, sof),
    seg(0xc4, dhtDc),
    seg(0xc4, dhtAc),
    seg(0xda, sos),
    Buffer.from(bytes),
    Buffer.from([0xff, 0xd9]),
  ]);
}

function readCenterRgbFromPngFile(pngPath) {
  const buf = fs.readFileSync(pngPath);
  const w = buf.readUInt32BE(16);
  const h = buf.readUInt32BE(20);
  let off = 8;
  const idatParts = [];
  while (off + 12 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString("ascii", off + 4, off + 8);
    if (type === "IDAT") idatParts.push(buf.subarray(off + 8, off + 8 + len));
    off += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idatParts));
  const cy = Math.floor(h / 2);
  const cx = Math.floor(w / 2);
  const rowOff = cy * (w * 3 + 1) + 1 + cx * 3;
  return { width: w, height: h, rgb: [raw[rowOff], raw[rowOff + 1], raw[rowOff + 2]] };
}

function boxesOverlap(a, b) {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

describe("Issues #8, #9, and #10 end-to-end regressions", () => {
  let tmpRoot;
  let pinboardHome;
  let fakeRepo;
  let port;
  let baseUrl;

  const runCli = (args, cwd = fakeRepo) => {
    const stdout = execFileSync(process.execPath, [cliBin, ...args], {
      cwd,
      env: {
        ...process.env,
        PINBOARD_HOME: pinboardHome,
        PINBOARD_PORT: String(port),
      },
      encoding: "utf8",
    });
    return stdout.trim();
  };

  const runJson = (args, cwd = fakeRepo) => JSON.parse(runCli([...args, "--json"], cwd));

  before(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pinboard-issues-8-10-"));
    pinboardHome = path.join(tmpRoot, "home");
    fakeRepo = path.join(tmpRoot, "storefront-repo");
    fs.mkdirSync(fakeRepo, { recursive: true });
    execFileSync("git", ["init"], { cwd: fakeRepo, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "dev@example.com"], { cwd: fakeRepo });
    execFileSync("git", ["config", "user.name", "Dev"], { cwd: fakeRepo });
    fs.writeFileSync(path.join(fakeRepo, "README.md"), "# Storefront\n");
    execFileSync("git", ["add", "."], { cwd: fakeRepo });
    execFileSync("git", ["commit", "-m", "init"], { cwd: fakeRepo, stdio: "ignore" });

    port = await getFreePort();
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(() => {
    try {
      runCli(["stop"]);
    } catch {
      // ignore if already stopped
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("Issue #8: generates JPEG and PNG crops for edge pins, area boxes, cached crops, old revisions, and reports bounds + reason on decode failure", () => {
    // Tall 640x1600 screenshot with 3 horizontal bands: top=red, mid=green, bottom=blue
    const bandColor = (y) => (y < 533 ? [220, 40, 40] : y < 1066 ? [40, 195, 60] : [45, 75, 225]);
    const tallPngPath = path.join(tmpRoot, "tall-v1.png");
    const tallJpgPath = path.join(tmpRoot, "tall-v1.jpg");
    fs.writeFileSync(tallPngPath, makeSolidPng(640, 1600, bandColor));
    fs.writeFileSync(tallJpgPath, makeSolidJpeg(640, 1600, (_bx, by) => bandColor(by * 8)));

    // v2 images with distinct yellow color so we can prove old v1 pins still crop v1!
    const v2PngPath = path.join(tmpRoot, "tall-v2.png");
    const v2JpgPath = path.join(tmpRoot, "tall-v2.jpg");
    fs.writeFileSync(v2PngPath, makeSolidPng(640, 1600, () => [230, 215, 35]));
    fs.writeFileSync(v2JpgPath, makeSolidJpeg(640, 1600, () => [230, 215, 35]));

    const upPng = runJson([
      "upload",
      tallPngPath,
      "--page",
      "issue-8-mixed",
      "--section",
      "Mixed Formats",
      "--title",
      "Tall Screen PNG",
      "--slot",
      "tall-png",
      "--group",
      "tall-pair",
    ]);
    const upJpg = runJson([
      "upload",
      tallJpgPath,
      "--page",
      "issue-8-mixed",
      "--section",
      "Mixed Formats",
      "--title",
      "Tall Screen JPEG",
      "--slot",
      "tall-jpg",
      "--group",
      "tall-pair",
    ]);
    const pngItem = upPng.items[0];
    const jpgItem = upJpg.items[0];

    // Place edge pin (top-left), bottom-right edge pin, and area selection on BOTH PNG and JPEG
    for (const item of [pngItem, jpgItem]) {
      runJson([
        "comments",
        "add",
        "--page",
        "issue-8-mixed",
        "--item",
        item.id,
        "--x",
        "2",
        "--y",
        "2",
        "--body",
        "Top-left edge pin",
      ]);
      runJson([
        "comments",
        "add",
        "--page",
        "issue-8-mixed",
        "--item",
        item.id,
        "--x",
        "98",
        "--y",
        "98",
        "--body",
        "Bottom-right edge pin",
      ]);
      runJson([
        "comments",
        "add",
        "--page",
        "issue-8-mixed",
        "--item",
        item.id,
        "--x",
        "25",
        "--y",
        "45",
        "--width",
        "30",
        "--height",
        "10",
        "--body",
        "Middle area highlight",
      ]);
    }

    const firstList = runJson(["comments", "list", "--page", "issue-8-mixed", "--status", "open"]);
    assert.equal(firstList.comments.length, 6);

    for (const c of firstList.comments) {
      assert.ok(c.cropFilePath && fs.existsSync(c.cropFilePath), `Expected cropFilePath for ${c.itemTitle}: ${c.body}`);
      assert.ok(c.cropBounds && c.cropBounds.width > 0 && c.cropBounds.height > 0);
      assert.equal(c.cropUnavailableReason, null);
      const sampled = readCenterRgbFromPngFile(c.cropFilePath);
      if (c.body === "Top-left edge pin") {
        assert.deepEqual(c.cropBounds, { x: 0, y: 0, width: 480, height: 480 });
        assert.ok(sampled.rgb[0] > 190 && sampled.rgb[1] < 80, `Expected red band, got ${sampled.rgb}`);
      } else if (c.body === "Bottom-right edge pin") {
        assert.deepEqual(c.cropBounds, { x: 160, y: 1120, width: 480, height: 480 });
        assert.ok(sampled.rgb[2] > 190 && sampled.rgb[0] < 80, `Expected blue band, got ${sampled.rgb}`);
      } else if (c.body === "Middle area highlight") {
        assert.ok(sampled.rgb[1] > 165 && sampled.rgb[0] < 80, `Expected green band, got ${sampled.rgb}`);
      }
    }

    // Re-listing reuses cached crop files without regenerating
    const mtimeBefore = new Map(firstList.comments.map((c) => [c.id, fs.statSync(c.cropFilePath).mtimeMs]));
    const secondList = runJson(["comments", "list", "--page", "issue-8-mixed", "--status", "open"]);
    for (const c of secondList.comments) {
      assert.equal(fs.statSync(c.cropFilePath).mtimeMs, mtimeBefore.get(c.id), "Expected cached crop reuse");
    }

    // Stack v2 with swapped formats (JPEG on PNG slot, PNG on JPEG slot) -> old pins keep v1 crops & v1 revision metadata!
    runJson(["upload", v2JpgPath, "--page", "issue-8-mixed", "--slot", "tall-png", "--revision-label", "v2 jpeg"]);
    runJson(["upload", v2PngPath, "--page", "issue-8-mixed", "--slot", "tall-jpg", "--revision-label", "v2 png"]);

    // Add a v2 comment on the JPEG-revised slot
    const v2Comment = runJson([
      "comments",
      "add",
      "--page",
      "issue-8-mixed",
      "--item",
      pngItem.id,
      "--x",
      "50",
      "--y",
      "50",
      "--body",
      "v2 JPEG check",
    ]);
    assert.ok(v2Comment.comment.cropFilePath && fs.existsSync(v2Comment.comment.cropFilePath));
    const v2Pixel = readCenterRgbFromPngFile(v2Comment.comment.cropFilePath);
    assert.ok(v2Pixel.rgb[0] > 200 && v2Pixel.rgb[1] > 190 && v2Pixel.rgb[2] < 70, `Expected yellow v2, got ${v2Pixel.rgb}`);

    const afterV2List = runJson(["comments", "list", "--page", "issue-8-mixed", "--status", "open"]);
    const oldJpgPin = afterV2List.comments.find((c) => c.itemSlotKey === "tall-jpg" && c.body === "Top-left edge pin");
    assert.equal(oldJpgPin.pinnedRevisionVersion, 1);
    assert.equal(oldJpgPin.pinnedRevisionMimeType, "image/jpeg");
    assert.equal(oldJpgPin.currentRevisionVersion, 2);
    assert.equal(oldJpgPin.isOnCurrentRevision, false);
    assert.notEqual(oldJpgPin.pinnedRevisionId, oldJpgPin.currentRevisionId);
    const oldJpgPixel = readCenterRgbFromPngFile(oldJpgPin.cropFilePath);
    assert.ok(oldJpgPixel.rgb[0] > 190 && oldJpgPixel.rgb[1] < 80, "Old revision pin must still crop v1 red band");

    // Simulate corrupt JPEG asset on disk -> comment listing stays usable and returns computed cropBounds + reason
    const corruptSlotPath = path.join(tmpRoot, "will-corrupt.jpg");
    fs.writeFileSync(corruptSlotPath, makeSolidJpeg(640, 1200, () => [120, 120, 120]));
    const corruptUp = runJson([
      "upload",
      corruptSlotPath,
      "--page",
      "issue-8-mixed",
      "--slot",
      "corrupt-jpg",
      "--title",
      "Corrupt Later",
    ]);
    const corruptAsset = path.join(pinboardHome, "assets", corruptUp.items[0].revisions[0].assetFilename);
    fs.writeFileSync(corruptAsset, Buffer.from("not-a-valid-jpeg-anymore"));

    const corruptPin = runJson([
      "comments",
      "add",
      "--page",
      "issue-8-mixed",
      "--item",
      corruptUp.items[0].id,
      "--x",
      "50",
      "--y",
      "50",
      "--body",
      "Pin on corrupt file",
    ]);
    assert.equal(corruptPin.comment.cropFilePath, null);
    assert.deepEqual(corruptPin.comment.cropBounds, { x: 80, y: 360, width: 480, height: 480 });
    assert.ok(corruptPin.comment.cropUnavailableReason, "Expected unavailable reason when decode fails");

    const listWithCorrupt = runJson(["comments", "list", "--page", "issue-8-mixed", "--status", "open"]);
    assert.equal(listWithCorrupt.comments.length, 8, "Comment listing must remain usable when one image fails decoding");
    const corruptListed = listWithCorrupt.comments.find((c) => c.id === corruptPin.comment.id);
    assert.equal(corruptListed.cropFilePath, null);
    assert.deepEqual(corruptListed.cropBounds, { x: 80, y: 360, width: 480, height: 480 });
    assert.ok(corruptListed.cropUnavailableReason);
  });

  it("Issue #9: converging journeys with columns, tallest-card rows, shared references, dry-run preview, and explicit archiving", async () => {
    const imgDesktopA1 = path.join(tmpRoot, "a1-desktop.png");
    const imgPhoneA1v1 = path.join(tmpRoot, "a1-phone-v1.png");
    const imgPhoneA1v2 = path.join(tmpRoot, "a1-phone-v2.png");
    const imgDesktopA2 = path.join(tmpRoot, "a2-desktop.png");
    const imgDesktopB1 = path.join(tmpRoot, "b1-desktop.png");
    const imgPhoneB1 = path.join(tmpRoot, "b1-phone.png");
    const imgCheckoutDesktop = path.join(tmpRoot, "checkout-desktop.png");
    const imgCheckoutPhone = path.join(tmpRoot, "checkout-phone.png");

    fs.writeFileSync(imgDesktopA1, makeSolidPng(1280, 800, () => [200, 210, 230]));
    fs.writeFileSync(imgPhoneA1v1, makeSolidPng(390, 700, () => [210, 120, 120]));
    fs.writeFileSync(imgPhoneA1v2, makeSolidPng(390, 1400, () => [120, 210, 140])); // 2x taller!
    fs.writeFileSync(imgDesktopA2, makeSolidPng(1280, 720, () => [220, 190, 140]));
    fs.writeFileSync(imgDesktopB1, makeSolidPng(1280, 800, () => [180, 220, 210]));
    fs.writeFileSync(imgPhoneB1, makeSolidPng(390, 700, () => [160, 180, 230]));
    fs.writeFileSync(imgCheckoutDesktop, makeSolidPng(1280, 900, () => [150, 160, 220]));
    fs.writeFileSync(imgCheckoutPhone, makeSolidPng(390, 844, () => [140, 210, 190]));

    const round1ManifestPath = path.join(tmpRoot, "round1.json");
    const round1Manifest = {
      page: "issue-9-journeys",
      pageTitle: "Converging Journeys",
      author: "AI (Antigravity)",
      columns: [["Entry Path A"], ["Entry Path B"], ["Shared Checkout"]],
      sections: [
        { title: "Entry Path A", color: "#2563EB" },
        { title: "Entry Path B", color: "#7C3AED" },
        { title: "Shared Checkout", color: "#0D9488" },
      ],
      items: [
        {
          file: imgDesktopA1,
          section: "Entry Path A",
          title: "Path A Step 1 — Desktop",
          badge: "DESKTOP",
          group: "path-a-step-1",
          slotKey: "path-a-step-1-desktop",
        },
        {
          file: imgPhoneA1v1,
          section: "Entry Path A",
          title: "Path A Step 1 — Phone",
          badge: "MOBILE",
          group: "path-a-step-1",
          slotKey: "path-a-step-1-phone",
        },
        {
          file: imgDesktopA2,
          section: "Entry Path A",
          title: "Path A Intermediate Step",
          badge: "DESKTOP",
          slotKey: "path-a-step-2-desktop",
        },
        {
          refSlotKey: "checkout-desktop",
          section: "Entry Path A",
          title: "Continues to Shared Checkout",
          caption: "Entry Path A converges on Checkout",
          slotKey: "path-a-to-checkout",
        },
        {
          file: imgDesktopB1,
          section: "Entry Path B",
          title: "Path B Step 1 — Desktop",
          badge: "DESKTOP",
          group: "path-b-step-1",
          slotKey: "path-b-step-1-desktop",
        },
        {
          file: imgPhoneB1,
          section: "Entry Path B",
          title: "Path B Step 1 — Phone",
          badge: "MOBILE",
          group: "path-b-step-1",
          slotKey: "path-b-step-1-phone",
        },
        {
          refSlotKey: "checkout-desktop",
          section: "Entry Path B",
          title: "Continues to Shared Checkout",
          caption: "Entry Path B converges on Checkout",
          slotKey: "path-b-to-checkout",
        },
        {
          file: imgCheckoutDesktop,
          section: "Shared Checkout",
          title: "Checkout — Desktop",
          badge: "DESKTOP",
          group: "checkout",
          slotKey: "checkout-desktop",
        },
        {
          file: imgCheckoutPhone,
          section: "Shared Checkout",
          title: "Checkout — Phone",
          badge: "MOBILE",
          group: "checkout",
          slotKey: "checkout-phone",
        },
      ],
    };
    fs.writeFileSync(round1ManifestPath, JSON.stringify(round1Manifest, null, 2));

    // Preview on non-existent page is read-only and reports all 9 slots as new
    const initialPreview = runJson(["batch", "preview", "--manifest", round1ManifestPath]);
    assert.equal(initialPreview.dryRun, true);
    assert.equal(initialPreview.summary.new, 9);
    assert.equal(initialPreview.summary.revised, 0);
    assert.equal(initialPreview.summary.unchanged, 0);
    assert.equal(initialPreview.summary.omitted, 0);
    // Verify page was NOT created during preview
    const pagesBefore = runJson(["page", "list"]);
    assert.ok(!pagesBefore.pages.some((p) => p.slug === "issue-9-journeys"));

    // Publish Round 1
    runJson(["batch", "--manifest", round1ManifestPath]);
    const r1Export = runJson(["export", "--page", "issue-9-journeys", "--format", "json"]);
    assert.equal(r1Export.sections.length, 3);
    assert.equal(r1Export.items.length, 9);

    // Verify 3 parallel columns left-to-right with zero section overlaps
    const [secA, secB, secCheckout] = ["Entry Path A", "Entry Path B", "Shared Checkout"].map((t) =>
      r1Export.sections.find((s) => s.title === t)
    );
    assert.ok(secA.x < secB.x && secB.x < secCheckout.x, "Expected sections in 3 parallel columns");
    assert.equal(secA.y, secB.y);
    assert.equal(secB.y, secCheckout.y);

    // Place comments on: (1) phone A1 v1, (2) intermediate step A2 (to be retired), (3) shared checkout phone
    const phoneA1 = r1Export.items.find((i) => i.slotKey === "path-a-step-1-phone");
    const stepA2 = r1Export.items.find((i) => i.slotKey === "path-a-step-2-desktop");
    const checkoutPhone = r1Export.items.find((i) => i.slotKey === "checkout-phone");

    const cPhoneA1 = runJson([
      "comments",
      "add",
      "--page",
      "issue-9-journeys",
      "--item",
      phoneA1.id,
      "--x",
      "50",
      "--y",
      "50",
      "--body",
      "Make phone card taller",
    ]).comment;
    const cStepA2 = runJson([
      "comments",
      "add",
      "--page",
      "issue-9-journeys",
      "--item",
      stepA2.id,
      "--x",
      "40",
      "--y",
      "40",
      "--body",
      "Do we even need this intermediate step?",
    ]).comment;
    const cCheckout = runJson([
      "comments",
      "add",
      "--page",
      "issue-9-journeys",
      "--item",
      checkoutPhone.id,
      "--x",
      "50",
      "--y",
      "60",
      "--body",
      "Checkout CTA looks great",
    ]).comment;

    // Verify Issue #9.1: comments list --json includes slotKey, sectionTitle, pairGroup, pinned vs current revision
    const r1Comments = runJson(["comments", "list", "--page", "issue-9-journeys", "--status", "open"]);
    const listedPhoneA1 = r1Comments.comments.find((c) => c.id === cPhoneA1.id);
    assert.equal(listedPhoneA1.itemSlotKey, "path-a-step-1-phone");
    assert.equal(listedPhoneA1.itemSectionTitle, "Entry Path A");
    assert.equal(listedPhoneA1.itemPairGroup, "path-a-step-1");
    assert.equal(listedPhoneA1.pinnedRevisionId, phoneA1.revisions[0].id);
    assert.equal(listedPhoneA1.pinnedRevisionVersion, 1);
    assert.equal(listedPhoneA1.currentRevisionId, phoneA1.revisions[0].id);
    assert.equal(listedPhoneA1.currentRevisionVersion, 1);
    assert.equal(listedPhoneA1.isOnCurrentRevision, true);

    // Round 2: revise ONLY path-a-step-1-phone to 2x height, omit path-a-step-2-desktop
    const round2WithoutArchive = {
      ...round1Manifest,
      items: round1Manifest.items
        .filter((it) => it.slotKey !== "path-a-step-2-desktop")
        .map((it) => (it.slotKey === "path-a-step-1-phone" ? { ...it, file: imgPhoneA1v2 } : it)),
    };
    const round2NoArchPath = path.join(tmpRoot, "round2-no-archive.json");
    fs.writeFileSync(round2NoArchPath, JSON.stringify(round2WithoutArchive, null, 2));

    // Preview Round 2: reports 0 new, 1 revised, 7 unchanged, 1 omitted with 1 open comment flagged!
    const r2Preview = runJson(["batch", "--manifest", round2NoArchPath, "--dry-run"]);
    assert.equal(r2Preview.dryRun, true);
    assert.equal(r2Preview.summary.new, 0);
    assert.equal(r2Preview.summary.revised, 1);
    assert.equal(r2Preview.summary.unchanged, 7);
    assert.equal(r2Preview.summary.omitted, 1);
    assert.equal(r2Preview.summary.toArchive, 0);
    assert.equal(r2Preview.summary.omittedWithOpenComments, 1);
    assert.equal(r2Preview.slots.revised[0].slotKey, "path-a-step-1-phone");
    assert.equal(r2Preview.slots.omitted[0].slotKey, "path-a-step-2-desktop");
    assert.equal(r2Preview.slots.omitted[0].openCommentCount, 1);
    assert.deepEqual(r2Preview.slots.omitted[0].openCommentIds, [cStepA2.id]);
    assert.equal(r2Preview.slots.omitted[0].action, "keep");
    assert.ok(r2Preview.warnings.some((w) => w.includes("path-a-step-2-desktop") && w.includes("1 open comment")));

    // Verify partial batch without archiveSlots leaves omitted slots untouched (positions, pair order, metadata, revisions)
    const beforePartial = runJson(["export", "--page", "issue-9-journeys", "--format", "json"]);
    const beforePartialBySlot = new Map(beforePartial.items.map((it) => [it.slotKey, it]));
    const partialManifestPath = path.join(tmpRoot, "partial.json");
    fs.writeFileSync(
      partialManifestPath,
      JSON.stringify({
        page: "issue-9-journeys",
        items: [
          {
            file: imgCheckoutDesktop,
            section: "Shared Checkout",
            title: "Checkout — Desktop",
            slotKey: "checkout-desktop",
          },
        ],
      })
    );
    runJson(["batch", "--manifest", partialManifestPath]);
    const afterPartial = runJson(["export", "--page", "issue-9-journeys", "--format", "json"]);
    assert.equal(afterPartial.items.length, 9, "Partial batch must leave other active slots alone by default");
    for (const it of afterPartial.items) {
      const prev = beforePartialBySlot.get(it.slotKey);
      assert.ok(prev, `Expected slot ${it.slotKey} to exist before partial batch`);
      assert.equal(it.x, prev.x, `Omitted slot ${it.slotKey} x must remain intact`);
      assert.equal(it.y, prev.y, `Omitted slot ${it.slotKey} y must remain intact`);
      assert.equal(it.title, prev.title);
      assert.equal(it.pairGroup, prev.pairGroup);
      assert.equal(it.currentRevisionId, prev.currentRevisionId);
    }

    // Now publish Round 2 with explicit archiveSlots retiring path-a-step-2-desktop
    const round2WithArchive = {
      ...round2WithoutArchive,
      archiveSlots: [{ slotKey: "path-a-step-2-desktop", reason: "Intermediate step removed" }],
    };
    const round2ArchPath = path.join(tmpRoot, "round2-archive.json");
    fs.writeFileSync(round2ArchPath, JSON.stringify(round2WithArchive, null, 2));

    const r2Publish = runJson(["batch", "--manifest", round2ArchPath]);
    assert.equal(r2Publish.archived.length, 1);
    assert.equal(r2Publish.archived[0].slotKey, "path-a-step-2-desktop");
    assert.equal(r2Publish.archived[0].openCommentCount, 1);

    const r2Export = runJson(["export", "--page", "issue-9-journeys", "--format", "json"]);
    // 8 active items + 1 archived item with revision history intact
    assert.equal(r2Export.items.length, 8);
    assert.equal(r2Export.archivedItems.length, 1);
    assert.equal(r2Export.archivedItems[0].slotKey, "path-a-step-2-desktop");
    assert.equal(r2Export.archivedItems[0].revisions.length, 1);
    assert.equal(r2Export.archivedItems[0].archivedReason, "Intermediate step removed");

    // Shared checkout screen appears ONCE as an image; 2 references point to it
    const checkoutImages = r2Export.items.filter((i) => i.kind === "image" && i.slotKey === "checkout-desktop");
    assert.equal(checkoutImages.length, 1);
    const refs = r2Export.items.filter((i) => i.kind === "reference");
    assert.equal(refs.length, 2);
    for (const ref of refs) {
      assert.equal(ref.refItemId, checkoutImages[0].id);
      assert.equal(ref.refSlotKey, "checkout-desktop");
      assert.equal(ref.revisions.length, 0);
    }

    // Revised phone card has 2 revisions; every unchanged image card still has 1 revision (no duplicates!)
    const r2PhoneA1 = r2Export.items.find((i) => i.slotKey === "path-a-step-1-phone");
    const r2DesktopA1 = r2Export.items.find((i) => i.slotKey === "path-a-step-1-desktop");
    const r2RefA = r2Export.items.find((i) => i.slotKey === "path-a-to-checkout");
    assert.equal(r2PhoneA1.revisions.length, 2);
    assert.equal(r2DesktopA1.revisions.length, 1);
    assert.equal(checkoutImages[0].revisions.length, 1);

    // Pair stays together on same row, and ref card below is pushed cleanly below the 2x taller phone!
    assert.equal(r2DesktopA1.y, r2PhoneA1.y);
    assert.ok(r2PhoneA1.x >= r2DesktopA1.x + r2DesktopA1.width + 40);
    assert.ok(r2RefA.y >= r2PhoneA1.y + r2PhoneA1.height + 76, "Row below must sit beneath tallest card in pair");

    // Verify ZERO overlaps across all active items and all sections
    const itemBoxes = r2Export.items.map((it) => ({
      id: it.slotKey || it.id,
      x: it.x,
      y: it.y,
      width: it.width,
      height: it.height + (it.kind === "image" ? 76 : 24),
    }));
    for (let i = 0; i < itemBoxes.length; i++) {
      for (let j = i + 1; j < itemBoxes.length; j++) {
        assert.equal(
          boxesOverlap(itemBoxes[i], itemBoxes[j]),
          false,
          `Items ${itemBoxes[i].id} and ${itemBoxes[j].id} should not overlap`
        );
      }
    }
    for (let i = 0; i < r2Export.sections.length; i++) {
      for (let j = i + 1; j < r2Export.sections.length; j++) {
        assert.equal(
          boxesOverlap(r2Export.sections[i], r2Export.sections[j]),
          false,
          `Sections ${r2Export.sections[i].title} and ${r2Export.sections[j].title} should not overlap`
        );
      }
    }

    // Old comments stay anchored: v1 phone pin distinguishes pinned vs current; retired step pin still open & flagged archived!
    const r2Comments = runJson(["comments", "list", "--page", "issue-9-journeys", "--status", "open"]);
    assert.equal(r2Comments.comments.length, 3);
    const afterPhonePin = r2Comments.comments.find((c) => c.id === cPhoneA1.id);
    assert.equal(afterPhonePin.pinnedRevisionVersion, 1);
    assert.equal(afterPhonePin.currentRevisionVersion, 2);
    assert.equal(afterPhonePin.isOnCurrentRevision, false);
    assert.equal(afterPhonePin.itemArchived, false);

    const afterRetiredPin = r2Comments.comments.find((c) => c.id === cStepA2.id);
    assert.equal(afterRetiredPin.itemSlotKey, "path-a-step-2-desktop");
    assert.equal(afterRetiredPin.itemSectionTitle, "Entry Path A");
    assert.equal(afterRetiredPin.itemArchived, true);
    assert.ok(afterRetiredPin.cropFilePath && fs.existsSync(afterRetiredPin.cropFilePath));

    const afterCheckoutPin = r2Comments.comments.find((c) => c.id === cCheckout.id);
    assert.equal(afterCheckoutPin.isOnCurrentRevision, true);

    // Re-running exact same Round 2 batch again creates ZERO duplicate revisions
    runJson(["batch", "--manifest", round2ArchPath]);
    const r2Repeat = runJson(["export", "--page", "issue-9-journeys", "--format", "json"]);
    assert.equal(r2Repeat.items.find((i) => i.slotKey === "path-a-step-1-phone").revisions.length, 2);
    assert.equal(r2Repeat.items.find((i) => i.slotKey === "path-a-step-1-desktop").revisions.length, 1);

    // Offline HTML snapshot renders reference links and archived items cleanly
    const snapRes = await fetch(`${baseUrl}/api/pages/${encodeURIComponent(r2Export.page.id)}/snapshot`);
    assert.equal(snapRes.status, 200);
    const snapHtml = await snapRes.text();
    assert.ok(snapHtml.includes("Jump to checkout-desktop"));
    assert.ok(snapHtml.includes("Archived Items (1)"));
    assert.ok(snapHtml.includes("Path A Intermediate Step"));
  });

  it("Issue #10: preserves custom section sizes on partial revisions that fit with autoLayout: false, and flags/fits overflows", async () => {
    const d1v1 = path.join(tmpRoot, "i10-d1-v1.png");
    const p1v1 = path.join(tmpRoot, "i10-p1-v1.png");
    const d2v1 = path.join(tmpRoot, "i10-d2-v1.png");
    const p2v1 = path.join(tmpRoot, "i10-p2-v1.png");
    const d1v2Fit = path.join(tmpRoot, "i10-d1-v2-fit.png");
    const p1v2Fit = path.join(tmpRoot, "i10-p1-v2-fit.png");
    const d2v2Fit = path.join(tmpRoot, "i10-d2-v2-fit.png");
    const p2v2Fit = path.join(tmpRoot, "i10-p2-v2-fit.png");
    const p1v3Tall = path.join(tmpRoot, "i10-p1-v3-tall.png");

    fs.writeFileSync(d1v1, makeSolidPng(1280, 720, () => [200, 200, 220]));
    fs.writeFileSync(p1v1, makeSolidPng(390, 844, () => [200, 220, 200]));
    fs.writeFileSync(d2v1, makeSolidPng(1280, 720, () => [220, 200, 200]));
    fs.writeFileSync(p2v1, makeSolidPng(390, 844, () => [220, 220, 190]));
    // Revised images with identical / fitting dimensions
    fs.writeFileSync(d1v2Fit, makeSolidPng(1280, 720, () => [180, 190, 230]));
    fs.writeFileSync(p1v2Fit, makeSolidPng(390, 844, () => [180, 230, 190]));
    fs.writeFileSync(d2v2Fit, makeSolidPng(1280, 720, () => [230, 180, 190]));
    fs.writeFileSync(p2v2Fit, makeSolidPng(390, 844, () => [230, 220, 170]));
    // Much taller phone revision that overflows custom section height
    fs.writeFileSync(p1v3Tall, makeSolidPng(390, 2200, () => [140, 160, 240]));

    const initManifestPath = path.join(tmpRoot, "i10-init.json");
    fs.writeFileSync(
      initManifestPath,
      JSON.stringify({
        page: "issue-10-custom-sections",
        pageTitle: "Custom Sections",
        columns: [["Column Left"], ["Column Right"]],
        sections: [
          { title: "Column Left", color: "#2563EB" },
          { title: "Column Right", color: "#7C3AED" },
        ],
        items: [
          { file: d1v1, section: "Column Left", title: "Left Desktop", group: "left-pair", slotKey: "left-desktop" },
          { file: p1v1, section: "Column Left", title: "Left Phone", group: "left-pair", slotKey: "left-phone" },
          { file: d2v1, section: "Column Right", title: "Right Desktop", group: "right-pair", slotKey: "right-desktop" },
          { file: p2v1, section: "Column Right", title: "Right Phone", group: "right-pair", slotKey: "right-phone" },
        ],
      })
    );
    runJson(["batch", "--manifest", initManifestPath]);

    // Customize widths & heights on both sections (wider than default + tighter bottom margin, yet all cards fit!)
    const beforeInit = runJson(["export", "--page", "issue-10-custom-sections", "--format", "json"]);
    const secLeft = beforeInit.sections.find((s) => s.title === "Column Left");
    const secRight = beforeInit.sections.find((s) => s.title === "Column Right");

    const customLeft = { x: secLeft.x, y: secLeft.y, width: 1320, height: secLeft.height - 30 };
    const customRight = { x: secLeft.x + 1440, y: secRight.y, width: 1320, height: secRight.height - 20 };

    // Move right section children along with right section if x changed
    const dxRight = customRight.x - secRight.x;
    assert.equal(
      (
        await fetch(`${baseUrl}/api/sections/${encodeURIComponent(secLeft.id)}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(customLeft),
        })
      ).status,
      200
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/sections/${encodeURIComponent(secRight.id)}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...customRight, moveChildrenBy: { dx: dxRight, dy: 0 } }),
        })
      ).status,
      200
    );

    const beforeRevision = runJson(["export", "--page", "issue-10-custom-sections", "--format", "json"]);
    const beforeBounds = new Map(
      beforeRevision.sections.map((s) => [s.title, { x: s.x, y: s.y, width: s.width, height: s.height }])
    );

    // Run partial batch with autoLayout: false and fitting revised pairs (no geometry specified)
    const reviseFitPath = path.join(tmpRoot, "i10-revise-fit.json");
    fs.writeFileSync(
      reviseFitPath,
      JSON.stringify({
        page: "issue-10-custom-sections",
        autoLayout: false,
        sections: [
          { title: "Column Left", color: "#2563EB" },
          { title: "Column Right", color: "#7C3AED" },
        ],
        items: [
          { file: d1v2Fit, section: "Column Left", title: "Left Desktop", group: "left-pair", slotKey: "left-desktop" },
          { file: p1v2Fit, section: "Column Left", title: "Left Phone", group: "left-pair", slotKey: "left-phone" },
          { file: d2v2Fit, section: "Column Right", title: "Right Desktop", group: "right-pair", slotKey: "right-desktop" },
          { file: p2v2Fit, section: "Column Right", title: "Right Phone", group: "right-pair", slotKey: "right-phone" },
        ],
      })
    );
    const fitBatchOut = runJson(["batch", "--manifest", reviseFitPath]);
    assert.equal(fitBatchOut.sectionOverflows, undefined);

    const afterFitRevision = runJson(["export", "--page", "issue-10-custom-sections", "--format", "json"]);
    for (const sec of afterFitRevision.sections) {
      assert.deepEqual(
        { x: sec.x, y: sec.y, width: sec.width, height: sec.height },
        beforeBounds.get(sec.title),
        `Section "${sec.title}" bounds must remain identical when revisions fit with autoLayout: false`
      );
    }
    assert.equal(afterFitRevision.items.find((i) => i.slotKey === "left-phone").revisions.length, 2);

    // Now upload a MUCH taller revision with autoLayout: false -> preserves bounds AND flags overflow!
    const reviseOverflowPath = path.join(tmpRoot, "i10-revise-overflow.json");
    fs.writeFileSync(
      reviseOverflowPath,
      JSON.stringify({
        page: "issue-10-custom-sections",
        autoLayout: false,
        sections: [{ title: "Column Left", color: "#2563EB" }],
        items: [
          { file: p1v3Tall, section: "Column Left", title: "Left Phone", group: "left-pair", slotKey: "left-phone" },
        ],
      })
    );

    // Preview predicts the overflow before publishing
    const overflowPreview = runJson(["batch", "--manifest", reviseOverflowPath, "--dry-run"]);
    assert.equal(overflowPreview.sectionOverflows.length, 1);
    assert.equal(overflowPreview.sectionOverflows[0].sectionTitle, "Column Left");

    const overflowPublish = runJson(["batch", "--manifest", reviseOverflowPath]);
    assert.equal(overflowPublish.sectionOverflows.length, 1);
    assert.equal(overflowPublish.sectionOverflows[0].sectionTitle, "Column Left");
    assert.ok(overflowPublish.sectionOverflows[0].items.some((i) => i.slotKey === "left-phone" && i.overflowBottom > 0));
    assert.ok(overflowPublish.warnings.some((w) => w.includes("Column Left") && w.includes("--fit-sections")));

    const afterOverflowNoFit = runJson(["export", "--page", "issue-10-custom-sections", "--format", "json"]);
    for (const sec of afterOverflowNoFit.sections) {
      assert.deepEqual(
        { x: sec.x, y: sec.y, width: sec.width, height: sec.height },
        beforeBounds.get(sec.title),
        "Section bounds must stay preserved until explicit --fit-sections is requested"
      );
    }

    // Re-run with --fit-sections -> expands ONLY Column Left (preserving width 1320), leaves Column Right untouched!
    const fittedOut = runJson(["batch", "--manifest", reviseOverflowPath, "--fit-sections"]);
    assert.equal(fittedOut.sectionOverflows, undefined);
    const afterExplicitFit = runJson(["export", "--page", "issue-10-custom-sections", "--format", "json"]);
    const fittedLeft = afterExplicitFit.sections.find((s) => s.title === "Column Left");
    const untouchedRight = afterExplicitFit.sections.find((s) => s.title === "Column Right");

    assert.equal(fittedLeft.width, beforeBounds.get("Column Left").width, "Custom width must not shrink");
    assert.ok(fittedLeft.height > beforeBounds.get("Column Left").height, "Overflowing height must expand");
    assert.deepEqual(
      { x: untouchedRight.x, y: untouchedRight.y, width: untouchedRight.width, height: untouchedRight.height },
      beforeBounds.get("Column Right"),
      "Non-overflowing sibling section must remain untouched"
    );
  });

  it("Review regressions: page-scoped archive, repeated --dry-run, partial pair ordering, collision-free unarchive, reference & kind invariants, and overflow parity", async () => {
    const imgA = path.join(tmpRoot, "reg-a.png");
    const imgB = path.join(tmpRoot, "reg-b.png");
    const imgC = path.join(tmpRoot, "reg-c.png");
    const imgD = path.join(tmpRoot, "reg-d.png");
    const imgPhoneV2 = path.join(tmpRoot, "reg-phone-v2.png");
    const imgBig = path.join(tmpRoot, "reg-big.png");

    fs.writeFileSync(imgA, makeSolidPng(800, 600, () => [210, 120, 120]));
    fs.writeFileSync(imgB, makeSolidPng(800, 600, () => [120, 210, 120]));
    fs.writeFileSync(imgC, makeSolidPng(390, 600, () => [120, 120, 210]));
    fs.writeFileSync(imgD, makeSolidPng(800, 600, () => [210, 210, 120]));
    fs.writeFileSync(imgPhoneV2, makeSolidPng(390, 900, () => [90, 190, 220]));
    fs.writeFileSync(imgBig, makeSolidPng(800, 2000, () => [180, 90, 200]));

    // C1: Root page "review" vs nested page parent="path2", page="review" must NEVER archive across pages!
    runJson(["upload", imgA, "--page", "review", "--slot", "slot-a", "--title", "Root Slot A"]);
    const nestedManifest = path.join(tmpRoot, "nested-review.json");
    fs.writeFileSync(
      nestedManifest,
      JSON.stringify({
        parent: "path2",
        page: "review",
        items: [{ file: imgB, slotKey: "slot-b", title: "Nested Slot B" }],
        archiveSlots: ["slot-a"],
      })
    );
    const nestedPub = runJson(["batch", "--manifest", nestedManifest]);
    assert.equal(nestedPub.archived, undefined, "Nested page must not archive slot-a from root page");
    const rootAfterNested = runJson(["export", "--page", "review", "--format", "json"]);
    assert.equal(rootAfterNested.items.some((i) => i.slotKey === "slot-a"), true, "Root slot-a must remain active");
    assert.equal(rootAfterNested.archivedItems.length, 0);

    // C2: Repeated --dry-run --dry-run must NOT publish, and string "false" for boolean fields must be rejected!
    const dryRunOnlyManifest = path.join(tmpRoot, "dryrun-twice.json");
    fs.writeFileSync(
      dryRunOnlyManifest,
      JSON.stringify({
        page: "never-created-by-dry-run",
        items: [{ file: imgA, slotKey: "x", title: "Should Not Publish" }],
      })
    );
    const doubleDry = runJson(["batch", "--manifest", dryRunOnlyManifest, "--dry-run", "--dry-run"]);
    assert.equal(doubleDry.dryRun, true);
    const pagesAfterDry = runJson(["page", "list"]);
    assert.ok(!pagesAfterDry.pages.some((p) => p.slug === "never-created-by-dry-run"));

    const badBoolManifest = path.join(tmpRoot, "bad-bool.json");
    fs.writeFileSync(
      badBoolManifest,
      JSON.stringify({
        page: "review",
        archiveOmitted: "false",
        items: [{ file: imgB, slotKey: "slot-c", title: "Bad Bool" }],
      })
    );
    assert.throws(() => runCli(["batch", "--manifest", badBoolManifest, "--json"]));

    // M1: Partial revision of ONLY phone in [step1, (desktop, phone), step3] preserves row & pair order!
    const journeyManifest = path.join(tmpRoot, "m1-journey.json");
    fs.writeFileSync(
      journeyManifest,
      JSON.stringify({
        page: "m1-order-page",
        sections: [{ title: "Journey" }],
        items: [
          { file: imgA, section: "Journey", slotKey: "step-1", title: "Step 1" },
          { file: imgB, section: "Journey", slotKey: "mid-desktop", title: "Mid Desktop", group: "mid-pair" },
          { file: imgC, section: "Journey", slotKey: "mid-phone", title: "Mid Phone", group: "mid-pair" },
          { file: imgD, section: "Journey", slotKey: "step-3", title: "Step 3" },
        ],
      })
    );
    runJson(["batch", "--manifest", journeyManifest]);

    const phoneOnlyManifest = path.join(tmpRoot, "m1-phone-only.json");
    fs.writeFileSync(
      phoneOnlyManifest,
      JSON.stringify({
        page: "m1-order-page",
        items: [
          { file: imgPhoneV2, section: "Journey", slotKey: "mid-phone", title: "Mid Phone", group: "mid-pair" },
        ],
      })
    );
    runJson(["batch", "--manifest", phoneOnlyManifest]);
    const afterPhoneOnly = runJson(["export", "--page", "m1-order-page", "--format", "json"]);
    const s1 = afterPhoneOnly.items.find((i) => i.slotKey === "step-1");
    const mDesk = afterPhoneOnly.items.find((i) => i.slotKey === "mid-desktop");
    const mPhone = afterPhoneOnly.items.find((i) => i.slotKey === "mid-phone");
    const s3 = afterPhoneOnly.items.find((i) => i.slotKey === "step-3");

    assert.ok(s1.y < mDesk.y, "Step 1 must remain above the mid pair");
    assert.equal(mDesk.y, mPhone.y, "Desktop and phone must stay on the same row");
    assert.ok(mDesk.x < mPhone.x, "Desktop must stay to the left of phone");
    assert.ok(s3.y > mPhone.y + mPhone.height, "Step 3 must remain below the taller phone");

    // M2: Archiving, re-laying out, and standalone unarchiving must NOT create overlapping coordinates!
    runJson(["item", "archive", "--page", "m1-order-page", "--slot", "step-1", "--reason", "Temp retire"]);
    runJson(["page", "auto-layout", "--page", "m1-order-page"]);
    const unarch = runJson(["item", "unarchive", "--page", "m1-order-page", "--slot", "step-1"]);
    assert.equal(unarch.repositioned, true, "Unarchived item colliding with another card must be repositioned");
    const afterUnarch = runJson(["export", "--page", "m1-order-page", "--format", "json"]);
    const unarchBoxes = afterUnarch.items.map((it) => ({
      id: it.slotKey,
      x: it.x,
      y: it.y,
      width: it.width,
      height: it.height + (it.kind === "image" ? 76 : 24),
    }));
    for (let i = 0; i < unarchBoxes.length; i++) {
      for (let j = i + 1; j < unarchBoxes.length; j++) {
        assert.equal(
          boxesOverlap(unarchBoxes[i], unarchBoxes[j]),
          false,
          `Unarchived layout must have no overlap (${unarchBoxes[i].id} vs ${unarchBoxes[j].id})`
        );
      }
    }

    // M3 & M4: Chained references succeed via topological sort; cycles, archived targets, and kind mismatches fail atomically!
    const chainedManifest = path.join(tmpRoot, "m3-chained.json");
    fs.writeFileSync(
      chainedManifest,
      JSON.stringify({
        page: "m3-refs-page",
        notes: [{ slotKey: "dest-note", title: "Destination", body: "Shared note" }],
        items: [
          { refSlotKey: "link-2", slotKey: "link-1", title: "Link 1", caption: "Keep this caption" },
          { refSlotKey: "dest-note", slotKey: "link-2", title: "Link 2" },
        ],
      })
    );
    const chainedOut = runJson(["batch", "--manifest", chainedManifest]);
    assert.equal(chainedOut.count, 3);

    // M5: Updating link-1 without caption preserves existing caption
    const updateRefNoCaption = path.join(tmpRoot, "m5-ref-update.json");
    fs.writeFileSync(
      updateRefNoCaption,
      JSON.stringify({
        page: "m3-refs-page",
        items: [{ refSlotKey: "link-2", slotKey: "link-1", title: "Link 1" }],
      })
    );
    const refPrev = runJson(["batch", "--manifest", updateRefNoCaption, "--dry-run"]);
    assert.equal(refPrev.summary.unchanged, 1);
    runJson(["batch", "--manifest", updateRefNoCaption]);
    const refExport = runJson(["export", "--page", "m3-refs-page", "--format", "json"]);
    assert.equal(refExport.items.find((i) => i.slotKey === "link-1").caption, "Keep this caption");

    // Cycle rejected before modifying Pinboard
    const cycleManifest = path.join(tmpRoot, "m3-cycle.json");
    fs.writeFileSync(
      cycleManifest,
      JSON.stringify({
        page: "m3-cycle-page",
        items: [
          { refSlotKey: "cyc-b", slotKey: "cyc-a", title: "A" },
          { refSlotKey: "cyc-a", slotKey: "cyc-b", title: "B" },
        ],
      })
    );
    assert.throws(() => runCli(["batch", "--manifest", cycleManifest, "--json"]));

    // Reference targeting slot implicitly retired by archiveOmitted must fail atomically
    const omittedTargetManifest = path.join(tmpRoot, "m3-omitted-target.json");
    fs.writeFileSync(
      omittedTargetManifest,
      JSON.stringify({
        page: "m3-refs-page",
        archiveOmitted: true,
        items: [{ refSlotKey: "dest-note", slotKey: "link-2", title: "Link 2" }],
      })
    );
    assert.throws(() => runCli(["batch", "--manifest", omittedTargetManifest, "--json"]));

    // M4: Uploading an image into an existing reference slot must be rejected!
    const badKindManifest = path.join(tmpRoot, "m4-bad-kind.json");
    fs.writeFileSync(
      badKindManifest,
      JSON.stringify({
        page: "m3-refs-page",
        items: [{ file: imgA, slotKey: "link-1", title: "Wrong Kind" }],
      })
    );
    assert.throws(() => runCli(["batch", "--manifest", badKindManifest, "--json"]));
    assert.throws(() => runCli(["upload", imgA, "--page", "m3-refs-page", "--slot", "link-1", "--json"]));

    // M5: Preview predicts overflow on NEW oversized item & publish clears stale overflow when shrinking!
    const m5Init = path.join(tmpRoot, "m5-init.json");
    fs.writeFileSync(
      m5Init,
      JSON.stringify({
        page: "m5-overflow-page",
        sections: [{ title: "Fixed Box" }],
        items: [{ file: imgA, section: "Fixed Box", slotKey: "card-1", title: "Card 1" }],
      })
    );
    runJson(["batch", "--manifest", m5Init]);

    const m5NewOversized = path.join(tmpRoot, "m5-new-big.json");
    fs.writeFileSync(
      m5NewOversized,
      JSON.stringify({
        page: "m5-overflow-page",
        autoLayout: false,
        items: [{ file: imgBig, section: "Fixed Box", slotKey: "card-big", title: "Card Big" }],
      })
    );
    const m5Preview = runJson(["batch", "--manifest", m5NewOversized, "--dry-run"]);
    assert.equal(m5Preview.sectionOverflows.length, 1, "Preview must predict overflow for newly added oversized item");

    // Publish oversized card -> overflows, then shrink it back -> zero stale overflow!
    const m5PubBig = runJson(["batch", "--manifest", m5NewOversized]);
    assert.equal(m5PubBig.sectionOverflows.length, 1);

    const m5Shrink = path.join(tmpRoot, "m5-shrink.json");
    fs.writeFileSync(
      m5Shrink,
      JSON.stringify({
        page: "m5-overflow-page",
        autoLayout: false,
        archiveSlots: ["card-big"],
        items: [{ file: imgB, section: "Fixed Box", slotKey: "card-1", title: "Card 1" }],
      })
    );
    const m5PubShrink = runJson(["batch", "--manifest", m5Shrink]);
    assert.equal(m5PubShrink.sectionOverflows, undefined, "Publish must not report stale overflow once resolved");

    // Round 2 review regressions:
    // 1. C1: path3/review vs path3-review coexist without preview/publish divergence, and --project + mismatched --repo-path is rejected
    runJson(["upload", imgA, "--page", "path3-review", "--slot", "flat-slot", "--title", "Flat Page Slot"]);
    runJson(["upload", imgB, "--page", "path3/review", "--slot", "nested-slot", "--title", "Nested Page Slot"]);
    const nestedArchiveBatch = path.join(tmpRoot, "r2-c1-nested.json");
    fs.writeFileSync(
      nestedArchiveBatch,
      JSON.stringify({
        page: "path3/review",
        archiveOmitted: true,
        items: [{ file: imgC, slotKey: "nested-new", title: "Nested New" }],
      })
    );
    const nestedPrev = runJson(["batch", "--manifest", nestedArchiveBatch, "--dry-run"]);
    assert.equal(nestedPrev.slots.toArchive.length, 1);
    assert.equal(nestedPrev.slots.toArchive[0].slotKey, "nested-slot");
    const nestedPublished = runJson(["batch", "--manifest", nestedArchiveBatch]);
    assert.equal(nestedPublished.archived.length, 1);
    assert.equal(nestedPublished.archived[0].slotKey, "nested-slot");
    const flatExport = runJson(["export", "--page", "path3-review", "--format", "json"]);
    assert.equal(flatExport.items.some((i) => i.slotKey === "flat-slot"), true, "Flat path3-review slot must stay untouched");

    assert.throws(() =>
      runCli([
        "item",
        "archive",
        "--project",
        flatExport.project.slug,
        "--repo-path",
        path.join(tmpRoot, "different-repo-path"),
        "--page",
        "path3-review",
        "--slot",
        "flat-slot",
      ])
    );

    // 2. M1: Visual order preserved on partial batch after reversing creation order (A1,A2,A3 -> A3,A2,A1 -> update A2)
    const m1Rev1 = path.join(tmpRoot, "r2-m1-init.json");
    fs.writeFileSync(
      m1Rev1,
      JSON.stringify({
        page: "r2-visual-order",
        sections: [{ title: "Seq" }],
        items: [
          { file: imgA, section: "Seq", slotKey: "ord-1", title: "A1" },
          { file: imgB, section: "Seq", slotKey: "ord-2", title: "A2" },
          { file: imgD, section: "Seq", slotKey: "ord-3", title: "A3" },
        ],
      })
    );
    runJson(["batch", "--manifest", m1Rev1]);
    const m1Reversed = path.join(tmpRoot, "r2-m1-rev.json");
    fs.writeFileSync(
      m1Reversed,
      JSON.stringify({
        page: "r2-visual-order",
        sections: [{ title: "Seq" }],
        items: [
          { file: imgD, section: "Seq", slotKey: "ord-3", title: "A3" },
          { file: imgB, section: "Seq", slotKey: "ord-2", title: "A2" },
          { file: imgA, section: "Seq", slotKey: "ord-1", title: "A1" },
        ],
      })
    );
    runJson(["batch", "--manifest", m1Reversed]);
    const m1PartialA2 = path.join(tmpRoot, "r2-m1-partial.json");
    fs.writeFileSync(
      m1PartialA2,
      JSON.stringify({
        page: "r2-visual-order",
        items: [{ file: imgPhoneV2, section: "Seq", slotKey: "ord-2", title: "A2 Updated" }],
      })
    );
    runJson(["batch", "--manifest", m1PartialA2]);
    const ordExport = runJson(["export", "--page", "r2-visual-order", "--format", "json"]);
    const y1 = ordExport.items.find((i) => i.slotKey === "ord-1").y;
    const y2 = ordExport.items.find((i) => i.slotKey === "ord-2").y;
    const y3 = ordExport.items.find((i) => i.slotKey === "ord-3").y;
    assert.ok(y3 < y2 && y2 < y1, `Expected reversed visual order A3 < A2 < A1, got y3=${y3}, y2=${y2}, y1=${y1}`);

    // 3. M2: Restoring an unsectioned note after auto-layout avoids overlapping sections and sectioned cards
    const m2Page = path.join(tmpRoot, "r2-m2-unsec.json");
    fs.writeFileSync(
      m2Page,
      JSON.stringify({
        page: "r2-unsec-restore",
        sections: [{ title: "Main Section" }],
        notes: [
          { slotKey: "root-note", title: "Root Note", body: "Unsectioned" },
          { slotKey: "sec-note", section: "Main Section", title: "Section Note", body: "Inside section" },
        ],
      })
    );
    runJson(["batch", "--manifest", m2Page]);
    runJson(["item", "archive", "--page", "r2-unsec-restore", "--slot", "root-note"]);
    runJson(["page", "auto-layout", "--page", "r2-unsec-restore"]);
    const restoredRoot = runJson(["item", "unarchive", "--page", "r2-unsec-restore", "--slot", "root-note"]);
    assert.equal(restoredRoot.repositioned, true);
    const m2Export = runJson(["export", "--page", "r2-unsec-restore", "--format", "json"]);
    const rNote = m2Export.items.find((i) => i.slotKey === "root-note");
    const mainSec = m2Export.sections.find((s) => s.title === "Main Section");
    assert.equal(
      boxesOverlap(
        { x: rNote.x, y: rNote.y, width: rNote.width, height: rNote.height + 24 },
        { x: mainSec.x, y: mainSec.y, width: mainSec.width, height: mainSec.height }
      ),
      false,
      "Restored unsectioned note must not overlap section"
    );

    // 4. M3: Archiving an existing destination while omitting its active reference fails, and refSection introduced by a later ref succeeds
    assert.throws(() =>
      runCli(["item", "archive", "--page", "m3-refs-page", "--slot", "dest-note"])
    );
    const archiveDestWhileRefActive = path.join(tmpRoot, "r2-m3-dangling.json");
    fs.writeFileSync(
      archiveDestWhileRefActive,
      JSON.stringify({
        page: "m3-refs-page",
        archiveSlots: ["dest-note"],
      })
    );
    assert.throws(() => runCli(["batch", "--manifest", archiveDestWhileRefActive, "--json"]));

    const lateRefSectionManifest = path.join(tmpRoot, "r2-m3-late-sec.json");
    fs.writeFileSync(
      lateRefSectionManifest,
      JSON.stringify({
        page: "r2-late-sec",
        notes: [{ slotKey: "anchor-note", title: "Anchor", body: "Anchor body" }],
        items: [
          { refSection: "Late Section", slotKey: "ref-early", title: "Early Ref" },
          { refSlotKey: "anchor-note", section: "Late Section", slotKey: "ref-late", title: "Late Ref" },
        ],
      })
    );
    const lateSecRes = runJson(["batch", "--manifest", lateRefSectionManifest]);
    assert.equal(lateSecRes.count, 3);

    // 5. M5a & M5b: Omitted section/group on note & ref stay intact, and archiving predecessor before placing new note avoids false overflow
    const m5MetaInit = path.join(tmpRoot, "r2-m5-meta-init.json");
    fs.writeFileSync(
      m5MetaInit,
      JSON.stringify({
        page: "r2-m5-parity",
        sections: [{ title: "Box" }],
        notes: [{ slotKey: "n1", section: "Box", title: "Note 1", body: "Body 1" }],
        items: [
          { refSlotKey: "n1", section: "Box", group: "grp-a", slotKey: "r1", title: "Ref 1" },
        ],
      })
    );
    runJson(["batch", "--manifest", m5MetaInit]);
    const m5Before = runJson(["export", "--page", "r2-m5-parity", "--format", "json"]);
    const n1SecBefore = m5Before.items.find((i) => i.slotKey === "n1").sectionId;
    const r1Before = m5Before.items.find((i) => i.slotKey === "r1");

    const m5NoOptFields = path.join(tmpRoot, "r2-m5-no-opt.json");
    fs.writeFileSync(
      m5NoOptFields,
      JSON.stringify({
        page: "r2-m5-parity",
        notes: [{ slotKey: "n1", title: "Note 1", body: "Body 1" }],
        items: [{ refSlotKey: "n1", slotKey: "r1", title: "Ref 1" }],
      })
    );
    const m5NoOptPrev = runJson(["batch", "--manifest", m5NoOptFields, "--dry-run"]);
    assert.equal(m5NoOptPrev.summary.unchanged, 2);
    runJson(["batch", "--manifest", m5NoOptFields]);
    const m5After = runJson(["export", "--page", "r2-m5-parity", "--format", "json"]);
    assert.equal(m5After.items.find((i) => i.slotKey === "n1").sectionId, n1SecBefore);
    assert.equal(m5After.items.find((i) => i.slotKey === "r1").sectionId, r1Before.sectionId);
    assert.equal(m5After.items.find((i) => i.slotKey === "r1").pairGroup, "grp-a");

    // Replacing a note while archiving predecessor with autoLayout: false -> preview & publish both report zero overflow
    const m5ReplaceNote = path.join(tmpRoot, "r2-m5-replace-note.json");
    fs.writeFileSync(
      m5ReplaceNote,
      JSON.stringify({
        page: "r2-m5-parity",
        autoLayout: false,
        archiveSlots: ["r1", "n1"],
        notes: [{ slotKey: "n2", section: "Box", title: "Note 2", body: "Replacement" }],
      })
    );
    const m5RepPrev = runJson(["batch", "--manifest", m5ReplaceNote, "--dry-run"]);
    assert.equal(m5RepPrev.sectionOverflows, undefined);
    const m5RepPub = runJson(["batch", "--manifest", m5ReplaceNote]);
    assert.equal(m5RepPub.sectionOverflows, undefined);
  });

  it("Round 3 review regressions: C1 target parity, M3 retarget/chain archives & unarchive guard, M2 section push-down, M5 restore overflow parity", () => {
    const boxesOverlap = (a, b) =>
      a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;

    // 1a. C1: Unbound project (repoPath: null) + --repo-path preview matches publish (no hidden archive)
    const unboundInit = path.join(tmpRoot, "r3-unbound-init.json");
    fs.writeFileSync(
      unboundInit,
      JSON.stringify({
        project: "r3-unbound-proj",
        page: "review",
        notes: [{ slotKey: "existing-slot", title: "Existing", body: "Created without repoPath" }],
      })
    );
    runJson(["batch", "--manifest", unboundInit]);

    const fakeRepoDir = path.join(tmpRoot, "r3-fake-repo");
    fs.mkdirSync(fakeRepoDir, { recursive: true });
    const unboundNext = path.join(tmpRoot, "r3-unbound-next.json");
    fs.writeFileSync(
      unboundNext,
      JSON.stringify({
        project: "r3-unbound-proj",
        repoPath: fakeRepoDir,
        page: "review",
        archiveOmitted: true,
        notes: [{ slotKey: "new-slot", title: "New", body: "Added with repoPath" }],
      })
    );
    const unboundPrev = runJson(["batch", "--manifest", unboundNext, "--dry-run"]);
    assert.equal(unboundPrev.page.slug, "review");
    assert.equal(unboundPrev.summary.toArchive, 1);
    assert.equal(unboundPrev.slots.toArchive[0].slotKey, "existing-slot");
    const unboundPub = runJson(["batch", "--manifest", unboundNext]);
    assert.equal(unboundPub.archived.length, 1);
    assert.equal(unboundPub.archived[0].slotKey, "existing-slot");

    // 1b. C1: When only parent/leaf exists, previewing --page leaf must NOT target parent/leaf
    const nestedOnlyInit = path.join(tmpRoot, "r3-nested-only.json");
    fs.writeFileSync(
      nestedOnlyInit,
      JSON.stringify({
        page: "r3-parent/r3-leaf",
        notes: [{ slotKey: "nested-only-slot", title: "Nested", body: "Inside parent" }],
      })
    );
    runJson(["batch", "--manifest", nestedOnlyInit]);

    const rootLeafCheck = path.join(tmpRoot, "r3-root-leaf.json");
    fs.writeFileSync(
      rootLeafCheck,
      JSON.stringify({
        page: "r3-leaf",
        archiveOmitted: true,
        notes: [{ slotKey: "root-only-slot", title: "Root", body: "At root" }],
      })
    );
    const rootLeafPrev = runJson(["batch", "--manifest", rootLeafCheck, "--dry-run"]);
    assert.equal(rootLeafPrev.page.exists, false);
    assert.equal(rootLeafPrev.summary.toArchive, 0);
    const rootLeafPub = runJson(["batch", "--manifest", rootLeafCheck]);
    assert.equal(rootLeafPub.archived, undefined);
    const nestedAfter = runJson(["export", "--page", "r3-parent/r3-leaf", "--format", "json"]);
    assert.equal(nestedAfter.items.some((i) => i.slotKey === "nested-only-slot"), true);

    // 2a. M3: Retargeting reference `r` from `old` to `new` while archiving `extra` and `old` succeeds atomically
    const retargetInit = path.join(tmpRoot, "r3-retarget-init.json");
    fs.writeFileSync(
      retargetInit,
      JSON.stringify({
        page: "r3-retarget",
        notes: [
          { slotKey: "old", title: "Old Dest", body: "To be retired" },
          { slotKey: "extra", title: "Extra", body: "Also retired" },
        ],
        items: [{ refSlotKey: "old", slotKey: "r", title: "Pointer" }],
      })
    );
    runJson(["batch", "--manifest", retargetInit]);

    const retargetBatch = path.join(tmpRoot, "r3-retarget-run.json");
    fs.writeFileSync(
      retargetBatch,
      JSON.stringify({
        page: "r3-retarget",
        archiveSlots: ["extra", "old"],
        notes: [{ slotKey: "new", title: "New Dest", body: "Replacement target" }],
        items: [{ refSlotKey: "new", slotKey: "r", title: "Pointer" }],
      })
    );
    const retargetPrev = runJson(["batch", "--manifest", retargetBatch, "--dry-run"]);
    assert.equal(retargetPrev.summary.toArchive, 2);
    const retargetPub = runJson(["batch", "--manifest", retargetBatch]);
    assert.equal(retargetPub.archived.length, 2);
    const retargetExport = runJson(["export", "--page", "r3-retarget", "--format", "json"]);
    assert.equal(retargetExport.items.find((i) => i.slotKey === "r")?.refSlotKey, "new");
    assert.equal(retargetExport.items.some((i) => i.slotKey === "old" || i.slotKey === "extra"), false);

    // 2b. M3: Archiving a C -> B -> A chain in arbitrary order succeeds cleanly
    const chainInit = path.join(tmpRoot, "r3-chain-init.json");
    fs.writeFileSync(
      chainInit,
      JSON.stringify({
        page: "r3-chain",
        notes: [{ slotKey: "ch-a", title: "Node A", body: "Root" }],
        items: [
          { refSlotKey: "ch-a", slotKey: "ch-b", title: "Node B" },
          { refSlotKey: "ch-b", slotKey: "ch-c", title: "Node C" },
        ],
      })
    );
    runJson(["batch", "--manifest", chainInit]);

    const chainArchive = path.join(tmpRoot, "r3-chain-archive.json");
    fs.writeFileSync(
      chainArchive,
      JSON.stringify({
        page: "r3-chain",
        archiveSlots: ["ch-b", "ch-a", "ch-c"],
      })
    );
    const chainPub = runJson(["batch", "--manifest", chainArchive]);
    assert.equal(chainPub.archived.length, 3);

    // 3. M3: Unarchiving a reference whose target is still archived must be rejected
    assert.throws(
      () => runCli(["item", "unarchive", "--page", "r3-chain", "--slot", "ch-c"]),
      /archived|not found|target/i
    );
    // Restoring in target-first order succeeds cleanly
    runJson(["item", "unarchive", "--page", "r3-chain", "--slot", "ch-a"]);
    runJson(["item", "unarchive", "--page", "r3-chain", "--slot", "ch-b"]);
    runJson(["item", "unarchive", "--page", "r3-chain", "--slot", "ch-c"]);

    // 4. M2: Sectioned restore after reflow pushes lower sections down so no sections/cards overlap
    const secPushInit = path.join(tmpRoot, "r3-sec-push.json");
    fs.writeFileSync(
      secPushInit,
      JSON.stringify({
        page: "r3-sec-push",
        columns: [["Top Sec", "Bottom Sec"]],
        notes: [
          { slotKey: "top-1", section: "Top Sec", title: "Top 1", body: "First" },
          { slotKey: "top-2", section: "Top Sec", title: "Top 2", body: "Second" },
          { slotKey: "bot-1", section: "Bottom Sec", title: "Bot 1", body: "Below" },
        ],
      })
    );
    runJson(["batch", "--manifest", secPushInit]);
    runJson(["item", "archive", "--page", "r3-sec-push", "--slot", "top-1"]);
    runJson(["page", "auto-layout", "--page", "r3-sec-push"]);
    runJson(["item", "unarchive", "--page", "r3-sec-push", "--slot", "top-1"]);

    const secPushExport = runJson(["export", "--page", "r3-sec-push", "--format", "json"]);
    const topSec = secPushExport.sections.find((s) => s.title === "Top Sec");
    const botSec = secPushExport.sections.find((s) => s.title === "Bottom Sec");
    const top1 = secPushExport.items.find((i) => i.slotKey === "top-1");
    const bot1 = secPushExport.items.find((i) => i.slotKey === "bot-1");
    assert.equal(
      boxesOverlap(topSec, botSec),
      false,
      `Top section (${topSec.y}..${topSec.y + topSec.height}) must not overlap Bottom section (${botSec.y}..${botSec.y + botSec.height})`
    );
    assert.equal(
      boxesOverlap(
        { x: top1.x, y: top1.y, width: top1.width, height: top1.height + 24 },
        { x: bot1.x, y: bot1.y, width: bot1.width, height: bot1.height + 24 }
      ),
      false,
      "Restored top-1 card must not overlap bot-1 card"
    );

    // 5. M5: Restoring first of two side-by-side notes with autoLayout: false -> preview & publish both report 0 overflow
    const sideInit = path.join(tmpRoot, "r3-side-notes.json");
    fs.writeFileSync(
      sideInit,
      JSON.stringify({
        page: "r3-side-notes",
        autoLayout: false,
        sections: [{ title: "Pair Box" }],
        notes: [
          { slotKey: "side-1", section: "Pair Box", title: "Side 1", body: "Left" },
          { slotKey: "side-2", section: "Pair Box", title: "Side 2", body: "Right" },
        ],
      })
    );
    runJson(["batch", "--manifest", sideInit]);
    const sideInitExport = runJson(["export", "--page", "r3-side-notes", "--format", "json"]);
    const pairBoxSec = sideInitExport.sections.find((s) => s.title === "Pair Box");
    // Fit the section once to wrap both side-by-side notes cleanly
    runJson(["batch", "--manifest", sideInit, "--fit-sections"]);
    // Archive side-1 without reflowing
    runJson(["item", "archive", "--page", "r3-side-notes", "--slot", "side-1"]);

    const restoreSide1 = path.join(tmpRoot, "r3-side-restore.json");
    fs.writeFileSync(
      restoreSide1,
      JSON.stringify({
        page: "r3-side-notes",
        autoLayout: false,
        notes: [{ slotKey: "side-1", section: "Pair Box", title: "Side 1", body: "Restored" }],
      })
    );
    const sideRestorePrev = runJson(["batch", "--manifest", restoreSide1, "--dry-run"]);
    assert.equal(sideRestorePrev.sectionOverflows, undefined, `Preview must not report false overflow for restored side-1 (section ${pairBoxSec.id})`);
    const sideRestorePub = runJson(["batch", "--manifest", restoreSide1]);
    assert.equal(sideRestorePub.sectionOverflows, undefined, "Publish must not report overflow for restored side-1");
  });

  it("Round 4 review regressions: relative repoPath, unchanged-ref DAG retargeting, deferred/new-section overflow parity, horizontal pair restore, delete-item ref guard, slot-to-section ref diff", async () => {
    const boxesOverlap = (a, b) =>
      a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;

    // 1. Relative repoPath: "." must resolve against the CLI CWD, NOT the daemon CWD
    const relAInit = path.join(tmpRoot, "r4-rel-a.json");
    fs.writeFileSync(
      relAInit,
      JSON.stringify({
        page: "r4-shared-rel",
        notes: [{ slotKey: "repo-a-keep", title: "Repo A Card", body: "Belongs to repo A" }],
      })
    );
    runJson(["batch", "--manifest", relAInit]);

    const repoBDir = path.join(tmpRoot, "r4-repo-b");
    fs.mkdirSync(repoBDir, { recursive: true });
    const relBManifest = path.join(repoBDir, "r4-rel-b.json");
    fs.writeFileSync(
      relBManifest,
      JSON.stringify({
        repoPath: ".",
        page: "r4-shared-rel",
        archiveOmitted: true,
        notes: [{ slotKey: "repo-b-card", title: "Repo B Card", body: "Belongs to repo B" }],
      })
    );
    const relBPrev = runJson(["batch", "--manifest", relBManifest, "--dry-run"], repoBDir);
    assert.equal(relBPrev.summary.toArchive, 0);
    const relBPub = runJson(["batch", "--manifest", relBManifest], repoBDir);
    assert.equal(relBPub.archived, undefined);
    // Verify Repo A's card was NOT touched
    const repoAAfter = runJson(["export", "--page", "r4-shared-rel", "--format", "json"]);
    assert.equal(repoAAfter.items.some((i) => i.slotKey === "repo-a-keep"), true);

    // 2. Unchanged intermediate ref DAG retargeting: C -> B -> A -> D, submit A -> C & B -> D while archiving E
    const dagInit = path.join(tmpRoot, "r4-dag-init.json");
    fs.writeFileSync(
      dagInit,
      JSON.stringify({
        page: "r4-dag",
        notes: [
          { slotKey: "node-d", title: "D", body: "Root target" },
          { slotKey: "node-e", title: "E", body: "Unrelated" },
        ],
        items: [
          { refSlotKey: "node-d", slotKey: "node-a", title: "A" },
          { refSlotKey: "node-a", slotKey: "node-b", title: "B" },
          { refSlotKey: "node-b", slotKey: "node-c", title: "C" },
        ],
      })
    );
    runJson(["batch", "--manifest", dagInit]);

    const dagRetarget = path.join(tmpRoot, "r4-dag-retarget.json");
    fs.writeFileSync(
      dagRetarget,
      JSON.stringify({
        page: "r4-dag",
        archiveSlots: ["node-e"],
        items: [
          { refSlotKey: "node-c", slotKey: "node-a", title: "A" },
          { refSlotKey: "node-d", slotKey: "node-b", title: "B" },
        ],
      })
    );
    const dagPrev = runJson(["batch", "--manifest", dagRetarget, "--dry-run"]);
    assert.equal(dagPrev.summary.toArchive, 1);
    const dagPub = runJson(["batch", "--manifest", dagRetarget]);
    assert.equal(dagPub.archived.length, 1);
    const dagExport = runJson(["export", "--page", "r4-dag", "--format", "json"]);
    assert.equal(dagExport.items.find((i) => i.slotKey === "node-a")?.refSlotKey, "node-c");
    assert.equal(dagExport.items.find((i) => i.slotKey === "node-b")?.refSlotKey, "node-d");
    assert.equal(dagExport.items.find((i) => i.slotKey === "node-c")?.refSlotKey, "node-b");

    // 6. Deleting a referenced item must be rejected with HTTP 400 (no dangling refs left behind)
    const nodeDId = dagExport.items.find((i) => i.slotKey === "node-d").id;
    const delRes = await fetch(`http://127.0.0.1:${port}/api/items/${encodeURIComponent(nodeDId)}`, {
      method: "DELETE",
    });
    assert.equal(delRes.status, 400);
    const dagAfterDel = runJson(["export", "--page", "r4-dag", "--format", "json"]);
    assert.equal(dagAfterDel.items.some((i) => i.slotKey === "node-d"), true);

    // 3a. Deferred Stage C archive overflow parity
    const defInit = path.join(tmpRoot, "r4-def-init.json");
    fs.writeFileSync(
      defInit,
      JSON.stringify({
        page: "r4-def-overflow",
        sections: [{ title: "DefBox" }, { title: "RefBox" }],
        notes: [{ slotKey: "def-old", section: "DefBox", title: "Old", body: "Old body" }],
        items: [{ refSlotKey: "def-old", section: "RefBox", slotKey: "def-ref", title: "Ref" }],
      })
    );
    runJson(["batch", "--manifest", defInit]);

    const defReplace = path.join(tmpRoot, "r4-def-replace.json");
    fs.writeFileSync(
      defReplace,
      JSON.stringify({
        page: "r4-def-overflow",
        autoLayout: false,
        archiveSlots: ["def-old"],
        notes: [{ slotKey: "def-new", section: "DefBox", title: "New", body: "New body" }],
        items: [{ refSlotKey: "def-new", section: "RefBox", slotKey: "def-ref", title: "Ref" }],
      })
    );
    const defPrev = runJson(["batch", "--manifest", defReplace, "--dry-run"]);
    const defPub = runJson(["batch", "--manifest", defReplace]);
    assert.equal(Boolean(defPrev.sectionOverflows?.length), Boolean(defPub.sectionOverflows?.length));
    assert.equal(
      defPrev.sectionOverflows?.[0]?.items?.[0]?.overflowRight,
      defPub.sectionOverflows?.[0]?.items?.[0]?.overflowRight
    );

    // 3b. Newly created section overflow prediction with autoLayout: false
    const newSecOverflow = path.join(tmpRoot, "r4-new-sec-overflow.json");
    fs.writeFileSync(
      newSecOverflow,
      JSON.stringify({
        page: "r4-new-sec-ovf",
        autoLayout: false,
        sections: [{ title: "FreshBox" }],
        notes: [
          { slotKey: "f1", section: "FreshBox", title: "N1", body: "One" },
          { slotKey: "f2", section: "FreshBox", title: "N2", body: "Two" },
          { slotKey: "f3", section: "FreshBox", title: "N3", body: "Three" },
        ],
      })
    );
    const newSecPrev = runJson(["batch", "--manifest", newSecOverflow, "--dry-run"]);
    const newSecPub = runJson(["batch", "--manifest", newSecOverflow]);
    assert.ok(newSecPrev.sectionOverflows?.length > 0, "Preview must predict overflow on newly created section");
    assert.ok(newSecPub.sectionOverflows?.length > 0, "Publish must report overflow on newly created section");
    assert.equal(
      newSecPrev.sectionOverflows[0].items[0].overflowRight,
      newSecPub.sectionOverflows[0].items[0].overflowRight
    );

    // 4. Restoring a wide pair card pushes adjacent column rightward (zero horizontal overlap)
    const imgWideA = path.join(tmpRoot, "r4-wide-a.png");
    const imgWideB = path.join(tmpRoot, "r4-wide-b.png");
    fs.writeFileSync(imgWideA, makeSolidPng(1200, 600, () => [40, 120, 220]));
    fs.writeFileSync(imgWideB, makeSolidPng(1200, 600, () => [220, 100, 40]));
    const pairInit = path.join(tmpRoot, "r4-pair-cols.json");
    fs.writeFileSync(
      pairInit,
      JSON.stringify({
        page: "r4-pair-cols",
        columns: [["Left Col"], ["Right Col"]],
        items: [
          { file: imgWideA, section: "Left Col", group: "wide-pair", slotKey: "wp-1", title: "Wide 1" },
          { file: imgWideB, section: "Left Col", group: "wide-pair", slotKey: "wp-2", title: "Wide 2" },
        ],
        notes: [{ slotKey: "rc-note", section: "Right Col", title: "Right Note", body: "Neighbor" }],
      })
    );
    runJson(["batch", "--manifest", pairInit]);
    runJson(["item", "archive", "--page", "r4-pair-cols", "--slot", "wp-2"]);
    runJson(["page", "auto-layout", "--page", "r4-pair-cols"]);
    runJson(["item", "unarchive", "--page", "r4-pair-cols", "--slot", "wp-2"]);

    const pairExport = runJson(["export", "--page", "r4-pair-cols", "--format", "json"]);
    const leftSec = pairExport.sections.find((s) => s.title === "Left Col");
    const rightSec = pairExport.sections.find((s) => s.title === "Right Col");
    const wp2 = pairExport.items.find((i) => i.slotKey === "wp-2");
    const rcNote = pairExport.items.find((i) => i.slotKey === "rc-note");
    assert.equal(
      boxesOverlap(leftSec, rightSec),
      false,
      `Left section (${leftSec.x}..${leftSec.x + leftSec.width}) must not overlap Right section (${rightSec.x}..${rightSec.x + rightSec.width})`
    );
    assert.equal(
      boxesOverlap(
        { x: wp2.x, y: wp2.y, width: wp2.width, height: wp2.height + 76 },
        { x: rcNote.x, y: rcNote.y, width: rcNote.width, height: rcNote.height + 24 }
      ),
      false,
      "Restored wide pair card must not overlap adjacent column card"
    );

    // 7. Changing a slot reference to its containing section must be classified as revised in preview
    const switchInit = path.join(tmpRoot, "r4-switch-init.json");
    fs.writeFileSync(
      switchInit,
      JSON.stringify({
        page: "r4-switch-ref",
        sections: [{ title: "TargetSec" }],
        notes: [{ slotKey: "sec-item", section: "TargetSec", title: "Sec Item", body: "Inside TargetSec" }],
        items: [{ refSlotKey: "sec-item", slotKey: "r-switch", title: "Jump" }],
      })
    );
    runJson(["batch", "--manifest", switchInit]);

    const switchToSec = path.join(tmpRoot, "r4-switch-to-sec.json");
    fs.writeFileSync(
      switchToSec,
      JSON.stringify({
        page: "r4-switch-ref",
        items: [{ refSection: "TargetSec", slotKey: "r-switch", title: "Jump" }],
      })
    );
    const switchPrev = runJson(["batch", "--manifest", switchToSec, "--dry-run"]);
    assert.equal(switchPrev.summary.revised, 1);
    assert.equal(switchPrev.summary.unchanged, 0);
  });

  it("Round 5 review regressions: project ID targeting, column-swap restore, right-section both-axis push, ref-before-image preview, manual sizing & ref geom, section delete ref guard", async () => {
    const boxesOverlap = (a, b) =>
      a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;

    // 1. Critical: Passing an existing proj_... ID previews and publishes to the EXACT same project
    const idProjInit = path.join(tmpRoot, "r5-proj-id-init.json");
    fs.writeFileSync(
      idProjInit,
      JSON.stringify({
        project: "r5-id-target",
        page: "board",
        notes: [{ slotKey: "id-keep", title: "Old Card", body: "Initial" }],
      })
    );
    const idInitRes = runJson(["batch", "--manifest", idProjInit]);
    const projId = idInitRes.project.id;
    assert.ok(projId.startsWith("proj_"));

    const idProjNext = path.join(tmpRoot, "r5-proj-id-next.json");
    fs.writeFileSync(
      idProjNext,
      JSON.stringify({
        project: projId,
        page: "board",
        archiveOmitted: true,
        notes: [{ slotKey: "id-new", title: "New Card", body: "Replacement" }],
      })
    );
    const idPrev = runJson(["batch", "--manifest", idProjNext, "--dry-run"]);
    assert.equal(idPrev.project.id, projId);
    assert.equal(idPrev.summary.toArchive, 1);
    const idPub = runJson(["batch", "--manifest", idProjNext]);
    assert.equal(idPub.project.id, projId);
    assert.equal(idPub.archived.length, 1);
    assert.equal(idPub.archived[0].slotKey, "id-keep");

    // 2. Major: Restoring an archived card after swapping columns places it inside its relocated section without overlap
    const swapInit = path.join(tmpRoot, "r5-swap-init.json");
    fs.writeFileSync(
      swapInit,
      JSON.stringify({
        page: "r5-col-swap",
        columns: [["Sec A"], ["Sec B"]],
        notes: [
          { slotKey: "card-a", section: "Sec A", title: "Card A", body: "In A" },
          { slotKey: "card-b", section: "Sec B", title: "Card B", body: "In B" },
        ],
      })
    );
    runJson(["batch", "--manifest", swapInit]);
    runJson(["item", "archive", "--page", "r5-col-swap", "--slot", "card-a"]);
    // Swap columns B <-> A
    const swapCols = path.join(tmpRoot, "r5-swap-cols.json");
    fs.writeFileSync(
      swapCols,
      JSON.stringify({
        page: "r5-col-swap",
        columns: [["Sec B"], ["Sec A"]],
        notes: [{ slotKey: "card-b", section: "Sec B", title: "Card B", body: "In B" }],
      })
    );
    runJson(["batch", "--manifest", swapCols]);
    runJson(["item", "unarchive", "--page", "r5-col-swap", "--slot", "card-a"]);

    const swapExport = runJson(["export", "--page", "r5-col-swap", "--format", "json"]);
    const secA = swapExport.sections.find((s) => s.title === "Sec A");
    const secB = swapExport.sections.find((s) => s.title === "Sec B");
    const cardA = swapExport.items.find((i) => i.slotKey === "card-a");
    const cardB = swapExport.items.find((i) => i.slotKey === "card-b");
    assert.equal(boxesOverlap(secA, secB), false, "Swapped sections must not overlap after restore");
    assert.equal(
      boxesOverlap(
        { x: cardA.x, y: cardA.y, width: cardA.width, height: cardA.height + 24 },
        { x: cardB.x, y: cardB.y, width: cardB.width, height: cardB.height + 24 }
      ),
      false,
      "Restored card A must not overlap card B"
    );
    assert.ok(cardA.x >= secA.x && cardA.x + cardA.width <= secA.x + secA.width, "Restored card A must sit inside relocated Sec A");

    // 3. Major: Growing right-hand section B in both width & height must NOT move left-hand section A past B
    const squareImg = path.join(tmpRoot, "r5-square-900.png");
    fs.writeFileSync(squareImg, makeSolidPng(900, 900, () => [30, 140, 210]));
    const rightGrowInit = path.join(tmpRoot, "r5-right-grow-init.json");
    fs.writeFileSync(
      rightGrowInit,
      JSON.stringify({
        page: "r5-right-grow",
        columns: [["Col Left"], ["Col Right"]],
        notes: [
          { slotKey: "left-n", section: "Col Left", title: "Left Note", body: "Stays left" },
          { slotKey: "right-n", section: "Col Right", title: "Right Note", body: "Right" },
        ],
      })
    );
    runJson(["batch", "--manifest", rightGrowInit]);
    const beforeGrow = runJson(["export", "--page", "r5-right-grow", "--format", "json"]);
    const leftXBefore = beforeGrow.sections.find((s) => s.title === "Col Left").x;

    // Add a large square image to Col Right with fitSections to expand Col Right in both width and height
    const rightGrowAdd = path.join(tmpRoot, "r5-right-grow-add.json");
    fs.writeFileSync(
      rightGrowAdd,
      JSON.stringify({
        page: "r5-right-grow",
        autoLayout: false,
        fitSections: true,
        items: [{ file: squareImg, section: "Col Right", slotKey: "right-sq", title: "Big Square" }],
      })
    );
    runJson(["batch", "--manifest", rightGrowAdd]);
    const afterGrow = runJson(["export", "--page", "r5-right-grow", "--format", "json"]);
    const colLeftAfter = afterGrow.sections.find((s) => s.title === "Col Left");
    const colRightAfter = afterGrow.sections.find((s) => s.title === "Col Right");
    assert.equal(colLeftAfter.x, leftXBefore, "Left-hand section must stay in place when right-hand section grows");
    assert.ok(colLeftAfter.x < colRightAfter.x, "Left column must remain left of Right column");

    // 4. Major: Reference preceding a manually positioned image in manifest.items produces matching overflow in preview & publish
    const refBeforeImg = path.join(tmpRoot, "r5-ref-before-img.json");
    fs.writeFileSync(
      refBeforeImg,
      JSON.stringify({
        page: "r5-ref-order-ovf",
        autoLayout: false,
        sections: [{ title: "Mixed" }],
        items: [
          { refSlotKey: "man-img", section: "Mixed", slotKey: "early-ref", title: "Early Ref" },
          { file: squareImg, section: "Mixed", slotKey: "man-img", title: "Manual Img", x: 128, y: 168, width: 320, height: 320 },
        ],
      })
    );
    const rbiPrev = runJson(["batch", "--manifest", refBeforeImg, "--dry-run"]);
    const rbiPub = runJson(["batch", "--manifest", refBeforeImg]);
    assert.ok(rbiPrev.sectionOverflows?.length > 0, "Preview must predict overflow when ref precedes manual image");
    assert.ok(rbiPub.sectionOverflows?.length > 0, "Publish must report overflow when ref precedes manual image");
    assert.equal(
      rbiPrev.sectionOverflows[0].requiredBounds.height,
      rbiPub.sectionOverflows[0].requiredBounds.height
    );

    // 5. Major: Manual width-only image preserves aspect ratio (200x200, not 200x720) & existing ref geometry updates work
    const sizingManifest = path.join(tmpRoot, "r5-sizing.json");
    fs.writeFileSync(
      sizingManifest,
      JSON.stringify({
        page: "r5-sizing",
        autoLayout: false,
        items: [
          { file: squareImg, slotKey: "sq-200", title: "Square 200", width: 200 },
          { refSlotKey: "sq-200", slotKey: "ref-geom", title: "Geom Ref", x: 500, y: 100, width: 300, height: 140 },
        ],
      })
    );
    runJson(["batch", "--manifest", sizingManifest]);
    const sizingExport1 = runJson(["export", "--page", "r5-sizing", "--format", "json"]);
    const sq200 = sizingExport1.items.find((i) => i.slotKey === "sq-200");
    assert.equal(sq200.width, 200);
    assert.equal(sq200.height, 200, "900x900 image with width: 200 must publish as 200x200, not 200x720");

    // Now update existing reference geometry
    const refGeomUpdate = path.join(tmpRoot, "r5-ref-geom-upd.json");
    fs.writeFileSync(
      refGeomUpdate,
      JSON.stringify({
        page: "r5-sizing",
        autoLayout: false,
        items: [{ refSlotKey: "sq-200", slotKey: "ref-geom", title: "Geom Ref", x: 640, y: 260, width: 420, height: 180 }],
      })
    );
    const refGeomPrev = runJson(["batch", "--manifest", refGeomUpdate, "--dry-run"]);
    assert.equal(refGeomPrev.summary.revised, 1, "Reference geometry update must be classified as revised");
    runJson(["batch", "--manifest", refGeomUpdate]);
    const sizingExport2 = runJson(["export", "--page", "r5-sizing", "--format", "json"]);
    const refGeomAfter = sizingExport2.items.find((i) => i.slotKey === "ref-geom");
    assert.equal(refGeomAfter.x, 640);
    assert.equal(refGeomAfter.y, 260);
    assert.equal(refGeomAfter.width, 420);
    assert.equal(refGeomAfter.height, 180);

    // 6. Major: Deleting a referenced section returns HTTP 400 and preserves the section
    const secRefInit = path.join(tmpRoot, "r5-sec-del-guard.json");
    fs.writeFileSync(
      secRefInit,
      JSON.stringify({
        page: "r5-sec-del-guard",
        sections: [{ title: "Protected Sec" }],
        items: [{ refSection: "Protected Sec", slotKey: "sec-ptr", title: "Section Pointer" }],
      })
    );
    runJson(["batch", "--manifest", secRefInit]);
    const secGuardExport = runJson(["export", "--page", "r5-sec-del-guard", "--format", "json"]);
    const protectedSecId = secGuardExport.sections.find((s) => s.title === "Protected Sec").id;
    const delSecRes = await fetch(`http://127.0.0.1:${port}/api/sections/${encodeURIComponent(protectedSecId)}`, {
      method: "DELETE",
    });
    assert.equal(delSecRes.status, 400, "Deleting a section targeted by an active reference must return 400");
    const secGuardAfter = runJson(["export", "--page", "r5-sec-del-guard", "--format", "json"]);
    assert.equal(secGuardAfter.sections.some((s) => s.id === protectedSecId), true);
  });

  it("Round 6 review regressions: project/page ID collision parity, grouped pair restore after column swap, ref dependency preview order, single-axis positioning, before/after position updates", () => {
    const boxesOverlap = (a, b) =>
      a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;

    // 1. Critical: Project ID collision — newer project whose slug equals slugify(olderProject.id)
    const p1Init = path.join(tmpRoot, "r6-p1-init.json");
    fs.writeFileSync(
      p1Init,
      JSON.stringify({
        project: "r6-alpha",
        page: "board",
        notes: [{ slotKey: "p1-card", title: "P1 Card", body: "Belongs to P1" }],
      })
    );
    const p1Res = runJson(["batch", "--manifest", p1Init]);
    const p1Id = p1Res.project.id;
    const p1SlugifiedId = p1Id.replace(/_/g, "-");

    // Create a newer project whose slug is the slugified ID of P1
    const p2Init = path.join(tmpRoot, "r6-p2-init.json");
    fs.writeFileSync(
      p2Init,
      JSON.stringify({
        project: p1SlugifiedId,
        page: "board",
        notes: [{ slotKey: "p2-card", title: "P2 Card", body: "Belongs to P2" }],
      })
    );
    const p2Res = runJson(["batch", "--manifest", p2Init]);
    assert.notEqual(p2Res.project.id, p1Id);

    // Target P1 by its exact ID: preview and publish must BOTH resolve to P1 and agree on archived slots
    const p1TargetBatch = path.join(tmpRoot, "r6-p1-target.json");
    fs.writeFileSync(
      p1TargetBatch,
      JSON.stringify({
        project: p1Id,
        page: "board",
        archiveOmitted: true,
        notes: [{ slotKey: "p1-next", title: "P1 Next", body: "Updated P1" }],
      })
    );
    const p1Prev = runJson(["batch", "--manifest", p1TargetBatch, "--dry-run"]);
    const p1Pub = runJson(["batch", "--manifest", p1TargetBatch]);
    assert.equal(p1Prev.project.id, p1Id);
    assert.equal(p1Pub.project.id, p1Id);
    assert.deepEqual(
      p1Prev.slots.toArchive.map((s) => s.slotKey),
      p1Pub.archived.map((s) => s.slotKey)
    );
    assert.deepEqual(
      p1Pub.archived.map((s) => s.slotKey),
      ["p1-card"]
    );
    // P2 must be untouched
    const p2After = runJson(["export", "--project", p2Res.project.id, "--page", "board", "--format", "json"]);
    assert.equal(p2After.items.some((i) => i.slotKey === "p2-card"), true);

    // 2. Critical: Page ID collision — sibling page whose slug equals slugify(originalPage.id)
    const pg1Init = path.join(tmpRoot, "r6-pg1-init.json");
    fs.writeFileSync(
      pg1Init,
      JSON.stringify({
        page: "r6-pg-real",
        notes: [{ slotKey: "pg1-card", title: "PG1 Card", body: "On real page" }],
      })
    );
    const pg1Res = runJson(["batch", "--manifest", pg1Init]);
    const pg1Id = pg1Res.page.id;
    const pg1SlugifiedId = pg1Id.replace(/_/g, "-");

    const pg2Init = path.join(tmpRoot, "r6-pg2-init.json");
    fs.writeFileSync(
      pg2Init,
      JSON.stringify({
        page: pg1SlugifiedId,
        notes: [{ slotKey: "pg2-card", title: "PG2 Card", body: "On slug-colliding page" }],
      })
    );
    runJson(["batch", "--manifest", pg2Init]);

    const pg1TargetBatch = path.join(tmpRoot, "r6-pg1-target.json");
    fs.writeFileSync(
      pg1TargetBatch,
      JSON.stringify({
        page: pg1Id,
        archiveOmitted: true,
        notes: [{ slotKey: "pg1-next", title: "PG1 Next", body: "Updated PG1" }],
      })
    );
    const pg1Prev = runJson(["batch", "--manifest", pg1TargetBatch, "--dry-run"]);
    const pg1Pub = runJson(["batch", "--manifest", pg1TargetBatch]);
    assert.equal(pg1Prev.page.id, pg1Id);
    assert.equal(pg1Pub.page.id, pg1Id);
    assert.deepEqual(
      pg1Prev.slots.toArchive.map((s) => s.slotKey),
      pg1Pub.archived.map((s) => s.slotKey)
    );
    assert.deepEqual(
      pg1Pub.archived.map((s) => s.slotKey),
      ["pg1-card"]
    );
    // PG2 must remain untouched
    const pg2After = runJson(["export", "--page", pg1SlugifiedId, "--format", "json"]);
    assert.equal(pg2After.items.some((i) => i.slotKey === "pg2-card"), true);

    // 3. Major: Archive BOTH members of a pair, swap columns, then restore one member -> no self-sibling overlap
    const imgSmallA = path.join(tmpRoot, "r6-pair-a.png");
    const imgSmallB = path.join(tmpRoot, "r6-pair-b.png");
    fs.writeFileSync(imgSmallA, makeSolidPng(400, 300, () => [20, 160, 120]));
    fs.writeFileSync(imgSmallB, makeSolidPng(400, 300, () => [180, 90, 200]));
    const grpSwapInit = path.join(tmpRoot, "r6-grp-swap-init.json");
    fs.writeFileSync(
      grpSwapInit,
      JSON.stringify({
        page: "r6-grp-swap",
        columns: [["Pair Sec"], ["Neighbor Sec"]],
        items: [
          { file: imgSmallA, section: "Pair Sec", group: "duo", slotKey: "duo-1", title: "Duo 1" },
          { file: imgSmallB, section: "Pair Sec", group: "duo", slotKey: "duo-2", title: "Duo 2" },
        ],
        notes: [{ slotKey: "nbr-1", section: "Neighbor Sec", title: "Neighbor", body: "In Neighbor Sec" }],
      })
    );
    runJson(["batch", "--manifest", grpSwapInit]);
    runJson(["item", "archive", "--page", "r6-grp-swap", "--slot", "duo-1"]);
    runJson(["item", "archive", "--page", "r6-grp-swap", "--slot", "duo-2"]);
    // Swap columns so Neighbor Sec is left (x=80) and Pair Sec is right
    const grpSwapCols = path.join(tmpRoot, "r6-grp-swap-cols.json");
    fs.writeFileSync(
      grpSwapCols,
      JSON.stringify({
        page: "r6-grp-swap",
        columns: [["Neighbor Sec"], ["Pair Sec"]],
        notes: [{ slotKey: "nbr-1", section: "Neighbor Sec", title: "Neighbor", body: "In Neighbor Sec" }],
      })
    );
    runJson(["batch", "--manifest", grpSwapCols]);
    runJson(["item", "unarchive", "--page", "r6-grp-swap", "--slot", "duo-1"]);

    const grpSwapExport = runJson(["export", "--page", "r6-grp-swap", "--format", "json"]);
    const pairSec = grpSwapExport.sections.find((s) => s.title === "Pair Sec");
    const nbrSec = grpSwapExport.sections.find((s) => s.title === "Neighbor Sec");
    const duo1 = grpSwapExport.items.find((i) => i.slotKey === "duo-1");
    assert.equal(
      boxesOverlap(pairSec, nbrSec),
      false,
      `Pair Sec (${pairSec.x}..${pairSec.x + pairSec.width}) must not overlap Neighbor Sec (${nbrSec.x}..${nbrSec.x + nbrSec.width})`
    );
    assert.ok(duo1.x >= pairSec.x && duo1.x + duo1.width <= pairSec.x + pairSec.width);

    // 4. Major: Reference dependency order in preview matches publish (A -> B -> img, A listed before manual B)
    const refDepManifest = path.join(tmpRoot, "r6-ref-dep-order.json");
    fs.writeFileSync(
      refDepManifest,
      JSON.stringify({
        page: "r6-ref-dep-ovf",
        autoLayout: false,
        sections: [{ title: "ChainSec" }],
        items: [
          { refSlotKey: "ref-b", section: "ChainSec", slotKey: "ref-a", title: "Ref A" },
          { refSlotKey: "base-img", section: "ChainSec", slotKey: "ref-b", title: "Ref B", x: 128, y: 400 },
          { file: imgSmallA, section: "ChainSec", slotKey: "base-img", title: "Base Img", x: 560, y: 168, width: 200, height: 150 },
        ],
      })
    );
    const refDepPrev = runJson(["batch", "--manifest", refDepManifest, "--dry-run"]);
    const refDepPub = runJson(["batch", "--manifest", refDepManifest]);
    assert.ok(refDepPrev.sectionOverflows?.length > 0, "Preview must schedule B before A and predict overflow");
    assert.ok(refDepPub.sectionOverflows?.length > 0, "Publish must report overflow");
    assert.equal(
      refDepPrev.sectionOverflows[0].requiredBounds.height,
      refDepPub.sectionOverflows[0].requiredBounds.height
    );

    // 5. Major: Single-axis positioning (x: 1200 without y) produces matching overflow in preview & publish
    const singleAxisManifest = path.join(tmpRoot, "r6-single-axis.json");
    fs.writeFileSync(
      singleAxisManifest,
      JSON.stringify({
        page: "r6-single-axis",
        autoLayout: false,
        sections: [{ title: "AxisSec" }],
        items: [{ file: imgSmallA, section: "AxisSec", slotKey: "x-only", title: "X Only", x: 1200, width: 200, height: 150 }],
      })
    );
    const saPrev = runJson(["batch", "--manifest", singleAxisManifest, "--dry-run"]);
    const saPub = runJson(["batch", "--manifest", singleAxisManifest]);
    assert.ok(saPrev.sectionOverflows?.length > 0, "Preview must honor single-axis x: 1200");
    assert.ok(saPub.sectionOverflows?.length > 0, "Publish must report overflow for x: 1200");
    assert.equal(
      saPrev.sectionOverflows[0].requiredBounds.width,
      saPub.sectionOverflows[0].requiredBounds.width
    );

    // 6. Major: Existing before/after slot honors position update (x: 128 -> x: 1200) in BOTH preview & publish
    const baInit = path.join(tmpRoot, "r6-ba-pos-init.json");
    fs.writeFileSync(
      baInit,
      JSON.stringify({
        page: "r6-ba-pos",
        autoLayout: false,
        sections: [{ title: "BASec" }],
        items: [
          {
            beforeFile: imgSmallA,
            afterFile: imgSmallB,
            section: "BASec",
            slotKey: "ba-slot",
            title: "Before/After",
            x: 128,
            y: 168,
            width: 200,
            height: 150,
          },
        ],
      })
    );
    runJson(["batch", "--manifest", baInit]);

    const baMove = path.join(tmpRoot, "r6-ba-pos-move.json");
    fs.writeFileSync(
      baMove,
      JSON.stringify({
        page: "r6-ba-pos",
        autoLayout: false,
        items: [
          {
            beforeFile: imgSmallA,
            afterFile: imgSmallB,
            section: "BASec",
            slotKey: "ba-slot",
            title: "Before/After",
            x: 1200,
            y: 168,
            width: 200,
            height: 150,
          },
        ],
      })
    );
    const baMovePrev = runJson(["batch", "--manifest", baMove, "--dry-run"]);
    const baMovePub = runJson(["batch", "--manifest", baMove]);
    assert.equal(baMovePrev.summary.revised, 1);
    assert.ok(baMovePrev.sectionOverflows?.length > 0);
    assert.ok(baMovePub.sectionOverflows?.length > 0);
    assert.equal(
      baMovePrev.sectionOverflows[0].requiredBounds.width,
      baMovePub.sectionOverflows[0].requiredBounds.width
    );
    const baAfterExport = runJson(["export", "--page", "r6-ba-pos", "--format", "json"]);
    assert.equal(baAfterExport.items.find((i) => i.slotKey === "ba-slot").x, 1200);
  });

  it("Round 7 review regressions: project-ID/repo-path conflict, whitespace IDs, invalid manifest field types, tall pair restore row-shift, autoLayout explicit sizing, sourcePath-only diff", () => {
    const boxesOverlap = (a, b) =>
      a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;

    // 1. Critical: Conflicting project A ID + project B repoPath (where B's slug === slugify(A.id)) is rejected
    const conflictAInit = path.join(tmpRoot, "r7-conf-a.json");
    fs.writeFileSync(
      conflictAInit,
      JSON.stringify({
        project: "r7-conf-alpha",
        page: "board",
        notes: [{ slotKey: "ca-card", title: "A Card", body: "In A" }],
      })
    );
    const confARes = runJson(["batch", "--manifest", conflictAInit]);
    const confAId = confARes.project.id;
    const confASlugified = confAId.replace(/_/g, "-");

    const confBRepo = path.join(tmpRoot, "r7-conf-b-repo");
    fs.mkdirSync(confBRepo, { recursive: true });
    const conflictBInit = path.join(tmpRoot, "r7-conf-b.json");
    fs.writeFileSync(
      conflictBInit,
      JSON.stringify({
        project: confASlugified,
        repoPath: confBRepo,
        page: "board",
        notes: [{ slotKey: "cb-card", title: "B Card", body: "In B" }],
      })
    );
    runJson(["batch", "--manifest", conflictBInit]);

    const conflictAttack = path.join(tmpRoot, "r7-conf-attack.json");
    fs.writeFileSync(
      conflictAttack,
      JSON.stringify({
        project: confAId,
        repoPath: confBRepo,
        page: "board",
        archiveOmitted: true,
        notes: [{ slotKey: "attacker", title: "Attacker", body: "Should fail" }],
      })
    );
    assert.throws(() => runCli(["batch", "--manifest", conflictAttack, "--dry-run", "--json"]), /Conflicting targets/i);
    assert.throws(() => runCli(["batch", "--manifest", conflictAttack, "--json"]), /Conflicting targets/i);
    const confBAfter = runJson(["export", "--project", confASlugified, "--page", "board", "--format", "json"]);
    assert.equal(confBAfter.items.some((i) => i.slotKey === "cb-card"), true);

    // 2. Critical: Whitespace around project & page IDs preserves exact preview/publish parity
    const wsPageId = confARes.page.id;
    const wsManifest = path.join(tmpRoot, "r7-ws-ids.json");
    fs.writeFileSync(
      wsManifest,
      JSON.stringify({
        project: ` ${confAId} `,
        page: ` ${wsPageId} `,
        archiveOmitted: true,
        notes: [{ slotKey: "ca-next", title: "A Next", body: "Trimmed match" }],
      })
    );
    const wsPrev = runJson(["batch", "--manifest", wsManifest, "--dry-run"]);
    const wsPub = runJson(["batch", "--manifest", wsManifest]);
    assert.equal(wsPrev.project.id, confAId);
    assert.equal(wsPub.project.id, confAId);
    assert.equal(wsPrev.page.id, wsPageId);
    assert.equal(wsPub.page.id, wsPageId);
    assert.deepEqual(
      wsPrev.slots.toArchive.map((s) => s.slotKey),
      wsPub.archived.map((s) => s.slotKey)
    );

    // 3. Critical: Invalid non-string target/metadata fields reject atomically BEFORE any archive/mutation
    const badPageManifest = path.join(tmpRoot, "r7-bad-page.json");
    fs.writeFileSync(
      badPageManifest,
      JSON.stringify({
        page: { bad: true },
        notes: [{ slotKey: "x", title: "X", body: "Y" }],
      })
    );
    assert.throws(() => runCli(["batch", "--manifest", badPageManifest, "--json"]), /Manifest.*page.*non-empty string/i);

    const img150 = path.join(tmpRoot, "r7-sq-150.png");
    fs.writeFileSync(img150, makeSolidPng(150, 150, () => [80, 140, 220]));
    const badCaptionManifest = path.join(tmpRoot, "r7-bad-caption.json");
    fs.writeFileSync(
      badCaptionManifest,
      JSON.stringify({
        project: confAId,
        page: wsPageId,
        archiveOmitted: true,
        items: [{ file: img150, slotKey: "bad-cap", title: "Bad Cap", caption: { nope: 1 } }],
      })
    );
    assert.throws(() => runCli(["batch", "--manifest", badCaptionManifest, "--json"]), /non-string.*caption/i);
    // Ensure ca-next was NOT archived when bad-caption failed
    const afterBadCap = runJson(["export", "--project", confAId, "--page", wsPageId, "--format", "json"]);
    assert.equal(afterBadCap.items.some((i) => i.slotKey === "ca-next"), true);

    // 4. Major: Restoring taller pair member (200x110 / 250x900) shifts following row (700x120) cleanly with zero overlap
    const imgShort = path.join(tmpRoot, "r7-short-200x110.png");
    const imgTall = path.join(tmpRoot, "r7-tall-250x900.png");
    const imgRow2 = path.join(tmpRoot, "r7-row2-700x120.png");
    fs.writeFileSync(imgShort, makeSolidPng(200, 110, () => [30, 180, 90]));
    fs.writeFileSync(imgTall, makeSolidPng(250, 900, () => [200, 70, 70]));
    fs.writeFileSync(imgRow2, makeSolidPng(700, 120, () => [70, 90, 200]));
    const tallPairInit = path.join(tmpRoot, "r7-tall-pair.json");
    fs.writeFileSync(
      tallPairInit,
      JSON.stringify({
        page: "r7-tall-pair",
        sections: [{ title: "TallPairSec" }],
        items: [
          { file: imgShort, section: "TallPairSec", group: "tp", slotKey: "tp-short", title: "Short", width: 200, height: 110 },
          { file: imgTall, section: "TallPairSec", group: "tp", slotKey: "tp-tall", title: "Tall", width: 250, height: 900 },
          { file: imgRow2, section: "TallPairSec", slotKey: "tp-row2", title: "Row 2", width: 700, height: 120 },
        ],
      })
    );
    runJson(["batch", "--manifest", tallPairInit]);
    runJson(["item", "archive", "--page", "r7-tall-pair", "--slot", "tp-tall"]);
    runJson(["page", "auto-layout", "--page", "r7-tall-pair"]);
    runJson(["item", "unarchive", "--page", "r7-tall-pair", "--slot", "tp-tall"]);

    const tpExport = runJson(["export", "--page", "r7-tall-pair", "--format", "json"]);
    const tpTall = tpExport.items.find((i) => i.slotKey === "tp-tall");
    const tpRow2 = tpExport.items.find((i) => i.slotKey === "tp-row2");
    assert.equal(
      boxesOverlap(
        { x: tpTall.x, y: tpTall.y, width: tpTall.width, height: tpTall.height + 76 },
        { x: tpRow2.x, y: tpRow2.y, width: tpRow2.width, height: tpRow2.height + 76 }
      ),
      false,
      `Restored tall pair card (${tpTall.y}..${tpTall.y + tpTall.height + 76}) must not overlap Row 2 (${tpRow2.y}..${tpRow2.y + tpRow2.height + 76})`
    );

    // 5. Major: Default auto-layout preserves explicit width: 100 on 150x150 image & identical rerun is unchanged
    const expSizeManifest = path.join(tmpRoot, "r7-exp-size.json");
    fs.writeFileSync(
      expSizeManifest,
      JSON.stringify({
        page: "r7-exp-size",
        items: [{ file: img150, slotKey: "sized-100", title: "Sized 100", width: 100, sourcePath: "src/a.tsx" }],
      })
    );
    runJson(["batch", "--manifest", expSizeManifest]);
    const expExport = runJson(["export", "--page", "r7-exp-size", "--format", "json"]);
    const sized = expExport.items.find((i) => i.slotKey === "sized-100");
    assert.equal(sized.width, 100);
    assert.equal(sized.height, 100);
    const expRerunPrev = runJson(["batch", "--manifest", expSizeManifest, "--dry-run"]);
    assert.equal(expRerunPrev.summary.unchanged, 1);
    assert.equal(expRerunPrev.summary.revised, 0);

    // 6. Moderate: Source-path-only revision is classified as revised in preview
    const srcOnlyManifest = path.join(tmpRoot, "r7-src-only.json");
    fs.writeFileSync(
      srcOnlyManifest,
      JSON.stringify({
        page: "r7-exp-size",
        items: [{ file: img150, slotKey: "sized-100", title: "Sized 100", width: 100, sourcePath: "src/b.tsx" }],
      })
    );
    const srcOnlyPrev = runJson(["batch", "--manifest", srcOnlyManifest, "--dry-run"]);
    assert.equal(srcOnlyPrev.summary.revised, 1);
    assert.equal(srcOnlyPrev.summary.unchanged, 0);
  });

  it("Round 8 review regressions: conflicting /pages/<id> URL, ambiguous nested page archive, slotKey trim parity, partial section.column preservation, grouped-restore preview overflow, leftward fit push, nullable sourcePath clearing", async () => {
    const boxesOverlap = (a, b) =>
      a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;

    // 1. Critical: Conflicting /pages/<id> URL + manifest project/page must fail in BOTH preview and publish
    const alphaInit = path.join(tmpRoot, "r8-alpha.json");
    fs.writeFileSync(
      alphaInit,
      JSON.stringify({
        project: "r8-alpha",
        page: "a",
        notes: [{ slotKey: "a-card", title: "Alpha Card", body: "Alpha" }],
      })
    );
    runJson(["batch", "--manifest", alphaInit]);

    const betaInit = path.join(tmpRoot, "r8-beta.json");
    fs.writeFileSync(
      betaInit,
      JSON.stringify({
        project: "r8-beta",
        page: "b",
        notes: [{ slotKey: "b-card", title: "Beta Card", body: "Beta" }],
      })
    );
    const betaRes = runJson(["batch", "--manifest", betaInit]);
    const betaPageUrl = `${baseUrl}/pages/${betaRes.page.id}`;

    const conflictUrlManifest = path.join(tmpRoot, "r8-conflict-url.json");
    fs.writeFileSync(
      conflictUrlManifest,
      JSON.stringify({
        project: "r8-alpha",
        page: "a",
        archiveOmitted: true,
        notes: [{ slotKey: "bad", title: "Bad", body: "Should fail" }],
      })
    );
    assert.throws(
      () => runCli(["batch", "--manifest", conflictUrlManifest, "--url", betaPageUrl, "--dry-run", "--json"]),
      /Conflicting targets/i
    );
    assert.throws(
      () => runCli(["batch", "--manifest", conflictUrlManifest, "--url", betaPageUrl, "--json"]),
      /Conflicting targets/i
    );
    const betaAfter = runJson(["export", "--project", "r8-beta", "--page", "b", "--format", "json"]);
    assert.equal(betaAfter.items.some((i) => i.slotKey === "b-card"), true);

    // 2. Critical: Ambiguous nested page names (one/review + two/review) fail instead of archiving silently
    const amb1 = path.join(tmpRoot, "r8-amb1.json");
    fs.writeFileSync(
      amb1,
      JSON.stringify({
        page: "r8-one/r8-review",
        notes: [{ slotKey: "common", title: "Common One", body: "One" }],
      })
    );
    runJson(["batch", "--manifest", amb1]);
    const amb2 = path.join(tmpRoot, "r8-amb2.json");
    fs.writeFileSync(
      amb2,
      JSON.stringify({
        page: "r8-two/r8-review",
        notes: [{ slotKey: "common", title: "Common Two", body: "Two" }],
      })
    );
    runJson(["batch", "--manifest", amb2]);
    assert.throws(
      () => runCli(["item", "archive", "--page", "r8-review", "--slot", "common"]),
      /Page not found|Ambiguous --page/i
    );

    // 3. Critical: SlotKey whitespace trimming prevents duplicate "k" and " k " slots
    const dupTrimManifest = path.join(tmpRoot, "r8-dup-trim.json");
    fs.writeFileSync(
      dupTrimManifest,
      JSON.stringify({
        page: "r8-trim-slots",
        notes: [
          { slotKey: "k", title: "K1", body: "One" },
          { slotKey: " k ", title: "K2", body: "Two" },
        ],
      })
    );
    assert.throws(() => runCli(["batch", "--manifest", dupTrimManifest, "--json"]), /Duplicate slotKey/i);

    // 4. Major: Partial manifest with section.column: 1 preserves column 1 instead of collapsing to column 0
    const colInit = path.join(tmpRoot, "r8-col-init.json");
    fs.writeFileSync(
      colInit,
      JSON.stringify({
        page: "r8-col-partial",
        sections: [
          { title: "Left", column: 0 },
          { title: "Right", column: 1 },
        ],
        notes: [
          { slotKey: "l-n", section: "Left", title: "Left Note", body: "L" },
          { slotKey: "r-n", section: "Right", title: "Right Note", body: "R" },
        ],
      })
    );
    runJson(["batch", "--manifest", colInit]);
    const colBefore = runJson(["export", "--page", "r8-col-partial", "--format", "json"]);
    const rightBefore = colBefore.sections.find((s) => s.title === "Right");
    assert.equal(rightBefore.columnIndex, 1);

    const colPartial = path.join(tmpRoot, "r8-col-partial.json");
    fs.writeFileSync(
      colPartial,
      JSON.stringify({
        page: "r8-col-partial",
        sections: [{ title: "Right", column: 1 }],
        notes: [{ slotKey: "r-n", section: "Right", title: "Right Note", body: "R updated" }],
      })
    );
    runJson(["batch", "--manifest", colPartial]);
    const colAfter = runJson(["export", "--page", "r8-col-partial", "--format", "json"]);
    const leftAfter = colAfter.sections.find((s) => s.title === "Left");
    const rightAfter = colAfter.sections.find((s) => s.title === "Right");
    assert.equal(rightAfter.columnIndex, 1);
    assert.ok(rightAfter.x > leftAfter.x, `Right section (x=${rightAfter.x}) must stay right of Left (x=${leftAfter.x})`);

    // 5. Major: Preview predicts overflow caused by grouped-restore row shift (matches publish height 1:1)
    const imgS = path.join(tmpRoot, "r8-s.png");
    const imgT = path.join(tmpRoot, "r8-t.png");
    const imgR2 = path.join(tmpRoot, "r8-r2.png");
    fs.writeFileSync(imgS, makeSolidPng(200, 110, () => [20, 160, 100]));
    fs.writeFileSync(imgT, makeSolidPng(250, 900, () => [210, 60, 60]));
    fs.writeFileSync(imgR2, makeSolidPng(700, 120, () => [50, 90, 220]));
    const grInit = path.join(tmpRoot, "r8-gr-init.json");
    fs.writeFileSync(
      grInit,
      JSON.stringify({
        page: "r8-gr-prev",
        sections: [{ title: "GRSec" }],
        items: [
          { file: imgS, section: "GRSec", group: "gp", slotKey: "gr-s", title: "S", width: 200, height: 110 },
          { file: imgT, section: "GRSec", group: "gp", slotKey: "gr-t", title: "T", width: 250, height: 900 },
          { file: imgR2, section: "GRSec", slotKey: "gr-r2", title: "R2", width: 700, height: 120 },
        ],
      })
    );
    runJson(["batch", "--manifest", grInit]);
    runJson(["item", "archive", "--page", "r8-gr-prev", "--slot", "gr-t"]);
    runJson(["page", "auto-layout", "--page", "r8-gr-prev"]);
    // Resize section to 1100px height (fits T alone, but overflows once R2 shifts below T)
    const grMid = runJson(["export", "--page", "r8-gr-prev", "--format", "json"]);
    const grSecId = grMid.sections.find((s) => s.title === "GRSec").id;
    await fetch(`${baseUrl}/api/sections/${encodeURIComponent(grSecId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ height: 1100 }),
    });
    const grRestore = path.join(tmpRoot, "r8-gr-restore.json");
    fs.writeFileSync(
      grRestore,
      JSON.stringify({
        page: "r8-gr-prev",
        autoLayout: false,
        items: [{ file: imgT, section: "GRSec", group: "gp", slotKey: "gr-t", title: "T", width: 250, height: 900 }],
      })
    );
    const grPrev = runJson(["batch", "--manifest", grRestore, "--dry-run"]);
    const grPub = runJson(["batch", "--manifest", grRestore]);
    assert.ok(grPrev.sectionOverflows?.length > 0, "Preview must predict overflow from grouped-restore row shift");
    assert.ok(grPub.sectionOverflows?.length > 0, "Publish must report overflow from grouped-restore row shift");
    assert.equal(
      grPrev.sectionOverflows[0].requiredBounds.height,
      grPub.sectionOverflows[0].requiredBounds.height
    );

    // 6. Major: Explicit fit on leftward overflow shifts expanded section clear of left-hand neighbor (zero overlap)
    const leftFitInit = path.join(tmpRoot, "r8-left-fit.json");
    fs.writeFileSync(
      leftFitInit,
      JSON.stringify({
        page: "r8-left-fit",
        columns: [["LCol"], ["RCol"]],
        notes: [
          { slotKey: "lc-n", section: "LCol", title: "L", body: "Left" },
          { slotKey: "rc-n", section: "RCol", title: "R", body: "Right" },
        ],
      })
    );
    runJson(["batch", "--manifest", leftFitInit]);
    const lfBefore = runJson(["export", "--page", "r8-left-fit", "--format", "json"]);
    const rcSec = lfBefore.sections.find((s) => s.title === "RCol");
    const rcNote = lfBefore.items.find((i) => i.slotKey === "rc-n");
    // Move RCol's card leftward past RCol's left edge (into the gap near LCol)
    await fetch(`${baseUrl}/api/items/${encodeURIComponent(rcNote.id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ x: rcSec.x - 210 }),
    });
    const fitRes = await fetch(`${baseUrl}/api/sections/${encodeURIComponent(rcSec.id)}/fit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ onlyIfOverflow: true, expandOnly: true }),
    });
    assert.equal(fitRes.status, 200);
    const lfAfter = runJson(["export", "--page", "r8-left-fit", "--format", "json"]);
    const lColAfter = lfAfter.sections.find((s) => s.title === "LCol");
    const rColAfter = lfAfter.sections.find((s) => s.title === "RCol");
    assert.equal(
      boxesOverlap(lColAfter, rColAfter),
      false,
      `Leftward fit must not overlap LCol (${lColAfter.x}..${lColAfter.x + lColAfter.width}) and RCol (${rColAfter.x}..${rColAfter.x + rColAfter.width})`
    );

    // 8. Moderate: Setting sourcePath: null clears it in DB so subsequent previews report unchanged
    const nullSrcInit = path.join(tmpRoot, "r8-null-src-init.json");
    fs.writeFileSync(
      nullSrcInit,
      JSON.stringify({
        page: "r8-null-src",
        items: [{ file: imgS, slotKey: "ns-1", title: "NS", sourcePath: "src/old.tsx" }],
      })
    );
    runJson(["batch", "--manifest", nullSrcInit]);

    const nullSrcClear = path.join(tmpRoot, "r8-null-src-clear.json");
    fs.writeFileSync(
      nullSrcClear,
      JSON.stringify({
        page: "r8-null-src",
        items: [{ file: imgS, slotKey: "ns-1", title: "NS", sourcePath: null }],
      })
    );
    const clearPrev1 = runJson(["batch", "--manifest", nullSrcClear, "--dry-run"]);
    assert.equal(clearPrev1.summary.revised, 1);
    runJson(["batch", "--manifest", nullSrcClear]);
    const clearAfter = runJson(["export", "--page", "r8-null-src", "--format", "json"]);
    assert.equal(clearAfter.items.find((i) => i.slotKey === "ns-1").sourcePath, null);
    const clearPrev2 = runJson(["batch", "--manifest", nullSrcClear, "--dry-run"]);
    assert.equal(clearPrev2.summary.unchanged, 1);
    assert.equal(clearPrev2.summary.revised, 0);
  });

  it("Round 9 review regressions: conflicting --url + --parent, ambiguous parent slug, explicit ID archive scope check, legacy padded slot_key upgrade, partial column order preservation, aspect-mismatched dimensions rejection, nullable section & note color", async () => {
    // 1. Critical: Conflicting --url /p/<proj>/review + --parent parent must fail in preview, publish, and archive
    const r9Root = path.join(tmpRoot, "r9-root.json");
    fs.writeFileSync(
      r9Root,
      JSON.stringify({
        project: "r9-url-parent",
        page: "review",
        notes: [{ slotKey: "root-card", title: "Root Card", body: "Root" }],
      })
    );
    runJson(["batch", "--manifest", r9Root]);
    const r9Nested = path.join(tmpRoot, "r9-nested.json");
    fs.writeFileSync(
      r9Nested,
      JSON.stringify({
        project: "r9-url-parent",
        page: "review",
        parent: "parent",
        notes: [{ slotKey: "nested-card", title: "Nested Card", body: "Nested" }],
      })
    );
    runJson(["batch", "--manifest", r9Nested]);
    const rootUrl = `${baseUrl}/p/r9-url-parent/review`;
    const r9ConflictManifest = path.join(tmpRoot, "r9-conflict.json");
    fs.writeFileSync(
      r9ConflictManifest,
      JSON.stringify({
        archiveOmitted: true,
        notes: [{ slotKey: "other", title: "Other", body: "Should fail" }],
      })
    );
    assert.throws(
      () => runCli(["batch", "--manifest", r9ConflictManifest, "--url", rootUrl, "--parent", "parent", "--dry-run", "--json"]),
      /Conflicting targets/i
    );
    assert.throws(
      () => runCli(["batch", "--manifest", r9ConflictManifest, "--url", rootUrl, "--parent", "parent", "--json"]),
      /Conflicting targets/i
    );
    assert.throws(
      () => runCli(["item", "archive", "--url", rootUrl, "--parent", "parent", "--slot", "nested-card"]),
      /Conflicting targets/i
    );
    const nestedAfterConflict = runJson(["export", "--project", "r9-url-parent", "--page", "parent/review", "--format", "json"]);
    assert.equal(nestedAfterConflict.items.some((i) => i.slotKey === "nested-card"), true);

    // 2. Critical: Ambiguous parent slug (one/review/leaf + two/review/leaf) must fail instead of archiving silently
    for (const prefix of ["r9-one", "r9-two"]) {
      const m = path.join(tmpRoot, `${prefix}-leaf.json`);
      fs.writeFileSync(
        m,
        JSON.stringify({
          page: `${prefix}/r9-shared-par/leaf`,
          notes: [{ slotKey: "card", title: `${prefix} card`, body: "Nested leaf" }],
        })
      );
      // Create intermediate parent hierarchy via explicit pages
      const par = path.join(tmpRoot, `${prefix}-par.json`);
      fs.writeFileSync(
        par,
        JSON.stringify({
          page: `${prefix}/r9-shared-par`,
          notes: [{ slotKey: "p-note", title: "Parent", body: "Parent" }],
        })
      );
      runJson(["batch", "--manifest", par]);
      const leaf = path.join(tmpRoot, `${prefix}-leaf-sub.json`);
      fs.writeFileSync(
        leaf,
        JSON.stringify({
          parent: `${prefix}/r9-shared-par`,
          page: "leaf",
          notes: [{ slotKey: "card", title: `${prefix} leaf`, body: "Leaf" }],
        })
      );
      runJson(["batch", "--manifest", leaf]);
    }
    assert.throws(
      () => runCli(["item", "archive", "--page", "r9-shared-par/leaf", "--slot", "card"]),
      /Page not found|Ambiguous parent/i
    );

    // 3. Critical: Explicit item ID from page A combined with --page B --slot C must fail (no cross-page archive!)
    const r9PageA = path.join(tmpRoot, "r9-scope-a.json");
    fs.writeFileSync(
      r9PageA,
      JSON.stringify({
        page: "r9-scope-a",
        notes: [{ slotKey: "a-slot", title: "A Item", body: "On A" }],
      })
    );
    const resScopeA = runJson(["batch", "--manifest", r9PageA]);
    const itemIdOnA = resScopeA.items[0].id;

    const r9PageB = path.join(tmpRoot, "r9-scope-b.json");
    fs.writeFileSync(
      r9PageB,
      JSON.stringify({
        page: "r9-scope-b",
        notes: [{ slotKey: "b-slot", title: "B Item", body: "On B" }],
      })
    );
    runJson(["batch", "--manifest", r9PageB]);
    assert.throws(
      () => runCli(["item", "archive", itemIdOnA, "--page", "r9-scope-b", "--slot", "b-slot"]),
      /Conflicting targets/i
    );
    assert.throws(
      () => runCli(["item", "archive", itemIdOnA, "--page", "r9-scope-a", "--slot", "wrong-slot"]),
      /Conflicting targets/i
    );
    const scopeAAfter = runJson(["export", "--page", "r9-scope-a", "--format", "json"]);
    assert.equal(scopeAAfter.items.some((i) => i.id === itemIdOnA), true);

    // 4. Major: Legacy whitespace-padded slot_key in SQLite normalizes in-place without duplicating
    const legacyRes = runJson(["batch", "--manifest", r9PageB]);
    const legacyPageId = legacyRes.page.id;
    const legacyItemId = legacyRes.items[0].id;
    // Simulate legacy main DB row with padded slot_key directly via SQLite, then restart Pinboard
    const { DatabaseSync } = await import("node:sqlite");
    const dbPath = path.join(pinboardHome, "pinboard.db");
    const rawDb = new DatabaseSync(dbPath);
    rawDb.prepare("UPDATE items SET slot_key = ' b-slot ' WHERE id = ?").run(legacyItemId);
    rawDb.close();
    runCli(["stop"]);
    // Next command restarts daemon and runs collision-aware startup normalization
    const legacyRepub = path.join(tmpRoot, "r9-legacy-repub.json");
    fs.writeFileSync(
      legacyRepub,
      JSON.stringify({
        page: "r9-scope-b",
        notes: [{ slotKey: " b-slot ", title: "B Item", body: "On B updated" }],
      })
    );
    const legacyPrev = runJson(["batch", "--manifest", legacyRepub, "--dry-run"]);
    assert.equal(legacyPrev.summary.new, 0);
    assert.equal(legacyPrev.summary.revised, 1);
    assert.equal(legacyPrev.summary.omitted, 0);
    const legacyPub = runJson(["batch", "--manifest", legacyRepub]);
    assert.equal(legacyPub.items[0].id, legacyItemId, "Legacy padded slot must preserve item ID & history");
    assert.equal(legacyPub.items[0].slotKey, "b-slot");
    assert.equal(legacyPub.page.id, legacyPageId);

    // 5. Major: Partial revision specifying column: 0 on section C preserves A, B, C order
    const ordColInit = path.join(tmpRoot, "r9-ord-col-init.json");
    fs.writeFileSync(
      ordColInit,
      JSON.stringify({
        page: "r9-ord-col",
        sections: [
          { title: "Sec A", column: 0 },
          { title: "Sec B", column: 0 },
          { title: "Sec C", column: 0 },
        ],
        notes: [
          { slotKey: "na", section: "Sec A", title: "A", body: "A" },
          { slotKey: "nb", section: "Sec B", title: "B", body: "B" },
          { slotKey: "nc", section: "Sec C", title: "C", body: "C" },
        ],
      })
    );
    runJson(["batch", "--manifest", ordColInit]);

    const ordColPartial = path.join(tmpRoot, "r9-ord-col-partial.json");
    fs.writeFileSync(
      ordColPartial,
      JSON.stringify({
        page: "r9-ord-col",
        sections: [{ title: "Sec C", column: 0 }],
        notes: [{ slotKey: "nc", section: "Sec C", title: "C", body: "C revised" }],
      })
    );
    runJson(["batch", "--manifest", ordColPartial]);
    const ordColExport = runJson(["export", "--page", "r9-ord-col", "--format", "json"]);
    const yA = ordColExport.sections.find((s) => s.title === "Sec A").y;
    const yB = ordColExport.sections.find((s) => s.title === "Sec B").y;
    const yC = ordColExport.sections.find((s) => s.title === "Sec C").y;
    assert.ok(yA < yB && yB < yC, `Expected section order A < B < C, got yA=${yA}, yB=${yB}, yC=${yC}`);

    // 6. Major: Incompatible image aspect ratio (150x900 image with 150x150 explicit dimensions) is rejected atomically
    const imgTallStrip = path.join(tmpRoot, "r9-strip-150x900.png");
    fs.writeFileSync(imgTallStrip, makeSolidPng(150, 900, () => [180, 50, 180]));
    const badAspectManifest = path.join(tmpRoot, "r9-bad-aspect.json");
    fs.writeFileSync(
      badAspectManifest,
      JSON.stringify({
        page: "r9-bad-aspect",
        items: [{ file: imgTallStrip, slotKey: "distorted", title: "Distorted", width: 150, height: 150 }],
      })
    );
    assert.throws(() => runCli(["batch", "--manifest", badAspectManifest, "--json"]), /aspect ratio/i);

    // 7. Moderate: Nullable section: null and note color: null do not crash preview or cause perpetual revised state
    const nullMetaInit = path.join(tmpRoot, "r9-null-meta-init.json");
    fs.writeFileSync(
      nullMetaInit,
      JSON.stringify({
        page: "r9-null-meta",
        sections: [{ title: "S1" }],
        notes: [{ slotKey: "nm-note", section: "S1", title: "N", body: "Body", color: "#DBEAFE" }],
        items: [{ file: imgTallStrip, section: "S1", slotKey: "nm-img", title: "I", width: 50 }],
      })
    );
    runJson(["batch", "--manifest", nullMetaInit]);

    const nullMetaClear = path.join(tmpRoot, "r9-null-meta-clear.json");
    fs.writeFileSync(
      nullMetaClear,
      JSON.stringify({
        page: "r9-null-meta",
        notes: [{ slotKey: "nm-note", section: null, title: "N", body: "Body", color: null }],
        items: [{ file: imgTallStrip, section: null, slotKey: "nm-img", title: "I", width: 50 }],
      })
    );
    const nmPrev1 = runJson(["batch", "--manifest", nullMetaClear, "--dry-run"]);
    assert.equal(nmPrev1.summary.revised, 2);
    runJson(["batch", "--manifest", nullMetaClear]);
    const nmPrev2 = runJson(["batch", "--manifest", nullMetaClear, "--dry-run"]);
    assert.equal(nmPrev2.summary.unchanged, 2);
    assert.equal(nmPrev2.summary.revised, 0);
  });

  it("Round 10 review regressions: conflicting page ID/slug URL & /pages/<id>+parent, before/after differing aspect ratios, ultra-tall height-only sizing, atomic failed upload cleanup, legacy tab-padded slot upgrade, clearing Untitled section", async () => {
    // 1. Critical: Conflicting --url /p/<proj>/page-abc + --page page_abc AND /pages/<id> --page <id> --parent wrong
    const r10A = path.join(tmpRoot, "r10-pg-a.json");
    fs.writeFileSync(
      r10A,
      JSON.stringify({
        project: "r10-pg-conflict",
        page: "real-a",
        notes: [{ slotKey: "a-only", title: "A Only", body: "Page A" }],
      })
    );
    const resA = runJson(["batch", "--manifest", r10A]);
    const pageAId = resA.page.id;
    const pageASlugified = pageAId.replace(/_/g, "-");

    const r10B = path.join(tmpRoot, "r10-pg-b.json");
    fs.writeFileSync(
      r10B,
      JSON.stringify({
        project: "r10-pg-conflict",
        page: pageASlugified,
        notes: [{ slotKey: "b-only", title: "B Only", body: "Page B" }],
      })
    );
    runJson(["batch", "--manifest", r10B]);

    const r10ConflictBatch = path.join(tmpRoot, "r10-conflict-batch.json");
    fs.writeFileSync(
      r10ConflictBatch,
      JSON.stringify({
        archiveOmitted: true,
        notes: [{ slotKey: "x", title: "X", body: "Should fail" }],
      })
    );
    const urlB = `${baseUrl}/p/r10-pg-conflict/${pageASlugified}`;
    assert.throws(
      () => runCli(["batch", "--manifest", r10ConflictBatch, "--url", urlB, "--page", pageAId, "--dry-run", "--json"]),
      /Conflicting targets/i
    );
    assert.throws(
      () => runCli(["batch", "--manifest", r10ConflictBatch, "--url", urlB, "--page", pageAId, "--json"]),
      /Conflicting targets/i
    );
    const urlPageA = `${baseUrl}/pages/${pageAId}`;
    assert.throws(
      () =>
        runCli([
          "batch",
          "--manifest",
          r10ConflictBatch,
          "--url",
          urlPageA,
          "--page",
          pageAId,
          "--parent",
          "wrong",
          "--dry-run",
          "--json",
        ]),
      /Conflicting targets/i
    );
    const pgAAfter = runJson(["export", "--project", "r10-pg-conflict", "--page", pageAId, "--format", "json"]);
    assert.equal(pgAAfter.items.some((i) => i.slotKey === "a-only"), true);

    // 2. Critical: Before (400x600) + After (400x800) with explicit after dimensions (200x400) succeeds cleanly
    const imgBefore400x600 = path.join(tmpRoot, "r10-before-400x600.png");
    const imgAfter400x800 = path.join(tmpRoot, "r10-after-400x800.png");
    fs.writeFileSync(imgBefore400x600, makeSolidPng(400, 600, () => [180, 120, 40]));
    fs.writeFileSync(imgAfter400x800, makeSolidPng(400, 800, () => [40, 160, 180]));
    const baDiffAspect = path.join(tmpRoot, "r10-ba-diff-aspect.json");
    fs.writeFileSync(
      baDiffAspect,
      JSON.stringify({
        page: "r10-ba-aspect",
        items: [
          {
            beforeFile: imgBefore400x600,
            afterFile: imgAfter400x800,
            slotKey: "ba-diff",
            title: "Diff Aspect BA",
            width: 200,
            height: 400,
          },
        ],
      })
    );
    const baDiffPrev = runJson(["batch", "--manifest", baDiffAspect, "--dry-run"]);
    assert.equal(baDiffPrev.summary.new, 1);
    const baDiffPub = runJson(["batch", "--manifest", baDiffAspect]);
    assert.equal(baDiffPub.items[0].width, 200);
    assert.equal(baDiffPub.items[0].height, 400);

    // 3. Major: Height-only sizing on ultra-tall 390x6500 PNG with height: 1240 succeeds cleanly
    const imgUltraTall = path.join(tmpRoot, "r10-tall-390x6500.png");
    fs.writeFileSync(imgUltraTall, makeSolidPng(390, 6500, () => [60, 90, 210]));
    const tallHeightOnly = path.join(tmpRoot, "r10-tall-honly.json");
    fs.writeFileSync(
      tallHeightOnly,
      JSON.stringify({
        page: "r10-tall-honly",
        items: [{ file: imgUltraTall, slotKey: "tall-1240", title: "Ultra Tall", height: 1240 }],
      })
    );
    const tallPrev = runJson(["batch", "--manifest", tallHeightOnly, "--dry-run"]);
    assert.equal(tallPrev.summary.new, 1);
    const tallPub = runJson(["batch", "--manifest", tallHeightOnly]);
    assert.equal(tallPub.items[0].width, 74);
    assert.equal(tallPub.items[0].height, 1240);

    // 4. Major: Rejected aspect-mismatched API upload leaves NO created section and NO leaked asset file
    const assetsDir = path.join(pinboardHome, "assets");
    const assetCountBefore = fs.existsSync(assetsDir) ? fs.readdirSync(assetsDir).length : 0;
    const stripB64 = makeSolidPng(150, 900, () => [200, 40, 120]).toString("base64");
    const http = await import("node:http");
    const badUploadStatus = await new Promise((resolve, reject) => {
      const payload = JSON.stringify({
        dataBase64: stripB64,
        filename: "strip.png",
        title: "Bad Aspect",
        sectionTitle: "Ghost Section",
        width: 150,
        height: 150,
      });
      const req = http.request(
        `${baseUrl}/api/pages/${encodeURIComponent(tallPub.page.id)}/items/upload`,
        {
          method: "POST",
          agent: false,
          headers: {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(payload),
          },
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode));
        }
      );
      req.on("error", reject);
      req.end(payload);
    });
    assert.equal(badUploadStatus, 400);
    const afterBadUpload = runJson(["export", "--page", "r10-tall-honly", "--format", "json"]);
    assert.equal(afterBadUpload.sections.some((s) => s.title === "Ghost Section"), false);
    const assetCountAfter = fs.existsSync(assetsDir) ? fs.readdirSync(assetsDir).length : 0;
    assert.equal(assetCountAfter, assetCountBefore, "Rejected upload must not leave orphaned asset files on disk");

    // 5. Major: Legacy tab-padded slot_key ("\ttab-slot\t") normalizes in-place without duplicating
    const tabInit = path.join(tmpRoot, "r10-tab-init.json");
    fs.writeFileSync(
      tabInit,
      JSON.stringify({
        page: "r10-tab-slot",
        notes: [{ slotKey: "tab-slot", title: "Tab Slot", body: "Initial" }],
      })
    );
    const tabRes = runJson(["batch", "--manifest", tabInit]);
    const tabItemId = tabRes.items[0].id;
    const { DatabaseSync } = await import("node:sqlite");
    const rawDb = new DatabaseSync(path.join(pinboardHome, "pinboard.db"));
    rawDb.prepare("UPDATE items SET slot_key = '\ttab-slot\t' WHERE id = ?").run(tabItemId);
    rawDb.close();
    runCli(["stop"]);

    const tabRepub = path.join(tmpRoot, "r10-tab-repub.json");
    fs.writeFileSync(
      tabRepub,
      JSON.stringify({
        page: "r10-tab-slot",
        notes: [{ slotKey: "\ttab-slot\t", title: "Tab Slot", body: "Updated" }],
      })
    );
    const tabPrev = runJson(["batch", "--manifest", tabRepub, "--dry-run"]);
    assert.equal(tabPrev.summary.new, 0);
    assert.equal(tabPrev.summary.revised, 1);
    assert.equal(tabPrev.summary.omitted, 0);
    const tabPub = runJson(["batch", "--manifest", tabRepub]);
    assert.equal(tabPub.items[0].id, tabItemId);
    assert.equal(tabPub.items[0].slotKey, "tab-slot");

    // 6. Moderate: Clearing an "Untitled" section with section: null reports revised (and preserves null in preview)
    const untitledInit = path.join(tmpRoot, "r10-untitled-init.json");
    fs.writeFileSync(
      untitledInit,
      JSON.stringify({
        page: "r10-untitled-sec",
        sections: [{ title: "Untitled" }],
        notes: [{ slotKey: "u-note", section: "Untitled", title: "Note", body: "Inside Untitled" }],
      })
    );
    runJson(["batch", "--manifest", untitledInit]);

    const untitledClear = path.join(tmpRoot, "r10-untitled-clear.json");
    fs.writeFileSync(
      untitledClear,
      JSON.stringify({
        page: "r10-untitled-sec",
        notes: [{ slotKey: "u-note", section: null, title: "Note", body: "Inside Untitled" }],
      })
    );
    const uPrev1 = runJson(["batch", "--manifest", untitledClear, "--dry-run"]);
    assert.equal(uPrev1.summary.revised, 1);
    assert.equal(uPrev1.summary.unchanged, 0);
    assert.equal(uPrev1.slots.revised[0].section, null);
    runJson(["batch", "--manifest", untitledClear]);
    const uPrev2 = runJson(["batch", "--manifest", untitledClear, "--dry-run"]);
    assert.equal(uPrev2.summary.unchanged, 1);
    assert.equal(uPrev2.summary.revised, 0);
  });

  it("Round 11 review regressions: /pages/<B-id> + --page <A-id> conflict, deduped single-axis resize aspect ratio, clearing pair group in preview", () => {
    // 1. Critical: --url /pages/<B-id> --page <A-id> (where B's slug equals slugify(A.id)) must fail
    const r11A = path.join(tmpRoot, "r11-pg-a.json");
    fs.writeFileSync(
      r11A,
      JSON.stringify({
        project: "r11-id-conflict",
        page: "page-a",
        notes: [{ slotKey: "a-slot", title: "A", body: "On A" }],
      })
    );
    const res11A = runJson(["batch", "--manifest", r11A]);
    const page11AId = res11A.page.id;
    const page11ASlug = page11AId.replace(/_/g, "-");

    const r11B = path.join(tmpRoot, "r11-pg-b.json");
    fs.writeFileSync(
      r11B,
      JSON.stringify({
        project: "r11-id-conflict",
        page: page11ASlug,
        notes: [{ slotKey: "b-slot", title: "B", body: "On B" }],
      })
    );
    const res11B = runJson(["batch", "--manifest", r11B]);
    const urlPageB = `${baseUrl}/pages/${res11B.page.id}`;

    const r11Attack = path.join(tmpRoot, "r11-attack.json");
    fs.writeFileSync(
      r11Attack,
      JSON.stringify({
        archiveOmitted: true,
        notes: [{ slotKey: "x", title: "X", body: "Should fail" }],
      })
    );
    assert.throws(
      () => runCli(["batch", "--manifest", r11Attack, "--url", urlPageB, "--page", page11AId, "--dry-run", "--json"]),
      /Conflicting targets/i
    );
    assert.throws(
      () => runCli(["batch", "--manifest", r11Attack, "--url", urlPageB, "--page", page11AId, "--json"]),
      /Conflicting targets/i
    );
    const pgBAfter = runJson(["export", "--project", "r11-id-conflict", "--page", res11B.page.id, "--format", "json"]);
    assert.equal(pgBAfter.items.some((i) => i.slotKey === "b-slot"), true);

    // 2. Major: Resizing unchanged 400x800 image bytes with width: 400 derives height 800 (not 400x300)
    const img400x800 = path.join(tmpRoot, "r11-400x800.png");
    fs.writeFileSync(img400x800, makeSolidPng(400, 800, () => [50, 150, 210]));
    const resizeInit = path.join(tmpRoot, "r11-resize-init.json");
    fs.writeFileSync(
      resizeInit,
      JSON.stringify({
        page: "r11-dedup-resize",
        autoLayout: false,
        sections: [{ title: "RBox" }],
        items: [{ file: img400x800, section: "RBox", slotKey: "res-1", title: "Card", width: 150 }],
      })
    );
    const resizeRes1 = runJson(["batch", "--manifest", resizeInit]);
    assert.equal(resizeRes1.items[0].width, 150);
    assert.equal(resizeRes1.items[0].height, 300);

    const resizeGrow = path.join(tmpRoot, "r11-resize-grow.json");
    fs.writeFileSync(
      resizeGrow,
      JSON.stringify({
        page: "r11-dedup-resize",
        autoLayout: false,
        items: [{ file: img400x800, section: "RBox", slotKey: "res-1", title: "Card", width: 400 }],
      })
    );
    const growPrev = runJson(["batch", "--manifest", resizeGrow, "--dry-run"]);
    const growPub = runJson(["batch", "--manifest", resizeGrow]);
    assert.equal(growPub.items[0].width, 400);
    assert.equal(growPub.items[0].height, 800, "Deduped width-only resize must derive height 800, not retain 300");
    assert.ok(growPrev.sectionOverflows?.length > 0);
    assert.ok(growPub.sectionOverflows?.length > 0);
    assert.equal(
      growPrev.sectionOverflows[0].requiredBounds.height,
      growPub.sectionOverflows[0].requiredBounds.height
    );

    // 3. Moderate: Clearing pair group with group: null in preview stacks new card in old group below it
    const grpInit = path.join(tmpRoot, "r11-grp-clear-init.json");
    fs.writeFileSync(
      grpInit,
      JSON.stringify({
        page: "r11-grp-clear",
        autoLayout: false,
        sections: [{ title: "GBox" }],
        items: [{ file: img400x800, section: "GBox", group: "pair-x", slotKey: "g-1", title: "G1", width: 150 }],
      })
    );
    runJson(["batch", "--manifest", grpInit]);

    const grpClear = path.join(tmpRoot, "r11-grp-clear-run.json");
    fs.writeFileSync(
      grpClear,
      JSON.stringify({
        page: "r11-grp-clear",
        autoLayout: false,
        items: [
          { file: img400x800, section: "GBox", group: null, slotKey: "g-1", title: "G1", width: 150 },
          { file: img400x800, section: "GBox", group: "pair-x", slotKey: "g-2", title: "G2", width: 150 },
        ],
      })
    );
    const gcPrev = runJson(["batch", "--manifest", grpClear, "--dry-run"]);
    const gcPub = runJson(["batch", "--manifest", grpClear]);
    assert.equal(gcPrev.slots.revised[0].pairGroup, null);
    assert.ok(gcPrev.sectionOverflows?.length > 0, "Preview must predict overflow when group: null ungroups g-1");
    assert.ok(gcPub.sectionOverflows?.length > 0, "Publish must report overflow when g-2 stacks below ungrouped g-1");
    assert.equal(
      gcPrev.sectionOverflows[0].requiredBounds.height,
      gcPub.sectionOverflows[0].requiredBounds.height
    );
  });

  it("Round 12 review regressions: nested parent path never flattens into hyphenated sibling, same-byte resize emits SSE page:changed, renamed sections can be referenced by current title", async () => {
    // 1. Critical: With only team-flow/review present, /p/<proj>/team/flow/review must NOT touch team-flow/review
    const flatInit = path.join(tmpRoot, "r12-flat-init.json");
    fs.writeFileSync(
      flatInit,
      JSON.stringify({
        project: "r12-nested-url",
        page: "team-flow/review",
        notes: [{ slotKey: "flat-card", title: "Flat Card", body: "In team-flow/review" }],
      })
    );
    runJson(["batch", "--manifest", flatInit]);

    const deepBatch = path.join(tmpRoot, "r12-deep-batch.json");
    fs.writeFileSync(
      deepBatch,
      JSON.stringify({
        archiveOmitted: true,
        notes: [{ slotKey: "deep-card", title: "Deep Card", body: "In team/flow/review" }],
      })
    );
    const deepUrl = `${baseUrl}/p/r12-nested-url/team/flow/review`;
    const deepPrev = runJson(["batch", "--manifest", deepBatch, "--url", deepUrl, "--dry-run"]);
    assert.equal(deepPrev.page.exists, false);
    assert.equal(deepPrev.summary.toArchive, 0);
    const deepPub = runJson(["batch", "--manifest", deepBatch, "--url", deepUrl]);
    assert.equal(deepPub.page.path, "team/flow/review");
    assert.equal(deepPub.archived, undefined);
    // Original team-flow/review must remain completely untouched
    const flatAfter = runJson(["export", "--project", "r12-nested-url", "--page", "team-flow/review", "--format", "json"]);
    assert.equal(flatAfter.items.some((i) => i.slotKey === "flat-card"), true);

    // 2. Major: Same-byte resize with autoLayout: false emits an SSE page:changed event
    const imgSse = path.join(tmpRoot, "r12-sse-400x800.png");
    fs.writeFileSync(imgSse, makeSolidPng(400, 800, () => [90, 120, 220]));
    const sseInit = path.join(tmpRoot, "r12-sse-init.json");
    fs.writeFileSync(
      sseInit,
      JSON.stringify({
        page: "r12-sse-resize",
        autoLayout: false,
        items: [{ file: imgSse, slotKey: "sse-card", title: "SSE Card", width: 150 }],
      })
    );
    const sseRes = runJson(["batch", "--manifest", sseInit]);
    const ssePageId = sseRes.page.id;

    // Subscribe to /api/events and verify same-byte resize broadcasts page:changed
    const http = await import("node:http");
    let sseReceived = false;
    const sseWait = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for SSE page:changed on same-byte resize")), 4000);
      const req = http.get(`${baseUrl}/api/events`, { agent: false }, (res) => {
        let buf = "";
        res.on("data", (chunk) => {
          buf += chunk.toString("utf8");
          if (buf.includes(`"pageId":"${ssePageId}"`) && buf.includes(`"type":"page:changed"`)) {
            sseReceived = true;
            clearTimeout(timer);
            req.destroy();
            resolve();
          }
        });
      });
      req.on("error", (err) => {
        if (!sseReceived) {
          clearTimeout(timer);
          reject(err);
        }
      });
    });

    // Give SSE client a brief moment to connect before triggering the same-byte resize
    await new Promise((r) => setTimeout(r, 150));
    const sseResize = path.join(tmpRoot, "r12-sse-resize.json");
    fs.writeFileSync(
      sseResize,
      JSON.stringify({
        page: "r12-sse-resize",
        autoLayout: false,
        items: [{ file: imgSse, slotKey: "sse-card", title: "SSE Card", width: 400 }],
      })
    );
    runJson(["batch", "--manifest", sseResize]);
    await sseWait;
    assert.equal(sseReceived, true);

    // 3. Moderate: Renamed section ("Checkout" -> "Payment") can be referenced by its current title in preview & publish
    const renameInit = path.join(tmpRoot, "r12-rename-init.json");
    fs.writeFileSync(
      renameInit,
      JSON.stringify({
        page: "r12-renamed-sec",
        sections: [{ title: "Checkout" }],
        notes: [{ slotKey: "chk-note", section: "Checkout", title: "Step", body: "Checkout step" }],
      })
    );
    runJson(["batch", "--manifest", renameInit]);
    const renameExport = runJson(["export", "--page", "r12-renamed-sec", "--format", "json"]);
    const checkoutSecId = renameExport.sections.find((s) => s.title === "Checkout").id;

    // Rename Checkout -> Payment via HTTP PATCH
    await new Promise((resolve, reject) => {
      const payload = JSON.stringify({ title: "Payment" });
      const req = http.request(
        `${baseUrl}/api/sections/${encodeURIComponent(checkoutSecId)}`,
        {
          method: "PATCH",
          agent: false,
          headers: {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(payload),
          },
        },
        (res) => {
          res.resume();
          res.on("end", resolve);
        }
      );
      req.on("error", reject);
      req.end(payload);
    });

    const refRenamed = path.join(tmpRoot, "r12-ref-renamed.json");
    fs.writeFileSync(
      refRenamed,
      JSON.stringify({
        page: "r12-renamed-sec",
        items: [{ refSection: "Payment", slotKey: "jump-pay", title: "Jump to Payment" }],
      })
    );
    const refRenamedPrev = runJson(["batch", "--manifest", refRenamed, "--dry-run"]);
    assert.equal(refRenamedPrev.summary.new, 1);
    const refRenamedPub = runJson(["batch", "--manifest", refRenamed]);
    assert.equal(refRenamedPub.items[0].refSectionId, checkoutSecId);
    assert.equal(refRenamedPub.items[0].refSectionTitle, "Payment");
  });

  it("Round 13 review regressions: case-normalized nested parent path, strict no-parent-slug fallback for flow/review, renamed section slug alias & replay parity", async () => {
    // 1. Critical: Targeting Team/Flow/review when team/flow/review exists must match in BOTH preview and publish
    const r13Init = path.join(tmpRoot, "r13-nested-init.json");
    fs.writeFileSync(
      r13Init,
      JSON.stringify({
        project: "r13-paths",
        page: "team/flow/review",
        notes: [{ slotKey: "tf-slot", title: "TF Card", body: "Lowercase path" }],
      })
    );
    const r13Res = runJson(["batch", "--manifest", r13Init]);

    const r13Upper = path.join(tmpRoot, "r13-upper.json");
    fs.writeFileSync(
      r13Upper,
      JSON.stringify({
        project: "r13-paths",
        page: "Team/Flow/review",
        archiveOmitted: true,
        notes: [{ slotKey: "tf-next", title: "TF Next", body: "Mixed case path" }],
      })
    );
    const r13UpperPrev = runJson(["batch", "--manifest", r13Upper, "--dry-run"]);
    assert.equal(r13UpperPrev.page.id, r13Res.page.id);
    assert.equal(r13UpperPrev.summary.toArchive, 1);
    const r13UpperPub = runJson(["batch", "--manifest", r13Upper]);
    assert.equal(r13UpperPub.page.id, r13Res.page.id);
    assert.equal(r13UpperPub.archived.length, 1);

    // 2. Critical: With only team/flow/review present, targeting flow/review must NOT touch team/flow/review
    const r13Short = path.join(tmpRoot, "r13-short.json");
    fs.writeFileSync(
      r13Short,
      JSON.stringify({
        project: "r13-paths",
        page: "flow/review",
        archiveOmitted: true,
        notes: [{ slotKey: "flow-card", title: "Flow Card", body: "Separate root flow/review" }],
      })
    );
    const r13ShortPrev = runJson(["batch", "--manifest", r13Short, "--dry-run"]);
    assert.equal(r13ShortPrev.page.exists, false);
    assert.equal(r13ShortPrev.summary.toArchive, 0);
    const r13ShortPub = runJson(["batch", "--manifest", r13Short]);
    assert.equal(r13ShortPub.page.path, "flow/review");
    assert.equal(r13ShortPub.archived, undefined);
    const tfAfterShort = runJson(["export", "--project", "r13-paths", "--page", "team/flow/review", "--format", "json"]);
    assert.equal(tfAfterShort.items.some((i) => i.slotKey === "tf-next"), true);

    // 3. Major: Renamed section ("Checkout" -> "Payment Details") supports slug alias "payment-details"
    //    for BOTH refSection AND section assignment, and replaying original "Checkout" ref reports unchanged!
    const r13SecInit = path.join(tmpRoot, "r13-sec-init.json");
    fs.writeFileSync(
      r13SecInit,
      JSON.stringify({
        page: "r13-sec-alias",
        sections: [{ title: "Checkout" }],
        notes: [{ slotKey: "chk-n", section: "Checkout", title: "Step", body: "Body" }],
        items: [{ refSection: "Checkout", slotKey: "chk-ref", title: "Jump" }],
      })
    );
    runJson(["batch", "--manifest", r13SecInit]);
    const r13SecExport = runJson(["export", "--page", "r13-sec-alias", "--format", "json"]);
    const chkSecId = r13SecExport.sections.find((s) => s.title === "Checkout").id;

    const http = await import("node:http");
    await new Promise((resolve, reject) => {
      const payload = JSON.stringify({ title: "Payment Details" });
      const req = http.request(
        `${baseUrl}/api/sections/${encodeURIComponent(chkSecId)}`,
        {
          method: "PATCH",
          agent: false,
          headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) },
        },
        (res) => {
          res.resume();
          res.on("end", resolve);
        }
      );
      req.on("error", reject);
      req.end(payload);
    });

    // Replaying original refSection: "Checkout" reports unchanged!
    const replayChk = path.join(tmpRoot, "r13-replay-chk.json");
    fs.writeFileSync(
      replayChk,
      JSON.stringify({
        page: "r13-sec-alias",
        items: [{ refSection: "Checkout", slotKey: "chk-ref", title: "Jump" }],
      })
    );
    const replayPrev = runJson(["batch", "--manifest", replayChk, "--dry-run"]);
    assert.equal(replayPrev.summary.unchanged, 1);
    assert.equal(replayPrev.summary.revised, 0);

    // Using slug alias "payment-details" for both refSection AND section assignment resolves to chkSecId without duplicating!
    const slugAliasBatch = path.join(tmpRoot, "r13-slug-alias.json");
    fs.writeFileSync(
      slugAliasBatch,
      JSON.stringify({
        page: "r13-sec-alias",
        notes: [{ slotKey: "pay-n", section: "payment-details", title: "Pay Step", body: "In renamed sec" }],
        items: [{ refSection: "payment-details", slotKey: "pay-ref", title: "Jump Pay" }],
      })
    );
    const aliasPrev = runJson(["batch", "--manifest", slugAliasBatch, "--dry-run"]);
    assert.equal(aliasPrev.summary.new, 2);
    const aliasPub = runJson(["batch", "--manifest", slugAliasBatch]);
    assert.equal(aliasPub.items.find((i) => i.slotKey === "pay-n").sectionId, chkSecId);
    assert.equal(aliasPub.items.find((i) => i.slotKey === "pay-ref").refSectionId, chkSecId);
    const afterAlias = runJson(["export", "--page", "r13-sec-alias", "--format", "json"]);
    assert.equal(afterAlias.sections.length, 1, "Using slug alias of renamed section must not create a duplicate section");
  });

  it("Round 14 review regressions: strict standalone archive/unarchive URL resolution, section ID parity in preview & preflight, duplicate renamed-section alias in columns", async () => {
    // 1. Critical: Standalone item archive/unarchive with explicit URL /p/shop/review must NOT touch team/flow/review
    const r14Init = path.join(tmpRoot, "r14-nested.json");
    fs.writeFileSync(
      r14Init,
      JSON.stringify({
        project: "r14-shop",
        page: "team/flow/review",
        notes: [{ slotKey: "checkout", title: "Checkout Card", body: "Nested card" }],
      })
    );
    runJson(["batch", "--manifest", r14Init]);
    const wrongUrl = `${baseUrl}/p/r14-shop/review`;
    assert.throws(
      () => runCli(["item", "archive", "--url", wrongUrl, "--slot", "checkout"]),
      /Page not found/i
    );
    assert.throws(
      () => runCli(["item", "archive", "--project", "r14-shop", "--page", "review", "--slot", "checkout"]),
      /Page not found/i
    );
    // Verify nested card is untouched, and exact path archive + unarchive both succeed
    const nestedCheck = runJson(["export", "--project", "r14-shop", "--page", "team/flow/review", "--format", "json"]);
    assert.equal(nestedCheck.items.some((i) => i.slotKey === "checkout"), true);
    const exactUrl = `${baseUrl}/p/r14-shop/team/flow/review`;
    runJson(["item", "archive", "--url", exactUrl, "--slot", "checkout"]);
    assert.throws(
      () => runCli(["item", "unarchive", "--url", wrongUrl, "--slot", "checkout"]),
      /Page not found/i
    );
    runJson(["item", "unarchive", "--url", exactUrl, "--slot", "checkout"]);

    // 2. Major: Existing section ID passed as `section` reports unchanged (not revised) and works as `refSection`
    const r14SecInit = path.join(tmpRoot, "r14-sec-id.json");
    fs.writeFileSync(
      r14SecInit,
      JSON.stringify({
        page: "r14-sec-id-page",
        sections: [{ title: "Checkout" }],
        notes: [{ slotKey: "s-note", section: "Checkout", title: "Note", body: "Body" }],
      })
    );
    runJson(["batch", "--manifest", r14SecInit]);
    const r14SecExp = runJson(["export", "--page", "r14-sec-id-page", "--format", "json"]);
    const secId = r14SecExp.sections.find((s) => s.title === "Checkout").id;

    const r14ById = path.join(tmpRoot, "r14-by-sec-id.json");
    fs.writeFileSync(
      r14ById,
      JSON.stringify({
        page: "r14-sec-id-page",
        notes: [{ slotKey: "s-note", section: secId, title: "Note", body: "Body" }],
        items: [{ refSection: secId, slotKey: "ref-by-id", title: "Jump By ID" }],
      })
    );
    const byIdPrev = runJson(["batch", "--manifest", r14ById, "--dry-run"]);
    assert.equal(byIdPrev.summary.unchanged, 1, "Existing section ID as `section` must preview as unchanged");
    assert.equal(byIdPrev.summary.revised, 0);
    assert.equal(byIdPrev.summary.new, 1, "Existing section ID as `refSection` must pass preflight");
    const byIdPub = runJson(["batch", "--manifest", r14ById]);
    assert.equal(byIdPub.items.find((i) => i.slotKey === "ref-by-id").refSectionId, secId);

    // 3. Major: Renamed section aliases ("Checkout" & "Payment Details") in `columns` rejected atomically
    const http = await import("node:http");
    await new Promise((resolve, reject) => {
      const payload = JSON.stringify({ title: "Payment Details" });
      const req = http.request(
        `${baseUrl}/api/sections/${encodeURIComponent(secId)}`,
        {
          method: "PATCH",
          agent: false,
          headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) },
        },
        (res) => {
          res.resume();
          res.on("end", resolve);
        }
      );
      req.on("error", reject);
      req.end(payload);
    });

    const dupAliasCols = path.join(tmpRoot, "r14-dup-alias-cols.json");
    fs.writeFileSync(
      dupAliasCols,
      JSON.stringify({
        page: "r14-sec-id-page",
        columns: [["Checkout"], ["Payment Details"]],
        notes: [{ slotKey: "s-note", section: "Payment Details", title: "Note", body: "Body" }],
      })
    );
    assert.throws(
      () => runCli(["batch", "--manifest", dupAliasCols, "--dry-run", "--json"]),
      /resolves to the same section/i
    );
    assert.throws(
      () => runCli(["batch", "--manifest", dupAliasCols, "--json"]),
      /resolves to the same section/i
    );
  });

  it("Round 15 review regressions: slugified section ID in refSection rejected before archiving, unchanged references preserve custom dimensions", () => {
    // 1. High: Supplying existing section ID in `columns` + its hyphenated form in `refSection` + `archiveSlots`
    //    must abort in preflight BEFORE archiving any slots
    const r15Init = path.join(tmpRoot, "r15-sec-init.json");
    fs.writeFileSync(
      r15Init,
      JSON.stringify({
        page: "r15-ref-sec-preflight",
        sections: [{ title: "Checkout" }],
        notes: [{ slotKey: "keep-alive", section: "Checkout", title: "Keep Alive", body: "Must not be archived" }],
      })
    );
    runJson(["batch", "--manifest", r15Init]);
    const r15Exp = runJson(["export", "--page", "r15-ref-sec-preflight", "--format", "json"]);
    const realSecId = r15Exp.sections.find((s) => s.title === "Checkout").id;
    const hyphenatedSecId = realSecId.replace(/_/g, "-");

    const r15BadRef = path.join(tmpRoot, "r15-bad-ref.json");
    fs.writeFileSync(
      r15BadRef,
      JSON.stringify({
        page: "r15-ref-sec-preflight",
        columns: [[realSecId]],
        archiveSlots: ["keep-alive"],
        items: [{ refSection: hyphenatedSecId, slotKey: "bad-ptr", title: "Bad Ptr" }],
      })
    );
    assert.throws(
      () => runCli(["batch", "--manifest", r15BadRef, "--dry-run", "--json"]),
      /unknown refSection/i
    );
    assert.throws(
      () => runCli(["batch", "--manifest", r15BadRef, "--json"]),
      /unknown refSection/i
    );
    // Verify `keep-alive` was NOT archived
    const r15After = runJson(["export", "--page", "r15-ref-sec-preflight", "--format", "json"]);
    assert.equal(r15After.items.some((i) => i.slotKey === "keep-alive"), true);

    // 2. Major: Replaying a custom-sized 255x185 reference without width/height preserves 255x185 (no resize to 380x150)
    const r15RefDimInit = path.join(tmpRoot, "r15-ref-dim-init.json");
    fs.writeFileSync(
      r15RefDimInit,
      JSON.stringify({
        page: "r15-ref-dims",
        sections: [{ title: "RefSec" }],
        notes: [{ slotKey: "target-n", section: "RefSec", title: "Target", body: "Dest" }],
        items: [
          {
            refSlotKey: "target-n",
            section: "RefSec",
            slotKey: "custom-ref",
            title: "Custom Ref",
            width: 255,
            height: 185,
          },
        ],
      })
    );
    runJson(["batch", "--manifest", r15RefDimInit]);

    const r15RefReplay = path.join(tmpRoot, "r15-ref-dim-replay.json");
    fs.writeFileSync(
      r15RefReplay,
      JSON.stringify({
        page: "r15-ref-dims",
        autoLayout: false,
        items: [{ refSlotKey: "target-n", section: "RefSec", slotKey: "custom-ref", title: "Custom Ref" }],
      })
    );
    const replayPrev = runJson(["batch", "--manifest", r15RefReplay, "--dry-run"]);
    assert.equal(replayPrev.summary.unchanged, 1);
    assert.equal(replayPrev.sectionOverflows, undefined);
    const replayPub = runJson(["batch", "--manifest", r15RefReplay]);
    assert.equal(replayPub.items[0].width, 255);
    assert.equal(replayPub.items[0].height, 185);
    assert.equal(replayPub.sectionOverflows, undefined);
  });

  it("Round 16 review regressions: synthetic section IDs rejected before archiving, PATCH reference retargeting clears old fields", async () => {
    // 1. High: Synthetic section ID `new_sec_0` must NOT bypass preflight in `refSection`
    const r16Init = path.join(tmpRoot, "r16-synth-init.json");
    fs.writeFileSync(
      r16Init,
      JSON.stringify({
        page: "r16-synth-sec",
        notes: [{ slotKey: "stay-active", title: "Stay Active", body: "Must remain active" }],
      })
    );
    runJson(["batch", "--manifest", r16Init]);

    const r16SynthBad = path.join(tmpRoot, "r16-synth-bad.json");
    fs.writeFileSync(
      r16SynthBad,
      JSON.stringify({
        page: "r16-synth-sec",
        sections: [{ title: "Fresh Section" }],
        archiveSlots: ["stay-active"],
        items: [{ refSection: "new_sec_0", slotKey: "synth-ptr", title: "Synth Ptr" }],
      })
    );
    assert.throws(
      () => runCli(["batch", "--manifest", r16SynthBad, "--dry-run", "--json"]),
      /unknown refSection/i
    );
    assert.throws(
      () => runCli(["batch", "--manifest", r16SynthBad, "--json"]),
      /unknown refSection/i
    );
    const r16After = runJson(["export", "--page", "r16-synth-sec", "--format", "json"]);
    assert.equal(
      r16After.items.some((i) => i.slotKey === "stay-active"),
      true,
      "stay-active must not be archived when preflight rejects synthetic new_sec_0"
    );

    // 2. Medium: PATCH /api/items/:id retargeting `refItemId` or `refSectionId` must clear incompatible old fields
    const r16PatchInit = path.join(tmpRoot, "r16-patch-ref.json");
    fs.writeFileSync(
      r16PatchInit,
      JSON.stringify({
        page: "r16-patch-ref",
        sections: [{ title: "Alpha" }, { title: "Beta" }],
        notes: [
          { slotKey: "n-alpha", section: "Alpha", title: "Note Alpha", body: "A" },
          { slotKey: "n-beta", section: "Beta", title: "Note Beta", body: "B" },
        ],
        items: [{ refSlotKey: "n-alpha", section: "Alpha", slotKey: "ref-ptr", title: "Ptr" }],
      })
    );
    runJson(["batch", "--manifest", r16PatchInit]);
    const r16Exp = runJson(["export", "--page", "r16-patch-ref", "--format", "json"]);
    const refItem = r16Exp.items.find((i) => i.slotKey === "ref-ptr");
    const betaItem = r16Exp.items.find((i) => i.slotKey === "n-beta");
    const betaSec = r16Exp.sections.find((s) => s.title === "Beta");
    const alphaSec = r16Exp.sections.find((s) => s.title === "Alpha");

    const http = await import("node:http");
    const patchItem = (itemId, body) =>
      new Promise((resolve, reject) => {
        const payload = JSON.stringify(body);
        const req = http.request(
          `${baseUrl}/api/items/${encodeURIComponent(itemId)}`,
          {
            method: "PATCH",
            agent: false,
            headers: {
              "Content-Type": "application/json",
              "Content-Length": Buffer.byteLength(payload),
            },
          },
          (res) => {
            let data = "";
            res.on("data", (c) => {
              data += c;
            });
            res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(data) }));
          }
        );
        req.on("error", reject);
        req.end(payload);
      });

    // Retarget by refItemId only -> must update refItemId, refSlotKey, and refSectionId to n-beta / Beta
    const byItemRes = await patchItem(refItem.id, { refItemId: betaItem.id });
    assert.equal(byItemRes.status, 200);
    assert.equal(byItemRes.body.item.refItemId, betaItem.id);
    assert.equal(byItemRes.body.item.refSlotKey, "n-beta");
    assert.equal(byItemRes.body.item.refSectionId, betaSec.id);

    // Retarget by refSectionId only -> must clear refItemId and refSlotKey, and target Alpha section
    const bySecRes = await patchItem(refItem.id, { refSectionId: alphaSec.id });
    assert.equal(bySecRes.status, 200);
    assert.equal(bySecRes.body.item.refItemId, null);
    assert.equal(bySecRes.body.item.refSlotKey, null);
    assert.equal(bySecRes.body.item.refSectionId, alphaSec.id);

    // Conflicting refItemId + refSlotKey must be rejected with HTTP 400
    const conflictRes = await patchItem(refItem.id, {
      refItemId: betaItem.id,
      refSlotKey: "n-alpha",
    });
    assert.equal(conflictRes.status, 400);
  });

  it("Round 17 review regressions: unslotted reference cycle preflight, preserved custom image width on revision, combined-field PATCH retargeting", async () => {
    const http = await import("node:http");
    const reqJson = (method, urlPath, body) =>
      new Promise((resolve, reject) => {
        const payload = body === undefined ? null : JSON.stringify(body);
        const req = http.request(
          `${baseUrl}${urlPath}`,
          {
            method,
            agent: false,
            headers: payload
              ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) }
              : {},
          },
          (res) => {
            let data = "";
            res.on("data", (c) => {
              data += c;
            });
            res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(data) }));
          }
        );
        req.on("error", reject);
        if (payload) req.end(payload);
        else req.end();
      });

    // 1. High: Cycle through unslotted intermediate reference (`Link -> unslottedRef -> Ptr`, retargeting `Ptr -> Link`)
    //    must fail preflight BEFORE archiving any unrelated slot
    const r17CycInit = path.join(tmpRoot, "r17-cyc-init.json");
    fs.writeFileSync(
      r17CycInit,
      JSON.stringify({
        page: "r17-unslotted-cycle",
        notes: [
          { slotKey: "anchor", title: "Anchor", body: "End" },
          { slotKey: "keep-me", title: "Keep Me", body: "Must stay active" },
        ],
        items: [
          { refSlotKey: "anchor", slotKey: "ptr", title: "Ptr" },
          { refSlotKey: "anchor", slotKey: "link", title: "Link" },
        ],
      })
    );
    runJson(["batch", "--manifest", r17CycInit]);
    const cycExp = runJson(["export", "--page", "r17-unslotted-cycle", "--format", "json"]);
    const linkItem = cycExp.items.find((i) => i.slotKey === "link");
    // Create unslotted reference pointing to `ptr`, then point `link` to that unslotted reference
    const unslottedRes = await reqJson("POST", `/api/pages/${encodeURIComponent(cycExp.page.id)}/items/reference`, {
      title: "Unslotted Bridge",
      refSlotKey: "ptr",
    });
    assert.equal(unslottedRes.status, 201);
    const pointLink = await reqJson("PATCH", `/api/items/${encodeURIComponent(linkItem.id)}`, {
      refItemId: unslottedRes.body.item.id,
    });
    assert.equal(pointLink.status, 200);

    const r17CycBatch = path.join(tmpRoot, "r17-cyc-batch.json");
    fs.writeFileSync(
      r17CycBatch,
      JSON.stringify({
        page: "r17-unslotted-cycle",
        archiveSlots: ["keep-me"],
        items: [{ refSlotKey: "link", slotKey: "ptr", title: "Ptr" }],
      })
    );
    assert.throws(
      () => runCli(["batch", "--manifest", r17CycBatch, "--dry-run", "--json"]),
      /Circular reference/i
    );
    assert.throws(
      () => runCli(["batch", "--manifest", r17CycBatch, "--json"]),
      /Circular reference/i
    );
    const cycAfter = runJson(["export", "--page", "r17-unslotted-cycle", "--format", "json"]);
    assert.equal(
      cycAfter.items.some((i) => i.slotKey === "keep-me"),
      true,
      "keep-me must not be archived when preflight rejects cycle through unslotted reference"
    );

    // 2. High: Partial revision of a manually sized 1280x720 card (width 300) with new bytes & omitted width/height
    //    preserves width 300 and does NOT overlap its neighboring pair card (preview == publish)
    const wideV1 = path.join(tmpRoot, "r17-wide-v1.png");
    const wideV2 = path.join(tmpRoot, "r17-wide-v2.png");
    fs.writeFileSync(wideV1, makeSolidPng(1280, 720, () => [20, 120, 220]));
    fs.writeFileSync(wideV2, makeSolidPng(1280, 720, () => [220, 120, 20]));

    const r17PairInit = path.join(tmpRoot, "r17-pair-init.json");
    fs.writeFileSync(
      r17PairInit,
      JSON.stringify({
        page: "r17-custom-width-pair",
        autoLayout: false,
        sections: [{ title: "Pair Box" }],
        items: [
          {
            file: wideV1,
            section: "Pair Box",
            slotKey: "left-card",
            title: "Left Card",
            group: "pair-1",
            x: 128,
            y: 168,
            width: 300,
          },
          {
            file: wideV1,
            section: "Pair Box",
            slotKey: "right-card",
            title: "Right Card",
            group: "pair-1",
            x: 464,
            y: 168,
            width: 300,
          },
        ],
      })
    );
    runJson(["batch", "--manifest", r17PairInit]);

    const r17PairRev = path.join(tmpRoot, "r17-pair-rev.json");
    fs.writeFileSync(
      r17PairRev,
      JSON.stringify({
        page: "r17-custom-width-pair",
        autoLayout: false,
        items: [{ file: wideV2, section: "Pair Box", slotKey: "left-card", title: "Left Card" }],
      })
    );
    const pairRevPrev = runJson(["batch", "--manifest", r17PairRev, "--dry-run"]);
    assert.equal(pairRevPrev.summary.revised, 1);
    assert.equal(pairRevPrev.sectionOverflows, undefined);
    const pairRevPub = runJson(["batch", "--manifest", r17PairRev]);
    assert.equal(pairRevPub.sectionOverflows, undefined);
    const pairAfter = runJson(["export", "--page", "r17-custom-width-pair", "--format", "json"]);
    const leftAfter = pairAfter.items.find((i) => i.slotKey === "left-card");
    const rightAfter = pairAfter.items.find((i) => i.slotKey === "right-card");
    assert.equal(leftAfter.width, 300, "Custom display width 300 must be preserved on revision");
    assert.equal(leftAfter.height, Math.round(300 * (720 / 1280)));
    assert.ok(leftAfter.x + leftAfter.width <= rightAfter.x, "Left card must not overlap right neighbor");

    // 3. Medium: Combined-field PATCH retargeting clears stale section / item fields
    const r17PatchExp = runJson(["export", "--page", "r16-patch-ref", "--format", "json"]);
    const r17Ref = r17PatchExp.items.find((i) => i.slotKey === "ref-ptr");
    const r17AlphaItem = r17PatchExp.items.find((i) => i.slotKey === "n-alpha");
    const r17BetaItem = r17PatchExp.items.find((i) => i.slotKey === "n-beta");
    const r17AlphaSec = r17PatchExp.sections.find((s) => s.title === "Alpha");
    const r17BetaSec = r17PatchExp.sections.find((s) => s.title === "Beta");

    // Point to Alpha item first
    const toAlpha = await reqJson("PATCH", `/api/items/${encodeURIComponent(r17Ref.id)}`, {
      refItemId: r17AlphaItem.id,
    });
    assert.equal(toAlpha.status, 200);
    assert.equal(toAlpha.body.item.refSectionId, r17AlphaSec.id);

    // Retarget with BOTH matching refItemId + refSlotKey for Beta -> refSectionId must update to Beta!
    const bothBeta = await reqJson("PATCH", `/api/items/${encodeURIComponent(r17Ref.id)}`, {
      refItemId: r17BetaItem.id,
      refSlotKey: "n-beta",
    });
    assert.equal(bothBeta.status, 200);
    assert.equal(bothBeta.body.item.refItemId, r17BetaItem.id);
    assert.equal(bothBeta.body.item.refSlotKey, "n-beta");
    assert.equal(bothBeta.body.item.refSectionId, r17BetaSec.id);

    // Retarget with refSectionId + refSlotKey: null -> must clear BOTH refItemId and refSlotKey!
    const secWithNullSlot = await reqJson("PATCH", `/api/items/${encodeURIComponent(r17Ref.id)}`, {
      refSectionId: r17AlphaSec.id,
      refSlotKey: null,
    });
    assert.equal(secWithNullSlot.status, 200);
    assert.equal(secWithNullSlot.body.item.refItemId, null);
    assert.equal(secWithNullSlot.body.item.refSlotKey, null);
    assert.equal(secWithNullSlot.body.item.refSectionId, r17AlphaSec.id);
  });

  it("Round 18 review regressions: canonical section dedup, 80 MiB upload preflight, before/after sizing, legacy EXIF pixel coords, reference section move sync", async () => {
    const http = await import("node:http");
    const { DatabaseSync } = await import("node:sqlite");
    const reqJson = (method, urlPath, body) =>
      new Promise((resolve, reject) => {
        const payload = body === undefined ? null : JSON.stringify(body);
        const req = http.request(
          `${baseUrl}${urlPath}`,
          {
            method,
            agent: false,
            headers: payload
              ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) }
              : {},
          },
          (res) => {
            let data = "";
            res.on("data", (c) => {
              data += c;
            });
            res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(data) }));
          }
        );
        req.on("error", reject);
        if (payload) req.end(payload);
        else req.end();
      });

    // 1. High: Existing section ID in `columns` + its hyphenated form as a later item's `section`
    //    + an earlier `refSection` pointing to that hyphenated name must succeed in BOTH preview and publish
    const r18SecInit = path.join(tmpRoot, "r18-sec-init.json");
    fs.writeFileSync(
      r18SecInit,
      JSON.stringify({
        page: "r18-sec-dedup",
        sections: [{ title: "Checkout" }],
        notes: [{ slotKey: "retire-me", section: "Checkout", title: "Retire Me", body: "Old" }],
      })
    );
    runJson(["batch", "--manifest", r18SecInit]);
    const r18SecExp = runJson(["export", "--page", "r18-sec-dedup", "--format", "json"]);
    const checkoutSecId = r18SecExp.sections.find((s) => s.title === "Checkout").id;
    const hyphenatedName = checkoutSecId.replace(/_/g, "-");

    const r18SecBatch = path.join(tmpRoot, "r18-sec-batch.json");
    fs.writeFileSync(
      r18SecBatch,
      JSON.stringify({
        page: "r18-sec-dedup",
        columns: [[checkoutSecId]],
        archiveSlots: ["retire-me"],
        notes: [{ slotKey: "target-in-hyphen", section: hyphenatedName, title: "Hyphen Note", body: "New sec" }],
        items: [{ refSection: hyphenatedName, slotKey: "ref-to-hyphen", title: "Ref To Hyphen" }],
      })
    );
    const r18SecPrev = runJson(["batch", "--manifest", r18SecBatch, "--dry-run"]);
    assert.equal(r18SecPrev.summary.new, 2);
    const r18SecPub = runJson(["batch", "--manifest", r18SecBatch]);
    const r18SecAfter = runJson(["export", "--page", "r18-sec-dedup", "--format", "json"]);
    const newHyphenSec = r18SecAfter.sections.find((s) => s.title === hyphenatedName);
    assert.ok(newHyphenSec && newHyphenSec.id !== checkoutSecId, "Hyphenated name must create its own distinct section");
    assert.equal(r18SecPub.items.find((i) => i.slotKey === "ref-to-hyphen").refSectionId, newHyphenSec.id);

    // 2. High: Oversized file (>60 MiB raw -> >80 MiB base64 JSON) with `archiveSlots` must abort in preflight BEFORE archiving
    const r18KeepInit = path.join(tmpRoot, "r18-size-init.json");
    fs.writeFileSync(
      r18KeepInit,
      JSON.stringify({
        page: "r18-size-preflight",
        notes: [{ slotKey: "do-not-archive", title: "Keep", body: "Safe" }],
      })
    );
    runJson(["batch", "--manifest", r18KeepInit]);
    const hugePng = path.join(tmpRoot, "r18-huge.png");
    try {
      const tinyPng = makeSolidPng(16, 16, () => [10, 20, 30]);
      // Write a ~61 MiB file starting with valid PNG header so encoded base64 exceeds 80 MiB
      const fd = fs.openSync(hugePng, "w");
      fs.writeSync(fd, tinyPng, 0, tinyPng.length, 0);
      fs.ftruncateSync(fd, 63_912_613);
      fs.closeSync(fd);

      const r18HugeManifest = path.join(tmpRoot, "r18-huge-batch.json");
      fs.writeFileSync(
        r18HugeManifest,
        JSON.stringify({
          page: "r18-size-preflight",
          archiveSlots: ["do-not-archive"],
          items: [{ file: hugePng, slotKey: "huge-card", title: "Huge Card" }],
        })
      );
      assert.throws(
        () => runCli(["batch", "--manifest", r18HugeManifest, "--dry-run", "--json"]),
        /80 MiB/i
      );
      assert.throws(
        () => runCli(["batch", "--manifest", r18HugeManifest, "--json"]),
        /80 MiB/i
      );
      const sizeAfter = runJson(["export", "--page", "r18-size-preflight", "--format", "json"]);
      assert.equal(
        sizeAfter.items.some((i) => i.slotKey === "do-not-archive"),
        true,
        "Oversized upload preflight failure must not archive existing slots"
      );
    } finally {
      if (fs.existsSync(hugePng)) fs.rmSync(hugePng, { force: true });
    }

    // 3. Medium: New before/after card (720x300 Before, 300x300 After) with autoLayout: false
    //    previews and publishes at After's 300x300 display size (no seeded 720x720 overflow!)
    const baBefore = path.join(tmpRoot, "r18-ba-before.png");
    const baAfter = path.join(tmpRoot, "r18-ba-after.png");
    fs.writeFileSync(baBefore, makeSolidPng(720, 300, () => [180, 50, 50]));
    fs.writeFileSync(baAfter, makeSolidPng(300, 300, () => [50, 180, 50]));
    const r18BaManifest = path.join(tmpRoot, "r18-ba-batch.json");
    fs.writeFileSync(
      r18BaManifest,
      JSON.stringify({
        page: "r18-ba-size",
        autoLayout: false,
        sections: [{ title: "BA Box" }],
        items: [{ beforeFile: baBefore, afterFile: baAfter, section: "BA Box", slotKey: "ba-1", title: "BA Card" }],
      })
    );
    const baPrev = runJson(["batch", "--manifest", r18BaManifest, "--dry-run"]);
    assert.equal(baPrev.sectionOverflows, undefined);
    const baPub = runJson(["batch", "--manifest", r18BaManifest]);
    assert.equal(baPub.sectionOverflows, undefined);
    assert.equal(baPub.items[0].width, 300);
    assert.equal(baPub.items[0].height, 300);

    // 4. Medium: Legacy EXIF orientation-6 JPEG stored in DB with unrotated raw 1200x600 dimensions
    //    must report oriented pixelX=300, pixelY=1080 matching cropBounds {x:60, y:720, width:480, height:480}
    const rawOrient = makeSolidJpeg(1200, 600, (bx) => (bx < 75 ? [220, 30, 30] : [30, 60, 220]));
    const exifBody = Buffer.alloc(6 + 8 + 2 + 12 + 4, 0);
    exifBody.write("Exif\0\0", 0, "ascii");
    exifBody.write("MM", 6, "ascii");
    exifBody.writeUInt16BE(42, 8);
    exifBody.writeUInt32BE(8, 10);
    exifBody.writeUInt16BE(1, 14);
    exifBody.writeUInt16BE(0x0112, 16);
    exifBody.writeUInt16BE(3, 18);
    exifBody.writeUInt32BE(1, 20);
    exifBody.writeUInt16BE(6, 24);
    const app1 = Buffer.alloc(4 + exifBody.length);
    app1[0] = 0xff;
    app1[1] = 0xe1;
    app1.writeUInt16BE(exifBody.length + 2, 2);
    exifBody.copy(app1, 4);
    const orientJpgPath = path.join(tmpRoot, "r18-legacy-orient6.jpg");
    fs.writeFileSync(orientJpgPath, Buffer.concat([rawOrient.subarray(0, 2), app1, rawOrient.subarray(2)]));
    const orientUp = runJson([
      "upload",
      orientJpgPath,
      "--page",
      "r18-legacy-exif-coords",
      "--slot",
      "rot-card",
      "--title",
      "Rotated Card",
    ]);
    // Simulate legacy pre-fix DB row with swapped raw 1200x600 dimensions
    const db = new DatabaseSync(path.join(pinboardHome, "pinboard.db"));
    db.prepare(`UPDATE item_revisions SET natural_width = 1200, natural_height = 600 WHERE item_id = ?`).run(
      orientUp.items[0].id
    );
    db.close();
    runJson([
      "comments",
      "add",
      "--page",
      "r18-legacy-exif-coords",
      "--item",
      orientUp.items[0].id,
      "--x",
      "50",
      "--y",
      "90",
      "--body",
      "Bottom pin on legacy oriented JPEG",
    ]);
    const orientComments = runJson(["comments", "list", "--page", "r18-legacy-exif-coords"]);
    const orientPin = orientComments.comments[0];
    assert.deepEqual(orientPin.cropBounds, { x: 60, y: 720, width: 480, height: 480 });
    assert.equal(orientPin.pixelX, 300);
    assert.equal(orientPin.pixelY, 1080);

    // 5. Medium: Moving a referenced note from Alpha to Beta updates the referencing card's refSectionTitle to Beta,
    //    and replaying the reference previews `unchanged` and keeps Beta
    const r18MoveInit = path.join(tmpRoot, "r18-move-ref.json");
    fs.writeFileSync(
      r18MoveInit,
      JSON.stringify({
        page: "r18-move-ref-sync",
        sections: [{ title: "Alpha" }, { title: "Beta" }],
        notes: [{ slotKey: "mov-note", section: "Alpha", title: "Movable Note", body: "Hi" }],
        items: [{ refSlotKey: "mov-note", section: "Alpha", slotKey: "mov-ref", title: "Mov Ref" }],
      })
    );
    runJson(["batch", "--manifest", r18MoveInit]);
    const moveExp1 = runJson(["export", "--page", "r18-move-ref-sync", "--format", "json"]);
    const movNote = moveExp1.items.find((i) => i.slotKey === "mov-note");
    const betaSecObj = moveExp1.sections.find((s) => s.title === "Beta");

    // Move note from Alpha -> Beta via PATCH
    const movedNoteRes = await reqJson("PATCH", `/api/items/${encodeURIComponent(movNote.id)}`, {
      sectionId: betaSecObj.id,
    });
    assert.equal(movedNoteRes.status, 200);
    const moveExp2 = runJson(["export", "--page", "r18-move-ref-sync", "--format", "json"]);
    const syncedRef = moveExp2.items.find((i) => i.slotKey === "mov-ref");
    assert.equal(syncedRef.refSectionId, betaSecObj.id);
    assert.equal(syncedRef.refSectionTitle, "Beta");

    // Replay the reference -> preview reports unchanged AND publish preserves Beta
    const r18ReplayRef = path.join(tmpRoot, "r18-replay-ref.json");
    fs.writeFileSync(
      r18ReplayRef,
      JSON.stringify({
        page: "r18-move-ref-sync",
        autoLayout: false,
        items: [{ refSlotKey: "mov-note", section: "Alpha", slotKey: "mov-ref", title: "Mov Ref" }],
      })
    );
    const replayRefPrev = runJson(["batch", "--manifest", r18ReplayRef, "--dry-run"]);
    assert.equal(replayRefPrev.summary.unchanged, 1);
    assert.equal(replayRefPrev.summary.revised, 0);
    const replayRefPub = runJson(["batch", "--manifest", r18ReplayRef]);
    assert.equal(replayRefPub.items[0].refSectionId, betaSecObj.id);
    assert.equal(replayRefPub.items[0].refSectionTitle, "Beta");
  });

  it("Round 19 review regressions: whitespace section rejection, resolved-author 80 MiB preflight, --archive-omitted false, ID+hyphenated columns, order-independent ref-to-ref preview, post-layout batch items, caption empty-string replay", () => {
    // 1. High: Whitespace-only `section: "   "` on an item must fail preflight BEFORE archiving
    const r19WsInit = path.join(tmpRoot, "r19-ws-init.json");
    fs.writeFileSync(
      r19WsInit,
      JSON.stringify({
        page: "r19-ws-sec",
        notes: [{ slotKey: "ws-keep", title: "Keep", body: "Active" }],
      })
    );
    runJson(["batch", "--manifest", r19WsInit]);
    const r19WsImg = path.join(tmpRoot, "r19-ws.png");
    fs.writeFileSync(r19WsImg, makeSolidPng(120, 120, () => [80, 120, 160]));
    const r19WsBad = path.join(tmpRoot, "r19-ws-bad.json");
    fs.writeFileSync(
      r19WsBad,
      JSON.stringify({
        page: "r19-ws-sec",
        archiveSlots: ["ws-keep"],
        items: [{ file: r19WsImg, section: "   ", slotKey: "ws-img", title: "WS Img" }],
      })
    );
    assert.throws(
      () => runCli(["batch", "--manifest", r19WsBad, "--dry-run", "--json"]),
      /invalid .*section/i
    );
    assert.throws(
      () => runCli(["batch", "--manifest", r19WsBad, "--json"]),
      /invalid .*section/i
    );
    const r19WsAfter = runJson(["export", "--page", "r19-ws-sec", "--format", "json"]);
    assert.equal(r19WsAfter.items.some((i) => i.slotKey === "ws-keep"), true);

    // 2. High: 60 MiB - 1 KiB file with a 3,000-char manifest author must fail preflight BEFORE archiving
    const borderlinePng = path.join(tmpRoot, "r19-borderline.png");
    try {
      const tinyPng = makeSolidPng(16, 16, () => [30, 40, 50]);
      const fd = fs.openSync(borderlinePng, "w");
      fs.writeSync(fd, tinyPng, 0, tinyPng.length, 0);
      fs.ftruncateSync(fd, 60 * 1024 * 1024 - 1024);
      fs.closeSync(fd);
      const r19LongAuthor = path.join(tmpRoot, "r19-long-author.json");
      fs.writeFileSync(
        r19LongAuthor,
        JSON.stringify({
          page: "r19-ws-sec",
          author: "A".repeat(3000),
          archiveSlots: ["ws-keep"],
          items: [{ file: borderlinePng, slotKey: "border-img", title: "Border" }],
        })
      );
      assert.throws(
        () => runCli(["batch", "--manifest", r19LongAuthor, "--dry-run", "--json"]),
        /80 MiB/i
      );
      assert.throws(
        () => runCli(["batch", "--manifest", r19LongAuthor, "--json"]),
        /80 MiB/i
      );
      const afterBorder = runJson(["export", "--page", "r19-ws-sec", "--format", "json"]);
      assert.equal(afterBorder.items.some((i) => i.slotKey === "ws-keep"), true);
    } finally {
      if (fs.existsSync(borderlinePng)) fs.rmSync(borderlinePng, { force: true });
    }

    // 3. High: `--archive-omitted false` must NOT archive omitted cards
    const r19NoArch = path.join(tmpRoot, "r19-no-arch.json");
    fs.writeFileSync(
      r19NoArch,
      JSON.stringify({
        page: "r19-ws-sec",
        notes: [{ slotKey: "ws-second", title: "Second", body: "Added" }],
      })
    );
    runJson(["batch", "--manifest", r19NoArch, "--archive-omitted", "false"]);
    const afterNoArch = runJson(["export", "--page", "r19-ws-sec", "--format", "json"]);
    assert.equal(
      afterNoArch.items.some((i) => i.slotKey === "ws-keep"),
      true,
      "--archive-omitted false must keep omitted cards active"
    );

    // 4. Medium: Existing section ID and its hyphenated counterpart in separate `columns` must both be allowed
    const r19ColInit = path.join(tmpRoot, "r19-col-init.json");
    fs.writeFileSync(
      r19ColInit,
      JSON.stringify({
        page: "r19-id-hyphen-cols",
        sections: [{ title: "Origin" }],
        notes: [{ slotKey: "orig-n", section: "Origin", title: "Orig", body: "Col 0" }],
      })
    );
    runJson(["batch", "--manifest", r19ColInit]);
    const r19ColExp = runJson(["export", "--page", "r19-id-hyphen-cols", "--format", "json"]);
    const originId = r19ColExp.sections.find((s) => s.title === "Origin").id;
    const originHyphen = originId.replace(/_/g, "-");
    const r19TwoCols = path.join(tmpRoot, "r19-two-cols.json");
    fs.writeFileSync(
      r19TwoCols,
      JSON.stringify({
        page: "r19-id-hyphen-cols",
        columns: [[originId], [originHyphen]],
        notes: [
          { slotKey: "orig-n", section: originId, title: "Orig", body: "Col 0" },
          { slotKey: "hyph-n", section: originHyphen, title: "Hyph", body: "Col 1" },
        ],
      })
    );
    const twoColsPrev = runJson(["batch", "--manifest", r19TwoCols, "--dry-run"]);
    assert.equal(twoColsPrev.summary.new, 1);
    const twoColsPub = runJson(["batch", "--manifest", r19TwoCols]);
    const twoColsAfter = runJson(["export", "--page", "r19-id-hyphen-cols", "--format", "json"]);
    const pubHyph = twoColsPub.items.find((i) => i.slotKey === "hyph-n");
    const expHyph = twoColsAfter.items.find((i) => i.slotKey === "hyph-n");
    // 6. Medium: Batch output coordinates must match final post-layout persisted coordinates!
    assert.equal(pubHyph.x, expHyph.x, "Published item x must match final post-layout persisted x");
    assert.equal(pubHyph.y, expHyph.y, "Published item y must match final post-layout persisted y");
    assert.ok(pubHyph.x > twoColsPub.items.find((i) => i.slotKey === "orig-n").x, "Column 1 card must be right of Column 0");

    // 5. Medium: Order-independent reference-to-reference preview & synced publish output
    const r19ChainInit = path.join(tmpRoot, "r19-chain-init.json");
    fs.writeFileSync(
      r19ChainInit,
      JSON.stringify({
        page: "r19-ref-chain-move",
        sections: [{ title: "Alpha" }, { title: "Beta" }],
        notes: [{ slotKey: "base-n", section: "Alpha", title: "Base", body: "B" }],
        items: [
          { refSlotKey: "base-n", section: "Alpha", slotKey: "ref-1", title: "Ref 1" },
          { refSlotKey: "ref-1", section: "Alpha", slotKey: "ref-2", title: "Ref 2" },
        ],
      })
    );
    runJson(["batch", "--manifest", r19ChainInit]);
    const orderAB = path.join(tmpRoot, "r19-order-ab.json");
    const orderBA = path.join(tmpRoot, "r19-order-ba.json");
    const moveRef1 = { refSlotKey: "base-n", section: "Beta", slotKey: "ref-1", title: "Ref 1" };
    const replayRef2 = { refSlotKey: "ref-1", section: "Alpha", slotKey: "ref-2", title: "Ref 2" };
    fs.writeFileSync(orderAB, JSON.stringify({ page: "r19-ref-chain-move", autoLayout: false, items: [moveRef1, replayRef2] }));
    fs.writeFileSync(orderBA, JSON.stringify({ page: "r19-ref-chain-move", autoLayout: false, items: [replayRef2, moveRef1] }));
    const prevAB = runJson(["batch", "--manifest", orderAB, "--dry-run"]);
    const prevBA = runJson(["batch", "--manifest", orderBA, "--dry-run"]);
    assert.equal(prevAB.summary.revised, 2);
    assert.equal(prevBA.summary.revised, 2, "Preview must be order-independent when a referenced reference moves sections");
    const pubBA = runJson(["batch", "--manifest", orderBA]);
    const expBA = runJson(["export", "--page", "r19-ref-chain-move", "--format", "json"]);
    assert.equal(
      pubBA.items.find((i) => i.slotKey === "ref-2").refSectionTitle,
      "Beta",
      "Publish output must reflect synced refSectionTitle"
    );
    assert.equal(expBA.items.find((i) => i.slotKey === "ref-2").refSectionTitle, "Beta");

    // 7. Low: Identical replay with `caption: ""` must report unchanged (not revised)
    const r19CapBatch = path.join(tmpRoot, "r19-empty-cap.json");
    fs.writeFileSync(
      r19CapBatch,
      JSON.stringify({
        page: "r19-empty-caption",
        items: [{ file: r19WsImg, slotKey: "cap-img", title: "Cap Img", caption: "" }],
      })
    );
    runJson(["batch", "--manifest", r19CapBatch]);
    const capReplayPrev = runJson(["batch", "--manifest", r19CapBatch, "--dry-run"]);
    assert.equal(capReplayPrev.summary.unchanged, 1, 'Replaying caption: "" must preview as unchanged');
    assert.equal(capReplayPrev.summary.revised, 0);
  });

  it("Round 20 review regressions: derived-title upload size preflight, invalid bool/extra positionals rejected, root placement avoids sections, whitespace-padded titles, URL missing-page preview", () => {
    // 1. High: Unslotted image with omitted title & 250-char basename near 60 MiB must fail preflight BEFORE archiving
    const r20Init = path.join(tmpRoot, "r20-init.json");
    fs.writeFileSync(
      r20Init,
      JSON.stringify({
        page: "r20-preflight-page",
        notes: [{ slotKey: "keep-r20", title: "Keep R20", body: "Safe" }],
      })
    );
    runJson(["batch", "--manifest", r20Init]);
    const longBasenamePng = path.join(tmpRoot, `${"x".repeat(246)}.png`);
    try {
      const tinyPng = makeSolidPng(16, 16, () => [12, 34, 56]);
      const fd = fs.openSync(longBasenamePng, "w");
      fs.writeSync(fd, tinyPng, 0, tinyPng.length, 0);
      fs.ftruncateSync(fd, 60 * 1024 * 1024 - 522);
      fs.closeSync(fd);
      const r20LongNameBatch = path.join(tmpRoot, "r20-long-name.json");
      fs.writeFileSync(
        r20LongNameBatch,
        JSON.stringify({
          page: "r20-preflight-page",
          archiveSlots: ["keep-r20"],
          items: [{ file: longBasenamePng }],
        })
      );
      assert.throws(
        () => runCli(["batch", "--manifest", r20LongNameBatch, "--dry-run", "--json"]),
        /80 MiB/i
      );
      assert.throws(
        () => runCli(["batch", "--manifest", r20LongNameBatch, "--json"]),
        /80 MiB/i
      );
      const r20AfterSize = runJson(["export", "--page", "r20-preflight-page", "--format", "json"]);
      assert.equal(r20AfterSize.items.some((i) => i.slotKey === "keep-r20"), true);
    } finally {
      if (fs.existsSync(longBasenamePng)) fs.rmSync(longBasenamePng, { force: true });
    }

    // 2. High: `--archive-omitted 0` and unexpected positional arguments must fail BEFORE archiving
    const r20ExtraPos = path.join(tmpRoot, "r20-extra-pos.json");
    fs.writeFileSync(
      r20ExtraPos,
      JSON.stringify({
        page: "r20-preflight-page",
        notes: [{ slotKey: "new-r20", title: "New", body: "Body" }],
      })
    );
    assert.throws(
      () => runCli(["batch", "--manifest", r20ExtraPos, "--archive-omitted", "0", "--json"]),
      /must be .*true.*false/i
    );
    assert.throws(
      () => runCli(["batch", "--manifest", r20ExtraPos, "--archive-omitted", "maybe", "--json"]),
      /Unexpected positional argument/i
    );
    const r20AfterPos = runJson(["export", "--page", "r20-preflight-page", "--format", "json"]);
    assert.equal(r20AfterPos.items.some((i) => i.slotKey === "keep-r20"), true);

    // 3. Medium: Unsectioned root addition with autoLayout: false must NOT overlap existing sections
    const r20SecInit = path.join(tmpRoot, "r20-sec-init.json");
    fs.writeFileSync(
      r20SecInit,
      JSON.stringify({
        page: "r20-root-avoid-sec",
        sections: [{ title: "Top Section" }],
        notes: [{ slotKey: "sec-n", section: "Top Section", title: "Sec Note", body: "Inside section" }],
      })
    );
    runJson(["batch", "--manifest", r20SecInit]);
    const r20RootImg = path.join(tmpRoot, "r20-root-420.png");
    fs.writeFileSync(r20RootImg, makeSolidPng(420, 420, () => [90, 150, 210]));
    const r20AddRoot = path.join(tmpRoot, "r20-add-root.json");
    fs.writeFileSync(
      r20AddRoot,
      JSON.stringify({
        page: "r20-root-avoid-sec",
        autoLayout: false,
        items: [{ file: r20RootImg, slotKey: "free-img", title: "Free Img" }],
      })
    );
    const rootPub = runJson(["batch", "--manifest", r20AddRoot]);
    const rootExp = runJson(["export", "--page", "r20-root-avoid-sec", "--format", "json"]);
    const topSec = rootExp.sections.find((s) => s.title === "Top Section");
    const freeImg = rootPub.items.find((i) => i.slotKey === "free-img");
    assert.equal(
      boxesOverlap(
        { x: freeImg.x, y: freeImg.y, width: freeImg.width, height: freeImg.height + 76 },
        { x: topSec.x, y: topSec.y, width: topSec.width, height: topSec.height }
      ),
      false,
      "Unsectioned root addition must not overlap existing section"
    );

    // 4. Low: Whitespace-padded note & revised image titles must replay as unchanged
    const r20PadV1 = path.join(tmpRoot, "r20-pad-v1.png");
    const r20PadV2 = path.join(tmpRoot, "r20-pad-v2.png");
    fs.writeFileSync(r20PadV1, makeSolidPng(120, 120, () => [10, 200, 10]));
    fs.writeFileSync(r20PadV2, makeSolidPng(120, 120, () => [200, 10, 10]));
    const r20PadInit = path.join(tmpRoot, "r20-pad-init.json");
    fs.writeFileSync(
      r20PadInit,
      JSON.stringify({
        page: "r20-padded-titles",
        notes: [{ slotKey: "pad-note", title: "  Padded Note  ", body: "Hello" }],
        items: [{ file: r20PadV1, slotKey: "pad-img", title: "  Padded Img  " }],
      })
    );
    runJson(["batch", "--manifest", r20PadInit]);
    const r20PadRev = path.join(tmpRoot, "r20-pad-rev.json");
    fs.writeFileSync(
      r20PadRev,
      JSON.stringify({
        page: "r20-padded-titles",
        notes: [{ slotKey: "pad-note", title: "  Padded Note  ", body: "Hello" }],
        items: [{ file: r20PadV2, slotKey: "pad-img", title: "  Padded Img  " }],
      })
    );
    runJson(["batch", "--manifest", r20PadRev]);
    const padReplayPrev = runJson(["batch", "--manifest", r20PadRev, "--dry-run"]);
    assert.equal(padReplayPrev.summary.unchanged, 2, "Padded note & revised image titles must replay as unchanged");
    assert.equal(padReplayPrev.summary.revised, 0);

    // 5. Low: URL-targeted preview for a nonexistent page preserves resolved project & page slug
    const r20UrlManifest = path.join(tmpRoot, "r20-url-new.json");
    fs.writeFileSync(
      r20UrlManifest,
      JSON.stringify({
        notes: [{ slotKey: "u-n", title: "URL Note", body: "Hi" }],
      })
    );
    const urlPrev = runJson([
      "batch",
      "--manifest",
      r20UrlManifest,
      "--url",
      `${baseUrl}/p/demo-shop/next-review`,
      "--dry-run",
    ]);
    assert.equal(urlPrev.project.slug, "demo-shop");
    assert.equal(urlPrev.page.slug, "next-review");
    assert.equal(urlPrev.page.exists, false);
  });

  it("Round 21 & transactional server batch regressions: page_ prefix parent parity, standalone upload preflight, root overlap & fitSections push, tall grouped row shift, existing project dry-run, and atomic rollback", async () => {
    const http = await import("node:http");
    const reqJson = (method, urlPath, body, extraHeaders = {}) =>
      new Promise((resolve, reject) => {
        const payload = body === undefined ? null : JSON.stringify(body);
        const req = http.request(
          `${baseUrl}${urlPath}`,
          {
            method,
            agent: false,
            headers: {
              ...(payload
                ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) }
                : {}),
              ...extraHeaders,
            },
          },
          (res) => {
            let data = "";
            res.on("data", (c) => {
              data += c;
            });
            res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(data) }));
          }
        );
        req.on("error", reject);
        if (payload) req.end(payload);
        else req.end();
      });

    // 1. High: `--page page_one/review` must resolve `page-one/review` identically in preview & publish
    const r21PrefixInit = path.join(tmpRoot, "r21-prefix-init.json");
    fs.writeFileSync(
      r21PrefixInit,
      JSON.stringify({
        page: "page-one/review",
        notes: [{ slotKey: "existing-slot", title: "Existing", body: "Active" }],
      })
    );
    runJson(["batch", "--manifest", r21PrefixInit]);
    const r21PrefixNext = path.join(tmpRoot, "r21-prefix-next.json");
    fs.writeFileSync(
      r21PrefixNext,
      JSON.stringify({
        page: "page_one/review",
        archiveOmitted: true,
        notes: [{ slotKey: "replacement-slot", title: "Replacement", body: "New" }],
      })
    );
    const prefixPrev = runJson(["batch", "--manifest", r21PrefixNext, "--dry-run"]);
    assert.equal(prefixPrev.page.path, "page-one/review");
    assert.equal(prefixPrev.summary.toArchive, 1, "Preview must see the exact archive on page-one/review");
    const prefixPub = runJson(["batch", "--manifest", r21PrefixNext]);
    assert.equal(prefixPub.archived.length, 1);
    assert.equal(prefixPub.archived[0].slotKey, "existing-slot");

    // 2. High: Standalone `upload` preflight catches >80 MiB on BOTH multi-file & `--before` without persisting first file
    const smallOk = path.join(tmpRoot, "r21-small-ok.png");
    fs.writeFileSync(smallOk, makeSolidPng(80, 80, () => [40, 160, 80]));
    const longMultiBig = path.join(tmpRoot, `${"m".repeat(246)}.png`);
    try {
      const tinyPng = makeSolidPng(16, 16, () => [10, 20, 30]);
      const fd = fs.openSync(longMultiBig, "w");
      fs.writeSync(fd, tinyPng, 0, tinyPng.length, 0);
      fs.ftruncateSync(fd, 60 * 1024 * 1024 - 450);
      fs.closeSync(fd);

      assert.throws(
        () => runCli(["upload", smallOk, longMultiBig, "--page", "r21-upload-atomic", "--json"]),
        /80 MiB/i
      );
      assert.throws(
        () =>
          runCli([
            "upload",
            longMultiBig,
            "--before",
            smallOk,
            "--page",
            "r21-upload-atomic",
            "--json",
          ]),
        /80 MiB/i
      );
      // Confirm page was NOT even created / mutated
      assert.throws(
        () => runCli(["export", "--page", "r21-upload-atomic", "--format", "json"]),
        /Page not found/i
      );
    } finally {
      if (fs.existsSync(longMultiBig)) fs.rmSync(longMultiBig, { force: true });
    }

    // 3. Medium: Root Before (200x100) -> After (500x900) avoids section overlap,
    //    AND `fitSections: true` pushes newly placed root card cleanly down below the expanded section
    const r21SecSetup = path.join(tmpRoot, "r21-root-sec.json");
    fs.writeFileSync(
      r21SecSetup,
      JSON.stringify({
        page: "r21-root-fit",
        sections: [{ title: "Upper Box" }],
        notes: [{ slotKey: "u-note", section: "Upper Box", title: "Upper", body: "In box" }],
      })
    );
    runJson(["batch", "--manifest", r21SecSetup]);
    const r21Exp0 = runJson(["export", "--page", "r21-root-fit", "--format", "json"]);
    const upperSec0 = r21Exp0.sections.find((s) => s.title === "Upper Box");
    // Move Upper Box down to y=300 so a 200x100 Before fits at (80,80) above it, while 500x900 After would collide!
    const moveRes = await reqJson("PATCH", `/api/sections/${encodeURIComponent(upperSec0.id)}`, {
      y: 300,
      moveChildrenBy: { dx: 0, dy: 300 - upperSec0.y },
    });
    assert.equal(moveRes.status, 200);

    const smallBefore = path.join(tmpRoot, "r21-ba-200x100.png");
    const tallAfter = path.join(tmpRoot, "r21-ba-500x900.png");
    const tallCardInSec = path.join(tmpRoot, "r21-sec-tall-800.png");
    fs.writeFileSync(smallBefore, makeSolidPng(200, 100, () => [120, 40, 40]));
    fs.writeFileSync(tallAfter, makeSolidPng(500, 900, () => [40, 120, 40]));
    fs.writeFileSync(tallCardInSec, makeSolidPng(400, 800, () => [40, 40, 180]));

    const r21BaRoot = path.join(tmpRoot, "r21-ba-root.json");
    fs.writeFileSync(
      r21BaRoot,
      JSON.stringify({
        page: "r21-root-fit",
        autoLayout: false,
        fitSections: true,
        items: [
          { beforeFile: smallBefore, afterFile: tallAfter, slotKey: "root-ba", title: "Root BA" },
          { file: tallCardInSec, section: "Upper Box", slotKey: "sec-tall", title: "Sec Tall" },
        ],
      })
    );
    runJson(["batch", "--manifest", r21BaRoot]);
    const r21Exp1 = runJson(["export", "--page", "r21-root-fit", "--format", "json"]);
    const upperSec1 = r21Exp1.sections.find((s) => s.title === "Upper Box");
    const rootBa = r21Exp1.items.find((i) => i.slotKey === "root-ba");
    assert.equal(
      boxesOverlap(
        { x: rootBa.x, y: rootBa.y, width: rootBa.width, height: rootBa.height + 76 },
        { x: upperSec1.x, y: upperSec1.y, width: upperSec1.width, height: upperSec1.height }
      ),
      false,
      "Root before/after card and fitted section must not overlap"
    );

    // 4. Medium: Adding a 900px-tall grouped card beside a 100px-tall card with autoLayout: false
    //    must shift subsequent rows cleanly down so no cards overlap
    const shortImg = path.join(tmpRoot, "r21-short-200x100.png");
    const nextRowImg = path.join(tmpRoot, "r21-next-row-200x120.png");
    const tallPartner = path.join(tmpRoot, "r21-tall-300x900.png");
    fs.writeFileSync(shortImg, makeSolidPng(200, 100, () => [100, 100, 200]));
    fs.writeFileSync(nextRowImg, makeSolidPng(200, 120, () => [200, 100, 100]));
    fs.writeFileSync(tallPartner, makeSolidPng(300, 900, () => [100, 200, 100]));

    const r21PairInit = path.join(tmpRoot, "r21-pair-init.json");
    fs.writeFileSync(
      r21PairInit,
      JSON.stringify({
        page: "r21-tall-pair-row",
        sections: [{ title: "Rows Box" }],
        items: [
          { file: shortImg, section: "Rows Box", slotKey: "row1-left", group: "row1", title: "Row 1 Left" },
          { file: nextRowImg, section: "Rows Box", slotKey: "row2-card", title: "Row 2 Card" },
        ],
      })
    );
    runJson(["batch", "--manifest", r21PairInit]);

    const r21AddTallPartner = path.join(tmpRoot, "r21-add-tall-partner.json");
    fs.writeFileSync(
      r21AddTallPartner,
      JSON.stringify({
        page: "r21-tall-pair-row",
        autoLayout: false,
        fitSections: true,
        items: [
          { file: tallPartner, section: "Rows Box", slotKey: "row1-right", group: "row1", title: "Row 1 Tall Partner" },
        ],
      })
    );
    runJson(["batch", "--manifest", r21AddTallPartner]);
    const r21RowsExp = runJson(["export", "--page", "r21-tall-pair-row", "--format", "json"]);
    const row1Right = r21RowsExp.items.find((i) => i.slotKey === "row1-right");
    const row2Card = r21RowsExp.items.find((i) => i.slotKey === "row2-card");
    assert.equal(
      boxesOverlap(
        { x: row1Right.x, y: row1Right.y, width: row1Right.width, height: row1Right.height + 76 },
        { x: row2Card.x, y: row2Card.y, width: row2Card.width, height: row2Card.height + 76 }
      ),
      false,
      "Tall grouped partner must shift subsequent row down instead of overlapping it"
    );

    // 5. Low: Missing page under an EXISTING project reports existing project (not `exists: false`)
    const r21ExistingProjPrev = path.join(tmpRoot, "r21-new-page-existing-proj.json");
    fs.writeFileSync(
      r21ExistingProjPrev,
      JSON.stringify({
        page: "brand-new-page-r21",
        notes: [{ slotKey: "np-1", title: "NP", body: "Hello" }],
      })
    );
    const existingProjPrev = runJson(["batch", "--manifest", r21ExistingProjPrev, "--dry-run"]);
    assert.ok(existingProjPrev.project.id, "Existing project must return real project id in dry-run");
    assert.equal(existingProjPrev.project.exists, undefined);
    assert.equal(existingProjPrev.page.exists, false);
    assert.equal(existingProjPrev.page.slug, "brand-new-page-r21");

    // 6. Transactional server batch rollback: direct POST /api/batch with valid archive + late invalid upload
    //    must roll back the entire SQLite transaction so zero slots are archived and zero sections are created!
    const r21TxInit = path.join(tmpRoot, "r21-tx-init.json");
    fs.writeFileSync(
      r21TxInit,
      JSON.stringify({
        page: "r21-tx-rollback",
        notes: [{ slotKey: "tx-keep", title: "TX Keep", body: "Must survive rollback" }],
      })
    );
    runJson(["batch", "--manifest", r21TxInit]);
    const txExpBefore = runJson(["export", "--page", "r21-tx-rollback", "--format", "json"]);

    const badTxRes = await reqJson("POST", "/api/batch", {
      dryRun: false,
      target: {
        projectId: txExpBefore.project.id,
        projectSlug: txExpBefore.project.slug,
        pageId: txExpBefore.page.id,
        pageSlug: txExpBefore.page.slug,
      },
      manifest: {
        sections: [{ title: "Phantom Rollback Section" }],
        archiveSlots: [{ slotKey: "tx-keep", reason: "Should be rolled back" }],
        items: [
          {
            slotKey: "bad-aspect",
            title: "Bad Aspect",
            section: "Phantom Rollback Section",
            width: 400,
            height: 100, // mismatched aspect ratio for 200x200 image -> fails inside transaction!
            file: {
              filename: "square.png",
              dataBase64: makeSolidPng(200, 200, () => [50, 50, 50]).toString("base64"),
            },
          },
        ],
      },
      actor: "AI",
      actorType: "ai",
    });
    assert.equal(badTxRes.status, 400);
    const txExpAfter = runJson(["export", "--page", "r21-tx-rollback", "--format", "json"]);
    assert.equal(
      txExpAfter.items.some((i) => i.slotKey === "tx-keep"),
      true,
      "Archived slot must be rolled back on transactional batch failure"
    );
    assert.equal(
      txExpAfter.sections.some((s) => s.title === "Phantom Rollback Section"),
      false,
      "Created section must be rolled back on transactional batch failure"
    );
  });
});
