import React, { useMemo, useState } from 'react';
import { Ban, Check, Plus } from 'lucide-react';
import type { Style } from '@dicebear/core';
import type { AvatarConfig, AvatarOptions } from '../../../utils/avatarConfig';
import {
  ComponentPreview,
  DEFAULT_PRESET,
  NEXT_TAG_STATE,
  addColor,
  capitalCase,
  colorMode,
  colorPalette,
  componentMode,
  hasColorSeedSetup,
  hasComponentSeedSetup,
  letSeedPickComponent,
  pickColor,
  pickNoColor,
  pickNoVariant,
  pickVariant,
  pickedVariant,
  groupTagsByCategory,
  normalizeHex,
  probabilityOf,
  selectAllVariants,
  selectNoVariants,
  selectedColors,
  selectedVariants,
  setOption,
  setTagState,
  soloVariant,
  tagState,
  toggleColor,
  toggleVariant,
  type ColorInfo,
  type ComponentInfo,
  type StylePreset,
  type TagState,
} from '../../../utils/avatarEngine';
import { AvatarImage } from '../../common/Avatar';
import { CHECKERBOARD_STYLE, FieldLabel, RangeField, Segmented, WhenVisible, useRovingGrid } from './AvatarControls';

type Commit = (options: AvatarOptions, coalesceKey?: string) => void;

const help = 'text-[11px] leading-relaxed text-zinc-500';

// ---------------------------------------------------------------------------

export const PresetSection: React.FC<{
  config: AvatarConfig;
  presets: StylePreset[];
  activeId: string | undefined;
  onApply: (preset: StylePreset) => void;
}> = ({ config, presets, activeId, onApply }) => (
  <div className="space-y-2">
    <p className={help}>A preset replaces every option except the seed.</p>
    <div className="-mx-3 border-t border-zinc-800/80">
      {[DEFAULT_PRESET, ...presets].map((preset) => {
        const active = preset.id === activeId;
        return (
          <button
            key={preset.id}
            type="button"
            onClick={() => onApply(preset)}
            aria-pressed={active}
            title={preset.description || preset.summary}
            className={`w-full flex items-center gap-2.5 px-3 py-1.5 text-left border-b border-zinc-800/80 transition ${
              active ? 'bg-zinc-800/80' : 'hover:bg-zinc-900'
            }`}
          >
            <WhenVisible className="w-8 h-8 flex-shrink-0 rounded-full overflow-hidden" placeholder={<span className="block w-8 h-8 bg-zinc-800" />}>
              <span className="block w-8 h-8 rounded-full overflow-hidden" style={CHECKERBOARD_STYLE}>
                <AvatarImage
                  config={{ style: config.style, options: { ...preset.options, seed: config.options.seed } }}
                  className="w-8 h-8"
                />
              </span>
            </WhenVisible>
            <span className="min-w-0 flex-1">
              <span className={`block text-xs font-medium truncate ${active ? 'text-zinc-100' : 'text-zinc-200'}`}>
                {preset.name}
              </span>
              <span className="block text-[11px] text-zinc-500 truncate">{preset.summary}</span>
            </span>
            {active && <Check size={13} className="text-primary flex-shrink-0" />}
          </button>
        );
      })}
    </div>
  </div>
);

// ---------------------------------------------------------------------------

const FLIP_OPTIONS = [
  { value: 'none', label: 'None' },
  { value: 'horizontal', label: 'Horiz.' },
  { value: 'vertical', label: 'Vert.' },
  { value: 'both', label: 'Both' },
] as const;

const num = (v: unknown, fallback: number) => (typeof v === 'number' ? v : Array.isArray(v) && typeof v[0] === 'number' ? v[0] : fallback);

export const CanvasSection: React.FC<{ options: AvatarOptions; onCommit: Commit }> = ({ options, onCommit }) => {
  const flip = (typeof options.flip === 'string' ? options.flip : Array.isArray(options.flip) ? options.flip[0] : 'none') as string;
  const range = (
    key: string,
    label: string,
    min: number,
    max: number,
    step: number,
    fallback: number,
    format: (v: number) => string
  ) => (
    <RangeField
      label={label}
      min={min}
      max={max}
      step={step}
      value={num(options[key], fallback)}
      format={format}
      isSet={key in options}
      onChange={(v, k) => onCommit(setOption(options, key, v === fallback ? undefined : v), k)}
      onReset={() => onCommit(setOption(options, key, undefined))}
    />
  );
  return (
    <div className="space-y-4">
      <div className="space-y-1">
        <FieldLabel
          label="Flip"
          onReset={'flip' in options ? () => onCommit(setOption(options, 'flip', undefined)) : undefined}
        />
        <Segmented
          ariaLabel="Flip"
          value={flip}
          options={FLIP_OPTIONS.map((o) => ({ ...o }))}
          onChange={(v) => onCommit(setOption(options, 'flip', v === 'none' ? undefined : v))}
        />
      </div>
      {range('rotate', 'Rotate', -180, 180, 1, 0, (v) => `${v}°`)}
      {range('scale', 'Scale', 0.2, 2, 0.05, 1, (v) => `${Math.round(v * 100)}%`)}
      {range('borderRadius', 'Corner radius', 0, 50, 1, 0, (v) => `${v}%`)}
      {range('translateX', 'Offset X', -50, 50, 1, 0, (v) => `${v}%`)}
      {range('translateY', 'Offset Y', -50, 50, 1, 0, (v) => `${v}%`)}
    </div>
  );
};

// ---------------------------------------------------------------------------

type PickView = 'pick' | 'seed';

const VIEW_OPTIONS: { value: PickView; label: string }[] = [
  { value: 'pick', label: 'Pick one' },
  { value: 'seed', label: 'Seed picks' },
];

const VARIANT_COLUMNS = 4;
const NONE = '__none';

const SelectedBadge = () => (
  <span className="absolute top-1 right-1 w-3 h-3 rounded-full bg-primary text-white flex items-center justify-center">
    <Check size={8} strokeWidth={3} />
  </span>
);

export const ComponentSection: React.FC<{
  style: Style;
  comp: ComponentInfo;
  options: AvatarOptions;
  hasColor: boolean;
  /** The variant the seed drew, or null when the part is absent. */
  drawn: string | null;
  onCommit: Commit;
}> = ({ style, comp, options, hasColor, drawn, onCommit }) => {
  const [view, setView] = useState<PickView>(() => (hasComponentSeedSetup(comp, options) ? 'seed' : 'pick'));
  const preview = useMemo(() => new ComponentPreview(style), [style]);
  const colorOptions = useMemo(
    () => Object.fromEntries(Object.entries(options).filter(([k]) => k.endsWith('Color'))),
    [options]
  );
  const thumb = (variant: string) => (
    <WhenVisible className="w-full h-full flex items-center justify-center">
      <img
        src={preview.toDataUri(comp.name, variant, colorOptions)}
        alt=""
        draggable={false}
        className="w-4/5 h-4/5 object-contain"
      />
    </WhenVisible>
  );

  return (
    <div className="space-y-4">
      <Segmented ariaLabel="How this part is chosen" value={view} options={VIEW_OPTIONS} onChange={setView} />
      {view === 'pick' ? (
        <ComponentPickView comp={comp} options={options} drawn={drawn} thumb={thumb} onCommit={onCommit} />
      ) : (
        <ComponentSeedView comp={comp} options={options} thumb={thumb} onCommit={onCommit} />
      )}
      {hasColor && <p className={help}>Its color is an entry of its own, under Colors.</p>}
    </div>
  );
};

const ComponentPickView: React.FC<{
  comp: ComponentInfo;
  options: AvatarOptions;
  drawn: string | null;
  thumb: (variant: string) => React.ReactNode;
  onCommit: Commit;
}> = ({ comp, options, drawn, thumb, onCommit }) => {
  const tiles = useMemo(() => [...(comp.hasProbability ? [NONE] : []), ...comp.variants], [comp]);
  const mode = componentMode(comp, options);
  const picked = mode === 'none' ? NONE : pickedVariant(comp, options);
  const pickedIndex = picked ? tiles.indexOf(picked) : -1;
  const drawnIndex = mode === 'seed' ? tiles.indexOf(drawn ?? NONE) : -1;

  const pick = (tile: string, coalesceKey?: string) =>
    onCommit(tile === NONE ? pickNoVariant(comp, options) : pickVariant(comp, options, tile), coalesceKey);

  const { onKeyDown, tileProps } = useRovingGrid({
    count: tiles.length,
    columns: VARIANT_COLUMNS,
    activeIndex: pickedIndex >= 0 ? pickedIndex : drawnIndex,
    onMove: (i) => pick(tiles[i], `pick:${comp.name}`),
  });

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between min-h-5 gap-2 text-[11px]">
        <span className="text-zinc-400">
          {mode === 'seed' ? 'The seed chooses. Pick one to lock it.' : mode === 'none' ? 'Hidden on every seed.' : 'Shown on every seed.'}
        </span>
        {mode !== 'seed' && (
          <button
            type="button"
            onClick={() => onCommit(letSeedPickComponent(comp, options))}
            className="h-5 px-1.5 flex-shrink-0 rounded-[3px] border border-zinc-800 text-[10px] text-zinc-300 hover:bg-zinc-800"
          >
            Let the seed pick
          </button>
        )}
      </div>
      <div
        role="radiogroup"
        aria-label={`${capitalCase(comp.name)} variant`}
        onKeyDown={onKeyDown}
        className="grid grid-cols-4 gap-px bg-zinc-800 border border-zinc-800 rounded-[3px] overflow-hidden"
      >
        {tiles.map((tile, i) => {
          const on = i === pickedIndex;
          const isDrawn = i === drawnIndex;
          const label = tile === NONE ? 'None' : capitalCase(tile);
          return (
            <button
              key={tile}
              type="button"
              role="radio"
              aria-checked={on}
              aria-label={isDrawn ? `${label} (drawn by the seed)` : label}
              title={isDrawn ? `${label} · drawn by the seed` : label}
              onClick={() => pick(tile)}
              {...tileProps(i)}
              className={`relative aspect-square flex items-center justify-center transition focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary ${
                on ? 'bg-zinc-800' : 'bg-zinc-950 hover:bg-zinc-900'
              } ${isDrawn ? 'ring-1 ring-inset ring-zinc-400' : ''}`}
            >
              {tile === NONE ? (
                <span className="flex flex-col items-center gap-1 text-zinc-500">
                  <Ban size={16} />
                  <span className="text-[10px]">None</span>
                </span>
              ) : (
                thumb(tile)
              )}
              {on && <SelectedBadge />}
            </button>
          );
        })}
      </div>
      <p className={help}>Arrow keys move the pick, Home and End jump to the ends.</p>
    </div>
  );
};

const ComponentSeedView: React.FC<{
  comp: ComponentInfo;
  options: AvatarOptions;
  thumb: (variant: string) => React.ReactNode;
  onCommit: Commit;
}> = ({ comp, options, thumb, onCommit }) => {
  const selected = selectedVariants(comp, options);
  const probabilityKey = `${comp.name}Probability`;
  const variantKey = `${comp.name}Variant`;
  const { onKeyDown, tileProps } = useRovingGrid({
    count: comp.variants.length,
    columns: VARIANT_COLUMNS,
    activeIndex: comp.variants.indexOf(selected[0]),
  });

  return (
    <>
      {comp.hasProbability && (
        <RangeField
          label="Probability"
          min={0}
          max={100}
          value={probabilityOf(comp, options)}
          format={(v) => `${v}%`}
          isSet={probabilityKey in options}
          onChange={(v, k) => onCommit(setOption(options, probabilityKey, v), k)}
          onReset={() => onCommit(setOption(options, probabilityKey, undefined))}
        />
      )}

      <div className="space-y-1.5">
        <div className="flex items-center justify-between h-5 text-[11px] text-zinc-400">
          <span>
            Variants <span className="font-mono tabular-nums text-zinc-500">{selected.length}/{comp.variants.length}</span>
          </span>
          <span className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => onCommit(selectAllVariants(comp, options))}
              disabled={!(variantKey in options)}
              className="h-5 px-1.5 rounded-[3px] border border-zinc-800 text-[10px] text-zinc-300 hover:bg-zinc-800 disabled:opacity-40"
            >
              All
            </button>
            <button
              type="button"
              onClick={() => onCommit(selectNoVariants(comp, options))}
              disabled={selected.length === 0}
              className="h-5 px-1.5 rounded-[3px] border border-zinc-800 text-[10px] text-zinc-300 hover:bg-zinc-800 disabled:opacity-40"
            >
              None
            </button>
          </span>
        </div>
        <div
          role="group"
          aria-label={`${capitalCase(comp.name)} variants the seed may use`}
          onKeyDown={onKeyDown}
          className="grid grid-cols-4 gap-px bg-zinc-800 border border-zinc-800 rounded-[3px] overflow-hidden"
        >
          {comp.variants.map((variant, i) => {
            const on = selected.includes(variant);
            return (
              <button
                key={variant}
                type="button"
                aria-pressed={on}
                aria-label={capitalCase(variant)}
                title={`${capitalCase(variant)} · click to toggle, double-click to use only this`}
                onClick={() => onCommit(toggleVariant(comp, options, variant))}
                onDoubleClick={() => onCommit(soloVariant(comp, options, variant))}
                {...tileProps(i)}
                className={`relative aspect-square flex items-center justify-center transition focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary ${
                  on ? 'bg-zinc-900' : 'bg-zinc-950 opacity-35 hover:opacity-70'
                }`}
              >
                {thumb(variant)}
                {on && <SelectedBadge />}
              </button>
            );
          })}
        </div>
        <p className={help}>The seed picks among the selected variants. Arrow keys move, Space toggles.</p>
      </div>
    </>
  );
};

// ---------------------------------------------------------------------------

const FILL_OPTIONS = [
  { value: 'solid', label: 'Solid' },
  { value: 'linear', label: 'Linear' },
  { value: 'radial', label: 'Radial' },
];
const ORDER_OPTIONS = [
  { value: 'random', label: 'Random' },
  { value: 'fixed', label: 'Fixed' },
];

/** Hex input with a native picker; submits a normalized hex. */
const CustomColorForm: React.FC<{ onSubmit: (hex: string) => void; label: string }> = ({ onSubmit, label }) => {
  const [draft, setDraft] = useState('');
  const draftHex = normalizeHex(draft);
  return (
    <form
      className="flex items-center gap-1.5 pt-1"
      onSubmit={(e) => {
        e.preventDefault();
        if (!draftHex) return;
        onSubmit(draftHex);
        setDraft('');
      }}
    >
      <label
        className="relative w-6 h-6 flex-shrink-0 rounded-[3px] border border-zinc-700 overflow-hidden cursor-pointer"
        style={{ backgroundColor: draftHex ? `#${draftHex}` : undefined }}
        title="Pick a color"
      >
        <input
          type="color"
          value={draftHex ? `#${draftHex.slice(0, 6)}` : '#2563eb'}
          onChange={(e) => setDraft(e.target.value.slice(1))}
          className="absolute inset-0 opacity-0 cursor-pointer"
          aria-label="Pick a color"
        />
      </label>
      <input
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        placeholder="Hex, e.g. b6e3f4"
        spellCheck={false}
        aria-label="Hex color"
        className="flex-1 min-w-0 h-6 bg-zinc-950 border border-zinc-800 rounded-[3px] px-2 text-xs font-mono text-zinc-100 placeholder-zinc-600 focus:outline-none focus:border-zinc-600"
      />
      <button
        type="submit"
        disabled={!draftHex}
        className="h-6 px-2 inline-flex items-center gap-1 rounded-[3px] border border-zinc-800 text-[11px] text-zinc-300 hover:bg-zinc-800 disabled:opacity-40"
      >
        <Plus size={11} /> {label}
      </button>
    </form>
  );
};

const swatchCls = (on: boolean) =>
  `relative w-7 h-7 rounded-[3px] border transition focus:outline-none focus-visible:ring-2 focus-visible:ring-primary ${
    on ? 'border-zinc-100' : 'border-zinc-700 hover:border-zinc-400'
  }`;

const SwatchBadge = () => (
  <span className="absolute -top-1 -right-1 w-3 h-3 rounded-full bg-primary text-white flex items-center justify-center">
    <Check size={8} strokeWidth={3} />
  </span>
);

export const ColorSection: React.FC<{
  color: ColorInfo;
  options: AvatarOptions;
  /** The color the seed drew (no `#`), or null. */
  drawn: string | null;
  onCommit: Commit;
}> = ({ color, options, drawn, onCommit }) => {
  const [view, setView] = useState<PickView>(() => (hasColorSeedSetup(color, options) ? 'seed' : 'pick'));
  return (
    <div className="space-y-4">
      <Segmented ariaLabel="How this color is chosen" value={view} options={VIEW_OPTIONS} onChange={setView} />
      {view === 'pick' ? (
        <ColorPickView color={color} options={options} drawn={drawn} onCommit={onCommit} />
      ) : (
        <ColorSeedView color={color} options={options} onCommit={onCommit} />
      )}
    </div>
  );
};

const ColorPickView: React.FC<{
  color: ColorInfo;
  options: AvatarOptions;
  drawn: string | null;
  onCommit: Commit;
}> = ({ color, options, drawn, onCommit }) => {
  // "None" only where an empty list means something: a transparent background.
  const offerNone = color.name === 'background';
  const palette = colorPalette(color, options);
  const tiles = useMemo(() => [...(offerNone ? [NONE] : []), ...palette], [offerNone, palette]);
  const mode = colorMode(color, options);
  const picked = mode === 'none' ? (offerNone ? NONE : null) : mode === 'single' ? selectedColors(color, options)[0] : null;
  const pickedIndex = picked ? tiles.indexOf(picked) : -1;
  const drawnIndex = mode === 'seed' && drawn ? tiles.indexOf(drawn) : -1;

  const pick = (tile: string, coalesceKey?: string) =>
    onCommit(tile === NONE ? pickNoColor(color, options) : pickColor(color, options, tile), coalesceKey);

  const { onKeyDown, tileProps } = useRovingGrid({
    count: tiles.length,
    columns: 1,
    activeIndex: pickedIndex >= 0 ? pickedIndex : drawnIndex,
    onMove: (i) => pick(tiles[i], `pick:${color.key}`),
  });

  return (
    <div className="space-y-1.5">
      <p className="text-[11px] text-zinc-400">
        {mode === 'seed' ? 'The seed chooses among several colors. Pick one to lock it.' : 'One color on every seed.'}
      </p>
      <div role="radiogroup" aria-label={`${capitalCase(color.name)} color`} onKeyDown={onKeyDown} className="flex flex-wrap gap-1.5">
        {tiles.map((tile, i) => {
          const on = i === pickedIndex;
          const isDrawn = i === drawnIndex;
          if (tile === NONE) {
            return (
              <button
                key={tile}
                type="button"
                role="radio"
                aria-checked={on}
                aria-label="None (transparent)"
                title="None (transparent)"
                onClick={() => pick(tile)}
                {...tileProps(i)}
                className={`${swatchCls(on)} flex items-center justify-center text-zinc-500`}
                style={CHECKERBOARD_STYLE}
              >
                <Ban size={13} />
                {on && <SwatchBadge />}
              </button>
            );
          }
          return (
            <button
              key={tile}
              type="button"
              role="radio"
              aria-checked={on}
              aria-label={`#${tile}${isDrawn ? ' (drawn by the seed)' : ''}`}
              title={`#${tile}${isDrawn ? ' · drawn by the seed' : ''}`}
              onClick={() => pick(tile)}
              {...tileProps(i)}
              className={`${swatchCls(on)} ${isDrawn ? 'ring-1 ring-offset-1 ring-offset-zinc-950 ring-zinc-400' : ''}`}
              style={{ backgroundColor: `#${tile}` }}
            >
              {on && <SwatchBadge />}
            </button>
          );
        })}
      </div>
      <CustomColorForm label="Use" onSubmit={(hex) => onCommit(pickColor(color, options, hex))} />
      <p className={help}>Arrow keys move the pick.</p>
    </div>
  );
};

const ColorSeedView: React.FC<{ color: ColorInfo; options: AvatarOptions; onCommit: Commit }> = ({
  color,
  options,
  onCommit,
}) => {
  const selected = selectedColors(color, options);
  const palette = colorPalette(color, options);
  const fillKey = `${color.key}Fill`;
  const orderKey = `${color.key}Order`;
  const fillRaw = options[fillKey];
  const fill = (Array.isArray(fillRaw) ? fillRaw[0] : typeof fillRaw === 'string' ? fillRaw : 'solid') as string;
  const order = (typeof options[orderKey] === 'string' ? options[orderKey] : 'random') as string;
  const { onKeyDown, tileProps } = useRovingGrid({
    count: palette.length,
    columns: 1,
    activeIndex: palette.indexOf(selected[0]),
  });

  return (
    <>
      <div className="space-y-1.5">
        <div className="flex items-center justify-between h-5 text-[11px] text-zinc-400">
          <span>
            Colors the seed may use <span className="font-mono tabular-nums text-zinc-500">{selected.length}</span>
          </span>
          {selected.length > 0 && (
            <button
              type="button"
              onClick={() => onCommit(setOption(options, color.key, []))}
              className="h-5 px-1.5 rounded-[3px] border border-zinc-800 text-[10px] text-zinc-300 hover:bg-zinc-800"
            >
              None
            </button>
          )}
        </div>
        {palette.length === 0 ? (
          <p className={help}>
            {color.name === 'background' ? 'Transparent. Add a color to fill the background.' : 'No colors yet.'}
          </p>
        ) : (
          <div role="group" aria-label={`${capitalCase(color.name)} colors`} onKeyDown={onKeyDown} className="flex flex-wrap gap-1.5">
            {palette.map((hex, i) => {
              const on = selected.includes(hex);
              return (
                <button
                  key={hex}
                  type="button"
                  aria-pressed={on}
                  aria-label={`#${hex}`}
                  title={`#${hex}`}
                  onClick={() => onCommit(toggleColor(color, options, hex))}
                  {...tileProps(i)}
                  className={`${swatchCls(on)} ${on ? '' : 'opacity-40 hover:opacity-80'}`}
                  style={{ backgroundColor: `#${hex}` }}
                >
                  {on && <SwatchBadge />}
                </button>
              );
            })}
          </div>
        )}
        <CustomColorForm label="Add" onSubmit={(hex) => onCommit(addColor(color, options, hex))} />
      </div>

      {color.hasFill && (
        <div className="space-y-1">
          <FieldLabel label="Fill" onReset={fillKey in options ? () => onCommit(setOption(options, fillKey, undefined)) : undefined} />
          <Segmented
            ariaLabel="Fill"
            value={fill}
            options={FILL_OPTIONS}
            onChange={(v) => {
              let next = setOption(options, fillKey, v === 'solid' ? undefined : [v]);
              if (v === 'solid') next = setOption(next, orderKey, undefined);
              onCommit(next);
            }}
          />
          {fill !== 'solid' && selected.length < 2 && <p className={help}>A gradient needs at least two colors.</p>}
        </div>
      )}

      {color.hasOrder && fill !== 'solid' && (
        <div className="space-y-1">
          <FieldLabel label="Color order" />
          <Segmented
            ariaLabel="Color order"
            value={order}
            options={ORDER_OPTIONS}
            onChange={(v) => onCommit(setOption(options, orderKey, v === 'random' ? undefined : v))}
          />
        </div>
      )}
    </>
  );
};

// ---------------------------------------------------------------------------

const TAG_STATE_STYLE: Record<TagState, string> = {
  neutral: 'border-zinc-800 text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900',
  allow: 'border-primary-border bg-primary-subtle text-zinc-100',
  disallow: 'border-zinc-700 bg-zinc-900 text-zinc-500 line-through',
};

export const TagsSection: React.FC<{ tags: string[]; options: AvatarOptions; onCommit: Commit }> = ({
  tags,
  options,
  onCommit,
}) => {
  const groups = useMemo(() => groupTagsByCategory(tags), [tags]);
  return (
    <div className="space-y-3">
      <p className={help}>
        Allow keeps only matching variants, disallow drops them. A component with variants chosen by hand ignores the
        filter.
      </p>
      <div className="-mx-3 border-t border-zinc-800/80">
        {groups.map((group) => {
          const bare = tagState(options, group.category);
          return (
            <div key={group.category} className="px-3 py-2 border-b border-zinc-800/80 space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs text-zinc-200">{group.label}</span>
                <div className="w-44">
                  <Segmented
                    ariaLabel={group.label}
                    value={bare}
                    options={[
                      { value: 'neutral', label: 'Any' },
                      { value: 'allow', label: 'Allow' },
                      { value: 'disallow', label: 'Disallow' },
                    ]}
                    onChange={(s) => onCommit(setTagState(options, group.category, s, true))}
                  />
                </div>
              </div>
              {group.tags.length > 0 && (
                <div className="flex flex-wrap gap-1">
                  {group.tags.map((tag) => {
                    const state = tagState(options, tag.token);
                    return (
                      <button
                        key={tag.token}
                        type="button"
                        disabled={bare === 'disallow'}
                        title={`${tag.label}: ${state === 'neutral' ? 'click to allow' : state === 'allow' ? 'allowed, click to disallow' : 'disallowed, click to clear'}`}
                        onClick={() => onCommit(setTagState(options, tag.token, NEXT_TAG_STATE[state]))}
                        className={`h-5 px-1.5 rounded-[3px] border text-[11px] transition disabled:opacity-40 ${TAG_STATE_STYLE[state]}`}
                      >
                        {state === 'disallow' ? '!' : ''}
                        {tag.label}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
};
