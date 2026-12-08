// Test: a step-1 drawImage copy paints exactly the per-pixel loop's bytes
// This file will be concatenated into the main test suite
//
// A drawImage whose rects are the same size at integer coordinates, under a CTM that is an
// integer translation, source-over with no clip mask and a globalAlpha in [0, 1], is a COPY:
// Rasterizer._drawImageInternal hands it to BlitOps.copy_Any, a 32-bit row loop, instead of its
// per-pixel inverse-map loop. The oracle is the same scene under Rasterizer._disableBlitCopy =
// true: every draw on the per-pixel loop.
// Contract pinned here, for every scene:
//   1. the render is byte-identical to the oracle render;
//   2. the copy took exactly the draws the scene expects (Rasterizer._blitCopyDraws counts them),
//      and none under the oracle;
//   3. the scene is not vacuous: its draws paint (the render differs from the same scene with its
//      draws left out).
// The background holds every alpha class (0, 255, between), and so does every image.
// Scenes: odd integer offsets, positive and negative, partly off every side of the surface and
// wholly off it; partial source rects, ones reaching outside the image (clipped to it), one wholly
// outside, negative sizes; the 3-, 5- and 9-argument forms; RGB and offset-view image data;
// globalAlpha from 0 to 1; every source alpha class over every destination alpha class; rect
// clips; shadows; a canvas drawn onto itself, overlapping both ways; the canvas-wide composites'
// layer; and draws that must not copy (a fractional translation or coordinate, a scale, a
// rotation, rects of unequal size, a clip mask, the other composites, image data not on a 4-byte
// boundary, a globalAlpha outside [0, 1] at the Core API).

const BlitCopy104 = (() => {
    const Raster = SWCanvas.Core.Rasterizer;
    const IMAGE_ALPHAS = [0, 255, 1, 128, 254, 37, 200, 255, 90, 0, 255];
    const BACKGROUND_ALPHAS = [255, 0, 160, 255, 30, 1, 254];

    // A deterministic w x h image (RGBA, or RGB with channels 3) whose texels vary in colour and
    // take every alpha class
    function makeImage(w, h, salt, channels = 4) {
        const data = new Uint8ClampedArray(w * h * channels);
        for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
                const o = (y * w + x) * channels;
                data[o] = (x * 37 + y * 11 + salt * 53) & 255;
                data[o + 1] = (x * 13 + y * 41 + salt * 29) & 255;
                data[o + 2] = (x * 7 + y * 23 + salt * 97 + 60) & 255;
                if (channels === 4) data[o + 3] = IMAGE_ALPHAS[(x + 3 * y + salt) % IMAGE_ALPHAS.length];
            }
        }
        return { width: w, height: h, data };
    }

    function backgroundAlpha(x, y) {
        return BACKGROUND_ALPHAS[(2 * x + y) % BACKGROUND_ALPHAS.length];
    }

    // The background, written exactly (straight RGBA): every destination alpha class
    function paintBackground(ctx, W, H) {
        const id = ctx.createImageData(W, H);
        for (let y = 0; y < H; y++) {
            for (let x = 0; x < W; x++) {
                const o = (y * W + x) * 4;
                id.data[o] = (x * 19 + y * 5 + 30) & 255;
                id.data[o + 1] = (x * 3 + y * 17 + 90) & 255;
                id.data[o + 2] = (x * 11 + y * 7 + 150) & 255;
                id.data[o + 3] = backgroundAlpha(x, y);
            }
        }
        ctx.putImageData(id, 0, 0);
    }

    // Renders a scene on the copy (oracle false) or on the per-pixel loop alone (oracle true). With
    // drawsOn false every drawImage the scene makes through `draw` is left out.
    function render(W, H, scene, oracle, drawsOn) {
        const previous = Raster._disableBlitCopy;
        Raster._disableBlitCopy = oracle;
        const before = Raster._blitCopyDraws;
        try {
            const canvas = SWCanvas.createCanvas(W, H);
            const ctx = canvas.getContext('2d');
            paintBackground(ctx, W, H);
            const draw = (...args) => {
                if (drawsOn) ctx.drawImage(...args);
            };
            scene(ctx, draw, canvas);
            return { data: ctx.getImageData(0, 0, W, H).data, copies: Raster._blitCopyDraws - before };
        } finally {
            Raster._disableBlitCopy = previous;
        }
    }

    function firstDiff(a, b, W) {
        for (let i = 0; i < a.length; i++) {
            if (a[i] !== b[i]) {
                const p = i >> 2;
                return `(${p % W},${Math.floor(p / W)}) channel ${i & 3}: ${a[i]} vs ${b[i]}`;
            }
        }
        return null;
    }

    function countDiffPixels(a, b) {
        let n = 0;
        for (let i = 0; i < a.length; i += 4) {
            if (a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2] || a[i + 3] !== b[i + 3]) n++;
        }
        return n;
    }

    function assertScene(label, W, H, expectedCopies, scene) {
        const model = render(W, H, scene, false, true);
        const oracle = render(W, H, scene, true, true);
        if (oracle.copies !== 0) {
            throw new Error(`${label}: ${oracle.copies} draws took the copy under Rasterizer._disableBlitCopy`);
        }
        if (model.copies !== expectedCopies) {
            throw new Error(`${label}: ${model.copies} draws took the copy, expected ${expectedCopies}`);
        }
        const diff = firstDiff(model.data, oracle.data, W);
        if (diff) {
            throw new Error(`${label}: the copy differs from the per-pixel loop at ${diff}`);
        }
        const undrawn = render(W, H, scene, false, false);
        const painted = countDiffPixels(model.data, undrawn.data);
        if (painted < 20) {
            throw new Error(`${label}: vacuous - its draws paint only ${painted} pixels`);
        }
        log(`  ${label}: === per-pixel loop (${model.copies} draws copied, ${painted} px painted)`);
    }

    function alphaClass(a) {
        return a === 0 ? 'transparent' : a === 255 ? 'opaque' : 'translucent';
    }

    return { makeImage, backgroundAlpha, assertScene, alphaClass };
})();

test('drawImage step-1 copy === per-pixel loop - offsets, source rects and argument forms', () => {
    const { makeImage, assertScene } = BlitCopy104;
    const img = makeImage(17, 13, 1);
    const big = makeImage(61, 47, 2);
    const wide = makeImage(257, 150, 3);

    assertScene('odd offsets, partly off every side and wholly off', 41, 33, 8, (ctx, draw) => {
        draw(big, -9, -7); // over all four sides at once
        draw(img, -5, -3); // off the left and top
        draw(img, 31, 25); // off the right and bottom
        draw(img, -7, 27); // off the left and bottom
        draw(img, 29, -9); // off the right and top
        draw(img, 11, 9);
        draw(img, 100, 100); // wholly off: copies nothing
        draw(img, -40, -40);
    });
    assertScene('odd offsets through the CTM translation', 41, 33, 3, (ctx, draw) => {
        ctx.translate(-3, 5);
        draw(img, 7, -11);
        draw(img, 37, 21);
        ctx.translate(9, -13);
        draw(img, -15, 31);
    });
    assertScene('a 257-texel-wide image on a 300 x 200 surface', 300, 200, 2, (ctx, draw) => {
        draw(wide, -13, 7);
        ctx.translate(51, -3);
        draw(wide, 0, 61);
    });
    assertScene('partial source rects, the 3-, 5- and 9-argument forms', 48, 40, 7, (ctx, draw) => {
        draw(img, 3, 2, 9, 7, 5, 4, 9, 7); // inside the image
        draw(img, -4, -3, 12, 10, 20, 2, 12, 10); // reaching outside the image's left and top
        draw(img, 10, 8, 12, 10, 30, 25, 12, 10); // reaching outside its right and bottom
        draw(img, -5, -5, 27, 23, -3, 18, 27, 23); // reaching outside every side
        draw(img, 12, 9, -8, -6, 40, 14, -8, -6); // negative sizes, normalised
        draw(img, 6, 17, 17, 13); // 5-argument form at the image's own size
        draw(img, 1, 31); // 3-argument form
        draw(img, 30, 30, 5, 5, 0, 0, 5, 5); // wholly outside the image: draws nothing, no copy
    });
    assertScene('RGB image data and a 4-byte-aligned view into a larger buffer', 40, 30, 2, (ctx, draw) => {
        draw(makeImage(9, 7, 4, 3), 3, 4);
        const w = 11;
        const h = 9;
        const buffer = new Uint8ClampedArray(4 + w * h * 4 + 8);
        buffer.set(makeImage(w, h, 6).data, 4);
        draw({ width: w, height: h, data: new Uint8ClampedArray(buffer.buffer, 4, w * h * 4) }, 20, 10);
    });
    // A coordinate of magnitude 2^30 (Rasterizer.BLIT_COPY_COORDINATE_LIMIT) still copies
    assertScene('a translation and a destination at the coordinate limit', 40, 30, 2, (ctx, draw) => {
        ctx.translate(5 - 2 ** 30, 0);
        draw(img, 2 ** 30, 4);
        ctx.setTransform(1, 0, 0, 1, 0, 2 ** 30);
        draw(img, 15, 9 - 2 ** 30);
    });
});

test('drawImage step-1 copy === per-pixel loop - globalAlpha, destinations, rect clips, shadows, self draws', () => {
    const { makeImage, backgroundAlpha, assertScene, alphaClass } = BlitCopy104;
    const img = makeImage(17, 13, 7);

    assertScene('globalAlpha 0 to 1, changing and coming back', 60, 40, 11, (ctx, draw) => {
        const alphas = [0.5, 1, 0.5, 0.25, 0, 0.004, 0.73, 0.999, 1, 0.5, 0.25];
        alphas.forEach((alpha, k) => {
            ctx.globalAlpha = alpha;
            draw(img, (k % 6) * 9 - 3, Math.floor(k / 6) * 15 + 3);
        });
    });

    // A full-surface image over the background: every final source alpha class lands on every
    // destination alpha class (the image's alpha period, 11, and the background's, 7, are coprime)
    const W = 40;
    const H = 30;
    const cover = makeImage(W, H, 5);
    const pairs = new Set();
    for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
            const sourceAlpha = cover.data[(y * W + x) * 4 + 3];
            pairs.add(`${alphaClass(sourceAlpha)} over ${alphaClass(backgroundAlpha(x, y))}`);
        }
    }
    if (pairs.size !== 9) {
        throw new Error(`the scene's alpha pairs miss some of the nine: ${[...pairs].join(', ')}`);
    }
    assertScene('every source alpha class over every destination alpha class', W, H, 2, (ctx, draw) => {
        draw(cover, 0, 0);
        ctx.globalAlpha = 0.6;
        draw(cover, -1, 2);
    });

    assertScene('rect clips', 48, 36, 5, (ctx, draw) => {
        ctx.save();
        ctx.beginPath();
        ctx.rect(5, 4, 20, 15);
        ctx.clip();
        draw(img, 0, 0);
        draw(img, 15, 10);
        ctx.restore();

        ctx.save();
        ctx.beginPath();
        ctx.rect(-10, 20, 30, 40); // partly off the surface
        ctx.clip();
        ctx.beginPath();
        ctx.rect(3, 18, 50, 10); // nested
        ctx.clip();
        draw(img, -2, 15);
        ctx.restore();

        ctx.save();
        ctx.translate(7, -3);
        ctx.beginPath();
        ctx.rect(20, 10, 15, 12); // under the translation
        ctx.clip();
        draw(img, 18, 8);
        ctx.restore();

        ctx.save();
        ctx.beginPath();
        ctx.rect(0, 0, 10, 10);
        ctx.clip();
        ctx.beginPath();
        ctx.rect(20, 20, 10, 10); // disjoint: an empty clip, the copy paints nothing
        ctx.clip();
        draw(img, 0, 0);
        ctx.restore();
    });

    // A shadowed draw draws twice, into the shadow's layer and onto the surface: both copy
    assertScene('shadows', 50, 40, 6, (ctx, draw) => {
        ctx.shadowColor = 'rgba(10, 20, 30, 0.6)';
        ctx.shadowBlur = 3;
        ctx.shadowOffsetX = 4;
        ctx.shadowOffsetY = -3;
        draw(img, 5, 12);
        ctx.translate(-2, 3);
        ctx.globalAlpha = 0.7;
        draw(img, 25, 5);
        ctx.shadowBlur = 0;
        ctx.shadowOffsetX = 2;
        ctx.shadowOffsetY = 5;
        draw(img, 30, 20);
    });

    // The source is the surface itself: every pixel must read its texel after exactly the writes
    // the per-pixel loop has made by then
    assertScene('a canvas drawn onto itself, overlapping both ways', 40, 30, 5, (ctx, draw, canvas) => {
        draw(canvas, 3, 2); // moving right and down: reads pixels this draw has already written
        draw(canvas, -3, -2); // moving left and up
        ctx.globalAlpha = 0.7;
        draw(canvas, 2, 3, 20, 15, 5, 1, 20, 15);
        draw(canvas, 6, 4, 20, 15, 1, 6, 20, 15);
        ctx.globalAlpha = 1;
        ctx.translate(-4, 1);
        draw(canvas, 0, 0);
    });
});

test('drawImage that must not copy === per-pixel loop', () => {
    const { makeImage, assertScene } = BlitCopy104;
    const img = makeImage(17, 13, 8);
    const W = 48;
    const H = 36;

    assertScene('a fractional translation', W, H, 0, (ctx, draw) => {
        ctx.translate(0.5, 0);
        draw(img, 3, 4);
        ctx.translate(-0.5, 0.25);
        draw(img, 20, 10);
    });
    // Past 2^30 (Rasterizer.BLIT_COPY_COORDINATE_LIMIT) a draw keeps the per-pixel loop, landing on
    // the same pixels
    assertScene('a translation and a destination beyond the coordinate limit', W, H, 0, (ctx, draw) => {
        ctx.translate(-(2 ** 30) - 1, 0);
        draw(img, 2 ** 30 + 6, 4);
        ctx.setTransform(1, 0, 0, 1, 0, 2 ** 31);
        draw(img, 15, 9 - 2 ** 31);
    });
    assertScene('a fractional destination', W, H, 0, (ctx, draw) => {
        draw(img, 3.5, 4);
        draw(img, 0, 0, 17, 13, 20, 10.25, 17, 13);
    });
    assertScene('a scale', W, H, 0, (ctx, draw) => {
        ctx.scale(2, 2);
        draw(img, 1, 1);
        draw(img, 0, 0, 16, 12, 10, 8, 8, 6); // one texel per device pixel, through a scale
    });
    assertScene('a rotation', W, H, 0, (ctx, draw) => {
        ctx.translate(20, 4);
        ctx.rotate(0.3);
        draw(img, 0, 0);
        ctx.rotate(Math.PI / 2 - 0.3);
        draw(img, 5, -10);
    });
    assertScene('rects of unequal size', W, H, 0, (ctx, draw) => {
        draw(img, 0, 0, 17, 13, 5, 5, 18, 13);
        draw(img, 20, 15, 17, 14);
    });
    assertScene('a clip mask', W, H, 0, (ctx, draw) => {
        ctx.save();
        ctx.beginPath();
        ctx.arc(14, 12, 10, 0, Math.PI * 2);
        ctx.clip();
        draw(img, 4, 5);
        ctx.restore();

        ctx.save();
        ctx.beginPath();
        ctx.rect(22, 3, 20, 15);
        ctx.clip();
        ctx.shadowColor = 'rgba(0, 0, 0, 0.5)'; // a shadow takes the clip as one mask
        ctx.shadowOffsetX = 3;
        ctx.shadowOffsetY = 2;
        draw(img, 24, 4);
        ctx.restore();

        ctx.save();
        ctx.translate(30, 20);
        ctx.rotate(0.4);
        ctx.beginPath();
        ctx.rect(-8, -6, 16, 12); // rotated: a mask
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clip();
        draw(img, 22, 14);
        ctx.restore();
    });
    for (const op of ['destination-over', 'source-atop', 'destination-out', 'xor']) {
        assertScene(`globalCompositeOperation = ${op}`, W, H, 0, (ctx, draw) => {
            ctx.globalCompositeOperation = op;
            draw(img, 5, 4);
            draw(img, 0, 0, 17, 13, 22, 15, 17, 13);
        });
    }
    assertScene('image data not on a 4-byte boundary', W, H, 0, (ctx, draw) => {
        for (const offset of [1, 2, 3]) {
            const w = 11;
            const h = 9;
            const buffer = new Uint8ClampedArray(offset + w * h * 4);
            buffer.set(makeImage(w, h, 9 + offset).data, offset);
            draw({ width: w, height: h, data: new Uint8ClampedArray(buffer.buffer, offset, w * h * 4) }, offset * 12, 4);
        }
    });

    // The canvas APIs ignore a globalAlpha outside [0, 1]; the Core Rasterizer takes any number
    // (it checks only in debug builds), and such a draw keeps the per-pixel loop
    if (SWCanvas.Core.IS_DEBUG) {
        log('  a globalAlpha outside [0, 1] at the Core API: not run in a debug build (beginOp refuses it)');
        return;
    }
    const Raster = SWCanvas.Core.Rasterizer;
    const W2 = 24;
    const H2 = 18;
    function rasterize(globalAlpha, oracle, drawsOn) {
        const previous = Raster._disableBlitCopy;
        Raster._disableBlitCopy = oracle;
        const before = Raster._blitCopyDraws;
        try {
            const surface = SWCanvas.Core.Surface(W2, H2);
            for (let i = 0; i < surface.data.length; i += 4) {
                surface.data[i] = 200;
                surface.data[i + 1] = 100;
                surface.data[i + 2] = 50;
                surface.data[i + 3] = (i >> 2) % 3 === 0 ? 255 : (i >> 2) % 3 === 1 ? 0 : 120;
            }
            const rasterizer = new Raster(surface);
            if (drawsOn) {
                rasterizer.beginOp({ globalAlpha });
                rasterizer.drawImage(img, 3, 2);
                rasterizer.endOp();
            }
            return { data: surface.data, copies: Raster._blitCopyDraws - before };
        } finally {
            Raster._disableBlitCopy = previous;
        }
    }
    for (const globalAlpha of [NaN, 1.5, -0.5, Infinity]) {
        const model = rasterize(globalAlpha, false, true);
        const oracle = rasterize(globalAlpha, true, true);
        if (model.copies !== 0) throw new Error(`globalAlpha ${globalAlpha}: ${model.copies} draws took the copy`);
        for (let i = 0; i < model.data.length; i++) {
            if (model.data[i] !== oracle.data[i]) throw new Error(`globalAlpha ${globalAlpha}: differs at byte ${i}`);
        }
        let painted = 0;
        const undrawn = rasterize(globalAlpha, false, false).data;
        for (let i = 0; i < undrawn.length; i += 4) {
            if (model.data[i] !== undrawn[i] || model.data[i + 3] !== undrawn[i + 3]) painted++;
        }
        if (painted === 0) throw new Error(`globalAlpha ${globalAlpha}: vacuous - the draw paints nothing`);
        log(`  Core API globalAlpha = ${globalAlpha}: === per-pixel loop (no copy, ${painted} px painted)`);
    }
});

test('drawImage under a canvas-wide composite copies its layer === per-pixel loop', () => {
    const { makeImage, assertScene } = BlitCopy104;
    const img = makeImage(17, 13, 10);
    for (const op of ['copy', 'source-in', 'source-out', 'destination-in', 'destination-atop']) {
        assertScene(`globalCompositeOperation = ${op}`, 40, 30, 1, (ctx, draw) => {
            ctx.globalCompositeOperation = op;
            draw(img, 5, 4);
        });
    }
    assertScene('globalCompositeOperation = copy, under a rect clip', 40, 30, 1, (ctx, draw) => {
        ctx.beginPath();
        ctx.rect(8, 6, 20, 16);
        ctx.clip();
        ctx.globalCompositeOperation = 'copy';
        draw(img, 5, 4);
    });
});
