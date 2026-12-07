import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readdirSync, readFileSync } from 'node:fs';
import { Avatar, Style } from '@dicebear/core';
import {
  parseAvatarConfig,
  serializeAvatarConfig,
  DEFAULT_AVATAR_STYLE,
  MAX_AVATAR_CONFIG_BYTES,
} from './avatarConfig.ts';
import { AVATAR_STYLE_CATALOG, AVATAR_STYLE_IDS, AVATAR_STYLE_LOADERS } from './avatarStyleCatalog.ts';
import {
  ComponentPreview,
  activeCount,
  alternateSeeds,
  applyPreset,
  capitalCase,
  colorCount,
  combinationCount,
  deriveColors,
  deriveComponents,
  deriveGeneralEntries,
  describeStyle,
  findActivePreset,
  groupTagsByCategory,
  isComponentHidden,
  isEntryChanged,
  normalizeHex,
  renderAvatarSvg,
  resetEntry,
  sanitizeOptions,
  selectNoVariants,
  selectedVariants,
  setTagState,
  soloVariant,
  styleTags,
  tagState,
  toggleColor,
  toggleComponentHidden,
  toggleVariant,
  DEFAULT_PRESET,
  colorMode,
  componentMode,
  componentSummary,
  gridMove,
  hasColorSeedSetup,
  hasComponentSeedSetup,
  letSeedPickComponent,
  listMove,
  pickColor,
  pickNoColor,
  pickNoVariant,
  pickVariant,
  pickedVariant,
  resolvePicks,
  type StylePreset,
} from './avatarEngine.ts';
import { createHistory, pushHistory, redoHistory, undoHistory, canUndo, canRedo } from './avatarHistory.ts';

const require = createRequire(import.meta.url);
const loadStyle = (id: string) => new Style(require(`@dicebear/styles/${id}.json`));
const lorelei = loadStyle('lorelei');

// --- catalog ---------------------------------------------------------------

test('catalog: covers every style shipped by @dicebear/styles 11 with a loader and license', () => {
  assert.equal(AVATAR_STYLE_CATALOG.length, 69);
  for (const id of ['lorelei', 'bottts', 'bears', 'cats', 'dogs', 'gaze-3d', 'jonna', 'skyline']) {
    assert.ok(AVATAR_STYLE_IDS.includes(id), id);
    assert.equal(typeof AVATAR_STYLE_LOADERS[id], 'function');
  }
  const lore = AVATAR_STYLE_CATALOG.find((s) => s.id === 'lorelei')!;
  assert.equal(lore.creator, 'Lisa Wischofsky');
  assert.equal(lore.license, 'CC0 1.0');
  assert.equal(lore.category, 'Characters');
  assert.equal(AVATAR_STYLE_CATALOG.find((s) => s.id === 'identicon')!.category, 'Minimalist');
});

// --- config ----------------------------------------------------------------

test('parseAvatarConfig: empty or garbage yields the default avatar', () => {
  for (const raw of [null, undefined, '', '   ', '{nope', '{"v":1,"style":"not-a-style","options":{}}']) {
    assert.deepEqual(parseAvatarConfig(raw), { style: DEFAULT_AVATAR_STYLE, options: { seed: 'api-lab' } });
  }
});

test('avatar config round-trips through JSON and drops undefined', () => {
  const raw = serializeAvatarConfig({
    style: 'lorelei',
    options: { seed: 'Felix', hairColor: ['b5552b'], beardProbability: 0, flip: undefined },
  });
  assert.equal(raw, '{"v":1,"style":"lorelei","options":{"seed":"Felix","hairColor":["b5552b"],"beardProbability":0}}');
  assert.deepEqual(parseAvatarConfig(raw), {
    style: 'lorelei',
    options: { seed: 'Felix', hairColor: ['b5552b'], beardProbability: 0 },
  });
});

test('parseAvatarConfig: rejects newer versions and oversized payloads', () => {
  assert.equal(parseAvatarConfig('{"v":2,"style":"lorelei","options":{"seed":"x"}}').style, DEFAULT_AVATAR_STYLE);
  const big = JSON.stringify({ v: 1, style: 'lorelei', options: { seed: 'x'.repeat(MAX_AVATAR_CONFIG_BYTES) } });
  assert.equal(parseAvatarConfig(big).style, DEFAULT_AVATAR_STYLE);
});

test('parseAvatarConfig: migrates legacy style:seed?query strings', () => {
  const cfg = parseAvatarConfig('lorelei:Felix?backgroundColor=b6e3f4&radius=20&flip=true&rotate=90&scale=120&hair=variant12');
  assert.deepEqual(cfg, {
    style: 'lorelei',
    options: {
      backgroundColor: ['b6e3f4'],
      borderRadius: 20,
      flip: 'horizontal',
      rotate: 90,
      scale: 1.2,
      hairVariant: ['variant12'],
      seed: 'Felix',
    },
  });
  assert.deepEqual(parseAvatarConfig('bottts:api-lab'), { style: 'bottts', options: { seed: 'api-lab' } });
  assert.deepEqual(parseAvatarConfig('Just A Seed'), { style: 'lorelei', options: { seed: 'Just A Seed' } });
});

test('parseAvatarConfig: migrates DiceBear HTTP API URLs', () => {
  const cfg = parseAvatarConfig(
    'https://api.dicebear.com/10.x/bottts/svg?seed=Felix&mouthVariant=bite,diagram&topProbability=100&borderRadius=30&scale=1.15'
  );
  assert.deepEqual(cfg, {
    style: 'bottts',
    options: { borderRadius: 30, scale: 1.15, mouthVariant: ['bite', 'diagram'], topProbability: 100, seed: 'Felix' },
  });
});

// --- entries ---------------------------------------------------------------

test('deriveComponents: lorelei components and counts come from the style itself', () => {
  const comps = deriveComponents(lorelei);
  const byName = Object.fromEntries(comps.map((c) => [c.name, c.variants.length]));
  assert.equal(byName.beard, 2);
  assert.equal(byName.earrings, 3);
  assert.equal(byName.eyes, 24);
  assert.equal(byName.hair, 48);
  assert.equal(byName.eyebrows, 13);
  assert.deepEqual(
    comps.map((c) => c.name),
    [...comps.map((c) => c.name)].sort((a, b) => a.localeCompare(b))
  );
  assert.ok(comps.every((c) => c.hasProbability));
});

test('deriveColors: background first, defaults without #', () => {
  const colors = deriveColors(lorelei);
  assert.equal(colors[0].name, 'background');
  assert.deepEqual(colors[0].defaultValues, []);
  const hair = colors.find((c) => c.name === 'hair')!;
  assert.deepEqual(hair.defaultValues, ['000000']);
  assert.equal(colorCount(hair, {}), '1/1');
  assert.equal(colorCount(colors[0], {}), 'none');
});

test('deriveGeneralEntries: presets and tags only where the style offers them', () => {
  const d = describeStyle(lorelei);
  assert.deepEqual(deriveGeneralEntries(d, true).map((e) => e.id), ['presets', 'canvas', 'tags']);
  assert.deepEqual(deriveGeneralEntries(describeStyle(loadStyle('identicon')), false).map((e) => e.id), ['canvas']);
  assert.ok(styleTags(d).length > 0);
});

test('capitalCase', () => {
  assert.equal(capitalCase('hairAccessories'), 'Hair Accessories');
  assert.equal(capitalCase('background'), 'Background');
});

// --- editing ---------------------------------------------------------------

test('variant selection: toggle, solo, none, and back to all', () => {
  const beard = deriveComponents(lorelei).find((c) => c.name === 'beard')!;
  let o = toggleVariant(beard, {}, 'variant01');
  assert.deepEqual(o.beardVariant, ['variant02']);
  assert.equal(activeCount(beard, o), 1);
  o = toggleVariant(beard, o, 'variant01');
  assert.ok(!('beardVariant' in o), 'selecting every variant clears the key');
  assert.deepEqual(soloVariant(beard, {}, 'variant02').beardVariant, ['variant02']);
  assert.deepEqual(selectNoVariants(beard, {}).beardVariant, []);
  assert.deepEqual(selectedVariants(beard, { beardVariant: { variant01: 0, variant02: 3 } }), ['variant02']);
});

test('hide toggle sets probability 0 and back', () => {
  const beard = deriveComponents(lorelei).find((c) => c.name === 'beard')!;
  const hidden = toggleComponentHidden(beard, {});
  assert.equal(hidden.beardProbability, 0);
  assert.ok(isComponentHidden(beard, hidden));
  assert.deepEqual(toggleComponentHidden(beard, hidden), {});
});

test('color toggles fall back to defaults when they match', () => {
  const hair = deriveColors(lorelei).find((c) => c.name === 'hair')!;
  let o = toggleColor(hair, {}, 'b5552b');
  assert.deepEqual(o.hairColor, ['000000', 'b5552b']);
  o = toggleColor(hair, o, 'b5552b');
  assert.ok(!('hairColor' in o));
  assert.equal(normalizeHex('#ABC'), 'aabbcc');
  assert.equal(normalizeHex('zzz'), null);
});

test('entry change marks and reset', () => {
  const entry = { kind: 'component', name: 'beard' } as const;
  const o = { seed: 'x', beardProbability: 0, beardVariant: ['variant01'], hairColor: ['fff000'] };
  assert.ok(isEntryChanged(entry, o));
  assert.deepEqual(resetEntry(entry, o), { seed: 'x', hairColor: ['fff000'] });
  assert.ok(isEntryChanged({ kind: 'general', id: 'canvas' }, { rotate: 10 }));
});

test('tags cycle neutral -> allow -> disallow -> neutral', () => {
  let o = setTagState({}, 'mood:positive', 'allow');
  assert.equal(tagState(o, 'mood:positive'), 'allow');
  o = setTagState(o, 'mood:positive', 'disallow');
  assert.deepEqual(o.tags, ['!mood:positive']);
  o = setTagState(o, 'mood:positive', 'neutral');
  assert.ok(!('tags' in o));
  const groups = groupTagsByCategory(['hairLength', 'hairLength:short', 'hairLength:long', 'mood:positive']);
  assert.deepEqual(groups.map((g) => g.category), ['hairLength', 'mood']);
  assert.deepEqual(groups[0].tags.map((t) => t.label), ['Long', 'Short']);
});

// --- presets ---------------------------------------------------------------

const presetDir = new URL('../assets/avatar-presets/', import.meta.url);
const presetFiles = readdirSync(presetDir).filter((f) => f.endsWith('.json'));

test('presets: active preset detection ignores the seed and key order', () => {
  const presets: StylePreset[] = JSON.parse(readFileSync(new URL('lorelei.json', presetDir), 'utf8')).presets;
  assert.equal(findActivePreset(presets, { seed: 'Felix' }), DEFAULT_PRESET);
  const happy = presets.find((p) => p.id === 'happy')!;
  const applied = applyPreset(happy, { seed: 'Felix', beardProbability: 0 });
  assert.equal(applied.seed, 'Felix');
  assert.ok(!('beardProbability' in applied));
  const reordered = Object.fromEntries(Object.entries(applied).reverse());
  assert.equal(findActivePreset(presets, reordered)?.id, 'happy');
  assert.equal(findActivePreset(presets, { ...applied, rotate: 5 }), undefined);
});

test('presets: every vendored preset renders with core 11 options validation', () => {
  assert.ok(presetFiles.length >= 60);
  for (const file of presetFiles) {
    const id = file.replace(/\.json$/, '');
    assert.ok(AVATAR_STYLE_IDS.includes(id), `${id} has a style`);
    const style = loadStyle(id);
    const presets: StylePreset[] = JSON.parse(readFileSync(new URL(file, presetDir), 'utf8')).presets;
    for (const p of presets) {
      assert.doesNotThrow(() => new Avatar(style, { seed: 'Felix', ...p.options }).toString(), `${id}/${p.id}`);
    }
  }
});

// --- rendering ---------------------------------------------------------------

test('sanitizeOptions: drops unknown keys and stale variants instead of throwing', () => {
  const d = describeStyle(lorelei);
  const clean = sanitizeOptions(d, {
    seed: 'x',
    bogus: 1,
    hairVariant: ['nope'],
    eyesVariant: ['variant01', 'nope'],
    beardVariant: [],
    radius: 20,
  });
  assert.deepEqual(clean, { seed: 'x', eyesVariant: ['variant01'], beardVariant: [] });
});

test('renderAvatarSvg: deterministic, and survives invalid options', () => {
  const a = renderAvatarSvg(lorelei, { seed: 'Felix' });
  assert.ok(a.startsWith('<svg'));
  assert.equal(a, renderAvatarSvg(lorelei, { seed: 'Felix' }));
  assert.notEqual(a, renderAvatarSvg(lorelei, { seed: 'Aneka' }));
  assert.ok(renderAvatarSvg(lorelei, { seed: 'Felix', hairColor: ['zz'] }).startsWith('<svg'));
});

test('every style renders a legacy-migrated default avatar', () => {
  for (const id of AVATAR_STYLE_IDS) {
    const cfg = parseAvatarConfig(`${id}:Felix?radius=10&scale=110`);
    assert.ok(renderAvatarSvg(loadStyle(id), cfg.options).startsWith('<svg'), id);
  }
});

test('ComponentPreview: one data URI per variant, cached', () => {
  const preview = new ComponentPreview(lorelei);
  const a = preview.toDataUri('hair', 'variant01');
  assert.ok(a.startsWith('data:image/svg+xml'));
  assert.equal(preview.toDataUri('hair', 'variant01'), a);
  assert.notEqual(preview.toDataUri('hair', 'variant02'), a);
});

test('combinationCount shrinks as options narrow', () => {
  const all = combinationCount(lorelei, {});
  const beard = deriveComponents(lorelei).find((c) => c.name === 'beard')!;
  assert.ok(all > 1_000_000);
  assert.ok(combinationCount(lorelei, toggleComponentHidden(beard, {})) < all);
});

test('alternateSeeds: stable, distinct, excludes the current seed', () => {
  const a = alternateSeeds('Felix');
  assert.equal(a.length, 6);
  assert.equal(new Set(a).size, 6);
  assert.ok(!a.includes('Felix'));
  assert.deepEqual(alternateSeeds('Felix'), a);
});

// --- history -----------------------------------------------------------------

test('history: undo/redo and coalescing', () => {
  const c = (seed: string) => ({ style: 'lorelei', options: { seed } });
  let h = createHistory(c('a'));
  h = pushHistory(h, c('b'));
  h = pushHistory(h, c('bc'), 'seed');
  h = pushHistory(h, c('bcd'), 'seed');
  assert.equal(h.past.length, 2);
  h = undoHistory(h);
  assert.equal(h.present.options.seed, 'b');
  assert.ok(canRedo(h));
  h = redoHistory(h);
  assert.equal(h.present.options.seed, 'bcd');
  h = undoHistory(undoHistory(h));
  assert.equal(h.present.options.seed, 'a');
  assert.ok(!canUndo(h));
  assert.equal(pushHistory(h, c('a')), h, 'no-op edits are not steps');
});

// --- single pick -------------------------------------------------------------

test('single pick: a component locks to one variant, none, or back to the seed', () => {
  const comps = deriveComponents(lorelei);
  const hair = comps.find((c) => c.name === 'hair')!;
  const beard = comps.find((c) => c.name === 'beard')!;
  assert.ok(beard.defaultProbability < 100, 'beard is optional in lorelei');
  assert.equal(componentMode(hair, {}), 'seed');

  const hairPicked = pickVariant(hair, {}, 'variant12');
  assert.deepEqual(hairPicked, { hairVariant: ['variant12'] }, 'no probability needed for an always-on part');
  assert.equal(componentMode(hair, hairPicked), 'single');
  assert.equal(pickedVariant(hair, hairPicked), 'variant12');
  assert.equal(componentSummary(hair, hairPicked), 'Variant 12');

  const beardPicked = pickVariant(beard, { beardProbability: 0 }, 'variant02');
  assert.deepEqual(beardPicked, { beardVariant: ['variant02'], beardProbability: 100 });
  assert.equal(componentMode(beard, beardPicked), 'single');
  assert.ok(renderAvatarSvg(lorelei, { seed: 'a', ...beardPicked }) === renderAvatarSvg(lorelei, { seed: 'a', ...beardPicked }));

  const none = pickNoVariant(beard, beardPicked);
  assert.deepEqual(none, { beardProbability: 0 });
  assert.equal(componentMode(beard, none), 'none');
  assert.equal(componentSummary(beard, none), 'None');
  assert.deepEqual(letSeedPickComponent(beard, none), {});
});

test('single pick: a locked component draws the same variant on every seed', () => {
  const beard = deriveComponents(lorelei).find((c) => c.name === 'beard')!;
  const options = pickVariant(beard, {}, 'variant01');
  for (const seed of ['Felix', 'Aneka', 'Milo', 'Luna', 'x1', 'x2']) {
    assert.equal(resolvePicks(lorelei, { ...options, seed }).variants.beard, 'variant01', seed);
  }
  assert.equal(resolvePicks(lorelei, { ...pickNoVariant(beard, {}), seed: 'Felix' }).variants.beard, null);
});

test('single pick: seed-mode setups are recognised so the editor does not rewrite them', () => {
  const comps = deriveComponents(lorelei);
  const hair = comps.find((c) => c.name === 'hair')!;
  const beard = comps.find((c) => c.name === 'beard')!;
  assert.ok(hasComponentSeedSetup(hair, { hairVariant: ['variant01', 'variant02'] }));
  assert.ok(hasComponentSeedSetup(beard, { beardProbability: 40 }));
  assert.ok(!hasComponentSeedSetup(hair, {}));
  assert.ok(!hasComponentSeedSetup(hair, pickVariant(hair, {}, 'variant03')));
});

test('single pick: colors lock to one solid value or none', () => {
  const colors = deriveColors(lorelei);
  const hair = colors.find((c) => c.name === 'hair')!;
  const background = colors.find((c) => c.name === 'background')!;
  assert.equal(colorMode(hair, {}), 'single', 'one default color counts as a pick');
  assert.equal(colorMode(background, {}), 'none');

  const gradient = { hairColor: ['111111', '222222'], hairColorFill: ['linear'], hairColorOrder: 'fixed' };
  assert.equal(colorMode(hair, gradient), 'seed');
  assert.ok(hasColorSeedSetup(hair, gradient));
  assert.deepEqual(pickColor(hair, gradient, '#B5552B'), { hairColor: ['b5552b'] });
  assert.deepEqual(pickColor(hair, gradient, '000000'), {}, 'picking the default clears the key');
  assert.deepEqual(pickNoColor(background, { backgroundColor: ['ffffff'] }), { backgroundColor: [] });
  const untouched = { hairColor: ['123456'] };
  assert.equal(pickColor(hair, untouched, 'nope'), untouched, 'invalid hex is a no-op');
  assert.equal(resolvePicks(lorelei, { seed: 'x', ...pickColor(hair, {}, 'b5552b') }).colors.hair, 'b5552b');
});

test('gridMove: arrows, rows and edges', () => {
  // 10 tiles, 4 columns:  0 1 2 3 / 4 5 6 7 / 8 9
  assert.equal(gridMove(0, 'ArrowRight', 10, 4), 1);
  assert.equal(gridMove(0, 'ArrowLeft', 10, 4), 0);
  assert.equal(gridMove(1, 'ArrowDown', 10, 4), 5);
  assert.equal(gridMove(7, 'ArrowDown', 10, 4), 7, 'no tile below: stay');
  assert.equal(gridMove(9, 'ArrowUp', 10, 4), 5);
  assert.equal(gridMove(2, 'ArrowUp', 10, 4), 2);
  assert.equal(gridMove(9, 'ArrowRight', 10, 4), 9);
  assert.equal(gridMove(5, 'Home', 10, 4), 0);
  assert.equal(gridMove(5, 'End', 10, 4), 9);
  assert.equal(gridMove(-1, 'ArrowRight', 10, 4), 1, 'nothing selected starts from the first tile');
  assert.equal(gridMove(0, 'Enter', 10, 4), null);
  assert.equal(gridMove(0, 'ArrowRight', 0, 4), null);
});

test('listMove: up/down only', () => {
  assert.equal(listMove(2, 'ArrowDown', 5), 3);
  assert.equal(listMove(0, 'ArrowUp', 5), 0);
  assert.equal(listMove(4, 'ArrowDown', 5), 4);
  assert.equal(listMove(2, 'End', 5), 4);
  assert.equal(listMove(2, 'ArrowRight', 5), null);
});
