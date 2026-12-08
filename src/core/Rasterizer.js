/**
 * Rasterizer class for SWCanvas
 *
 * Handles low-level pixel operations and rendering pipeline.
 * Converted to ES6 class following Joshua Bloch's effective OO principles.
 * Encapsulates rendering state and provides clear separation of concerns.
 */
// Composite operations that affect pixels outside the source region and so need
// a canvas-wide pass. Hoisted to a module-const Set (was a fresh array + .includes
// allocated on every draw op via _requiresCanvasWideCompositing).
const CANVAS_WIDE_COMPOSITE_OPS = new Set(['destination-atop', 'destination-in', 'source-in', 'source-out', 'copy']);

class Rasterizer {
    // fillRect's pre-check for the thin-fill rule: a rect whose device extent across an axis, from
    // its size, is under this may be under a pixel once its corners are rounded (_fillRectInternal)
    static THIN_FILL_PRECHECK = 1 + 1e-9;

    // The largest magnitude of a coordinate a drawImage copy accepts (_drawsAsCopy): up to it the
    // per-pixel loop's arithmetic on the coordinates is exact
    static BLIT_COPY_COORDINATE_LIMIT = 2 ** 30;

    // Test-only oracle switch: when true, every drawImage takes the per-pixel loop, including the
    // draws BlitOps.copy_Any would copy, so a harness can render a scene both ways and assert the
    // bytes are identical. Never set in production.
    static _disableBlitCopy = false;

    // Test-only witness: the number of draws that took the copy (_drawImageAsCopy), so a harness
    // can tell that a scene exercised it and not only the per-pixel loop.
    static _blitCopyDraws = 0;

    // The final source alphas of the last globalAlpha a copy drew with (_finalSourceAlphas), and
    // that globalAlpha. NaN holds no table: no copy draws with a NaN globalAlpha.
    static _finalAlphas = new Uint8Array(256);
    static _finalAlphasGlobalAlpha = NaN;

    // Test-only oracle switch: when true, a solid source-in fill of the whole surface takes the
    // per-pixel loop of _fillFullCoverCanvasWide, not the table of _fillSolidSourceIn, so a harness
    // can render a scene both ways and assert the bytes are identical. Never set in production.
    static _disableSolidSourceInFill = false;

    // Test-only witness: the number of fills that took the table (_fillSolidSourceIn), so a harness
    // can tell that a scene exercised it and not only the per-pixel loop.
    static _solidSourceInFills = 0;

    // The pixel a solid source-in fill leaves for each destination alpha (_sourceInPixels), and the
    // source r, g, b, a it was built for. NaN holds no table: NaN equals nothing.
    static _sourceInTable = new Uint32Array(256);
    static _sourceInTableColor = new Float64Array([NaN, NaN, NaN, NaN]);

    /**
     * Create a Rasterizer
     * @param {Surface} surface - Target surface for rendering
     */
    constructor(surface) {
        if (!surface || typeof surface !== 'object') {
            throw new Error('Rasterizer requires a valid Surface object');
        }

        if (!surface.width || !surface.height || !surface.data) {
            throw new Error('Surface must have width, height, and data properties');
        }

        this._surface = surface;
        this._currentOp = null;
    }

    /**
     * The ONE image-sampling decision, shared by drawImage and pattern paint:
     * does a draw RESAMPLE its image? It does not when the device→image mapping
     * is axis-aligned and steps exactly one texel per device pixel on both axes;
     * every other mapping resamples. A resampling draw filters bilinearly (the
     * FILTER_BILINEAR inline template, build-scripts/templates/sampling.js)
     * unless imageSmoothingEnabled is false; a draw that does
     * not resample takes the nearest texel, byte-for-byte. Callers decide once
     * per draw or per fill transform, never per pixel.
     * @param {number} b - Off-diagonal term of the mapping (zero in the forward
     *   mapping iff zero in its inverse, so either direction may be passed)
     * @param {number} c - The other off-diagonal term
     * @param {number} stepX - Texels advanced per device pixel along x
     * @param {number} stepY - Texels advanced per device pixel along y
     * @returns {boolean}
     */
    static imageResamples(b, c, stepX, stepY) {
        return b !== 0 || c !== 0 || stepX !== 1 || stepY !== 1;
    }

    /**
     * Translation of the map that takes a device pixel's INDEX (x, y) to the
     * image-space point of its CENTRE (x + 0.5, y + 0.5): the device→image
     * mapping's own translation plus its linear part applied to (0.5, 0.5).
     * Every image draw (drawImage and pattern paint, nearest and filtered)
     * samples at the point a*x + c*y + centreTranslation(a, c, e), so the
     * pixel centre costs no per-pixel work; call once per draw / per fill
     * transform for each axis (a, c, e) and (b, d, f).
     * @param {number} a - Linear coefficient applied to x
     * @param {number} c - Linear coefficient applied to y
     * @param {number} e - Translation
     * @returns {number}
     */
    static centreTranslation(a, c, e) {
        return e + (a + c) * 0.5;
    }

    /**
     * Get the target surface
     * @returns {Surface} Target surface
     */
    get surface() {
        return this._surface;
    }

    /**
     * Get current operation state
     * @returns {Object|null} Current operation state
     */
    get currentOp() {
        return this._currentOp;
    }

    /**
     * Begin a rendering operation
     * @param {Object} params - Operation parameters
     */
    beginOp(params = {}) {
        this._validateParams(params);

        this._currentOp = {
            composite: params.composite || 'source-over',
            globalAlpha: params.globalAlpha !== undefined ? params.globalAlpha : 1.0,
            transform: params.transform || Transform2D.IDENTITY,
            clipMask: params.clipMask || null, // Stencil-based clipping
            // Rect part of the clip: { x0, y0, x1, y1 } half-open device ints, or
            // null. The effective clip is clipMask AND clipRect (either may be
            // null): renderers clamp their draw extent to the rect and test the
            // mask bit per pixel. Context2D only splits the clip this way for
            // source-over without shadow; otherwise clipRect is null and
            // clipMask carries the whole clip (see Context2D._clipRectForDraw).
            clipRect: params.clipRect || null,
            fillStyle: params.fillStyle || null,
            strokeStyle: params.strokeStyle || null,
            // Lazily built on the first coverage write of a canvas-wide op (see
            // _ensureSourceMask). The full-cover fillRect fast path in
            // _fillRectInternal never needs it, so it pays no allocation.
            sourceMask: null,
            // Shadow properties
            shadowColor: params.shadowColor || Color.transparent,
            shadowBlur: params.shadowBlur || 0,
            shadowOffsetX: params.shadowOffsetX || 0,
            shadowOffsetY: params.shadowOffsetY || 0,
            // Sampling policy (drawImage only; HTML5 default true when unset)
            imageSmoothingEnabled: params.imageSmoothingEnabled !== false
        };
    }

    /**
     * End the current rendering operation
     */
    endOp() {
        this._currentOp = null;
    }

    /**
     * Validate operation parameters
     * @param {Object} params - Parameters to validate
     * @private
     */
    _validateParams(params) {
        if (IS_DEBUG) {
            if (params.globalAlpha !== undefined) {
                if (typeof params.globalAlpha !== 'number' || params.globalAlpha < 0 || params.globalAlpha > 1) {
                    throw new Error('globalAlpha must be a number between 0 and 1');
                }
            }
            if (params.composite && !CompositeOperations.isSupported(params.composite)) {
                throw new Error('Invalid composite operation');
            }
            if (params.transform && !(params.transform instanceof Transform2D)) {
                throw new Error('transform must be a Transform2D instance');
            }
        }
    }

    /**
     * Ensure an operation is active
     * @private
     */
    _requireActiveOp() {
        if (IS_DEBUG) {
            if (!this._currentOp) {
                throw new Error('Must call beginOp() before drawing operations');
            }
        }
    }

    /**
     * Check if a composite operation requires canvas-wide compositing (affects pixels outside source)
     * @param {string} operation - Composite operation name
     * @returns {boolean} True if operation requires canvas-wide compositing
     * @private
     */
    _requiresCanvasWideCompositing(operation) {
        return CANVAS_WIDE_COMPOSITE_OPS.has(operation);
    }

    /**
     * Check if a pixel should be clipped by stencil buffer
     * @param {number} x - Pixel x coordinate
     * @param {number} y - Pixel y coordinate
     * @returns {boolean} True if pixel should be clipped
     * @private
     */
    _isPixelClipped(x, y) {
        if (!this._currentOp?.clipMask) return false; // No clipping active
        return this._currentOp.clipMask.isPixelClipped(x, y);
    }

    /**
     * Fill a rectangle with solid color
     * @param {number} x - Rectangle x coordinate
     * @param {number} y - Rectangle y coordinate
     * @param {number} width - Rectangle width
     * @param {number} height - Rectangle height
     * @param {Array|Color} color - Fill color (RGBA array or Color instance)
     */
    fillRect(x, y, width, height, color) {
        this._requireActiveOp();

        // Validate parameters
        if (typeof x !== 'number' || typeof y !== 'number' || typeof width !== 'number' || typeof height !== 'number') {
            throw new Error('Rectangle coordinates must be numbers');
        }

        if (width < 0 || height < 0) {
            throw new Error('Rectangle dimensions must be non-negative');
        }

        if (width === 0 || height === 0) return; // Nothing to draw

        // Wrap the actual rectangle filling logic with shadow pipeline
        ShadowPipeline.renderWithShadow(this, () => {
            this._fillRectInternal(x, y, width, height, color);
        });
    }

    /**
     * Internal rectangle filling logic (without shadow processing)
     * @param {number} x - Rectangle x coordinate
     * @param {number} y - Rectangle y coordinate
     * @param {number} width - Rectangle width
     * @param {number} height - Rectangle height
     * @param {Array|Color} color - Fill color
     * @private
     */
    _fillRectInternal(x, y, width, height, color) {
        // If there's stencil clipping or canvas-wide compositing, convert the rectangle to a path and use path filling
        if (this._currentOp.clipMask || this._requiresCanvasWideCompositing(this._currentOp.composite)) {
            // ── Full-cover canvas-wide fast path (byte-identical single pass) ──
            // A fillRect under a canvas-wide composite op (source-in/out,
            // destination-in/atop, copy) that covers the ENTIRE surface makes the
            // two-pass SourceMask machinery pure waste: full coverage ⇒ every pixel's
            // Sa===1 ⇒ the result equals ONE blendPixel(composite, evalPaint, dst) pass
            // (exactly the Sa>0 arm of _performCanvasWideCompositing, with no mask build
            // and no second iteration). This is the colored-glyph tint — BitmapText
            // stamps text colour with `source-in` fillRect(0,0,fullScratch), ~128×/frame
            // on a busy desktop. Scope to the safe dominant case only: no clip, an
            // axis-aligned transform, and a device rect ⊇ [0,W]×[0,H]. Everything else
            // (any clip, rotation, or partial cover) keeps the two-pass path below.
            if (this._currentOp.clipMask === null && this._currentOp.clipRect === null &&
                this._requiresCanvasWideCompositing(this._currentOp.composite) &&
                this._currentOp.transform.b === 0 && this._currentOp.transform.c === 0 &&
                this._axisAlignedRectCoversSurface(x, y, width, height, this._currentOp.transform)) {
                this._fillFullCoverCanvasWide(color);
                return;
            }

            // Create a path for the rectangle
            const rectPath = new SWPath2D();
            rectPath.rect(x, y, width, height);

            // Temporarily override fill style with provided color if specified
            const originalFillStyle = this._currentOp.fillStyle;
            if (color && Array.isArray(color)) {
                // Only override for array colors (like from clearRect)
                this._currentOp.fillStyle = new Color(color[0], color[1], color[2], color[3]);
            }

            // Use the existing path filling logic which handles stencil clipping and canvas-wide compositing properly
            this._fillInternal(rectPath, 'nonzero');

            // Restore original fill style
            if (color && Array.isArray(color)) {
                this._currentOp.fillStyle = originalFillStyle;
            }
            return;
        }

        // No stencil clip, no canvas-wide composite: the generic polygon pipeline is
        // the ONE rect-fill implementation (tier-0 clipRect, every composite, and
        // gradients/patterns under any transform are all wired there — a bespoke
        // per-pixel arm here would have to re-implement each of those to stay correct).
        const rectPolygon = [
            { x: x, y: y },
            { x: x + width, y: y },
            { x: x + width, y: y + height },
            { x: x, y: y + height }
        ];

        const rectColor = Array.isArray(color) ? new Color(color[0], color[1], color[2], color[3]) : color;
        // A fill thinner than a device pixel is drawn one pixel thick, faint (PolygonFiller._thinFill).
        // A rect's device box is known from its size alone, |a|w + |c|h by |b|w + |d|h: only one that
        // may be under a pixel across an axis (a margin over the rounding of its corners) asks for
        // the rule, so the rest - nearly every rect - pay nothing for it
        const t = this._currentOp.transform;
        const mayBeThin =
            Math.abs(t.a) * width + Math.abs(t.c) * height < Rasterizer.THIN_FILL_PRECHECK ||
            Math.abs(t.b) * width + Math.abs(t.d) * height < Rasterizer.THIN_FILL_PRECHECK;
        PolygonFiller.fillPolygons(
            this._surface,
            [rectPolygon],
            rectColor,
            'nonzero',
            t,
            this._currentOp.clipMask,
            this._currentOp.globalAlpha,
            1.0,
            this._currentOp.composite,
            this._currentOp.sourceMask,
            this._currentOp.clipRect,
            null,
            mayBeThin
        );
    }

    /**
     * Lazily allocate the source-coverage mask for canvas-wide compositing.
     * Called on the first coverage write of a canvas-wide op (the two-pass path);
     * the full-cover fillRect fast path never calls it, so it allocates nothing.
     * @returns {SourceMask} The current op's source mask
     * @private
     */
    _ensureSourceMask() {
        if (this._currentOp.sourceMask === null) {
            this._currentOp.sourceMask = new SourceMask(this._surface.width, this._surface.height);
        }
        return this._currentOp.sourceMask;
    }

    /**
     * Does the axis-aligned device bbox of this rect cover the whole surface?
     * When true (and the transform is axis-aligned), every surface pixel's span
     * membership in the mask the two-pass path would build is guaranteed true, so a
     * single composite pass is exact. dx0<=0 ⇒ startX clamps to 0, dx1>=W ⇒ endX
     * clamps to W-1 for every scanline, and dy0<=0 / dy1>=H make every scanline
     * (sampled at y+0.5) intersect the rect — i.e. the mask is all-covered.
     * @private
     */
    _axisAlignedRectCoversSurface(x, y, width, height, transform) {
        const topLeft = transform.transformPoint({ x: x, y: y });
        const topRight = transform.transformPoint({ x: x + width, y: y });
        const bottomLeft = transform.transformPoint({ x: x, y: y + height });
        const bottomRight = transform.transformPoint({ x: x + width, y: y + height });
        const dx0 = Math.min(topLeft.x, topRight.x, bottomLeft.x, bottomRight.x);
        const dx1 = Math.max(topLeft.x, topRight.x, bottomLeft.x, bottomRight.x);
        const dy0 = Math.min(topLeft.y, topRight.y, bottomLeft.y, bottomRight.y);
        const dy1 = Math.max(topLeft.y, topRight.y, bottomLeft.y, bottomRight.y);
        return dx0 <= 0 && dy0 <= 0 && dx1 >= this._surface.width && dy1 >= this._surface.height;
    }

    /**
     * Single-pass full-cover canvas-wide fill (byte-identical to the two-pass path
     * when the source covers every pixel — see _fillRectInternal). Iterates the whole
     * surface in the same [0..H-1]×[0..W-1] order as _performCanvasWideCompositing,
     * evaluating the paint and blending each pixel, but with no SourceMask build and
     * no per-pixel getPixel/Sa branch (Sa is 1 everywhere by construction). A solid
     * colour under source-in, at a globalAlpha that is a number in [0, 1], is one source
     * at every pixel: it takes _fillSolidSourceIn, which evaluates the paint once and
     * writes each pixel from a table of blendPixel's results, the loop's bytes.
     * @param {Color|Array} color - Fill color param from fillRect (array overrides fillStyle)
     * @private
     */
    _fillFullCoverCanvasWide(color) {
        const op = this._currentOp;
        const surface = this._surface;
        const composite = op.composite;
        const transform = op.transform;
        const globalAlpha = op.globalAlpha;
        // Resolve the paint source exactly as the two-pass path does: an array color
        // (e.g. from clearRect) overrides fillStyle; otherwise the op's fillStyle (or
        // opaque black). color is normally Context2D._fillStyle (a Color), so the array
        // branch is not taken — same resolution as _fillRectInternal + _fillInternal.
        const paintSource = Array.isArray(color)
            ? new Color(color[0], color[1], color[2], color[3])
            : (op.fillStyle || new Color(0, 0, 0, 255));
        // _evaluatePaintSource answers a Color with color.withGlobalAlpha(globalAlpha) at
        // every pixel; a globalAlpha outside [0, 1], or not a number, keeps the loop below,
        // whatever it does with it
        if (
            !Rasterizer._disableSolidSourceInFill &&
            paintSource instanceof Color &&
            composite === 'source-in' &&
            Number.isFinite(globalAlpha) &&
            globalAlpha >= 0 &&
            globalAlpha <= 1
        ) {
            this._fillSolidSourceIn(paintSource.withGlobalAlpha(globalAlpha));
            return;
        }
        const width = surface.width;
        const height = surface.height;
        const data = surface.data;
        const stride = surface.stride;

        for (let py = 0; py < height; py++) {
            for (let px = 0; px < width; px++) {
                const src = PolygonFiller._evaluatePaintSource(
                    paintSource, px, py, transform, globalAlpha, 1.0
                );
                const offset = py * stride + px * 4;
                const result = CompositeOperations.blendPixel(
                    composite,
                    src.r, src.g, src.b, src.a,
                    data[offset], data[offset + 1], data[offset + 2], data[offset + 3]
                );
                data[offset] = result.r;
                data[offset + 1] = result.g;
                data[offset + 2] = result.b;
                data[offset + 3] = result.a;
            }
        }
    }

    /**
     * A full-cover fill of a solid colour under source-in (_fillFullCoverCanvasWide). The source
     * is src at every pixel, so blendPixel's result at a pixel is a function of that pixel's alpha
     * alone: each pixel takes its entry in the table of those 256 results (_sourceInPixels). A
     * pixel's result depends on no other pixel, so the order of the writes is free.
     * @param {Color} src - The fill colour with the op's globalAlpha applied: what
     *     _evaluatePaintSource answers for it at every pixel
     * @private
     */
    _fillSolidSourceIn(src) {
        Rasterizer._solidSourceInFills++;
        const table = Rasterizer._sourceInPixels(src.r, src.g, src.b, src.a);
        const surface = this._surface;
        const data32 = surface.data32;
        const pixelCount = surface.width * surface.height;
        for (let i = 0; i < pixelCount; i++) {
            data32[i] = table[data32[i] >>> 24];
        }
    }

    /**
     * The pixel CompositeOperations.blendPixel('source-in', srcR, srcG, srcB, srcA, ...) leaves for
     * each destination alpha dstA, packed as Surface.data32 holds a pixel (R the low byte, A the
     * high one). blendPixel's decisions, in its order: a transparent source, then a transparent
     * destination, leave transparent black (0); else the alpha is Math.round(srcA * (dstA / 255)),
     * where 0 leaves transparent black and any other the source's colour at that alpha, each
     * channel through blendPixel's closing clamp. The destination's colour plays no part. Built
     * when the source differs from the last fill's and kept, so the fills of a frame, nearly all
     * in a few text colours, share one table.
     * @param {number} srcR - Source red, as blendPixel receives it
     * @param {number} srcG - Source green
     * @param {number} srcB - Source blue
     * @param {number} srcA - Source alpha
     * @returns {Uint32Array} 256 packed pixels, indexed by destination alpha
     * @private
     */
    static _sourceInPixels(srcR, srcG, srcB, srcA) {
        const table = Rasterizer._sourceInTable;
        const color = Rasterizer._sourceInTableColor;
        if (color[0] === srcR && color[1] === srcG && color[2] === srcB && color[3] === srcA) {
            return table;
        }
        if (srcA === 0) {
            table.fill(0);
        } else {
            const r = Math.max(0, Math.min(255, Math.round(srcR)));
            const g = Math.max(0, Math.min(255, Math.round(srcG)));
            const b = Math.max(0, Math.min(255, Math.round(srcB)));
            table[0] = 0;
            for (let dstA = 1; dstA < 256; dstA++) {
                const resultA = Math.round(srcA * (dstA / 255));
                if (resultA === 0) {
                    table[dstA] = 0;
                } else {
                    const a = Math.max(0, Math.min(255, Math.round(resultA)));
                    table[dstA] = ((a << 24) | (b << 16) | (g << 8) | r) >>> 0;
                }
            }
        }
        color[0] = srcR;
        color[1] = srcG;
        color[2] = srcB;
        color[3] = srcA;
        return table;
    }

    /**
     * Perform canvas-wide compositing for operations that affect pixels outside the source area
     * @param {Color|Gradient|Pattern} paintSource - Paint source for source pixels
     * @param {number} globalAlpha - Global alpha value (0-1)
     * @param {number} subPixelOpacity - Sub-pixel opacity for thin strokes (0-1)
     * @private
     */
    _performCanvasWideCompositing(paintSource, globalAlpha = 1.0, subPixelOpacity = 1.0) {
        if (!this._currentOp || !this._currentOp.sourceMask) {
            throw new Error('Canvas-wide compositing requires active operation with source mask');
        }

        const surface = this._surface;
        const sourceMask = this._currentOp.sourceMask;
        const composite = this._currentOp.composite;
        const transform = this._currentOp.transform;
        const clipMask = this._currentOp.clipMask;

        // Get optimized iteration bounds (full surface for canvas-wide compositing)
        const bounds = sourceMask.getIterationBounds(clipMask, true);
        if (bounds.isEmpty) {
            return; // Nothing to composite
        }

        // Iterate over all pixels in the compositing region
        for (let y = bounds.minY; y <= bounds.maxY; y++) {
            for (let x = bounds.minX; x <= bounds.maxX; x++) {
                // Check stencil buffer clipping
                if (clipMask && clipMask.isPixelClipped(x, y)) {
                    continue; // Skip pixels clipped by stencil buffer
                }

                // Determine source coverage and color
                const Sa = sourceMask.getPixel(x, y) ? 1 : 0;
                let srcColor;

                if (Sa > 0) {
                    // Evaluate paint source at covered pixel
                    srcColor = PolygonFiller._evaluatePaintSource(
                        paintSource,
                        x,
                        y,
                        transform,
                        globalAlpha,
                        subPixelOpacity
                    );
                } else {
                    // Transparent source for uncovered pixels
                    srcColor = Color.transparent;
                }

                // Get destination pixel
                const offset = y * surface.stride + x * 4;
                const dstR = surface.data[offset];
                const dstG = surface.data[offset + 1];
                const dstB = surface.data[offset + 2];
                const dstA = surface.data[offset + 3];

                // Apply composite operation with explicit source coverage
                const result = CompositeOperations.blendPixel(
                    composite,
                    srcColor.r,
                    srcColor.g,
                    srcColor.b,
                    srcColor.a, // source
                    dstR,
                    dstG,
                    dstB,
                    dstA // destination
                );

                // Store result
                surface.data[offset] = result.r;
                surface.data[offset + 1] = result.g;
                surface.data[offset + 2] = result.b;
                surface.data[offset + 3] = result.a;
            }
        }
    }

    /**
     * Fill a path using the current fill style
     * @param {Path2D} path - Path to fill
     * @param {string} rule - Fill rule ('nonzero' or 'evenodd')
     */
    fill(path, rule) {
        this._requireActiveOp();

        // Wrap the actual path filling logic with shadow pipeline
        ShadowPipeline.renderWithShadow(this, () => {
            this._fillInternal(path, rule);
        });
    }

    /**
     * Internal path filling logic (without shadow processing)
     * @param {Path2D} path - Path to fill
     * @param {string} rule - Fill rule
     * @private
     */
    _fillInternal(path, rule) {
        // Get fill style (Color, Gradient, or Pattern)
        const fillStyle = this._currentOp.fillStyle || new Color(0, 0, 0, 255);
        const fillRule = rule || 'nonzero';

        // Flatten path to polygons
        const polygons = PathFlattener.flattenPath(path);

        if (this._requiresCanvasWideCompositing(this._currentOp.composite)) {
            // Canvas-wide compositing path: build source mask then perform canvas-wide compositing
            PolygonFiller.fillPolygons(
                this._surface,
                polygons,
                fillStyle,
                fillRule,
                this._currentOp.transform,
                this._currentOp.clipMask,
                this._currentOp.globalAlpha,
                1.0,
                this._currentOp.composite,
                this._ensureSourceMask(),
                this._currentOp.clipRect,
                null,
                true // a fill (PolygonFiller._thinFill)
            );

            // Perform canvas-wide compositing pass
            this._performCanvasWideCompositing(fillStyle, this._currentOp.globalAlpha, 1.0);
        } else {
            // Source-bounded compositing path: direct rendering (existing behavior)
            PolygonFiller.fillPolygons(
                this._surface,
                polygons,
                fillStyle,
                fillRule,
                this._currentOp.transform,
                this._currentOp.clipMask,
                this._currentOp.globalAlpha,
                1.0,
                this._currentOp.composite,
                this._currentOp.sourceMask,
                this._currentOp.clipRect,
                null,
                true // a fill (PolygonFiller._thinFill)
            );
        }
    }

    /**
     * Stroke a path using the current stroke style
     * @param {Path2D} path - Path to stroke
     * @param {Object} strokeProps - Stroke properties
     */
    stroke(path, strokeProps) {
        this._requireActiveOp();

        // Wrap the actual stroke logic with shadow pipeline
        ShadowPipeline.renderWithShadow(this, () => {
            this._strokeInternal(path, strokeProps);
        });
    }

    /**
     * Internal stroke logic (without shadow processing)
     * @param {Path2D} path - Path to stroke
     * @param {Object} strokeProps - Stroke properties
     * @private
     */
    _strokeInternal(path, strokeProps) {
        // Get stroke style (Color, Gradient, or Pattern)
        const strokeStyle = this._currentOp.strokeStyle || new Color(0, 0, 0, 255);

        // A stroke narrower than one DEVICE pixel is drawn one device pixel wide, the missing width taken
        // out of its opacity (the hairline rule, Context2D's header): keyed on the width the transform
        // gives it, as the direct strokes key it, so a stroke the transform shrinks below a pixel goes
        // faint instead of falling between pixel centres, and a narrow one it widens to a pixel or more
        // is drawn at its true width
        const transform = this._currentOp.transform;
        let adjustedStrokeProps = strokeProps;
        let subPixelOpacity = 1.0;
        const deviceLineWidth = transform.getScaledLineWidth(strokeProps.lineWidth);
        if (deviceLineWidth < 1.0) {
            subPixelOpacity = deviceLineWidth;
            adjustedStrokeProps = { ...strokeProps, lineWidth: strokeProps.lineWidth / deviceLineWidth };
        }

        // Generate stroke polygons using geometric approach, round parts flattened for the device
        // size the op transform gives them, relative to the path's own anchor (origin), which the
        // filler places in device space
        const origin = { x: 0, y: 0 };
        const strokePolygons = StrokeGenerator.generateStrokePolygons(
            path,
            adjustedStrokeProps,
            Math.max(transform.scaleX, transform.scaleY),
            origin
        );

        if (this._requiresCanvasWideCompositing(this._currentOp.composite)) {
            // Canvas-wide compositing path: build source mask then perform canvas-wide compositing
            PolygonFiller.fillPolygons(
                this._surface,
                strokePolygons,
                strokeStyle,
                'nonzero',
                this._currentOp.transform,
                this._currentOp.clipMask,
                this._currentOp.globalAlpha,
                subPixelOpacity,
                this._currentOp.composite,
                this._ensureSourceMask(),
                this._currentOp.clipRect,
                origin
            );

            // Perform canvas-wide compositing pass
            this._performCanvasWideCompositing(strokeStyle, this._currentOp.globalAlpha, subPixelOpacity);
        } else {
            // Source-bounded compositing path: direct rendering (existing behavior)
            PolygonFiller.fillPolygons(
                this._surface,
                strokePolygons,
                strokeStyle,
                'nonzero',
                this._currentOp.transform,
                this._currentOp.clipMask,
                this._currentOp.globalAlpha,
                subPixelOpacity,
                this._currentOp.composite,
                this._currentOp.sourceMask,
                this._currentOp.clipRect,
                origin
            );
        }
    }

    /**
     * Draw an image to the surface
     * @param {Object} img - ImageLike object to draw
     * @param {number} sx - Source x (optional)
     * @param {number} sy - Source y (optional)
     * @param {number} sw - Source width (optional)
     * @param {number} sh - Source height (optional)
     * @param {number} dx - Destination x
     * @param {number} dy - Destination y
     * @param {number} dw - Destination width (optional)
     * @param {number} dh - Destination height (optional)
     */
    drawImage(img, sx, sy, sw, sh, dx, dy, dw, dh) {
        this._requireActiveOp();

        // A canvas-wide composite also acts where the image is not
        // (_drawImageCanvasWide). Plain source-over blits skip the lookup.
        const composite = this._currentOp.composite;
        const canvasWide = composite !== 'source-over' && this._requiresCanvasWideCompositing(composite);

        // Wrap the actual image drawing logic with shadow pipeline
        ShadowPipeline.renderWithShadow(this, () => {
            if (canvasWide) {
                this._drawImageCanvasWide(arguments);
            } else {
                this._drawImageInternal.apply(this, arguments);
            }
        });
    }

    /**
     * drawImage under a canvas-wide composite (copy, source-in, source-out,
     * destination-in, destination-atop). These operators act on every pixel
     * the clip lets through, and where the source is transparent — outside
     * the image and under its fully transparent texels — they give what the
     * operator gives for a transparent source. So the image is drawn
     * source-over into a transparent layer the size of the surface (the source
     * as it would land), and that layer is composited over every unclipped
     * pixel, as the fill path's _performCanvasWideCompositing composites its
     * paint with a transparent source wherever the coverage mask is empty.
     * @param {Arguments} args - drawImage's arguments
     * @private
     */
    _drawImageCanvasWide(args) {
        const op = this._currentOp;
        const surface = this._surface;
        const layer = new Surface(surface.width, surface.height);
        this._surface = layer;
        this._currentOp = Object.assign({}, op, { composite: 'source-over', clipMask: null, clipRect: null });
        try {
            this._drawImageInternal.apply(this, args);
        } finally {
            this._surface = surface;
            this._currentOp = op;
        }

        const composite = op.composite;
        const clipMask = op.clipMask;
        const clipRect = op.clipRect;
        const x0 = clipRect ? Math.max(0, clipRect.x0) : 0;
        const y0 = clipRect ? Math.max(0, clipRect.y0) : 0;
        const x1 = clipRect ? Math.min(surface.width, clipRect.x1) : surface.width;
        const y1 = clipRect ? Math.min(surface.height, clipRect.y1) : surface.height;
        const src = layer.data;
        const dst = surface.data;
        for (let y = y0; y < y1; y++) {
            for (let x = x0; x < x1; x++) {
                if (clipMask && clipMask.isPixelClipped(x, y)) continue;
                const so = y * layer.stride + x * 4;
                const o = y * surface.stride + x * 4;
                const result = CompositeOperations.blendPixel(
                    composite,
                    src[so],
                    src[so + 1],
                    src[so + 2],
                    src[so + 3],
                    dst[o],
                    dst[o + 1],
                    dst[o + 2],
                    dst[o + 3]
                );
                dst[o] = result.r;
                dst[o + 1] = result.g;
                dst[o + 2] = result.b;
                dst[o + 3] = result.a;
            }
        }
    }

    /**
     * Internal image drawing logic (without shadow processing)
     * @param {Object} img - ImageLike object to draw
     * @param {number} sx - Source x (optional)
     * @param {number} sy - Source y (optional)
     * @param {number} sw - Source width (optional)
     * @param {number} sh - Source height (optional)
     * @param {number} dx - Destination x
     * @param {number} dy - Destination y
     * @param {number} dw - Destination width (optional)
     * @param {number} dh - Destination height (optional)
     * @private
     */
    _drawImageInternal(img, sx, sy, sw, sh, dx, dy, dw, dh) {
        // Validate and convert ImageLike (handles RGB→RGBA conversion)
        const imageData = ImageProcessor.validateAndConvert(img);

        // Handle different parameter combinations
        let sourceX, sourceY, sourceWidth, sourceHeight;
        let destX, destY, destWidth, destHeight;

        if (arguments.length === 3) {
            // drawImage(image, dx, dy)
            sourceX = 0;
            sourceY = 0;
            sourceWidth = imageData.width;
            sourceHeight = imageData.height;
            destX = sx; // Actually dx
            destY = sy; // Actually dy
            destWidth = sourceWidth;
            destHeight = sourceHeight;
        } else if (arguments.length === 5) {
            // drawImage(image, dx, dy, dw, dh)
            sourceX = 0;
            sourceY = 0;
            sourceWidth = imageData.width;
            sourceHeight = imageData.height;
            destX = sx; // Actually dx
            destY = sy; // Actually dy
            destWidth = sw; // Actually dw
            destHeight = sh; // Actually dh
        } else if (arguments.length === 9) {
            // drawImage(image, sx, sy, sw, sh, dx, dy, dw, dh)
            sourceX = sx;
            sourceY = sy;
            sourceWidth = sw;
            sourceHeight = sh;
            destX = dx;
            destY = dy;
            destWidth = dw;
            destHeight = dh;
        } else {
            throw new Error('Invalid number of arguments for drawImage');
        }

        // HTML5 rectangle semantics. A negative width or height names the same
        // rectangle from its opposite corner and is drawn in the original
        // direction (never mirrored), so both rects are normalised first.
        if (sourceWidth < 0) {
            sourceX += sourceWidth;
            sourceWidth = -sourceWidth;
        }
        if (sourceHeight < 0) {
            sourceY += sourceHeight;
            sourceHeight = -sourceHeight;
        }
        if (destWidth < 0) {
            destX += destWidth;
            destWidth = -destWidth;
        }
        if (destHeight < 0) {
            destY += destHeight;
            destHeight = -destHeight;
        }

        // A zero-size source rect paints nothing. A source rect reaching outside
        // the image is clipped to it, and the destination rect in the same
        // proportion; one wholly outside paints nothing.
        if (sourceWidth === 0 || sourceHeight === 0) return;
        if (
            sourceX < 0 ||
            sourceY < 0 ||
            sourceX + sourceWidth > imageData.width ||
            sourceY + sourceHeight > imageData.height
        ) {
            const destPerSourceX = destWidth / sourceWidth;
            const destPerSourceY = destHeight / sourceHeight;
            if (sourceX < 0) {
                destX -= sourceX * destPerSourceX;
                destWidth += sourceX * destPerSourceX;
                sourceWidth += sourceX;
                sourceX = 0;
            }
            if (sourceY < 0) {
                destY -= sourceY * destPerSourceY;
                destHeight += sourceY * destPerSourceY;
                sourceHeight += sourceY;
                sourceY = 0;
            }
            const overX = sourceX + sourceWidth - imageData.width;
            if (overX > 0) {
                destWidth -= overX * destPerSourceX;
                sourceWidth -= overX;
            }
            const overY = sourceY + sourceHeight - imageData.height;
            if (overY > 0) {
                destHeight -= overY * destPerSourceY;
                sourceHeight -= overY;
            }
            if (sourceWidth <= 0 || sourceHeight <= 0) return;
        }

        // A step-1 copy takes BlitOps' row loop, byte-identical to the per-pixel
        // loop below (see _drawsAsCopy).
        if (
            this._drawsAsCopy(imageData, sourceX, sourceY, sourceWidth, sourceHeight, destX, destY, destWidth, destHeight)
        ) {
            this._drawImageAsCopy(imageData, sourceX, sourceY, sourceWidth, sourceHeight, destX, destY);
            return;
        }

        // Apply transform to destination rectangle corners
        const transform = this._currentOp.transform;
        const topLeft = transform.transformPoint({ x: destX, y: destY });
        const topRight = transform.transformPoint({ x: destX + destWidth, y: destY });
        const bottomLeft = transform.transformPoint({ x: destX, y: destY + destHeight });
        const bottomRight = transform.transformPoint({ x: destX + destWidth, y: destY + destHeight });

        // Find bounding box in device space
        let minX = Math.max(0, Math.floor(Math.min(topLeft.x, topRight.x, bottomLeft.x, bottomRight.x)));
        let maxX = Math.min(
            this._surface.width - 1,
            Math.ceil(Math.max(topLeft.x, topRight.x, bottomLeft.x, bottomRight.x))
        );
        let minY = Math.max(0, Math.floor(Math.min(topLeft.y, topRight.y, bottomLeft.y, bottomRight.y)));
        let maxY = Math.min(
            this._surface.height - 1,
            Math.ceil(Math.max(topLeft.y, topRight.y, bottomLeft.y, bottomRight.y))
        );

        // Rect part of the clip: clamp the iteration extent to the clip rect (the
        // half-open [x0,x1)×[y0,y1) set of pixels it lets through). Any mask is
        // still tested per pixel in the loop below, so the pixels drawn are
        // exactly mask ∧ rect.
        const clipRect = this._currentOp.clipRect;
        if (clipRect) {
            if (clipRect.x0 > minX) minX = clipRect.x0;
            if (clipRect.y0 > minY) minY = clipRect.y0;
            if (clipRect.x1 - 1 < maxX) maxX = clipRect.x1 - 1;
            if (clipRect.y1 - 1 < maxY) maxY = clipRect.y1 - 1;
        }

        // Get inverse transform for mapping device pixels back to source
        const inverseTransform = transform.invert();
        // Hoist the inverse-transform coefficients and apply them as scalars inside
        // the loop (a*x + c*y + e / b*x + d*y + f, the order of
        // inverseTransform.transformPoint) so no {x,y} object is allocated per
        // pixel.
        const invA = inverseTransform.a, invB = inverseTransform.b, invC = inverseTransform.c;
        const invD = inverseTransform.d, invE = inverseTransform.e, invF = inverseTransform.f;

        const globalAlpha = this._currentOp.globalAlpha;
        const composite = this._currentOp.composite;
        const clipMask = this._currentOp.clipMask;
        // Resolve the composite op once. Fizzygum's blit traffic is 100% source-over,
        // so specialise it inline below (write-in-place, no per-pixel result object
        // and no string switch); every other op falls back to the general
        // CompositeOperations.blendPixel path, unchanged.
        const isSourceOver = (composite === 'source-over');
        const surfaceData = this._surface.data;
        const surfaceStride = this._surface.stride;
        const imgData = imageData.data;
        const imgWidth = imageData.width;
        const imgHeight = imageData.height;
        const destXMax = destX + destWidth;
        const destYMax = destY + destHeight;

        // Precompute source-to-dest scale factors. When destWidth === sourceWidth
        // (the same-size 1:1 blit, e.g., the per-glyph + scratch-to-main
        // drawImage calls BitmapText emits for colored text), the ratio is
        // exactly 1.0 in IEEE 754 and the inner-loop mapping reduces to
        // `sourceX + (centerPointX - destX)` — exact arithmetic.
        // Critical: do NOT compute the mapping as `(d / dW) * sW` inside the
        // loop. For many denominators (e.g. dW=191), `((d/191)*191)` rounds
        // to d−ε (e.g. 27.999...) for some integer d, then `Math.floor`
        // drops the result to d−1. That silently swaps the sampled source
        // column for an adjacent one — sometimes a transparent neighbour —
        // dropping or duplicating pixels in an FP-precision-of-the-denominator
        // pattern. Multiplication by a precomputed ratio sidesteps the issue
        // entirely. (The same rounding through a non-power-of-two CTM scale —
        // 1/3 under scale(3) — is why samples are taken at pixel CENTRES: a
        // centre sits half a texel from every texel edge in a step-1 draw, so
        // no rounding can carry it across one.)
        const xScale = (destWidth === sourceWidth) ? 1 : sourceWidth / destWidth;
        const yScale = (destHeight === sourceHeight) ? 1 : sourceHeight / destHeight;

        // Sampling policy: smooth (bilinear) whenever the draw actually
        // RESAMPLES the source; take the nearest texel when it does not. Two
        // ways a draw resamples:
        //  - a NON-axis-aligned transform (rotation/skew): under rotation the
        //    floor-quantized NN sample point periodically lands on the texel
        //    BESIDE a thin source feature, so 1-2px features (hairline
        //    strokes, selection overlays) disintegrate into dashes. Bilinear
        //    cannot produce a pure-background gap along a continuous source
        //    feature — every nearby destination pixel blends it in. See
        //    debug/probe-rotated-thinline-gaps.js and tests/core/*bilinear*.
        //  - an axis-aligned draw whose EFFECTIVE SAMPLE STEP ≠ 1: the
        //    per-device-pixel source step is invA*xScale / invD*yScale — the
        //    CTM scale and the src/dst rect ratio COMPOSE (a ctx.scale with
        //    same-size rects and a rect-scaled blit under identity both
        //    resample; a scale(2) CTM drawing a physical-resolution buffer at
        //    half-size rects steps exactly 1 and does not). NN upscale
        //    duplicates rows/columns chunkily and downscale drops them;
        //    native smooths both (imageSmoothingEnabled defaults true).
        // Step-1 axis-aligned draws (every plain blit — glyphs, back buffers)
        // stay on the NN branch BY CONSTRUCTION, so their bytes cannot move.
        // imageSmoothingEnabled === false forces the NN branch for EVERY
        // transform — including rotation, per the HTML5 property's semantics
        // (the user's explicit opt-out, e.g. pixel art; it re-admits the
        // rotated thin-feature dashing bilinear exists to prevent).
        // The decision is Rasterizer.imageResamples, shared with pattern paint.
        const smoothingEnabled = this._currentOp.imageSmoothingEnabled !== false;
        const stepX = invA * xScale;
        const stepY = invD * yScale;
        const useBilinear = smoothingEnabled && Rasterizer.imageResamples(transform.b, transform.c, stepX, stepY);
        // Every pixel is decided at its DEST PIXEL CENTER (native semantics):
        // the device pixel's index through the inverse, with the (0.5, 0.5)
        // centre offset folded into the translation (centreTranslation, shared
        // with pattern paint), so the centre costs no per-pixel work. The centre
        // decides containment (the pixels whose centre lies inside the
        // destination rect, the fill rule) and both samplers: nearest takes the
        // texel the centre lands in, so a plain blit — step 1, offsets on the
        // device grid — keeps its texels exactly, and an offset or scale that
        // puts texel edges on pixel CORNERS (an integer zoom) cannot misround;
        // bilinear filters around it. Texel centers live at +0.5, so a
        // 90°-style composite with integer translation lands samples exactly ON
        // texel centers -> the zero-fraction fast path -> crisp pure texels (no
        // blur), while arbitrary angles reconstruct without the half-texel shift
        // a floor-anchored kernel would smear into every resample.
        const centreE = Rasterizer.centreTranslation(invA, invC, invE);
        const centreF = Rasterizer.centreTranslation(invB, invD, invF);
        // Bilinear taps follow HTML5's filtering rule: a tap outside the
        // sx/sy/sw/sh source rect but inside the image reads the image ("scaling
        // an image in parts or in whole will have the same effect"), and a tap
        // outside the image takes the nearest edge texel (clamp-to-edge). So an
        // opaque image stays opaque to its edges at any scale, and two abutting
        // sub-rect draws meet seamlessly.
        const lastTexelX = imgWidth - 1;
        const lastTexelY = imgHeight - 1;

        // Render each pixel in the bounding box
        for (let deviceY = minY; deviceY <= maxY; deviceY++) {
            for (let deviceX = minX; deviceX <= maxX; deviceX++) {
                // Check stencil clipping
                if (clipMask && this._isPixelClipped(deviceX, deviceY)) {
                    continue;
                }

                // The device pixel CENTRE in destination space (scalar form of
                // transformPoint with the centre folded into the translation —
                // see centreE/centreF). It drives containment and sampling on
                // both arms.
                const centerPointX = invA * deviceX + invC * deviceY + centreE;
                const centerPointY = invB * deviceX + invD * deviceY + centreF;
                if (
                    centerPointX < destX ||
                    centerPointX >= destXMax ||
                    centerPointY < destY ||
                    centerPointY >= destYMax
                ) {
                    continue;
                }
                // The centre in source (image) space. See the xScale/yScale
                // comment above for why this form is FP-stable in the
                // same-size case.
                const sampleXf = sourceX + (centerPointX - destX) * xScale;
                const sampleYf = sourceY + (centerPointY - destY) * yScale;

                let srcR, srcG, srcB, srcA;
                if (!useBilinear) {
                    // Nearest neighbour: the texel the centre lands in.
                    const sourcePX = Math.floor(sampleXf);
                    const sourcePY = Math.floor(sampleYf);

                    // Bounds check for source coordinates
                    if (sourcePX < 0 || sourcePY < 0 || sourcePX >= imgWidth || sourcePY >= imgHeight) {
                        continue;
                    }

                    // Sample source pixel
                    const sourceOffset = (sourcePY * imgWidth + sourcePX) * 4;
                    srcR = imgData[sourceOffset];
                    srcG = imgData[sourceOffset + 1];
                    srcB = imgData[sourceOffset + 2];
                    srcA = imgData[sourceOffset + 3];
                } else {
                    // Put texel centers at +0.5 and split into floor texel +
                    // fractions. A sample landing exactly on a texel center has
                    // fractions 0/0 and takes the pure-texel fast path —
                    // bit-exact with a NN sample of that point.
                    const gx = sampleXf - 0.5;
                    const gy = sampleYf - 0.5;
                    const x0 = Math.floor(gx);
                    const y0 = Math.floor(gy);
                    const fx = gx - x0;
                    const fy = gy - y0;

                    // Clamp-to-edge tap coordinates (see lastTexelX/Y above).
                    const tx0 = x0 < 0 ? 0 : x0 > lastTexelX ? lastTexelX : x0;
                    const ty0 = y0 < 0 ? 0 : y0 > lastTexelY ? lastTexelY : y0;

                    if (fx === 0 && fy === 0) {
                        // Pure-texel fast path (zero-fraction exactness)
                        const sourceOffset = (ty0 * imgWidth + tx0) * 4;
                        srcR = imgData[sourceOffset];
                        srcG = imgData[sourceOffset + 1];
                        srcB = imgData[sourceOffset + 2];
                        srcA = imgData[sourceOffset + 3];
                    } else {
                        // Bilinear over the 4 neighboring texels, clamped to the
                        // edge: the FILTER_BILINEAR template, shared with pattern
                        // paint (build-scripts/templates/sampling.js) and expanded
                        // here at build time — a call per pixel is never inlined
                        // and costs a fifth of a filtered draw. All taps
                        // transparent: the pixel is left unchanged.
                        const tx1 = x0 + 1 > lastTexelX ? lastTexelX : x0 + 1 < 0 ? 0 : x0 + 1;
                        const ty1 = y0 + 1 > lastTexelY ? lastTexelY : y0 + 1 < 0 ? 0 : y0 + 1;
                        const wx0 = 1 - fx;
                        const wy0 = 1 - fy;
                        /*@inline:FILTER_BILINEAR(imgData, imgWidth, tx0, tx1, ty0, ty1, wx0, fx, wy0, fy, srcR, srcG, srcB, srcA, continue)*/
                    }
                }

                // Apply global alpha
                const effectiveAlpha = (srcA / 255) * globalAlpha;
                const finalSrcA = Math.round(effectiveAlpha * 255);

                // Skip transparent pixels
                if (finalSrcA === 0) continue;

                const destOffset = deviceY * surfaceStride + deviceX * 4;

                if (isSourceOver) {
                    // Inline source-over, write in place — byte-identical to
                    // CompositeOperations._sourceOver (finalSrcA is already !== 0 here).
                    // The translucent arms are the SOURCE_OVER_TRANSLUCENT template
                    // (build-scripts/templates/base.js), which BlitOps.copy_Any
                    // expands too.
                    if (finalSrcA === 255) {
                        surfaceData[destOffset] = srcR;
                        surfaceData[destOffset + 1] = srcG;
                        surfaceData[destOffset + 2] = srcB;
                        surfaceData[destOffset + 3] = 255;
                    } else {
                        /*@inline:SOURCE_OVER_TRANSLUCENT(surfaceData, destOffset, srcR, srcG, srcB, finalSrcA)*/
                    }
                } else {
                    // Non-source-over: general path (unchanged)
                    const dstR = surfaceData[destOffset];
                    const dstG = surfaceData[destOffset + 1];
                    const dstB = surfaceData[destOffset + 2];
                    const dstA = surfaceData[destOffset + 3];
                    const result = CompositeOperations.blendPixel(
                        composite,
                        srcR,
                        srcG,
                        srcB,
                        finalSrcA, // source
                        dstR,
                        dstG,
                        dstB,
                        dstA // destination
                    );
                    surfaceData[destOffset] = result.r;
                    surfaceData[destOffset + 1] = result.g;
                    surfaceData[destOffset + 2] = result.b;
                    surfaceData[destOffset + 3] = result.a;
                }
            }
        }
    }

    /**
     * Whether a drawImage, its rects final (normalised and clipped to the image), is a COPY: each
     * device pixel it paints takes one texel at a fixed integer offset and composites it
     * source-over, with no per-pixel clip test. _drawImageAsCopy then paints exactly the bytes the
     * per-pixel loop of _drawImageInternal does:
     *  - source-over and no clip mask (a clip rect only clamps the extent);
     *  - the CTM a pure translation (a = d = 1, b = c = 0), the rects the same size and every
     *    coordinate, the translation's included, an integer: the per-pixel loop then takes the
     *    nearest texel (imageResamples is false), and the pixel centre it tests and samples,
     *    x + 0.5 - e, sits half a texel inside one texel;
     *  - every coordinate at most BLIT_COPY_COORDINATE_LIMIT (2^30) in magnitude: the loop's sums
     *    of coordinates, a translation, a size (at most 16384) and the half pixel are then
     *    multiples of 0.5 below 2^33, exact in a double, so its containment test admits device
     *    columns [destX + e, destX + e + sourceWidth) and its floor samples texel
     *    sourceX + x - (destX + e), and the same down the rows;
     *  - the image data readable 32 bits at a time (its byteOffset a multiple of 4);
     *  - globalAlpha a finite number in [0, 1], so the table of final source alphas
     *    (_finalSourceAlphas) holds the integers the per-pixel loop computes.
     * Rasterizer._disableBlitCopy turns the copy off.
     * @returns {boolean}
     * @private
     */
    _drawsAsCopy(imageData, sourceX, sourceY, sourceWidth, sourceHeight, destX, destY, destWidth, destHeight) {
        if (Rasterizer._disableBlitCopy) return false;
        const op = this._currentOp;
        const t = op.transform;
        const globalAlpha = op.globalAlpha;
        const limit = Rasterizer.BLIT_COPY_COORDINATE_LIMIT;
        return (
            op.composite === 'source-over' &&
            !op.clipMask &&
            t.a === 1 &&
            t.b === 0 &&
            t.c === 0 &&
            t.d === 1 &&
            sourceWidth === destWidth &&
            sourceHeight === destHeight &&
            Number.isInteger(t.e) &&
            Number.isInteger(t.f) &&
            Number.isInteger(sourceX) &&
            Number.isInteger(sourceY) &&
            Number.isInteger(sourceWidth) &&
            Number.isInteger(sourceHeight) &&
            Number.isInteger(destX) &&
            Number.isInteger(destY) &&
            Math.abs(t.e) <= limit &&
            Math.abs(t.f) <= limit &&
            Math.abs(sourceX) <= limit &&
            Math.abs(sourceY) <= limit &&
            Math.abs(destX) <= limit &&
            Math.abs(destY) <= limit &&
            imageData.data.byteOffset % 4 === 0 &&
            Number.isFinite(globalAlpha) &&
            globalAlpha >= 0 &&
            globalAlpha <= 1
        );
    }

    /**
     * Paint a drawImage that _drawsAsCopy admits through BlitOps.copy_Any. The pixels painted are
     * the per-pixel loop's: the columns its containment test admits, [originX, originX + width),
     * clamped to the surface (its minX/maxX) and to the clip rect, and likewise the rows; each
     * takes the texel at its own offset from the origin, from the source rect's top-left texel.
     * @param {Object} imageData - The RGBA image (ImageProcessor.validateAndConvert)
     * @param {number} sourceX - Source rect's left texel column
     * @param {number} sourceY - Source rect's top texel row
     * @param {number} width - Width of both rects
     * @param {number} height - Height of both rects
     * @param {number} destX - Destination rect's left edge, before the translation
     * @param {number} destY - Destination rect's top edge, before the translation
     * @private
     */
    _drawImageAsCopy(imageData, sourceX, sourceY, width, height, destX, destY) {
        Rasterizer._blitCopyDraws++;
        const op = this._currentOp;
        const surface = this._surface;
        // The device pixel the source rect's top-left texel lands on
        const originX = destX + op.transform.e;
        const originY = destY + op.transform.f;
        let x0 = originX > 0 ? originX : 0;
        let y0 = originY > 0 ? originY : 0;
        let x1 = originX + width < surface.width ? originX + width : surface.width;
        let y1 = originY + height < surface.height ? originY + height : surface.height;
        const clipRect = op.clipRect;
        if (clipRect) {
            if (clipRect.x0 > x0) x0 = clipRect.x0;
            if (clipRect.y0 > y0) y0 = clipRect.y0;
            if (clipRect.x1 < x1) x1 = clipRect.x1;
            if (clipRect.y1 < y1) y1 = clipRect.y1;
        }
        if (x0 >= x1 || y0 >= y1) return;

        const data = imageData.data;
        BlitOps.copy_Any(
            new Uint32Array(data.buffer, data.byteOffset, data.length >> 2),
            imageData.width,
            surface.data,
            surface.data32,
            surface.width,
            surface.height,
            x0,
            y0,
            x1,
            y1,
            sourceX + (x0 - originX),
            sourceY + (y0 - originY),
            Rasterizer._finalSourceAlphas(op.globalAlpha)
        );
    }

    /**
     * The final source alpha drawImage composites for each texel alpha a at a globalAlpha:
     * Math.round(((a / 255) * globalAlpha) * 255), the per-pixel loop's own expression, so a lookup
     * gives its value. Built when the globalAlpha differs from the last copy's and kept, so the
     * draws of a frame, nearly all at one globalAlpha, share one table. globalAlpha is a finite
     * number in [0, 1] (_drawsAsCopy), so every entry is an integer in [0, 255].
     * @param {number} globalAlpha - The draw's globalAlpha
     * @returns {Uint8Array} 256 final source alphas, indexed by texel alpha
     * @private
     */
    static _finalSourceAlphas(globalAlpha) {
        const table = Rasterizer._finalAlphas;
        if (globalAlpha !== Rasterizer._finalAlphasGlobalAlpha) {
            for (let a = 0; a < 256; a++) {
                const effectiveAlpha = (a / 255) * globalAlpha;
                table[a] = Math.round(effectiveAlpha * 255);
            }
            Rasterizer._finalAlphasGlobalAlpha = globalAlpha;
        }
        return table;
    }
}
