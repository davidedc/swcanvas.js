// Test: geometry thinner than a device pixel is drawn one pixel thick, its missing thickness taken out of its opacity
// This file will be concatenated into the main test suite
//
// Sampled at pixel centres as given, a band thinner than a pixel covers a centre or not by where it lies: it is drawn
// as a full row, or as nothing, or - running at a slant - as dashes. The hairline rule draws it one pixel thick at an
// opacity equal to its thickness instead, so it is always drawn, as heavy as it is thick, wherever it lies:
// - a STROKE keys the rule on its DEVICE width, lineWidth times the transform's line-width factor, as the direct
//   strokes do: a width-3 stroke under scale(0.32) is 0.96 px wide on the device and is drawn one pixel wide at 0.96;
//   a width-0.5 stroke under scale(2) is a true 1-px stroke, drawn opaque. Keyed on lineWidth alone, the first fell
//   between pixel centres (an icon's outline drawn scaled down lost its horizontal edges) and the second was drawn
//   two device pixels wide at half opacity;
// - a FILL whose device box is under a pixel across an axis is drawn as that box made one pixel thick along it - the
//   row (or column) nearest its centre - at its mean coverage of it as opacity: a rect at its thickness, a dot under
//   a pixel both ways as one pixel at its area, a slanted sliver as a hairline at its mean thickness. A 0.6-px-tall
//   fillRect lying between two centres used to draw nothing, and one lying across a centre a full row.
// Each case is compared with the same picture drawn the plain way: the row (or column, or pixel) it must become,
// filled whole at globalAlpha = that opacity - the same pixels, each within 1 of the same value (a blend whose exact
// value is a half - 255 x 0.9 - may round either way on an ulp of opacity).

test('Thin geometry - a stroke or fill thinner than a device pixel is drawn one pixel thick, as faint as it is thin', () => {
    const W = 40, H = 40;
    const canvas = SWCanvas.createCanvas(W, H);
    const ctx = canvas.getContext('2d');
    const picture = (draw) => {
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.globalAlpha = 1;
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, W, H);
        ctx.fillStyle = '#000';
        ctx.strokeStyle = '#000';
        draw();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.globalAlpha = 1;
        return Array.from(ctx.getImageData(0, 0, W, H).data);
    };
    const failures = [];
    const same = (what, got, want) => {
        for (let i = 0; i < got.length; i++) {
            if ((got[i] === 255) !== (want[i] === 255) || Math.abs(got[i] - want[i]) > 1) {
                const p = i >> 2;
                failures.push(what + ': pixel (' + (p % W) + ', ' + Math.floor(p / W) + ') is ' + got.slice(p * 4, p * 4 + 3) +
                    ', the rule draws ' + want.slice(p * 4, p * 4 + 3));
                return;
            }
        }
    };
    // the row a band centred at c covers, and the column: the one whose centre is nearest, a tie going up / left
    const nearest = (c) => Math.ceil(c - 1);

    // FILLS. A rect under a pixel tall, at eight offsets from a row boundary: one row, at its height as alpha
    for (const h of [0.1, 0.3, 0.6, 0.9, 0.999]) {
        for (let k = 0; k < 8; k++) {
            const y = 10 + k / 8;
            const row = nearest(y + h / 2);
            const want = picture(() => { ctx.globalAlpha = h; ctx.fillRect(5, row, 20, 1); });
            same('fillRect(5, ' + y + ', 20, ' + h + ')', picture(() => ctx.fillRect(5, y, 20, h)), want);
            same('rect(5, ' + y + ', 20, ' + h + ') + fill()', picture(() => { ctx.beginPath(); ctx.rect(5, y, 20, h); ctx.fill(); }), want);
            // and its transpose: one column, at its width as alpha
            const wantColumn = picture(() => { ctx.globalAlpha = h; ctx.fillRect(row, 5, 1, 20); });
            same('fillRect(' + y + ', 5, ' + h + ', 20)', picture(() => ctx.fillRect(y, 5, h, 20)), wantColumn);
        }
    }
    // a rect exactly a pixel tall covers the same row the rule picks as its height approaches 1: continuous at 1
    for (let k = 0; k < 8; k++) {
        const y = 10 + k / 8;
        same('fillRect(5, ' + y + ', 20, 1) against the thin rule', picture(() => ctx.fillRect(5, y, 20, 1)),
            picture(() => ctx.fillRect(5, nearest(y + 0.5), 20, 1)));
    }
    // under a pixel both ways: one pixel at its area - a tiny rect, a tiny triangle (half its box)
    same('fillRect(12.2, 7.3, 0.5, 0.4)', picture(() => ctx.fillRect(12.2, 7.3, 0.5, 0.4)),
        picture(() => { ctx.globalAlpha = 0.5 * 0.4; ctx.fillRect(nearest(12.45), nearest(7.5), 1, 1); }));
    same('a triangle in a 0.6 x 0.5 box', picture(() => { ctx.beginPath(); ctx.moveTo(20.1, 30.1); ctx.lineTo(20.7, 30.1); ctx.lineTo(20.1, 30.6); ctx.fill(); }),
        picture(() => { ctx.globalAlpha = 0.6 * 0.5 / 2; ctx.fillRect(nearest(20.4), nearest(30.35), 1, 1); }));
    // a slanted sliver 0.1 thick in a 25 x 0.6 box: the box's row, at its mean coverage 2.5 / 25
    same('a slanted sliver in a 25 x 0.6 box', picture(() => { ctx.beginPath(); ctx.moveTo(5, 20.1); ctx.lineTo(30, 20.6); ctx.lineTo(30, 20.7); ctx.lineTo(5, 20.2); ctx.fill(); }),
        picture(() => { ctx.globalAlpha = 0.1; ctx.fillRect(5, nearest(20.4), 25, 1); }));
    // the box is the DEVICE box: a 3-unit-tall rect under scale(0.2) is 0.6 px tall; 0.4 units under scale(3) are
    // 1.2 px, drawn as given
    same('fillRect(25, 50.5, 50, 3) under scale(0.2)', picture(() => { ctx.scale(0.2, 0.2); ctx.fillRect(25, 50.5, 50, 3); }),
        picture(() => { ctx.globalAlpha = 0.6; ctx.fillRect(5, nearest(10.1 + 0.3), 10, 1); }));
    same('fillRect(2, 3.05, 8, 0.4) under scale(3)', picture(() => { ctx.scale(3, 3); ctx.fillRect(2, 3.05, 8, 0.4); }),
        picture(() => ctx.fillRect(6, 9.15, 24, 1.2)));

    // STROKES. Width 3 under scale(0.32): 0.96 px on the device - one row, the whole length, at 0.96, at every offset
    for (let k = 0; k < 8; k++) {
        const y = (10 + k / 8) / 0.32;
        const got = picture(() => { ctx.scale(0.32, 0.32); ctx.lineWidth = 3; ctx.beginPath(); ctx.moveTo(5 / 0.32, y); ctx.lineTo(30 / 0.32, y); ctx.stroke(); });
        const rows = new Set();
        let columns = 0, level = -1, levels = 0;
        for (let p = 0; p < W * H; p++) {
            if (got[p * 4] === 255) continue;
            rows.add(Math.floor(p / W));
            columns++;
            if (got[p * 4] !== level) { level = got[p * 4]; levels++; }
        }
        const wantLevel = picture(() => { ctx.globalAlpha = 3 * 0.32; ctx.fillRect(0, 0, 1, 1); })[0];
        if (rows.size !== 1 || columns !== 25 || levels !== 1 || Math.abs(level - wantLevel) > 1) {
            failures.push('stroke() width 3 under scale(0.32) at device y ' + (10 + k / 8) + ': rows ' + [...rows] + ', ' + columns +
                ' pixels, ' + levels + ' level(s), ' + level + ' - the rule draws one row of 25 at ' + wantLevel);
        }
    }
    // a slanted one is unbroken: every row and every column it crosses holds a pixel of it
    {
        const got = picture(() => { ctx.scale(0.32, 0.32); ctx.lineWidth = 3; ctx.beginPath(); ctx.moveTo(5 / 0.32, 5 / 0.32); ctx.lineTo(35 / 0.32, 17 / 0.32); ctx.stroke(); });
        const rows = new Set(), cols = new Set();
        for (let p = 0; p < W * H; p++) if (got[p * 4] !== 255) { rows.add(Math.floor(p / W)); cols.add(p % W); }
        for (let r = 6; r <= 16; r++) if (!rows.has(r)) failures.push('a slanted width-3 stroke under scale(0.32) has no pixel in row ' + r);
        for (let c = 6; c <= 34; c++) if (!cols.has(c)) failures.push('a slanted width-3 stroke under scale(0.32) has no pixel in column ' + c);
    }
    // width 0.5 under scale(2) is a true 1-px stroke: one opaque row, as width 1 at identity draws it
    same('stroke() width 0.5 under scale(2)', picture(() => { ctx.scale(2, 2); ctx.lineWidth = 0.5; ctx.beginPath(); ctx.moveTo(2.5, 5.25); ctx.lineTo(15, 5.25); ctx.stroke(); }),
        picture(() => { ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(5, 10.5); ctx.lineTo(30, 10.5); ctx.stroke(); }));
    // at identity the rule is unchanged: width 0.5 is one row at 0.5
    same('stroke() width 0.5 at identity', picture(() => { ctx.lineWidth = 0.5; ctx.beginPath(); ctx.moveTo(5, 10.5); ctx.lineTo(30, 10.5); ctx.stroke(); }),
        picture(() => { ctx.globalAlpha = 0.5; ctx.fillRect(5, 10, 25, 1); }));

    if (failures.length) throw new Error(failures.length + ' case(s) off the thin-geometry rule; first: ' + failures.slice(0, 4).join(' | '));
});
