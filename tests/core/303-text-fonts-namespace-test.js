// Test: SWCanvas.fonts namespace shape

test('SWCanvas.fonts exposes load/has/unload + _raw', () => {
    assertEquals(typeof SWCanvas.fonts, 'object');
    assertEquals(typeof SWCanvas.fonts.load, 'function');
    assertEquals(typeof SWCanvas.fonts.has, 'function');
    assertEquals(typeof SWCanvas.fonts.unload, 'function');
    assertEquals(typeof SWCanvas.fonts._raw, 'object');
});

test('SWCanvas.fonts._raw exposes the BitmapText runtime escape hatch', () => {
    const raw = SWCanvas.fonts._raw;
    assertEquals(typeof raw.BitmapText, 'function');     // class
    assertEquals(typeof raw.FontProperties, 'function');
    assertEquals(typeof raw.TextProperties, 'function');
    assertEquals(typeof raw.AtlasDataStore, 'function');
    assertEquals(typeof raw.AtlasLRU, 'function');
});

test('SWCanvas.fonts._raw.AtlasDataStore.pixelArrayBytes() sums the loaded atlases\' pixel arrays', () => {
    // The runners preload the smoke fonts (tests/smoke-fonts.js), and SWCanvas stores every
    // atlas as 'imageData' ({width, height, data}), so each one holds width x height x 4
    // bytes in a Uint8ClampedArray. An embedder measuring its own script heap subtracts
    // this figure: a loaded atlas stays until it is unloaded.
    const raw = SWCanvas.fonts._raw;
    assertEquals(typeof raw.AtlasDataStore.pixelArrayBytes, 'function');
    const keys = raw.AtlasDataStore.getAvailableFonts();
    if (keys.length < 1) {
        throw new Error('Expected the preloaded smoke fonts in the atlas store; it holds none');
    }
    let arrayBytes = 0;
    let pixelBytes = 0;
    for (const key of keys) {
        const atlas = raw.AtlasDataStore.getAtlasData(raw.FontProperties.fromKey(key));
        arrayBytes += atlas.atlasImage.image.data.byteLength;
        pixelBytes += atlas.width * atlas.height * 4;
    }
    assertEquals(arrayBytes, pixelBytes);
    assertEquals(raw.AtlasDataStore.pixelArrayBytes(), arrayBytes);
});

test('SWCanvas.fonts.has returns false for an unloaded font', () => {
    // Just check the call shape — we can't load anything in Phase 2 (no atlases
    // available in test env yet). False is the only legal return here.
    const result = SWCanvas.fonts.has({ family: 'NonexistentFont', size: 99 });
    assertEquals(result, false);
});
