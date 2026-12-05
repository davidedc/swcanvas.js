// Test: an axis-aligned stroke centred on a pixel boundary covers exactly its width in rows, at every length
// This file will be concatenated into the main test suite
//
// A horizontal line of odd width w centred on an integer y spans [y - w/2, y + w/2]: both its long edges pass EXACTLY
// through pixel centres (a tie), and the filler's rule takes the top one and leaves the bottom one, so the line covers
// exactly w rows over its whole length - and a vertical one exactly w columns. That holds only while the offset of
// each long edge from the centre line is exactly w/2: a unit direction computed as (p2 - p1) * (1 / length) is off by
// an ulp at some lengths (347 * (1 / 347) = 0.9999999999999999), the band then stops short of its pixel centres, and
// stroke() lost a row at 37 of these 600 lengths (49, 98, 103, ...): a 1-px horizontal line vanished outright, a 3-px
// one drew 2. The direct strokeLine() is held to the same count: its thin path once shortened a 1-px vertical line
// to a point and then widened the point to two pixels. Every length from 1 to 600, both directions of travel, widths
// 1 and 3, for stroke() and for strokeLine() alike.

test('stroke() and strokeLine() - an axis-aligned stroke on a pixel boundary covers its width at every length', () => {
    const N = 600, X0 = 5, Y = 11, H = 24;
    const ctx = SWCanvas.createCanvas(X0 + N + 8, X0 + N + 8).getContext('2d');
    const failures = [];
    let strokes = 0;
    for (const lw of [1, 3]) {
        for (const kind of ['stroke', 'strokeLine']) {
            for (const vertical of [false, true]) {
                for (const backwards of [false, true]) {
                    for (let len = 1; len <= N; len++) {
                        // the line from (X0, Y) to (X0 + len, Y), or its transpose, travelled either way
                        let a = [X0, Y], b = [X0 + len, Y];
                        if (backwards) [a, b] = [b, a];
                        if (vertical) { a = [a[1], a[0]]; b = [b[1], b[0]]; }
                        const w = vertical ? H : X0 + len + 4, h = vertical ? X0 + len + 4 : H;
                        ctx.clearRect(0, 0, w, h);
                        ctx.strokeStyle = '#000';
                        ctx.lineWidth = lw;
                        ctx.lineCap = 'butt';
                        if (kind === 'stroke') {
                            ctx.beginPath();
                            ctx.moveTo(a[0], a[1]);
                            ctx.lineTo(b[0], b[1]);
                            ctx.stroke();
                        } else {
                            ctx.strokeLine(a[0], a[1], b[0], b[1]);
                        }
                        strokes++;
                        // count the painted pixels of each row (or column) across the band
                        const d = ctx.getImageData(0, 0, w, h).data, lines = new Map();
                        for (let yy = 0; yy < h; yy++) {
                            for (let xx = 0; xx < w; xx++) {
                                if (d[(yy * w + xx) * 4 + 3] === 0) continue;
                                const across = vertical ? xx : yy;
                                lines.set(across, (lines.get(across) || 0) + 1);
                            }
                        }
                        const counts = [...lines.values()];
                        if (lines.size !== lw || counts.some((c) => c !== len)) {
                            failures.push(`${kind} lw ${lw} ${vertical ? 'vertical' : 'horizontal'}${backwards ? ' backwards' : ''} ` +
                                `length ${len}: ${lines.size} line(s) [${[...lines.entries()].map(([k, c]) => k + ':' + c).join(' ')}]`);
                        }
                    }
                }
            }
        }
    }
    log(`  ${strokes} strokes, ${failures.length} not covering exactly their width`);
    if (failures.length) {
        throw new Error(`${failures.length} of ${strokes} axis-aligned strokes on a pixel boundary did not cover exactly ` +
            `their width, first: ${failures.slice(0, 6).join('; ')}`);
    }
});
