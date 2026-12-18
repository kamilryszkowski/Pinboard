import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getActor, getBool, getStr, getStrList, parseArgs } from "../src/cli/args.ts";
import { parseImageMetadata } from "../src/server/image-meta.ts";
import { buildPagePath, computeDisplaySize, slugify } from "../src/shared/utils.ts";
import { computeDisplayLayout, resolveItemRevisions } from "../src/web/canvas/layout.ts";

function makePng(width, height) {
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

function makeGif(width, height) {
  const buf = Buffer.alloc(14);
  buf.write("GIF89a", 0, "ascii");
  buf.writeUInt16LE(width, 6);
  buf.writeUInt16LE(height, 8);
  return buf;
}

function makeJpeg(width, height) {
  // SOI + SOF0 marker with 16-bit big-endian height, width
  const buf = Buffer.alloc(13);
  buf[0] = 0xff;
  buf[1] = 0xd8; // SOI
  buf[2] = 0xff;
  buf[3] = 0xc0; // SOF0
  buf.writeUInt16BE(11, 4); // length
  buf[6] = 8; // precision
  buf.writeUInt16BE(height, 7);
  buf.writeUInt16BE(width, 9);
  return buf;
}

function makeWebpVp8x(width, height) {
  const buf = Buffer.alloc(30);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(22, 4);
  buf.write("WEBP", 8, "ascii");
  buf.write("VP8X", 12, "ascii");
  buf.writeUInt32LE(10, 16);
  const wMinus1 = width - 1;
  const hMinus1 = height - 1;
  buf[24] = wMinus1 & 0xff;
  buf[25] = (wMinus1 >> 8) & 0xff;
  buf[26] = (wMinus1 >> 16) & 0xff;
  buf[27] = hMinus1 & 0xff;
  buf[28] = (hMinus1 >> 8) & 0xff;
  buf[29] = (hMinus1 >> 16) & 0xff;
  return buf;
}

describe("Shared utilities & image metadata unit tests", () => {
  it("computeDisplaySize handles desktop, mobile, retina, ultra-tall, panoramic, and icon sizes", () => {
    // Desktop viewports & full-page captures scale consistently to 720px wide
    assert.deepEqual(computeDisplaySize(1280, 720), { width: 720, height: 405 });
    assert.deepEqual(computeDisplaySize(3840, 2160), { width: 720, height: 405 });
    assert.deepEqual(computeDisplaySize(1440, 1772), { width: 720, height: 886 });
    assert.deepEqual(computeDisplaySize(1440, 2205), { width: 720, height: 1103 });
    assert.deepEqual(computeDisplaySize(1280, 4335), { width: 720, height: 2438 });
    assert.deepEqual(computeDisplaySize(2560, 8670), { width: 720, height: 2438 });

    // Mobile viewports keep native 1x width up to vertical cap, and stay >= 320px wide when ultra-long
    assert.deepEqual(computeDisplaySize(390, 844), { width: 390, height: 844 });
    assert.deepEqual(computeDisplaySize(390, 2560), { width: 390, height: 2560 });
    assert.deepEqual(computeDisplaySize(390, 6500), { width: 320, height: 5333 });
    assert.deepEqual(computeDisplaySize(390, 12000), { width: 320, height: 9846 });

    // Tiny icons scale up cleanly; panoramic banners keep exact aspect ratio
    assert.deepEqual(computeDisplaySize(64, 64), { width: 120, height: 120 });
    assert.deepEqual(computeDisplaySize(2400, 80), { width: 720, height: 24 });

    // Invalid/zero inputs fall back safely
    const fallback = computeDisplaySize(0, 0);
    assert.ok(fallback.width > 0 && fallback.height > 0);
  });

  it("slugify and buildPagePath normalize and encode paths cleanly", () => {
    assert.equal(slugify("  Billing Redesign — v2! "), "billing-redesign-v2");
    assert.equal(slugify("!!!"), "untitled");
    assert.equal(buildPagePath("acme-app", "billing/v2"), "/p/acme-app/billing/v2");
    assert.equal(buildPagePath("acme app", "hello world"), "/p/acme%20app/hello%20world");
    assert.equal(buildPagePath("acme-app"), "/p/acme-app");
  });

  it("parseImageMetadata parses PNG, JPEG, GIF, WebP, SVG and rejects corrupt inputs", () => {
    assert.deepEqual(parseImageMetadata(makePng(1280, 720), "shot.png"), {
      width: 1280,
      height: 720,
      mimeType: "image/png",
      ext: ".png",
    });
    assert.deepEqual(parseImageMetadata(makeJpeg(1024, 768), "photo.jpg"), {
      width: 1024,
      height: 768,
      mimeType: "image/jpeg",
      ext: ".jpg",
    });
    assert.deepEqual(parseImageMetadata(makeGif(480, 320), "anim.gif"), {
      width: 480,
      height: 320,
      mimeType: "image/gif",
      ext: ".gif",
    });
    assert.deepEqual(parseImageMetadata(makeWebpVp8x(960, 540), "hero.webp"), {
      width: 960,
      height: 540,
      mimeType: "image/webp",
      ext: ".webp",
    });
    const svgViewBox = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 480"><rect width="640" height="480"/></svg>'
    );
    assert.deepEqual(parseImageMetadata(svgViewBox, "icon.svg"), {
      width: 640,
      height: 480,
      mimeType: "image/svg+xml",
      ext: ".svg",
    });

    assert.throws(() => parseImageMetadata(Buffer.from("not an image"), "fake.png"));
    assert.throws(() => parseImageMetadata(Buffer.alloc(4), "tiny.png"));
  });

  it("computeDisplayLayout expands compare cards, shifts siblings, and prevents section/row overlaps", () => {
    const rev1 = {
      id: "r1",
      itemId: "i1",
      version: 1,
      assetUrl: "/media/a.png",
      mimeType: "image/png",
      byteSize: 1000,
      naturalWidth: 400,
      naturalHeight: 800,
      label: "Before",
      uploadedBy: "AI",
      createdAt: "2026-01-01T00:00:00Z",
    };
    const rev2 = {
      ...rev1,
      id: "r2",
      version: 2,
      naturalHeight: 400,
      label: "After",
    };
    const items = [
      {
        id: "i1",
        pageId: "p1",
        sectionId: "s1",
        slotKey: "left",
        kind: "image",
        title: "Left",
        caption: null,
        sourcePath: null,
        badge: null,
        pairGroup: "g1",
        x: 100,
        y: 120,
        width: 400,
        height: 400,
        currentRevisionId: "r2",
        noteBody: null,
        noteColor: null,
        revisions: [rev1, rev2],
        createdAt: "",
        updatedAt: "",
      },
      {
        id: "i2",
        pageId: "p1",
        sectionId: "s1",
        slotKey: "right",
        kind: "image",
        title: "Right",
        caption: null,
        sourcePath: null,
        badge: null,
        pairGroup: "g1",
        x: 560,
        y: 120,
        width: 400,
        height: 400,
        currentRevisionId: "r3",
        noteBody: null,
        noteColor: null,
        revisions: [{ ...rev2, id: "r3", itemId: "i2", version: 1 }],
        createdAt: "",
        updatedAt: "",
      },
    ];
    const sections = [
      {
        id: "s1",
        pageId: "p1",
        title: "Top",
        slug: "top",
        description: null,
        color: "#2563eb",
        x: 52,
        y: 40,
        width: 956,
        height: 600,
        createdAt: "",
        updatedAt: "",
      },
      {
        id: "s2",
        pageId: "p1",
        title: "Below",
        slug: "below",
        description: null,
        color: "#059669",
        x: 52,
        y: 700,
        width: 956,
        height: 400,
        createdAt: "",
        updatedAt: "",
      },
    ];

    const layout = computeDisplayLayout(items, sections, (it) =>
      resolveItemRevisions(it, true, {}, {})
    );

    const g1 = layout.items.get("i1");
    const g2 = layout.items.get("i2");
    const gs1 = layout.sections.get("s1");
    const gs2 = layout.sections.get("s2");

    // i1 expanded horizontally to 2*400 + 20 = 820 and vertically to max(800, 400) + 30 = 830
    assert.equal(g1.width, 820);
    assert.equal(g1.height, 830);
    // Sibling i2 shifted to the right of expanded i1 without overlap
    assert.ok(g2.x >= g1.x + g1.width + 36);
    // Section s1 expanded to contain both cards, and s2 pushed below s1 with >= 48px gap
    assert.ok(gs1.width >= g2.x + g2.width - gs1.x);
    assert.ok(gs2.y >= gs1.y + gs1.height + 48);
  });

  it("parseArgs & getActor handle boolean flags, repeated flags, short flags, and missing values", () => {
    const parsed = parseArgs([
      "upload",
      "a.png",
      "--json",
      "-p",
      "acme",
      "--attach",
      "one.png",
      "--attach=two.png",
      "--",
      "--literal-file.png",
    ]);
    assert.deepEqual(parsed.positionals, ["upload", "a.png", "--literal-file.png"]);
    assert.equal(getBool(parsed.flags, "json"), true);
    assert.equal(getStr(parsed.flags, "project"), "acme");
    assert.deepEqual(getStrList(parsed.flags, "attach"), ["one.png", "two.png"]);

    assert.throws(() => parseArgs(["upload", "--page"]));
    assert.throws(() => parseArgs(["upload", "--page", "--json"]));

    assert.deepEqual(getActor({ author: "You" }), { actor: "You", actorType: "human" });
    assert.deepEqual(getActor({ author: "AI (Codex)" }), { actor: "AI (Codex)", actorType: "ai" });
    assert.deepEqual(getActor({ author: "Custom", "actor-type": "human" }), {
      actor: "Custom",
      actorType: "human",
    });
  });
});
