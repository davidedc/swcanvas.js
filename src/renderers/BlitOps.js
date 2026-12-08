/**
 * BlitOps - Static methods that copy image texels onto the surface
 * Used by drawImage (Rasterizer._drawImageAsCopy) for the draws whose every device pixel takes
 * one texel at a fixed integer offset (Rasterizer._drawsAsCopy): the per-pixel loop's inverse
 * map, containment test and sampling then reduce to an index step, so a row is a run of 32-bit
 * texel reads.
 *
 * BOUNDS CONTRACT:
 * ----------------
 * BlitOps TRUSTS that callers provide the final, non-empty extent:
 *   1. [x0, x1) lies in [0, surfaceWidth) and [y0, y1) in [0, surfaceHeight), x0 < x1, y0 < y1
 *   2. the texels the extent maps to, [imageX0, imageX0 + x1 - x0) by
 *      [imageY0, imageY0 + y1 - y0), lie inside the image
 *
 * In development builds, assertions verify these invariants and throw
 * descriptive errors if violated. In production builds, assertions are
 * stripped for maximum performance.
 *
 * CLIPPING CONTRACT:
 * ------------------
 * BlitOps takes no clip mask: the caller clamps the extent to the clip rect, and a draw under a
 * clip mask keeps the per-pixel loop, which tests each pixel's bit.
 *
 * ORDER:
 * ------
 * Rows top to bottom, pixels left to right, one texel read and one pixel written at a time, as
 * the per-pixel loop does, never a block copy: a canvas drawn onto itself, its rects
 * overlapping, then reads each texel when the per-pixel loop would, after the same writes.
 *
 * NAMING PATTERN: {operation}_{opacity} (as SpanOps)
 *   - copy_Any: step-1 source-over copy of texels of any alpha (32-bit reads, a 32-bit write
 *     for an opaque result, the inline SOURCE_OVER_TRANSLUCENT marker for a translucent one)
 */
class BlitOps {
    /**
     * Source-over copy of an image rect onto the surface at step 1: device pixel (x, y) of the
     * extent takes texel (imageX0 + x - x0, imageY0 + y - y0). Byte-identical to drawImage's
     * per-pixel loop on a draw Rasterizer._drawsAsCopy admits: a texel whose final alpha is 0
     * leaves the pixel, 255 writes the texel with alpha 255, and anything else composites it
     * through the per-pixel loop's own translucent arms (SOURCE_OVER_TRANSLUCENT).
     * Surface and image words are read little-endian (RGBA bytes, R lowest), as Surface.data32.
     * @param {Uint32Array} image32 - 32-bit view of the image's RGBA texels
     * @param {number} imageWidth - Image width in texels (its row stride)
     * @param {Uint8ClampedArray} data - 8-bit view of surface pixel data
     * @param {Uint32Array} data32 - 32-bit view of surface pixel data
     * @param {number} surfaceWidth - Surface width in pixels
     * @param {number} surfaceHeight - Surface height in pixels
     * @param {number} x0 - First device column (inclusive)
     * @param {number} y0 - First device row (inclusive)
     * @param {number} x1 - Last device column (exclusive)
     * @param {number} y1 - Last device row (exclusive)
     * @param {number} imageX0 - Texel column copied to device column x0
     * @param {number} imageY0 - Texel row copied to device row y0
     * @param {Uint8Array} finalAlphas - The final source alpha of each texel alpha, after globalAlpha
     *   (Rasterizer._finalSourceAlphas)
     */
    static copy_Any(
        image32,
        imageWidth,
        data,
        data32,
        surfaceWidth,
        surfaceHeight,
        x0,
        y0,
        x1,
        y1,
        imageX0,
        imageY0,
        finalAlphas
    ) {
        if (IS_DEBUG) {
            if (x0 < 0 || x1 > surfaceWidth || x0 >= x1) {
                throw new Error(`BlitOps.copy_Any: columns out of bounds: [${x0}, ${x1}), surfaceWidth=${surfaceWidth}`);
            }
            if (y0 < 0 || y1 > surfaceHeight || y0 >= y1) {
                throw new Error(`BlitOps.copy_Any: rows out of bounds: [${y0}, ${y1}), surfaceHeight=${surfaceHeight}`);
            }
            const imageHeight = image32.length / imageWidth;
            if (imageX0 < 0 || imageX0 + (x1 - x0) > imageWidth) {
                throw new Error(
                    `BlitOps.copy_Any: texel columns out of the image: [${imageX0}, ${imageX0 + (x1 - x0)}), imageWidth=${imageWidth}`
                );
            }
            if (imageY0 < 0 || imageY0 + (y1 - y0) > imageHeight) {
                throw new Error(
                    `BlitOps.copy_Any: texel rows out of the image: [${imageY0}, ${imageY0 + (y1 - y0)}), imageHeight=${imageHeight}`
                );
            }
            if (finalAlphas.length !== 256) {
                throw new Error(`BlitOps.copy_Any: finalAlphas has ${finalAlphas.length} entries, must have 256`);
            }
        }

        const rowLength = x1 - x0;
        let texelRow = imageY0 * imageWidth + imageX0;
        let pixelRow = y0 * surfaceWidth + x0;
        for (let y = y0; y < y1; y++) {
            const rowEnd = pixelRow + rowLength;
            for (let pixelIndex = pixelRow, texelIndex = texelRow; pixelIndex < rowEnd; pixelIndex++, texelIndex++) {
                const texel = image32[texelIndex];
                const finalSrcA = finalAlphas[texel >>> 24];
                if (finalSrcA === 0) continue;
                if (finalSrcA === 255) {
                    // The texel's colour with alpha 255
                    data32[pixelIndex] = (texel & 0x00ffffff) | 0xff000000;
                    continue;
                }
                const srcR = texel & 0xff;
                const srcG = (texel >>> 8) & 0xff;
                const srcB = (texel >>> 16) & 0xff;
                const destOffset = pixelIndex * 4;
                /*@inline:SOURCE_OVER_TRANSLUCENT(data, destOffset, srcR, srcG, srcB, finalSrcA)*/
            }
            texelRow += imageWidth;
            pixelRow += surfaceWidth;
        }
    }
}
