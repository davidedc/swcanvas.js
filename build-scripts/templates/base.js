/**
 * Level 0 (Base) Templates - Pixel Operations
 *
 * These templates do NOT include clipping logic.
 * Contract: Caller checks clipBuffer BEFORE the marker (for span-based rendering).
 *
 * Used by: Level 1 clipped templates via chained expansion
 */

const BASE_TEMPLATES = {
    /**
     * Porter-Duff source-over alpha blending for a single pixel.
     * Matches the hand-written inline code structure for optimal V8 optimization.
     *
     * @param {Uint8Array|Uint8ClampedArray} data - 8-bit view of surface pixel data
     * @param {number} pixelIndex - Linear pixel index (y * width + x)
     * @param {number} r - Red component (0-255)
     * @param {number} g - Green component (0-255)
     * @param {number} b - Blue component (0-255)
     * @param {number} alpha - Alpha as fraction (0-1), pre-multiplied with globalAlpha
     * @param {number} invAlpha - Inverse alpha (1 - alpha), pre-computed for efficiency
     */
    'BLEND_ALPHA': {
        params: ['data', 'pixelIndex', 'r', 'g', 'b', 'alpha', 'invAlpha'],
        // No outer {} block - matches original hand-written inline code structure.
        // Use alpha directly 4 times (no caching) - all call sites pass simple variables.
        // No parentheses around pixelIndex - all call sites now pass simple variables.
        // No parentheses around invAlpha - all call sites pass simple variables.
        code: `const __off = {{pixelIndex}} * 4;
const __dstA = {{data}}[__off + 3] / 255;
const __dstAScaled = __dstA * {{invAlpha}};
const __outA = {{alpha}} + __dstAScaled;
if (__outA > 0) {
    const __blend = 1 / __outA;
    {{data}}[__off]     = ({{r}} * {{alpha}} + {{data}}[__off] * __dstAScaled) * __blend;
    {{data}}[__off + 1] = ({{g}} * {{alpha}} + {{data}}[__off + 1] * __dstAScaled) * __blend;
    {{data}}[__off + 2] = ({{b}} * {{alpha}} + {{data}}[__off + 2] * __dstAScaled) * __blend;
    {{data}}[__off + 3] = __outA * 255;
}`
    },

    /**
     * drawImage's source-over of one translucent source pixel onto one surface pixel, written in place:
     * a transparent destination takes the source as it is, an opaque one blends with the source's
     * weight, and between both, Porter-Duff over straight RGBA (see CompositeOperations._sourceOver).
     * The per-pixel drawImage loop (Rasterizer._drawImageInternal) and the step-1 copy
     * (BlitOps.copy_Any) both expand it, so the two give the same bytes. The caller handles a final
     * source alpha of 0 (nothing drawn) and 255 (the source written whole) before it.
     *
     * Every argument is a simple variable (each is read several times). No outer {} block: the
     * template's own __-prefixed constants live in the caller's block, so it is expanded at most
     * once per block.
     *
     * @param {Uint8Array|Uint8ClampedArray} data - 8-bit view of surface pixel data
     * @param {number} offset - Byte offset of the pixel (4 * its linear index)
     * @param {number} srcR - Source red (0-255)
     * @param {number} srcG - Source green (0-255)
     * @param {number} srcB - Source blue (0-255)
     * @param {number} finalSrcA - Source alpha after globalAlpha, an integer in (0, 255)
     */
    'SOURCE_OVER_TRANSLUCENT': {
        params: ['data', 'offset', 'srcR', 'srcG', 'srcB', 'finalSrcA'],
        code: `const __dstA = {{data}}[{{offset}} + 3];
if (__dstA === 0) {
    {{data}}[{{offset}}] = {{srcR}};
    {{data}}[{{offset}} + 1] = {{srcG}};
    {{data}}[{{offset}} + 2] = {{srcB}};
    {{data}}[{{offset}} + 3] = {{finalSrcA}};
} else if (__dstA === 255) {
    const __srcAlpha = {{finalSrcA}} / 255;
    const __invSrcAlpha = 1 - __srcAlpha;
    {{data}}[{{offset}}] = Math.round({{srcR}} * __srcAlpha + {{data}}[{{offset}}] * __invSrcAlpha);
    {{data}}[{{offset}} + 1] = Math.round({{srcG}} * __srcAlpha + {{data}}[{{offset}} + 1] * __invSrcAlpha);
    {{data}}[{{offset}} + 2] = Math.round({{srcB}} * __srcAlpha + {{data}}[{{offset}} + 2] * __invSrcAlpha);
    {{data}}[{{offset}} + 3] = Math.round({{finalSrcA}} + __dstA * __invSrcAlpha);
} else {
    // Both translucent: Porter-Duff over straight RGBA (see CompositeOperations._sourceOver)
    const __srcAlpha = {{finalSrcA}} / 255;
    const __invSrcAlpha = 1 - __srcAlpha;
    const __dstWeight = (__dstA / 255) * __invSrcAlpha;
    const __outAlpha = __srcAlpha + __dstWeight;
    {{data}}[{{offset}}] = Math.round(({{srcR}} * __srcAlpha + {{data}}[{{offset}}] * __dstWeight) / __outAlpha);
    {{data}}[{{offset}} + 1] = Math.round(({{srcG}} * __srcAlpha + {{data}}[{{offset}} + 1] * __dstWeight) / __outAlpha);
    {{data}}[{{offset}} + 2] = Math.round(({{srcB}} * __srcAlpha + {{data}}[{{offset}} + 2] * __dstWeight) / __outAlpha);
    {{data}}[{{offset}} + 3] = Math.round({{finalSrcA}} + __dstA * __invSrcAlpha);
}`
    },

    /**
     * Direct 32-bit opaque pixel write.
     *
     * @param {Uint32Array} data32 - 32-bit view of surface pixel data
     * @param {number} pixelIndex - Linear pixel index (y * width + x)
     * @param {number} packedColor - Pre-packed 32-bit RGBA color
     */
    'SET_OPAQUE': {
        params: ['data32', 'pixelIndex', 'packedColor'],
        code: `{{data32}}[{{pixelIndex}}] = {{packedColor}};`
    }
};

module.exports = BASE_TEMPLATES;
