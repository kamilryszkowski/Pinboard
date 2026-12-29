import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import zlib from "node:zlib";
import { getActor, getBool, getStr, getStrList, parseArgs } from "../src/cli/args.ts";
import {
  computePinCropBounds,
  cropJpegBuffer,
  cropPngBuffer,
  decodeJpegFrameDetailed,
  decodePngToRgba,
  ensureCommentCropFile,
  resolveCommentCrop,
  trySipsRasterCrop,
} from "../src/server/image-crop.ts";
import { parseImageMetadata } from "../src/server/image-meta.ts";
import { canvasImageUrl } from "../src/shared/previews.ts";
import {
  buildPagePath,
  computeDisplaySize,
  formatVideoTime,
  formatVideoTimestampPrefix,
  parseByteRange,
  slugify,
} from "../src/shared/utils.ts";
import {
  computeDisplayLayout,
  formatRevisionOption,
  resolveItemRevisions,
} from "../src/web/canvas/layout.ts";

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

function makeIsoBox(type, body) {
  const buf = Buffer.alloc(8 + body.length);
  buf.writeUInt32BE(buf.length, 0);
  buf.write(type, 4, "ascii");
  body.copy(buf, 8);
  return buf;
}

function makeMp4({
  width,
  height,
  tkhdVersion = 0,
  rotated90 = false,
  audioTrackFirst = false,
  useStsdOnly = false,
  moovAtEnd = false,
  audioOnly = false,
}) {
  const ftypBody = Buffer.alloc(16);
  ftypBody.write("isom", 0, "ascii");
  ftypBody.writeUInt32BE(0x200, 4);
  ftypBody.write("isom", 8, "ascii");
  ftypBody.write("mp41", 12, "ascii");
  const ftyp = makeIsoBox("ftyp", ftypBody);

  const makeTrack = ({ handler, tkhdW, tkhdH, stsdW, stsdH }) => {
    const tkhdLen = tkhdVersion === 1 ? 96 : 84;
    const tkhdBody = Buffer.alloc(tkhdLen);
    tkhdBody[0] = tkhdVersion;
    const matrixOff = tkhdVersion === 1 ? 52 : 40;
    if (rotated90 && handler === "vide") {
      // 90-degree clockwise rotation matrix: [0, 1, 0, -1, 0, 0, 0, 0, 1] in 16.16 / 2.30 fixed point
      tkhdBody.writeInt32BE(0, matrixOff);
      tkhdBody.writeInt32BE(0x00010000, matrixOff + 4);
      tkhdBody.writeInt32BE(-0x00010000, matrixOff + 12);
      tkhdBody.writeInt32BE(0, matrixOff + 16);
      tkhdBody.writeInt32BE(0x40000000, matrixOff + 32);
    } else {
      // Identity matrix
      tkhdBody.writeInt32BE(0x00010000, matrixOff);
      tkhdBody.writeInt32BE(0x00010000, matrixOff + 16);
      tkhdBody.writeInt32BE(0x40000000, matrixOff + 32);
    }
    const widthOff = tkhdVersion === 1 ? 88 : 76;
    tkhdBody.writeUInt32BE(tkhdW * 65536, widthOff);
    tkhdBody.writeUInt32BE(tkhdH * 65536, widthOff + 4);
    const tkhd = makeIsoBox("tkhd", tkhdBody);

    const hdlrBody = Buffer.alloc(24);
    hdlrBody.write(handler, 8, "ascii");
    const hdlr = makeIsoBox("hdlr", hdlrBody);

    const entryBody = Buffer.alloc(36);
    entryBody.writeUInt16BE(stsdW, 24);
    entryBody.writeUInt16BE(stsdH, 26);
    const entry = makeIsoBox(handler === "vide" ? "avc1" : "mp4a", entryBody);
    const stsdHeader = Buffer.alloc(8);
    stsdHeader.writeUInt32BE(1, 4); // entry_count = 1
    const stsd = makeIsoBox("stsd", Buffer.concat([stsdHeader, entry]));
    const stbl = makeIsoBox("stbl", stsd);
    const minf = makeIsoBox("minf", stbl);
    const mdia = makeIsoBox("mdia", Buffer.concat([hdlr, minf]));
    return makeIsoBox("trak", Buffer.concat([tkhd, mdia]));
  };

  const traks = [];
  if (audioTrackFirst || audioOnly) {
    traks.push(makeTrack({ handler: "soun", tkhdW: 0, tkhdH: 0, stsdW: 0, stsdH: 0 }));
  }
  if (!audioOnly) {
    traks.push(
      makeTrack({
        handler: "vide",
        tkhdW: useStsdOnly ? 0 : width,
        tkhdH: useStsdOnly ? 0 : height,
        stsdW: width,
        stsdH: height,
      })
    );
  }
  const moov = makeIsoBox("moov", Buffer.concat(traks));
  const mdat = makeIsoBox("mdat", Buffer.from("fake-video-payload-bytes"));
  return moovAtEnd ? Buffer.concat([ftyp, mdat, moov]) : Buffer.concat([ftyp, moov, mdat]);
}

function encodeEbmlVintSize(size) {
  if (size < 0x7f) return Buffer.from([0x80 | size]);
  if (size < 0x3fff) return Buffer.from([0x40 | (size >> 8), size & 0xff]);
  throw new Error("Fixture helper only supports sizes < 16383");
}

function makeEbmlElement(idBytes, body) {
  return Buffer.concat([Buffer.from(idBytes), encodeEbmlVintSize(body.length), body]);
}

function encodeUintBE(value) {
  if (value <= 0xff) return Buffer.from([value]);
  const buf = Buffer.alloc(2);
  buf.writeUInt16BE(value, 0);
  return buf;
}

function makeWebm({
  width,
  height,
  docType = "webm",
  unknownSegmentSize = false,
  audioTrackFirst = false,
  omitTracks = false,
}) {
  const docTypeEl = makeEbmlElement([0x42, 0x82], Buffer.from(docType, "ascii"));
  const ebmlHeader = makeEbmlElement([0x1a, 0x45, 0xdf, 0xa3], docTypeEl);

  const trackEntries = [];
  if (audioTrackFirst) {
    const audioEntry = makeEbmlElement([0xae], makeEbmlElement([0x83], Buffer.from([2])));
    trackEntries.push(audioEntry);
  }
  if (!omitTracks) {
    const videoEl = makeEbmlElement(
      [0xe0],
      Buffer.concat([
        makeEbmlElement([0xb0], encodeUintBE(width)),
        makeEbmlElement([0xba], encodeUintBE(height)),
      ])
    );
    const videoEntry = makeEbmlElement(
      [0xae],
      Buffer.concat([makeEbmlElement([0x83], Buffer.from([1])), videoEl])
    );
    trackEntries.push(videoEntry);
  }

  const segmentBody = omitTracks
    ? makeEbmlElement([0x15, 0x49, 0xa9, 0x66], Buffer.from([0x00]))
    : makeEbmlElement([0x16, 0x54, 0xae, 0x6b], Buffer.concat(trackEntries));

  if (unknownSegmentSize) {
    return Buffer.concat([
      ebmlHeader,
      Buffer.from([0x18, 0x53, 0x80, 0x67]),
      Buffer.from([0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]),
      segmentBody,
    ]);
  }
  const segment = makeEbmlElement([0x18, 0x53, 0x80, 0x67], segmentBody);
  return Buffer.concat([ebmlHeader, segment]);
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

  it("parseImageMetadata parses MP4 & WebM headers (including rotation, stsd fallback, unknown-size Segment) and rejects corrupt videos", () => {
    // Standard MP4 (tkhd v0, faststart)
    assert.deepEqual(parseImageMetadata(makeMp4({ width: 1920, height: 1080 }), "demo.mp4"), {
      width: 1920,
      height: 1080,
      mimeType: "video/mp4",
      ext: ".mp4",
    });

    // MP4 with tkhd v1 (64-bit timestamps), audio track before video track, moov after mdat
    assert.deepEqual(
      parseImageMetadata(
        makeMp4({
          width: 1280,
          height: 720,
          tkhdVersion: 1,
          audioTrackFirst: true,
          moovAtEnd: true,
        }),
        "recording.mp4"
      ),
      {
        width: 1280,
        height: 720,
        mimeType: "video/mp4",
        ext: ".mp4",
      }
    );

    // Rotated 90° portrait MP4 swaps display width & height
    assert.deepEqual(
      parseImageMetadata(makeMp4({ width: 1920, height: 1080, rotated90: true }), "portrait.mp4"),
      {
        width: 1080,
        height: 1920,
        mimeType: "video/mp4",
        ext: ".mp4",
      }
    );

    // MP4 with 0x0 tkhd falls back to stsd VisualSampleEntry dimensions
    assert.deepEqual(
      parseImageMetadata(makeMp4({ width: 800, height: 600, useStsdOnly: true }), "stsd.mp4"),
      {
        width: 800,
        height: 600,
        mimeType: "video/mp4",
        ext: ".mp4",
      }
    );

    // Standard WebM
    assert.deepEqual(parseImageMetadata(makeWebm({ width: 1440, height: 900 }), "flow.webm"), {
      width: 1440,
      height: 900,
      mimeType: "video/webm",
      ext: ".webm",
    });

    // Streaming/MediaRecorder WebM with unknown-size Segment and audio track before video track
    assert.deepEqual(
      parseImageMetadata(
        makeWebm({ width: 390, height: 844, unknownSegmentSize: true, audioTrackFirst: true }),
        "mobile.webm"
      ),
      {
        width: 390,
        height: 844,
        mimeType: "video/webm",
        ext: ".webm",
      }
    );

    // Reject corrupt / audio-only / truncated / non-webm videos
    const ftypOnly = makeIsoBox("ftyp", Buffer.from("isom\x00\x00\x02\x00isommp41", "latin1"));
    assert.throws(() => parseImageMetadata(ftypOnly, "no-moov.mp4"));
    assert.throws(() => parseImageMetadata(makeMp4({ width: 0, height: 0, audioOnly: true }), "audio.mp4"));
    const truncatedMp4 = makeMp4({ width: 1280, height: 720 }).subarray(0, 40);
    assert.throws(() => parseImageMetadata(truncatedMp4, "truncated.mp4"));

    assert.throws(() =>
      parseImageMetadata(makeWebm({ width: 640, height: 480, docType: "matroska" }), "movie.mkv")
    );
    assert.throws(() =>
      parseImageMetadata(makeWebm({ width: 640, height: 480, omitTracks: true }), "no-tracks.webm")
    );
    const truncatedWebm = makeWebm({ width: 640, height: 480 }).subarray(0, 12);
    assert.throws(() => parseImageMetadata(truncatedWebm, "truncated.webm"));

    // Cropping gracefully returns null for video MIME types
    assert.equal(
      ensureCommentCropFile({
        assetsDir: "/nonexistent",
        cropsDir: "/nonexistent",
        assetFilename: "clip.mp4",
        mimeType: "video/mp4",
        naturalWidth: 1280,
        naturalHeight: 720,
        x: 50,
        y: 50,
      }),
      null
    );
    assert.equal(
      ensureCommentCropFile({
        assetsDir: "/nonexistent",
        cropsDir: "/nonexistent",
        assetFilename: "clip.webm",
        mimeType: "video/webm",
        naturalWidth: 1280,
        naturalHeight: 720,
        x: 50,
        y: 50,
      }),
      null
    );
  });

  it("parseByteRange validates valid, suffix, clamped, and unsatisfiable HTTP byte ranges", () => {
    assert.deepEqual(parseByteRange("bytes=0-9", 100), { kind: "ok", start: 0, end: 9 });
    assert.deepEqual(parseByteRange("bytes=50-", 100), { kind: "ok", start: 50, end: 99 });
    assert.deepEqual(parseByteRange("bytes=-20", 100), { kind: "ok", start: 80, end: 99 });
    assert.deepEqual(parseByteRange("bytes=0-999", 100), { kind: "ok", start: 0, end: 99 });
    assert.deepEqual(parseByteRange("bytes=100-", 100), { kind: "unsatisfiable" });
    assert.deepEqual(parseByteRange("bytes=50-10", 100), { kind: "unsatisfiable" });
    assert.deepEqual(parseByteRange("bytes=-0", 100), { kind: "unsatisfiable" });
    assert.deepEqual(parseByteRange("bytes=abc-def", 100), { kind: "unsatisfiable" });
    assert.deepEqual(parseByteRange("bytes=0-5", 0), { kind: "unsatisfiable" });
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

    // Ordinary viewing mode (compareMode = false): custom section width & height are preserved when cards fit
    const tallSections = [{ ...sections[0], width: 1262, height: 1400 }];
    const ordinary = computeDisplayLayout(items, tallSections, (it) =>
      resolveItemRevisions(it, false, {}, {})
    );
    const gsOrdinary = ordinary.sections.get("s1");
    assert.equal(gsOrdinary.width, 1262);
    assert.equal(gsOrdinary.height, 1400);

    // Aspect-matched explicit image sizing (e.g. 50x300 on a 150x900 image) aligns stored and display geometry 1:1
    const explicitScaledItem = {
      ...items[0],
      id: "i-exp",
      x: 128,
      y: 168,
      width: 50,
      height: 300,
      currentRevisionId: "r-tall",
      revisions: [{ ...rev1, id: "r-tall", naturalWidth: 150, naturalHeight: 900 }],
    };
    const expSec = [{ ...sections[0], x: 80, y: 80, width: 480, height: 500 }];
    const expLayout = computeDisplayLayout([explicitScaledItem], expSec, (it) =>
      resolveItemRevisions(it, false, {}, {})
    );
    assert.equal(expLayout.items.get("i-exp").height, 300);
    assert.equal(expLayout.sections.get("s1").height, 500);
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

    // Repeated boolean flags stay idempotent; conflicting or invalid boolean values throw
    const repeatedDryRun = parseArgs(["batch", "--dry-run", "--dry-run", "--json"]);
    assert.equal(getBool(repeatedDryRun.flags, "dry-run"), true);
    const explicitFalse = parseArgs(["batch", "--dry-run=false"]);
    assert.equal(getBool(explicitFalse.flags, "dry-run"), false);
    assert.throws(() => parseArgs(["batch", "--dry-run=true", "--dry-run=false"]));
    assert.throws(() => parseArgs(["batch", "--dry-run=maybe"]));

    assert.throws(() => parseArgs(["upload", "--page"]));
    assert.throws(() => parseArgs(["upload", "--page", "--json"]));

    assert.deepEqual(getActor({ author: "You" }), { actor: "You", actorType: "human" });
    assert.deepEqual(getActor({ author: "AI (Codex)" }), { actor: "AI (Codex)", actorType: "ai" });
    assert.deepEqual(getActor({ author: "Custom", "actor-type": "human" }), {
      actor: "Custom",
      actorType: "human",
    });
    const spacedBool = parseArgs(["batch", "--archive-omitted", "false", "--dry-run", "true"]);
    assert.equal(getBool(spacedBool.flags, "archive-omitted"), false);
    assert.equal(getBool(spacedBool.flags, "dry-run"), true);
    assert.deepEqual(spacedBool.positionals, ["batch"]);
    assert.throws(
      () => parseArgs(["batch", "--archive-omitted", "--archive-omitted", "false"]),
      /Conflicting values/
    );
    assert.throws(
      () => parseArgs(["batch", "--archive-omitted", "0"]),
      /must be "true" or "false"/
    );
    assert.throws(
      () => parseArgs(["batch", "--dry-run", "no"]),
      /must be "true" or "false"/
    );
  });

  it("computePinCropBounds and cropPngBuffer accurately crop area boxes and point pins from real PNGs", () => {
    // 1. Point pin on tall 1280x4335 screenshot -> 480x480 window clamped to edges
    const topPin = computePinCropBounds(1280, 4335, { x: 5, y: 2 });
    assert.deepEqual(topPin, { x: 0, y: 0, width: 480, height: 480 });

    const midPin = computePinCropBounds(1280, 4335, { x: 50, y: 50 });
    assert.deepEqual(midPin, { x: 400, y: 1928, width: 480, height: 480 });

    // 2. Area box pin -> includes context padding around the drawn rectangle
    const areaBounds = computePinCropBounds(1000, 1000, { x: 20, y: 30, width: 20, height: 10 });
    assert.deepEqual(areaBounds, { x: 152, y: 252, width: 296, height: 196 });

    // 3. Build a real 100x80 RGBA PNG using mixed scanline filters (Sub & Up) and crop a 30x20 patch
    const W = 100;
    const H = 80;
    const stride = W * 4;
    const raw = Buffer.alloc((stride + 1) * H);
    const pixels = Buffer.alloc(stride * H);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const idx = (y * W + x) * 4;
        pixels[idx] = x * 2; // R
        pixels[idx + 1] = y * 3; // G
        pixels[idx + 2] = (x + y) & 0xff; // B
        pixels[idx + 3] = 255; // A
      }
      const rowStart = y * (stride + 1);
      if (y === 0) {
        raw[rowStart] = 1; // Sub filter
        for (let i = 0; i < stride; i++) {
          const cur = pixels[y * stride + i];
          const left = i >= 4 ? pixels[y * stride + i - 4] : 0;
          raw[rowStart + 1 + i] = (cur - left) & 0xff;
        }
      } else {
        raw[rowStart] = 2; // Up filter
        for (let i = 0; i < stride; i++) {
          const cur = pixels[y * stride + i];
          const up = pixels[(y - 1) * stride + i];
          raw[rowStart + 1 + i] = (cur - up) & 0xff;
        }
      }
    }
    const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(W, 0);
    ihdr.writeUInt32BE(H, 4);
    ihdr[8] = 8;
    ihdr[9] = 6; // RGBA
    const chunk = (type, data) => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length, 0);
      const t = Buffer.from(type, "ascii");
      const crc = Buffer.alloc(4);
      crc.writeUInt32BE(zlib.crc32(Buffer.concat([t, data])) >>> 0, 0);
      return Buffer.concat([len, t, data, crc]);
    };
    const fullPng = Buffer.concat([
      sig,
      chunk("IHDR", ihdr),
      chunk("IDAT", zlib.deflateSync(raw)),
      chunk("IEND", Buffer.alloc(0)),
    ]);

    const cropped = cropPngBuffer(fullPng, { x: 25, y: 15, width: 30, height: 20 });
    assert.ok(cropped, "cropPngBuffer should return a valid PNG buffer");
    const croppedMeta = parseImageMetadata(cropped, "crop.png");
    assert.deepEqual(croppedMeta, { width: 30, height: 20, mimeType: "image/png", ext: ".png" });

    // Verify the first pixel (25, 15) in the cropped PNG matches exact RGB values (50, 45, 40, 255)
    // Locate IDAT payload inside cropped PNG
    let off = 8;
    let idat = null;
    while (off + 12 <= cropped.length) {
      const len = cropped.readUInt32BE(off);
      const type = cropped.toString("ascii", off + 4, off + 8);
      if (type === "IDAT") idat = cropped.subarray(off + 8, off + 8 + len);
      off += 12 + len;
    }
    assert.ok(idat);
    const inflated = zlib.inflateSync(idat);
    assert.equal(inflated[0], 0); // None filter
    assert.deepEqual([inflated[1], inflated[2], inflated[3], inflated[4]], [50, 45, 40, 255]);
  });

  it("cropJpegBuffer and resolveCommentCrop decode JPEGs cleanly and report bounds + reason on failure", () => {
    // Build a spec-compliant DC-only baseline 4:4:4 JPEG with 4 colored quadrants (64x64)
    const makeSolidBlockJpeg = (width, height, colorForBlock) => {
      const seg = (marker, payload) => {
        const out = Buffer.alloc(4 + payload.length);
        out[0] = 0xff;
        out[1] = marker;
        out.writeUInt16BE(payload.length + 2, 2);
        payload.copy(out, 4);
        return out;
      };
      // DQT (table 0, all 1s)
      const dqt = Buffer.alloc(65, 1);
      dqt[0] = 0;
      // SOF0 (8-bit, 3 components, 1x1 sampling)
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
      // DHT DC table 0: symbols 0..11 with canonical 4-bit codes (12 codes of length 4)
      const dcCounts = Buffer.alloc(16, 0);
      dcCounts[3] = 12; // 12 symbols of length 4: codes 0000..1011
      const dcVals = Buffer.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
      const dhtDc = Buffer.concat([Buffer.from([0x00]), dcCounts, dcVals]);
      // DHT AC table 0: single symbol 0x00 (EOB) of length 1: code 0
      const acCounts = Buffer.alloc(16, 0);
      acCounts[0] = 1;
      const dhtAc = Buffer.concat([Buffer.from([0x10]), acCounts, Buffer.from([0x00])]);
      // SOS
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
          pushBits(0, 4); // symbol 0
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
          const [r, g, b] = colorForBlock(bx, by);
          const Y = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
          const Cb = Math.round(128 - 0.168736 * r - 0.331264 * g + 0.5 * b);
          const Cr = Math.round(128 + 0.5 * r - 0.418688 * g - 0.081312 * b);
          const comps = [Y, Cb, Cr];
          for (let c = 0; c < 3; c++) {
            const dc = (comps[c] - 128) * 8;
            encodeDiff(dc - pred[c]);
            pred[c] = dc;
            pushBits(0, 1); // AC EOB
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
    };

    const jpg = makeSolidBlockJpeg(64, 64, (bx, by) => {
      if (by < 4 && bx < 4) return [220, 30, 30]; // TL red
      if (by < 4) return [30, 200, 40]; // TR green
      if (bx < 4) return [30, 60, 220]; // BL blue
      return [230, 210, 30]; // BR yellow
    });

    const cropped = cropJpegBuffer(jpg, { x: 40, y: 40, width: 16, height: 16 });
    assert.ok(cropped, "cropJpegBuffer should decode and crop baseline JPEG to PNG");
    assert.deepEqual(parseImageMetadata(cropped, "crop.png"), {
      width: 16,
      height: 16,
      mimeType: "image/png",
      ext: ".png",
    });
    // Check decoded RGB pixel in bottom-right yellow quadrant
    let off = 8;
    let idat = null;
    while (off + 12 <= cropped.length) {
      const len = cropped.readUInt32BE(off);
      if (cropped.toString("ascii", off + 4, off + 8) === "IDAT") idat = cropped.subarray(off + 8, off + 8 + len);
      off += 12 + len;
    }
    const raw = zlib.inflateSync(idat);
    const px = [raw[1], raw[2], raw[3]];
    assert.ok(Math.abs(px[0] - 230) <= 4 && Math.abs(px[1] - 210) <= 4 && Math.abs(px[2] - 30) <= 4, `Unexpected pixel ${px}`);

    // Verify resolveCommentCrop caching & failure reporting (bounds + reason)
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pinboard-crop-unit-"));
    try {
      const assetsDir = path.join(tmp, "assets");
      const cropsDir = path.join(tmp, "crops");
      fs.mkdirSync(assetsDir, { recursive: true });
      fs.writeFileSync(path.join(assetsDir, "good.jpg"), jpg);
      fs.writeFileSync(path.join(assetsDir, "broken.jpg"), makeJpeg(800, 1200)); // header-only corrupt JPEG

      const okRes = resolveCommentCrop({
        assetsDir,
        cropsDir,
        assetFilename: "good.jpg",
        mimeType: "image/jpeg",
        naturalWidth: 64,
        naturalHeight: 64,
        x: 75,
        y: 75,
        disableExternalDecoders: true,
      });
      assert.ok(okRes.cropFilePath && fs.existsSync(okRes.cropFilePath));
      assert.deepEqual(okRes.cropBounds, { x: 0, y: 0, width: 64, height: 64 });
      assert.equal(okRes.cropUnavailableReason, null);

      // Failure path returns computed cropBounds + actionable reason
      const failRes = resolveCommentCrop({
        assetsDir,
        cropsDir,
        assetFilename: "broken.jpg",
        mimeType: "image/jpeg",
        naturalWidth: 800,
        naturalHeight: 1200,
        x: 50,
        y: 50,
        disableExternalDecoders: true,
      });
      assert.equal(failRes.cropFilePath, null);
      assert.deepEqual(failRes.cropBounds, { x: 160, y: 360, width: 480, height: 480 });
      assert.ok(failRes.cropUnavailableReason?.includes("JPEG"));

      // Missing source file also returns computed cropBounds + reason
      const missingRes = resolveCommentCrop({
        assetsDir,
        cropsDir,
        assetFilename: "missing.jpg",
        mimeType: "image/jpeg",
        naturalWidth: 800,
        naturalHeight: 1200,
        x: 10,
        y: 10,
        disableExternalDecoders: true,
      });
      assert.equal(missingRes.cropFilePath, null);
      assert.deepEqual(missingRes.cropBounds, { x: 0, y: 0, width: 480, height: 480 });
      assert.ok(missingRes.cropUnavailableReason?.includes("not found"));

      // Truncated JPEG (missing EOI / truncated entropy data) must be rejected, not cropped silently —
      // even when external decoders like ffmpeg are allowed (never cache lenient half-gray output!)
      const truncatedJpg = jpg.subarray(0, jpg.length - 12);
      assert.equal(cropJpegBuffer(truncatedJpg, { x: 0, y: 0, width: 32, height: 32 }), null);
      const truncPath = path.join(assetsDir, "trunc-real.jpg");
      fs.writeFileSync(truncPath, truncatedJpg);
      const truncExternalRes = resolveCommentCrop({
        assetsDir,
        cropsDir,
        assetFilename: "trunc-real.jpg",
        mimeType: "image/jpeg",
        naturalWidth: 64,
        naturalHeight: 64,
        x: 50,
        y: 50,
        disableExternalDecoders: false,
      });
      assert.equal(truncExternalRes.cropFilePath, null);
      assert.deepEqual(truncExternalRes.cropBounds, { x: 0, y: 0, width: 64, height: 64 });
      assert.ok(truncExternalRes.cropUnavailableReason?.includes("JPEG"));

      // Large truncated JPEG exceeding the built-in coefficient budget (e.g. 2000x6000 truncated before EOI)
      // must still be detected as malformed BEFORE fallback so ffmpeg never produces synthetic gray/green pixels
      const largeTruncSof0 = Buffer.alloc(19);
      largeTruncSof0[0] = 0xff;
      largeTruncSof0[1] = 0xc0;
      largeTruncSof0.writeUInt16BE(17, 2);
      largeTruncSof0[4] = 8;
      largeTruncSof0.writeUInt16BE(6000, 5);
      largeTruncSof0.writeUInt16BE(2000, 7);
      largeTruncSof0[9] = 3;
      for (let c = 0; c < 3; c++) {
        largeTruncSof0[10 + c * 3] = c + 1;
        largeTruncSof0[11 + c * 3] = 0x11;
        largeTruncSof0[12 + c * 3] = 0;
      }
      const largeTruncSos = Buffer.from([0xff, 0xda, 0x00, 0x0c, 3, 1, 0, 2, 0, 3, 0, 0, 63, 0]);
      const largeTruncJpg = Buffer.concat([
        Buffer.from([0xff, 0xd8]),
        largeTruncSof0,
        largeTruncSos,
        Buffer.alloc(256, 0x55), // partial entropy data, NO 0xFFD9 EOI
      ]);
      fs.writeFileSync(path.join(assetsDir, "large-trunc.jpg"), largeTruncJpg);
      const largeTruncRes = resolveCommentCrop({
        assetsDir,
        cropsDir,
        assetFilename: "large-trunc.jpg",
        mimeType: "image/jpeg",
        naturalWidth: 2000,
        naturalHeight: 6000,
        x: 50,
        y: 95,
        disableExternalDecoders: false,
      });
      assert.equal(largeTruncRes.cropFilePath, null);
      assert.ok(largeTruncRes.cropBounds);
      assert.ok(largeTruncRes.cropUnavailableReason?.includes("truncated"));

      // Large valid 4:2:0 JPEG exceeding built-in 32M coefficient budget (2000x11000 = 33M coeffs)
      // with odd-width padded crop bounds (451x470 from 301x320 selection + 75px padding each side):
      // prove pure-JS returns `unsupported` and ffmpeg `exact=1` produces exact odd-width PNG dimensions.
      const hasFfmpeg =
        spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0;
      if (hasFfmpeg) {
        const bigValidPath = path.join(assetsDir, "big-valid-420.jpg");
        const gen = spawnSync(
          "ffmpeg",
          [
            "-v",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "color=c=0x1e64c8:s=2000x11000",
            "-frames:v",
            "1",
            "-pix_fmt",
            "yuvj420p",
            bigValidPath,
          ],
          { stdio: "ignore" }
        );
        if (gen.status === 0 && fs.existsSync(bigValidPath)) {
          const decodedCheck = decodeJpegFrameDetailed(fs.readFileSync(bigValidPath));
          assert.equal(
            decodedCheck.status,
            "unsupported",
            "2000x11000 4:2:0 JPEG must exceed built-in coefficient budget so external fallback is exercised"
          );
          const oddCropRes = resolveCommentCrop({
            assetsDir,
            cropsDir,
            assetFilename: "big-valid-420.jpg",
            mimeType: "image/jpeg",
            naturalWidth: 2000,
            naturalHeight: 11000,
            x: 10,
            y: 10,
            width: 15.05, // 2000 * 0.1505 = 301 (odd width!)
            height: 2.91, // ~320
            disableExternalDecoders: false,
          });
          assert.ok(oddCropRes.cropFilePath && fs.existsSync(oddCropRes.cropFilePath), "Expected exact odd-width ffmpeg crop to succeed");
          assert.equal(oddCropRes.cropUnavailableReason, null);
          const oddPngMeta = parseImageMetadata(fs.readFileSync(oddCropRes.cropFilePath), "crop.png");
          assert.equal(oddPngMeta.width, oddCropRes.cropBounds.width);
          assert.equal(oddPngMeta.height, oddCropRes.cropBounds.height);
        }
      }

      // Progressive (SOF2) JPEG: valid multi-scan (DC scan + AC scan + EOI) decodes accurately,
      // while truncated progressive (DC scan only, missing EOI) is rejected cleanly!
      const makeProgressiveJpeg = (width, height, color) => {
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
        const sof2 = Buffer.alloc(15);
        sof2[0] = 8;
        sof2.writeUInt16BE(height, 1);
        sof2.writeUInt16BE(width, 3);
        sof2[5] = 3;
        for (let c = 0; c < 3; c++) {
          sof2[6 + c * 3] = c + 1;
          sof2[7 + c * 3] = 0x11;
          sof2[8 + c * 3] = 0;
        }
        const dcCounts = Buffer.alloc(16, 0);
        dcCounts[3] = 12;
        const dhtDc = Buffer.concat([Buffer.from([0x00]), dcCounts, Buffer.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])]);
        const acCounts = Buffer.alloc(16, 0);
        acCounts[0] = 1;
        const dhtAc = Buffer.concat([Buffer.from([0x10]), acCounts, Buffer.from([0x00])]);
        // Scan 1: interleaved DC (Ss=0, Se=0, Ah=0, Al=0)
        const sosDc = Buffer.from([3, 1, 0x00, 2, 0x00, 3, 0x00, 0, 0, 0]);
        const dcBytes = [];
        let bitBuf = 0;
        let bitCnt = 0;
        const pushBits = (arr, val, len) => {
          for (let i = len - 1; i >= 0; i--) {
            bitBuf = (bitBuf << 1) | ((val >>> i) & 1);
            bitCnt++;
            if (bitCnt === 8) {
              arr.push(bitBuf);
              if (bitBuf === 0xff) arr.push(0x00);
              bitBuf = 0;
              bitCnt = 0;
            }
          }
        };
        const flushBits = (arr) => {
          if (bitCnt > 0) {
            bitBuf = (bitBuf << (8 - bitCnt)) | ((1 << (8 - bitCnt)) - 1);
            arr.push(bitBuf);
            if (bitBuf === 0xff) arr.push(0x00);
            bitBuf = 0;
            bitCnt = 0;
          }
        };
        const encodeDiff = (arr, diff) => {
          if (diff === 0) {
            pushBits(arr, 0, 4);
            return;
          }
          const abs = Math.abs(diff);
          let cat = 0;
          let tmp = abs;
          while (tmp > 0) {
            cat++;
            tmp >>= 1;
          }
          pushBits(arr, cat, 4);
          pushBits(arr, diff > 0 ? diff : diff + ((1 << cat) - 1), cat);
        };
        const [r, g, b] = color;
        const Y = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
        const Cb = Math.round(128 - 0.168736 * r - 0.331264 * g + 0.5 * b);
        const Cr = Math.round(128 + 0.5 * r - 0.418688 * g - 0.081312 * b);
        const comps = [Y, Cb, Cr];
        const pred = [0, 0, 0];
        const blocks = Math.ceil(width / 8) * Math.ceil(height / 8);
        for (let i = 0; i < blocks; i++) {
          for (let c = 0; c < 3; c++) {
            const dc = (comps[c] - 128) * 8;
            encodeDiff(dcBytes, dc - pred[c]);
            pred[c] = dc;
          }
        }
        flushBits(dcBytes);

        // Scans 2-4: per-component AC (Ss=1, Se=63, Ah=0, Al=0) with EOB per block
        const acScans = [];
        for (let c = 1; c <= 3; c++) {
          const sosAc = Buffer.from([1, c, 0x00, 1, 63, 0]);
          const acBytes = [];
          for (let i = 0; i < blocks; i++) pushBits(acBytes, 0, 1);
          flushBits(acBytes);
          acScans.push(seg(0xda, sosAc), Buffer.from(acBytes));
        }

        const headerAndDc = Buffer.concat([
          Buffer.from([0xff, 0xd8]),
          seg(0xdb, dqt),
          seg(0xc2, sof2),
          seg(0xc4, dhtDc),
          seg(0xc4, dhtAc),
          seg(0xda, sosDc),
          Buffer.from(dcBytes),
        ]);
        const full = Buffer.concat([headerAndDc, ...acScans, Buffer.from([0xff, 0xd9])]);
        return { full, truncated: headerAndDc };
      };

      const prog = makeProgressiveJpeg(32, 32, [45, 190, 90]);
      assert.equal(
        cropJpegBuffer(prog.truncated, { x: 0, y: 0, width: 16, height: 16 }),
        null,
        "Truncated progressive JPEG without EOI must return null"
      );
      const progCrop = cropJpegBuffer(prog.full, { x: 4, y: 4, width: 16, height: 16 });
      assert.ok(progCrop, "Complete progressive JPEG must decode cleanly");
      let pOff = 8;
      let pIdat = null;
      while (pOff + 12 <= progCrop.length) {
        const len = progCrop.readUInt32BE(pOff);
        if (progCrop.toString("ascii", pOff + 4, pOff + 8) === "IDAT") {
          pIdat = progCrop.subarray(pOff + 8, pOff + 8 + len);
        }
        pOff += 12 + len;
      }
      const pRaw = zlib.inflateSync(pIdat);
      assert.ok(
        Math.abs(pRaw[1] - 45) <= 4 && Math.abs(pRaw[2] - 190) <= 4 && Math.abs(pRaw[3] - 90) <= 4,
        `Unexpected progressive pixel [${pRaw[1]},${pRaw[2]},${pRaw[3]}]`
      );

      // Truncated cached PNG on disk (missing IEND) must be rejected and regenerated cleanly
      const cachedPath = okRes.cropFilePath;
      const validCachedBytes = fs.readFileSync(cachedPath);
      fs.writeFileSync(cachedPath, validCachedBytes.subarray(0, validCachedBytes.length - 12));
      const regenerated = resolveCommentCrop({
        assetsDir,
        cropsDir,
        assetFilename: "good.jpg",
        mimeType: "image/jpeg",
        naturalWidth: 64,
        naturalHeight: 64,
        x: 75,
        y: 75,
        disableExternalDecoders: true,
      });
      assert.equal(regenerated.cropFilePath, cachedPath);
      assert.equal(regenerated.cropUnavailableReason, null);
      const regenBytes = fs.readFileSync(cachedPath);
      assert.equal(regenBytes.length, validCachedBytes.length);

      // EXIF Orientation 6 (90° CW): raw 64x32 image with red on raw left half becomes oriented 32x64 with red on top half
      const rawLandscape = makeSolidBlockJpeg(64, 32, (bx) => (bx < 4 ? [220, 30, 30] : [30, 60, 220]));
      // Inject APP1 EXIF segment with Orientation = 6 right after SOI
      const exifBody = Buffer.alloc(6 + 8 + 2 + 12 + 4, 0);
      exifBody.write("Exif\0\0", 0, "ascii");
      exifBody.write("MM", 6, "ascii");
      exifBody.writeUInt16BE(42, 8);
      exifBody.writeUInt32BE(8, 10);
      exifBody.writeUInt16BE(1, 14); // 1 IFD entry
      exifBody.writeUInt16BE(0x0112, 16); // Orientation tag
      exifBody.writeUInt16BE(3, 18); // SHORT
      exifBody.writeUInt32BE(1, 20); // count
      exifBody.writeUInt16BE(6, 24); // value = 6 (90° CW)
      const app1 = Buffer.alloc(4 + exifBody.length);
      app1[0] = 0xff;
      app1[1] = 0xe1;
      app1.writeUInt16BE(exifBody.length + 2, 2);
      exifBody.copy(app1, 4);
      const orientedJpg = Buffer.concat([rawLandscape.subarray(0, 2), app1, rawLandscape.subarray(2)]);

      assert.deepEqual(parseImageMetadata(orientedJpg, "rotated.jpg"), {
        width: 32,
        height: 64,
        mimeType: "image/jpeg",
        ext: ".jpg",
      });
      const topOrientedCrop = cropJpegBuffer(orientedJpg, { x: 8, y: 4, width: 16, height: 16 });
      assert.ok(topOrientedCrop, "Expected oriented JPEG crop to succeed");
      let oOff = 8;
      let oIdat = null;
      while (oOff + 12 <= topOrientedCrop.length) {
        const len = topOrientedCrop.readUInt32BE(oOff);
        if (topOrientedCrop.toString("ascii", oOff + 4, oOff + 8) === "IDAT") {
          oIdat = topOrientedCrop.subarray(oOff + 8, oOff + 8 + len);
        }
        oOff += 12 + len;
      }
      const oRaw = zlib.inflateSync(oIdat);
      // In orientation 6 (90° CW), raw top-left (red) rotates to oriented top-right, and raw left half becomes top half -> red!
      assert.ok(oRaw[1] > 190 && oRaw[2] < 60 && oRaw[3] < 60, `Expected red at top of 90° CW JPEG, got [${oRaw[1]},${oRaw[2]},${oRaw[3]}]`);

      // Legacy EXIF-rotated revision (stored with unrotated raw 1200x600 dimensions on disk for orientation-6 portrait 600x1200):
      // resolveCommentCrop must resolve oriented 600x1200 BEFORE computing cropBounds & cache key so bottom pin crops blue 480x480!
      const rawLegacy = makeSolidBlockJpeg(1200, 600, (bx) => (bx < 75 ? [220, 30, 30] : [30, 60, 220]));
      const legacyOriented = Buffer.concat([rawLegacy.subarray(0, 2), app1, rawLegacy.subarray(2)]);
      fs.writeFileSync(path.join(assetsDir, "legacy-orient6.jpg"), legacyOriented);
      const legacyCrop = resolveCommentCrop({
        assetsDir,
        cropsDir,
        assetFilename: "legacy-orient6.jpg",
        mimeType: "image/jpeg",
        naturalWidth: 1200, // stale pre-fix raw dimensions stored in legacy DB
        naturalHeight: 600,
        x: 50,
        y: 90,
        disableExternalDecoders: true,
      });
      assert.equal(legacyCrop.cropUnavailableReason, null);
      assert.deepEqual(legacyCrop.cropBounds, { x: 60, y: 720, width: 480, height: 480 });
      assert.ok(legacyCrop.cropFilePath && fs.existsSync(legacyCrop.cropFilePath));
      const legBytes = fs.readFileSync(legacyCrop.cropFilePath);
      const legMeta = parseImageMetadata(legBytes, "legacy-crop.png");
      assert.equal(legMeta.width, 480);
      assert.equal(legMeta.height, 480);
      let lOff = 8;
      let lIdat = null;
      while (lOff + 12 <= legBytes.length) {
        const len = legBytes.readUInt32BE(lOff);
        if (legBytes.toString("ascii", lOff + 4, lOff + 8) === "IDAT") {
          lIdat = legBytes.subarray(lOff + 8, lOff + 8 + len);
        }
        lOff += 12 + len;
      }
      const lRaw = zlib.inflateSync(lIdat);
      assert.ok(
        lRaw[1] < 60 && lRaw[2] < 90 && lRaw[3] > 190,
        `Expected blue at bottom of legacy orientation-6 JPEG, got [${lRaw[1]},${lRaw[2]},${lRaw[3]}]`
      );

      // FFmpeg fallback with EXIF Orientation 6 (4800x2400 yuvj444p = 34.56M coeffs > 32M built-in budget):
      // raw left half red, raw right half blue -> orientation 6 rotates 90° CW so top is red, bottom is blue!
      // FFmpeg must pass -noautorotate so it does NOT double-rotate!
      if (hasFfmpeg) {
        const bigOrientRawPath = path.join(assetsDir, "big-orient6-raw.jpg");
        const genOrient = spawnSync(
          "ffmpeg",
          [
            "-v",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "color=c=0xdc1e1e:s=2400x2400",
            "-f",
            "lavfi",
            "-i",
            "color=c=0x1e3cdc:s=2400x2400",
            "-filter_complex",
            "hstack=inputs=2",
            "-frames:v",
            "1",
            "-pix_fmt",
            "yuvj444p",
            bigOrientRawPath,
          ],
          { stdio: "ignore" }
        );
        if (genOrient.status === 0 && fs.existsSync(bigOrientRawPath)) {
          const rawBytes = fs.readFileSync(bigOrientRawPath);
          const orientedBigBytes = Buffer.concat([rawBytes.subarray(0, 2), app1, rawBytes.subarray(2)]);
          const bigOrientPath = path.join(assetsDir, "big-orient6.jpg");
          fs.writeFileSync(bigOrientPath, orientedBigBytes);
          assert.equal(
            decodeJpegFrameDetailed(orientedBigBytes).status,
            "unsupported",
            "4800x2400 4:4:4 JPEG must exceed built-in budget to exercise ffmpeg fallback"
          );
          const readFirstPixel = (pngPath) => {
            const bytes = fs.readFileSync(pngPath);
            let off = 8;
            const idatChunks = [];
            while (off + 12 <= bytes.length) {
              const len = bytes.readUInt32BE(off);
              const type = bytes.toString("ascii", off + 4, off + 8);
              if (type === "IDAT") idatChunks.push(bytes.subarray(off + 8, off + 8 + len));
              off += 12 + len;
            }
            const raw = zlib.inflateSync(Buffer.concat(idatChunks));
            return [raw[1], raw[2], raw[3]];
          };
          const topRes = resolveCommentCrop({
            assetsDir,
            cropsDir,
            assetFilename: "big-orient6.jpg",
            mimeType: "image/jpeg",
            naturalWidth: 2400,
            naturalHeight: 4800,
            x: 50,
            y: 10,
            disableExternalDecoders: false,
          });
          assert.ok(topRes.cropFilePath && fs.existsSync(topRes.cropFilePath));
          const topRgb = readFirstPixel(topRes.cropFilePath);
          assert.ok(
            topRgb[0] > 180 && topRgb[1] < 70 && topRgb[2] < 70,
            `Expected red at top of ffmpeg orientation-6 crop (no double-rotate), got [${topRgb}]`
          );

          const botRes = resolveCommentCrop({
            assetsDir,
            cropsDir,
            assetFilename: "big-orient6.jpg",
            mimeType: "image/jpeg",
            naturalWidth: 2400,
            naturalHeight: 4800,
            x: 50,
            y: 90,
            disableExternalDecoders: false,
          });
          assert.ok(botRes.cropFilePath && fs.existsSync(botRes.cropFilePath));
          const botRgb = readFirstPixel(botRes.cropFilePath);
          assert.ok(
            botRgb[0] < 70 && botRgb[1] < 90 && botRgb[2] > 180,
            `Expected blue at bottom of ffmpeg orientation-6 crop, got [${botRgb}]`
          );

          // Explicitly test the macOS sips path for both EXIF orientation-6 and (0, 0) origin crop
          if (process.platform === "darwin" && fs.existsSync("/usr/bin/sips")) {
            const sipsBotPath = path.join(cropsDir, "sips-orient6-bot.png");
            const sipsOk = trySipsRasterCrop(
              bigOrientPath,
              sipsBotPath,
              { x: 1000, y: 4000, width: 400, height: 400 },
              6,
              { width: 4800, height: 2400 }
            );
            assert.equal(sipsOk, true, "sips orientation-6 bottom crop should succeed");
            const sipsBotDecoded = decodePngToRgba(fs.readFileSync(sipsBotPath));
            assert.ok(sipsBotDecoded && sipsBotDecoded.width === 400 && sipsBotDecoded.height === 400);
            assert.ok(
              sipsBotDecoded.rgba[0] < 70 && sipsBotDecoded.rgba[1] < 90 && sipsBotDecoded.rgba[2] > 180,
              `Expected blue in sips orientation-6 bottom crop, got [${sipsBotDecoded.rgba[0]},${sipsBotDecoded.rgba[1]},${sipsBotDecoded.rgba[2]}]`
            );

            const sipsOriginPath = path.join(cropsDir, "sips-orient6-origin.png");
            const sipsOriginOk = trySipsRasterCrop(
              bigOrientPath,
              sipsOriginPath,
              { x: 0, y: 0, width: 300, height: 300 },
              6,
              { width: 4800, height: 2400 }
            );
            assert.equal(sipsOriginOk, true, "sips orientation-6 origin (0,0) crop should succeed");
            const sipsOriginDecoded = decodePngToRgba(fs.readFileSync(sipsOriginPath));
            assert.ok(sipsOriginDecoded && sipsOriginDecoded.width === 300 && sipsOriginDecoded.height === 300);
            assert.ok(
              sipsOriginDecoded.rgba[0] > 180 && sipsOriginDecoded.rgba[1] < 70 && sipsOriginDecoded.rgba[2] < 70,
              `Expected red at (0,0) top-left of sips orientation-6 crop (not centered), got [${sipsOriginDecoded.rgba[0]},${sipsOriginDecoded.rgba[1]},${sipsOriginDecoded.rgba[2]}]`
            );

            // Also verify (0,0) origin crop on orientation-1 image does not silently center
            const sipsNoRotPath = path.join(cropsDir, "sips-orient1-origin.png");
            const sipsNoRotOk = trySipsRasterCrop(
              bigOrientRawPath,
              sipsNoRotPath,
              { x: 0, y: 0, width: 200, height: 200 },
              1,
              { width: 4800, height: 2400 }
            );
            assert.equal(sipsNoRotOk, true, "sips orientation-1 origin (0,0) crop should succeed");
            const sipsNoRotDecoded = decodePngToRgba(fs.readFileSync(sipsNoRotPath));
            assert.ok(sipsNoRotDecoded && sipsNoRotDecoded.width === 200 && sipsNoRotDecoded.height === 200);
            assert.ok(
              sipsNoRotDecoded.rgba[0] > 180 && sipsNoRotDecoded.rgba[1] < 70 && sipsNoRotDecoded.rgba[2] < 70,
              `Expected red at (0,0) of sips orientation-1 crop (not centered), got [${sipsNoRotDecoded.rgba[0]},${sipsNoRotDecoded.rgba[1]},${sipsNoRotDecoded.rgba[2]}]`
            );
          }
        }
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("formatRevisionOption includes short commit SHA when present", () => {
    const item = {
      revisions: [
        { id: "r1", version: 1, label: "Before", commitSha: null },
        { id: "r2", version: 2, label: "Fixed padding", commitSha: "a1b2c3d4e5f6" },
      ],
    };
    assert.equal(formatRevisionOption(item.revisions[0], item), "Prev · v1 · Before");
    assert.equal(
      formatRevisionOption(item.revisions[1], item),
      "Latest · v2 · Fixed padding (a1b2c3d)"
    );
  });

  it("computeDisplayLayout prevents compare-mode overlap across adjacent columns ([[A, B], [C]])", () => {
    const sections = [
      { id: "sec_a", pageId: "p1", slug: "a", title: "A", x: 80, y: 80, width: 500, height: 360, color: null, createdAt: "", updatedAt: "" },
      { id: "sec_b", pageId: "p1", slug: "b", title: "B", x: 80, y: 520, width: 500, height: 420, color: null, createdAt: "", updatedAt: "" },
      { id: "sec_c", pageId: "p1", slug: "c", title: "C", x: 700, y: 80, width: 500, height: 960, color: null, createdAt: "", updatedAt: "" },
    ];
    const items = [
      {
        id: "it_a",
        pageId: "p1",
        sectionId: "sec_a",
        kind: "note",
        title: "Note A",
        x: 128,
        y: 168,
        width: 360,
        height: 220,
        revisions: [],
      },
      {
        id: "it_b",
        pageId: "p1",
        sectionId: "sec_b",
        kind: "image",
        title: "Revised B",
        x: 128,
        y: 608,
        width: 400,
        height: 260,
        currentRevisionId: "r2",
        revisions: [
          { id: "r1", version: 1, naturalWidth: 800, naturalHeight: 520, label: "v1" },
          { id: "r2", version: 2, naturalWidth: 800, naturalHeight: 520, label: "v2" },
        ],
      },
      {
        id: "it_c",
        pageId: "p1",
        sectionId: "sec_c",
        kind: "note",
        title: "Tall C",
        x: 748,
        y: 168,
        width: 360,
        height: 800,
        revisions: [],
      },
    ];
    const layout = computeDisplayLayout(items, sections, (it) =>
      resolveItemRevisions(it, true, {}, {})
    );
    const geomB = layout.sections.get("sec_b");
    const geomC = layout.sections.get("sec_c");
    const itemC = layout.items.get("it_c");
    assert.ok(geomB && geomC && itemC);
    assert.ok(geomB.width > 500, `Expected B to expand in compare mode, got width=${geomB.width}`);
    assert.ok(
      geomC.x >= geomB.x + geomB.width + 48,
      `Expected C (${geomC.x}) to shift right of expanded B (${geomB.x + geomB.width})`
    );
    // Child item inside C must shift by the exact same deltaX as C
    assert.equal(itemC.x - 748, geomC.x - 700);
  });

  it("formatVideoTime and formatVideoTimestampPrefix format minutes and seconds cleanly", () => {
    assert.equal(formatVideoTime(0), "0:00");
    assert.equal(formatVideoTime(7.9), "0:07");
    assert.equal(formatVideoTime(65.2), "1:05");
    assert.equal(formatVideoTime(600), "10:00");
    assert.equal(formatVideoTime(-5), "0:00");
    assert.equal(formatVideoTime(Number.NaN), "0:00");
    assert.equal(formatVideoTimestampPrefix(14.8), "[0:14] ");
    assert.equal(formatVideoTimestampPrefix(125.1), "[2:05] ");
  });
});

describe("canvas image resolution", () => {
  const rev = {
    assetUrl: "/media/screen.png", naturalWidth: 1600, naturalHeight: 900,
    byteSize: 500000, mimeType: "image/png",
  };

  it("chooses previews by rendered pixels and restores originals for close inspection", () => {
    assert.equal(canvasImageUrl(rev, 720, 405, 0.2), "/media/screen.png?preview=192");
    assert.equal(canvasImageUrl(rev, 720, 405, 0.5), "/media/screen.png?preview=480");
    assert.equal(canvasImageUrl(rev, 720, 405, 1), "/media/screen.png?preview=960");
    assert.equal(canvasImageUrl(rev, 720, 405, 2), rev.assetUrl);
    const tall = { ...rev, naturalWidth: 400, naturalHeight: 8000 };
    assert.equal(canvasImageUrl(tall, 400, 8000, 0.3), "/media/screen.png?preview=480");
    assert.equal(canvasImageUrl(tall, 400, 8000, 1), rev.assetUrl);
  });

  it("leaves small and animated assets alone", () => {
    for (const change of [{ byteSize: 1024 }, { mimeType: "image/gif" }, { mimeType: "image/webp" }]) {
      assert.equal(canvasImageUrl({ ...rev, ...change }, 720, 405, 0.1), rev.assetUrl);
    }
  });
});
