import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultAppearance, palettes, parseAppearance, validPalette } from '../../src/project/appearance.js';

test('built-in dark themes and existing custom palettes remain valid', () => {
  for (const palette of Object.values(palettes)) assert.ok(validPalette(palette));
  const custom = { canvas: '#161819', surface: '#1e2122', inset: '#272c2d', accent: '#a0cec1' };
  const saved = { ...defaultAppearance, title: 'Workshop', theme: 'Custom', custom };
  assert.deepEqual(parseAppearance(saved), saved);
});

test('custom palettes reject light surfaces and low-contrast accents', () => {
  for (const role of ['canvas', 'surface', 'inset'] as const) {
    const custom = { ...palettes.Foundry, [role]: '#ffffff' };
    assert.equal(validPalette(custom), false);
    assert.throws(() => parseAppearance({ ...defaultAppearance, theme: 'Custom', custom }), /dark palette/);
  }
  assert.equal(validPalette({ ...palettes.Foundry, accent: palettes.Foundry.inset }), false);
});
