// Test: a solid source-in fill of the whole surface paints exactly the per-pixel loop's bytes
// This file will be concatenated into the main test suite
//
// A fillRect that covers the whole surface under a canvas-wide composite, with no clip and an
// axis-aligned CTM, takes Rasterizer._fillFullCoverCanvasWide. There a solid colour under
// source-in, at a globalAlpha that is a number in [0, 1], takes Rasterizer._fillSolidSourceIn: the
// paint evaluated once, each pixel written from a table of blendPixel's source-in results over the
// 256 destination alphas. The oracle is the same scene under Rasterizer._disableSolidSourceInFill =
// true: every such fill on the per-pixel loop.
// Contract pinned here, for every scene:
//   1. the render is byte-identical to the oracle render, after every fill of the scene;
//   2. the table took exactly the fills the scene expects (Rasterizer._solidSourceInFills counts
//      them), and none under the oracle;
//   3. the scene is not vacuous: its fills change the surface (the render differs from the same
//      scene with its fills left out).
// The background holds each of the 256 alphas, in varied colours, among them pixels whose colour
// channels are not zero at alpha 0.
// Scenes: opaque, translucent and fully transparent colours at globalAlpha 0, 1 and between; the
// call Fizzygum makes (a source-in fillRect(0, 0, W, H) of a whole canvas, under save/restore),
// one larger than the canvas, ones through axis-aligned CTMs, on canvases of several sizes; runs
// of fills each differing from the last in one channel (the table is kept between fills); a
// shadow; an array colour and a Color at the Core API; and fills that must not take the table (a
// gradient, a pattern, the other canvas-wide composites, source-over, a clip, a partial cover, a
// rotation, a globalAlpha outside [0, 1] at the Core API).

const SolidSourceIn105 = (() => {
    const Raster = SWCanvas.Core.Rasterizer;
    const W = 64;
    const H = 48;

    // Each alpha 0-255 lands somewhere on a W x H surface, 0 and 255 more often than the rest
    function backgroundAlpha(x, y) {
        const k = (x * 31 + y * 17) % 262;
        return k < 256 ? k : k < 259 ? 0 : 255;
    }

    // The background, written exactly (straight RGBA): every destination alpha, in varied colours,
    // whatever the alpha
    function paintBackground(ctx, w, h) {
        const id = ctx.createImageData(w, h);
        for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
                const o = (y * w + x) * 4;
                id.data[o] = (x * 19 + y * 5 + 30) & 255;
                id.data[o + 1] = (x * 3 + y * 17 + 90) & 255;
                id.data[o + 2] = (x * 11 + y * 7 + 150) & 255;
                id.data[o + 3] = backgroundAlpha(x, y);
            }
        }
        ctx.putImageData(id, 0, 0);
    }

    // Renders a scene on the table (oracle false) or on the per-pixel loop alone (oracle true),
    // keeping the surface after every fill. With fillsOn false every fillRect the scene makes
    // through `fillRect` is left out.
    function render(w, h, scene, oracle, fillsOn) {
        const previous = Raster._disableSolidSourceInFill;
        Raster._disableSolidSourceInFill = oracle;
        const before = Raster._solidSourceInFills;
        try {
            const canvas = SWCanvas.createCanvas(w, h);
            const ctx = canvas.getContext('2d');
            paintBackground(ctx, w, h);
            const afterEachFill = [];
            const fillRect = (...args) => {
                if (!fillsOn) return;
                ctx.fillRect(...args);
                afterEachFill.push(ctx.getImageData(0, 0, w, h).data);
            };
            scene(ctx, fillRect);
            return {
                data: ctx.getImageData(0, 0, w, h).data,
                afterEachFill,
                fills: Raster._solidSourceInFills - before
            };
        } finally {
            Raster._disableSolidSourceInFill = previous;
        }
    }

    function firstDiff(a, b, w) {
        for (let i = 0; i < a.length; i++) {
            if (a[i] !== b[i]) {
                const p = i >> 2;
                return `(${p % w},${Math.floor(p / w)}) channel ${i & 3}: ${a[i]} vs ${b[i]}`;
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

    function distinctAlphas(data) {
        const seen = new Set();
        for (let i = 3; i < data.length; i += 4) seen.add(data[i]);
        return seen.size;
    }

    // Asserts the contract on one scene and answers what it painted. minPainted is the fewest
    // pixels its fills must change.
    function assertScene(label, w, h, expectedFills, scene, minPainted = 20) {
        const model = render(w, h, scene, false, true);
        const oracle = render(w, h, scene, true, true);
        if (oracle.fills !== 0) {
            throw new Error(`${label}: ${oracle.fills} fills took the table under Rasterizer._disableSolidSourceInFill`);
        }
        if (model.fills !== expectedFills) {
            throw new Error(`${label}: ${model.fills} fills took the table, expected ${expectedFills}`);
        }
        if (model.afterEachFill.length !== oracle.afterEachFill.length || model.afterEachFill.length === 0) {
            throw new Error(`${label}: ${model.afterEachFill.length} fills drawn, ${oracle.afterEachFill.length} by the oracle`);
        }
        model.afterEachFill.forEach((data, k) => {
            const diff = firstDiff(data, oracle.afterEachFill[k], w);
            if (diff) {
                throw new Error(`${label}: after fill ${k + 1} the table differs from the per-pixel loop at ${diff}`);
            }
        });
        const diff = firstDiff(model.data, oracle.data, w);
        if (diff) {
            throw new Error(`${label}: the table differs from the per-pixel loop at ${diff}`);
        }
        const undrawn = render(w, h, scene, false, false);
        const painted = countDiffPixels(model.data, undrawn.data);
        if (painted < minPainted) {
            throw new Error(`${label}: vacuous - its fills change only ${painted} pixels`);
        }
        return { fills: model.fills, painted, alphas: distinctAlphas(model.data) };
    }

    function logScene(label, result) {
        log(
            `  ${label}: === per-pixel loop (fills on the table: ${result.fills}, ` +
                `${result.painted} px changed, ${result.alphas} distinct alphas)`
        );
    }

    return { Raster, W, H, backgroundAlpha, paintBackground, assertScene, logScene };
})();

test('solid source-in full-cover fill === per-pixel loop - colours and globalAlpha', () => {
    const { W, H, backgroundAlpha, assertScene, logScene } = SolidSourceIn105;

    // The premise every scene rests on: the background holds each destination alpha, and colour
    // at alpha 0
    const alphas = new Set();
    let colouredTransparent = 0;
    for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
            const a = backgroundAlpha(x, y);
            alphas.add(a);
            if (a === 0 && (x * 19 + y * 5 + 30) & 255) colouredTransparent++;
        }
    }
    if (alphas.size !== 256) throw new Error(`the background holds ${alphas.size} of the 256 alphas`);
    if (colouredTransparent === 0) throw new Error('the background holds no colour at alpha 0');

    const colours = [
        'rgb(200, 40, 90)',
        'rgb(0, 0, 0)',
        'rgba(30, 160, 220, 0.5)',
        'rgba(255, 255, 255, 0.999)',
        'rgba(250, 251, 252, 0.004)', // alpha 1: most results round to 0
        'rgba(120, 60, 30, 0)'
    ];
    const globalAlphas = [1, 0, 0.5, 0.25, 0.004, 0.73, 0.999];
    for (const colour of colours) {
        const distinct = [];
        for (const globalAlpha of globalAlphas) {
            const result = assertScene(`${colour} at globalAlpha ${globalAlpha}`, W, H, 1, (ctx, fillRect) => {
                ctx.globalAlpha = globalAlpha;
                ctx.globalCompositeOperation = 'source-in';
                ctx.fillStyle = colour;
                fillRect(0, 0, W, H);
            });
            distinct.push(result.alphas);
        }
        log(
            `  ${colour} at globalAlpha ${globalAlphas.join(', ')}: === per-pixel loop ` +
                `(1 fill each on the table; distinct alphas ${distinct.join(', ')})`
        );
    }

    // An opaque source over every alpha leaves every alpha: the whole table is read
    const full = assertScene('rgb(10, 20, 30), the whole table read', W, H, 1, (ctx, fillRect) => {
        ctx.globalCompositeOperation = 'source-in';
        ctx.fillStyle = 'rgb(10, 20, 30)';
        fillRect(0, 0, W, H);
    });
    if (full.alphas !== 256) throw new Error(`an opaque source-in fill left ${full.alphas} of the 256 alphas`);
    logScene('rgb(10, 20, 30), the whole table read', full);
});

test('solid source-in full-cover fill === per-pixel loop - the call shapes, CTMs, sizes, runs of fills, shadows', () => {
    const { W, H, assertScene, logScene } = SolidSourceIn105;

    // BitmapText's coloured-glyph tint, as Fizzygum makes it on a whole scratch canvas
    const glyphTint = (w, h, colour) => (ctx, fillRect) => {
        ctx.save();
        ctx.globalCompositeOperation = 'source-in';
        ctx.fillStyle = colour;
        fillRect(0, 0, w, h);
        ctx.restore();
    };
    logScene('the glyph tint', assertScene('the glyph tint', W, H, 1, glyphTint(W, H, 'rgb(20, 120, 240)')));
    for (const [w, h] of [
        [1, 1],
        [7, 5],
        [37, 23],
        [300, 3]
    ]) {
        const label = `the glyph tint on a ${w} x ${h} canvas`;
        logScene(label, assertScene(label, w, h, 1, glyphTint(w, h, 'rgba(200, 100, 50, 0.6)'), 1));
    }

    const covering = assertScene('rects larger than the canvas, through axis-aligned CTMs', W, H, 4, (ctx, fillRect) => {
        ctx.globalCompositeOperation = 'source-in';
        ctx.fillStyle = 'rgba(90, 200, 10, 0.9)';
        fillRect(-7, -5, W + 20, H + 13);
        ctx.translate(5, -3);
        fillRect(-5, 3, W, H);
        ctx.setTransform(2, 0, 0, 0.5, 0, 0);
        fillRect(0, 0, W / 2, H * 2);
        ctx.setTransform(-1, 0, 0, 1, W, 0); // a flip
        fillRect(-1, -1, W + 2, H + 2);
    });
    logScene('rects larger than the canvas, through axis-aligned CTMs', covering);

    // The table is kept from one fill to the next: each fill's colour differs from the last's in one
    // channel (or in nothing), and the surface is compared after every fill
    const steps = [
        ['rgba(40, 80, 120, 0.8)', 1],
        ['rgba(40, 80, 120, 0.8)', 1], // the same colour: the table kept
        ['rgba(41, 80, 120, 0.8)', 1], // red
        ['rgba(41, 81, 120, 0.8)', 1], // green
        ['rgba(41, 81, 121, 0.8)', 1], // blue
        ['rgba(41, 81, 121, 0.81)', 1], // alpha, from the colour
        ['rgba(41, 81, 121, 0.81)', 0.9], // alpha, from globalAlpha
        ['rgba(40, 80, 120, 0.8)', 1] // back to the first
    ];
    const run = assertScene('fills differing from the last in one channel', W, H, steps.length, (ctx, fillRect) => {
        ctx.globalCompositeOperation = 'source-in';
        for (const [colour, globalAlpha] of steps) {
            ctx.fillStyle = colour;
            ctx.globalAlpha = globalAlpha;
            fillRect(0, 0, W, H);
        }
    });
    logScene('fills differing from the last in one channel', run);

    // A shadowed fill fills twice, into the shadow's layer and onto the surface: both on the table
    const shadowed = assertScene('a shadow', W, H, 2, (ctx, fillRect) => {
        ctx.globalCompositeOperation = 'source-in';
        ctx.shadowColor = 'rgba(10, 20, 30, 0.6)';
        ctx.shadowBlur = 3;
        ctx.shadowOffsetX = 4;
        ctx.shadowOffsetY = -3;
        ctx.fillStyle = 'rgba(250, 120, 0, 0.7)';
        fillRect(0, 0, W, H);
    });
    logScene('a shadow', shadowed);
});

test('solid source-in full-cover fill === per-pixel loop - the Core API', () => {
    const { Raster, W, H } = SolidSourceIn105;
    const Color = SWCanvas.Core.Color;

    // A source-in fillRect(0, 0, W, H) on a Core surface holding the background, with the op's
    // params and fillRect's colour argument. Answers the bytes, or the error the fill threw.
    function rasterize(params, colour, oracle, fillOn) {
        const previous = Raster._disableSolidSourceInFill;
        Raster._disableSolidSourceInFill = oracle;
        const before = Raster._solidSourceInFills;
        try {
            const canvas = SWCanvas.createCanvas(W, H);
            SolidSourceIn105.paintBackground(canvas.getContext('2d'), W, H);
            const surface = SWCanvas.Core.Surface(W, H);
            surface.data.set(canvas.getContext('2d').getImageData(0, 0, W, H).data);
            const rasterizer = new Raster(surface);
            let error = null;
            if (fillOn) {
                rasterizer.beginOp(Object.assign({ composite: 'source-in' }, params));
                try {
                    rasterizer.fillRect(0, 0, W, H, colour);
                } catch (e) {
                    error = e.message;
                }
                rasterizer.endOp();
            }
            return { data: surface.data, error, fills: Raster._solidSourceInFills - before };
        } finally {
            Raster._disableSolidSourceInFill = previous;
        }
    }

    function assertCore(label, params, colour, expectedFills) {
        const model = rasterize(params, colour, false, true);
        const oracle = rasterize(params, colour, true, true);
        if (oracle.fills !== 0) throw new Error(`${label}: ${oracle.fills} fills took the table under the oracle`);
        if (model.fills !== expectedFills) {
            throw new Error(`${label}: ${model.fills} fills took the table, expected ${expectedFills}`);
        }
        if (model.error !== oracle.error) {
            throw new Error(`${label}: the table threw ${model.error}, the per-pixel loop ${oracle.error}`);
        }
        for (let i = 0; i < model.data.length; i++) {
            if (model.data[i] !== oracle.data[i]) throw new Error(`${label}: differs at byte ${i}`);
        }
        if (model.error) {
            log(`  ${label}: throws as the per-pixel loop does (${model.error})`);
            return;
        }
        const undrawn = rasterize(params, colour, false, false).data;
        let painted = 0;
        for (let i = 0; i < undrawn.length; i += 4) {
            if (
                model.data[i] !== undrawn[i] ||
                model.data[i + 1] !== undrawn[i + 1] ||
                model.data[i + 2] !== undrawn[i + 2] ||
                model.data[i + 3] !== undrawn[i + 3]
            ) {
                painted++;
            }
        }
        if (painted < 20) throw new Error(`${label}: vacuous - the fill changes only ${painted} pixels`);
        log(`  ${label}: === per-pixel loop (fills on the table: ${model.fills}, ${painted} px changed)`);
    }

    // An array colour (as clearRect passes one) overrides fillStyle and is a solid colour too
    assertCore('an array colour', {}, [70, 140, 210, 180], 1);
    assertCore('a Color fillStyle at globalAlpha 0.6', { fillStyle: new Color(5, 250, 128, 200), globalAlpha: 0.6 }, undefined, 1);
    assertCore('no fillStyle: opaque black', {}, undefined, 1);

    // The canvas APIs ignore a globalAlpha outside [0, 1]; the Core Rasterizer takes any number (it
    // checks only in debug builds), and such a fill keeps the per-pixel loop, whatever it does
    if (SWCanvas.Core.IS_DEBUG) {
        log('  a globalAlpha outside [0, 1] at the Core API: not run in a debug build (beginOp refuses it)');
        return;
    }
    for (const globalAlpha of [NaN, 1.5, -0.5, Infinity, -Infinity]) {
        assertCore(
            `globalAlpha ${globalAlpha}`,
            { fillStyle: new Color(200, 100, 50, 255), globalAlpha },
            undefined,
            0
        );
    }
});

test('fills that must not take the table === per-pixel loop', () => {
    const { W, H, assertScene, logScene } = SolidSourceIn105;
    const sceneOf = (composite, paint, draw) => (ctx, fillRect) => {
        ctx.globalCompositeOperation = composite;
        ctx.fillStyle = typeof paint === 'function' ? paint(ctx) : paint;
        draw(ctx, fillRect);
    };
    const whole = (ctx, fillRect) => fillRect(0, 0, W, H);
    const scenes = [
        [
            'a linear gradient',
            sceneOf(
                'source-in',
                ctx => {
                    const g = ctx.createLinearGradient(0, 0, W, H);
                    g.addColorStop(0, 'rgba(255, 0, 0, 1)');
                    g.addColorStop(1, 'rgba(0, 0, 255, 0.4)');
                    return g;
                },
                whole
            )
        ],
        [
            'a radial gradient',
            sceneOf(
                'source-in',
                ctx => {
                    const g = ctx.createRadialGradient(W / 2, H / 2, 2, W / 2, H / 2, W / 2);
                    g.addColorStop(0, 'rgb(0, 255, 0)');
                    g.addColorStop(1, 'rgba(255, 0, 255, 0.5)');
                    return g;
                },
                whole
            )
        ],
        [
            'a pattern',
            sceneOf(
                'source-in',
                ctx => {
                    const tile = SWCanvas.createCanvas(3, 2);
                    const tctx = tile.getContext('2d');
                    tctx.fillStyle = 'rgba(255, 128, 0, 0.75)';
                    tctx.fillRect(0, 0, 3, 2);
                    tctx.fillStyle = 'rgb(0, 64, 255)';
                    tctx.fillRect(1, 0, 1, 1);
                    return ctx.createPattern(tile, 'repeat');
                },
                whole
            )
        ],
        ...['destination-in', 'copy', 'source-out', 'destination-atop'].map(composite => [
            `globalCompositeOperation = ${composite}`,
            sceneOf(composite, 'rgba(30, 160, 220, 0.5)', whole)
        ]),
        ['source-over', sceneOf('source-over', 'rgba(30, 160, 220, 0.5)', whole)],
        [
            'a rect clip',
            sceneOf('source-in', 'rgba(30, 160, 220, 0.5)', (ctx, fillRect) => {
                ctx.beginPath();
                ctx.rect(5, 4, 40, 30);
                ctx.clip();
                fillRect(0, 0, W, H);
            })
        ],
        [
            'an arc clip',
            sceneOf('source-in', 'rgb(200, 40, 90)', (ctx, fillRect) => {
                ctx.beginPath();
                ctx.arc(W / 2, H / 2, 20, 0, Math.PI * 2);
                ctx.clip();
                fillRect(-10, -10, W + 20, H + 20);
            })
        ],
        [
            'a partial cover',
            sceneOf('source-in', 'rgba(30, 160, 220, 0.5)', (ctx, fillRect) => fillRect(3, 2, W - 6, H - 4))
        ],
        [
            'a rect half a pixel short of the right edge',
            sceneOf('source-in', 'rgb(200, 40, 90)', (ctx, fillRect) => fillRect(0, 0, W - 0.5, H))
        ],
        [
            'a rotation, covering the whole surface',
            sceneOf('source-in', 'rgba(30, 160, 220, 0.5)', (ctx, fillRect) => {
                ctx.translate(W / 2, H / 2);
                ctx.rotate(0.3);
                fillRect(-W * 2, -H * 2, W * 4, H * 4);
            })
        ]
    ];
    for (const [label, scene] of scenes) {
        logScene(label, assertScene(label, W, H, 0, scene));
    }
});
