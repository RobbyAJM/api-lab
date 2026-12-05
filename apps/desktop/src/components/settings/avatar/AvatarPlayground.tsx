import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, Copy, Download, Eye, EyeOff, Image as ImageIcon, Redo2, RotateCcw, Shuffle, Undo2 } from 'lucide-react';
import { AvatarStylePicker, rememberRecentStyle } from './AvatarStylePicker';
import { CHECKERBOARD_STYLE, FieldReset } from './AvatarControls';
import { CanvasSection, ColorSection, ComponentSection, PresetSection, TagsSection } from './AvatarSections';
import { AvatarImage } from '../../common/Avatar';
import { useAvatarStyle } from '../../../hooks/useAvatar';
import {
  getSeed,
  parseAvatarConfig,
  serializeAvatarConfig,
  type AvatarConfig,
  type AvatarOptions,
} from '../../../utils/avatarConfig';
import { AVATAR_STYLE_CATALOG } from '../../../utils/avatarStyleCatalog';
import {
  componentSummary,
  listMove,
  resolvePicks,
  alternateSeeds,
  applyPreset,
  colorCount,
  combinationCount,
  deriveColors,
  deriveComponents,
  deriveGeneralEntries,
  describeStyle,
  entryKey,
  entryTitle,
  findActivePreset,
  isComponentHidden,
  isEntryChanged,
  randomSeed,
  renderAvatarSvg,
  resetEntry,
  styleTags,
  svgToDataUri,
  toggleComponentHidden,
  type PlaygroundEntry,
  type StylePreset,
} from '../../../utils/avatarEngine';
import { canRedo, canUndo, createHistory, pushHistory, redoHistory, undoHistory } from '../../../utils/avatarHistory';
import { loadStylePresets } from '../../../utils/avatarStyleLoader';
import { openExternalUrl } from '../../../utils/appUpdater';

interface AvatarPlaygroundProps {
  /** The avatar as stored on the user. */
  savedAvatar: string | null | undefined;
  name: string;
  onNameChange: (name: string) => void;
  nameDirty: boolean;
  saving: boolean;
  saveError: string | null;
  saveSuccess: boolean;
  onSave: (avatar: string) => void;
}

const iconBtn =
  'h-7 w-7 inline-flex items-center justify-center rounded-[3px] text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 transition disabled:opacity-30 disabled:hover:bg-transparent';

const isTypingTarget = (t: EventTarget | null) =>
  t instanceof HTMLElement && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable);

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function svgToPngBlob(svg: string, size: number): Promise<Blob> {
  const img = new Image();
  img.src = svgToDataUri(svg);
  await img.decode();
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas unavailable');
  ctx.drawImage(img, 0, 0, size, size);
  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('PNG export failed'))), 'image/png')
  );
}

export const AvatarPlayground: React.FC<AvatarPlaygroundProps> = ({
  savedAvatar,
  name,
  onNameChange,
  nameDirty,
  saving,
  saveError,
  saveSuccess,
  onSave,
}) => {
  const savedConfig = useMemo(() => parseAvatarConfig(savedAvatar), [savedAvatar]);
  const [history, setHistory] = useState(() => createHistory(savedConfig));
  const config = history.present;
  const options = config.options;
  const seed = getSeed(options);

  // A newly saved/loaded avatar from outside replaces the session, unless it is what we already show.
  const lastSaved = useRef(serializeAvatarConfig(savedConfig));
  useEffect(() => {
    const incoming = serializeAvatarConfig(savedConfig);
    if (incoming === lastSaved.current) return;
    lastSaved.current = incoming;
    setHistory((h) => (serializeAvatarConfig(h.present) === incoming ? h : createHistory(savedConfig)));
  }, [savedConfig]);

  const commit = useCallback((next: AvatarConfig, coalesceKey?: string) => {
    setHistory((h) => pushHistory(h, next, coalesceKey ?? null));
  }, []);
  const commitOptions = useCallback(
    (next: AvatarOptions, coalesceKey?: string) => commit({ style: config.style, options: { ...next, seed } }, coalesceKey),
    [commit, config.style, seed]
  );

  const style = useAvatarStyle(config.style);
  const info = AVATAR_STYLE_CATALOG.find((s) => s.id === config.style);

  const [presetState, setPresetState] = useState<{ style: string; presets: StylePreset[] } | null>(null);
  useEffect(() => {
    let alive = true;
    loadStylePresets(config.style).then((p) => alive && setPresetState({ style: config.style, presets: p }));
    return () => {
      alive = false;
    };
  }, [config.style]);
  const presetsReady = presetState?.style === config.style;
  const presets = useMemo(() => (presetsReady ? presetState!.presets : []), [presetsReady, presetState]);

  const descriptor = useMemo(() => (style ? describeStyle(style) : null), [style]);
  const components = useMemo(() => (style && descriptor ? deriveComponents(style, descriptor) : []), [style, descriptor]);
  const colors = useMemo(() => (style && descriptor ? deriveColors(style, descriptor) : []), [style, descriptor]);
  const tags = useMemo(() => (descriptor ? styleTags(descriptor) : []), [descriptor]);
  const general = useMemo(
    () => (descriptor ? deriveGeneralEntries(descriptor, presets.length > 0) : []),
    [descriptor, presets.length]
  );
  const generalLabels = useMemo(() => Object.fromEntries(general.map((g) => [g.id, g.label])), [general]);
  const activePreset = findActivePreset(presets, options);

  const [selected, setSelected] = useState<PlaygroundEntry>({ kind: 'general', id: 'presets' });
  // Keep the selection valid for the current style (once its presets are known).
  useEffect(() => {
    if (!descriptor || !presetsReady) return;
    const exists =
      selected.kind === 'general'
        ? general.some((g) => g.id === selected.id)
        : selected.kind === 'component'
        ? components.some((c) => c.name === selected.name)
        : colors.some((c) => c.name === selected.name);
    if (!exists && general[0]) setSelected({ kind: 'general', id: general[0].id });
  }, [descriptor, presetsReady, general, components, colors, selected]);

  const mainSvg = useMemo(() => (style ? renderAvatarSvg(style, options) : null), [style, options]);
  // What the seed drew, so "Pick one" can mark it before anything is locked.
  const drawn = useMemo(() => (style ? resolvePicks(style, options) : null), [style, options]);
  const combos = useMemo(() => (style ? combinationCount(style, options) : 0), [style, options]);
  const altSeeds = useMemo(() => alternateSeeds(seed, 6), [seed]);

  const isDirty = serializeAvatarConfig(config) !== serializeAvatarConfig(savedConfig) || nameDirty;
  const hasOptions = Object.keys(options).some((k) => k !== 'seed');

  // --- actions ---------------------------------------------------------------

  const setStyleId = (id: string) => {
    if (id === config.style) return;
    rememberRecentStyle(id);
    // Like the DiceBear playground: options belong to a style, the seed carries over.
    commit({ style: id, options: { seed } });
  };
  const setSeed = (next: string, coalesceKey?: string) =>
    commit({ style: config.style, options: { ...options, seed: next } }, coalesceKey);
  const shuffle = () => setSeed(randomSeed(seed));
  const undo = () => setHistory(undoHistory);
  const redo = () => setHistory(redoHistory);
  const resetAll = () => commit({ style: config.style, options: { seed } });

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || isTypingTarget(e.target)) return;
      const k = e.key.toLowerCase();
      if (k === 'z' && !e.shiftKey) {
        e.preventDefault();
        setHistory(undoHistory);
      } else if ((k === 'z' && e.shiftKey) || k === 'y') {
        e.preventDefault();
        setHistory(redoHistory);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const [copied, setCopied] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const fileBase = `${config.style}-${seed}`.replace(/[^\w.-]+/g, '_');
  const copySvg = async () => {
    if (!mainSvg) return;
    try {
      await navigator.clipboard.writeText(mainSvg);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      setExportError('Clipboard unavailable');
    }
  };
  const downloadSvg = () => mainSvg && downloadBlob(new Blob([mainSvg], { type: 'image/svg+xml' }), `${fileBase}.svg`);
  const downloadPng = async () => {
    if (!mainSvg) return;
    try {
      setExportError(null);
      downloadBlob(await svgToPngBlob(mainSvg, 512), `${fileBase}.png`);
    } catch (err: any) {
      setExportError(err?.message || 'PNG export failed');
    }
  };

  // --- inspector body --------------------------------------------------------

  const selectedComponent = selected.kind === 'component' ? components.find((c) => c.name === selected.name) : undefined;
  const selectedColor = selected.kind === 'color' ? colors.find((c) => c.name === selected.name) : undefined;

  let inspector: React.ReactNode = null;
  if (!style) {
    inspector = <p className="text-xs text-zinc-500">Loading style…</p>;
  } else if (selectedComponent) {
    inspector = (
      <ComponentSection
        key={`${config.style}-${selectedComponent.name}`}
        style={style}
        comp={selectedComponent}
        options={options}
        hasColor={colors.some((c) => c.name === selectedComponent.name)}
        drawn={drawn?.variants[selectedComponent.name] ?? null}
        onCommit={commitOptions}
      />
    );
  } else if (selectedColor) {
    inspector = (
      <ColorSection
        key={`${config.style}-${selectedColor.key}`}
        color={selectedColor}
        options={options}
        drawn={drawn?.colors[selectedColor.name] ?? null}
        onCommit={commitOptions}
      />
    );
  } else if (selected.kind === 'general' && selected.id === 'presets') {
    inspector = (
      <PresetSection
        config={config}
        presets={presets}
        activeId={activePreset?.id}
        onApply={(p) => commitOptions(applyPreset(p, options))}
      />
    );
  } else if (selected.kind === 'general' && selected.id === 'canvas') {
    inspector = <CanvasSection options={options} onCommit={commitOptions} />;
  } else if (selected.kind === 'general' && selected.id === 'tags') {
    inspector = <TagsSection tags={tags} options={options} onCommit={commitOptions} />;
  }

  // --- render ----------------------------------------------------------------

  const rowCls = (active: boolean) =>
    `flex-1 min-w-0 h-7 flex items-center gap-2 pl-3 pr-1 text-xs text-left transition focus:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary ${
      active ? 'bg-zinc-800 text-zinc-100 font-medium' : 'text-zinc-300 hover:bg-zinc-900 hover:text-zinc-100'
    }`;
  const isSel = (e: PlaygroundEntry) => entryKey(e) === entryKey(selected);

  // Option list keyboard: one tab stop on the selected row, ↑/↓/Home/End move the selection.
  const flatEntries = useMemo<PlaygroundEntry[]>(
    () => [
      ...general.map((g) => ({ kind: 'general' as const, id: g.id })),
      ...components.map((c) => ({ kind: 'component' as const, name: c.name })),
      ...colors.map((c) => ({ kind: 'color' as const, name: c.name })),
    ],
    [general, components, colors]
  );
  const rowRefs = useRef(new Map<string, HTMLButtonElement>());
  const onListKeyDown = (e: React.KeyboardEvent) => {
    if (!(e.target instanceof HTMLElement) || !e.target.dataset.entry) return;
    const index = flatEntries.findIndex((x) => entryKey(x) === entryKey(selected));
    const next = listMove(index, e.key, flatEntries.length);
    if (next === null) return;
    e.preventDefault();
    const entry = flatEntries[next];
    setSelected(entry);
    const el = rowRefs.current.get(entryKey(entry));
    el?.focus();
    el?.scrollIntoView({ block: 'nearest' });
  };
  const rowProps = (entry: PlaygroundEntry) => ({
    'data-entry': entryKey(entry),
    ref: (el: HTMLButtonElement | null) => {
      if (el) rowRefs.current.set(entryKey(entry), el);
      else rowRefs.current.delete(entryKey(entry));
    },
    tabIndex: isSel(entry) ? 0 : -1,
  });
  const heading = (t: string) => (
    <div className="h-7 mt-1 px-3 flex items-end pb-1 text-[10px] font-semibold uppercase tracking-wider text-zinc-500">{t}</div>
  );
  const dot = <span className="w-1.5 h-1.5 rounded-full bg-primary flex-shrink-0" aria-label="changed" />;

  return (
    <div className="flex-1 flex flex-col min-h-0 min-w-0">
      {/* Command bar */}
      <div className="h-11 flex items-stretch border-b border-zinc-800/80 flex-shrink-0">
        <AvatarStylePicker value={config.style} onChange={setStyleId} />
        <div className="flex items-center gap-0.5 px-2 border-r border-zinc-800/80">
          <button type="button" className={iconBtn} onClick={undo} disabled={!canUndo(history)} title="Undo (Ctrl+Z)" aria-label="Undo">
            <Undo2 size={14} />
          </button>
          <button type="button" className={iconBtn} onClick={redo} disabled={!canRedo(history)} title="Redo (Ctrl+Shift+Z)" aria-label="Redo">
            <Redo2 size={14} />
          </button>
          <button type="button" className={iconBtn} onClick={resetAll} disabled={!hasOptions} title="Reset all options (keeps the seed)" aria-label="Reset all options">
            <RotateCcw size={14} />
          </button>
        </div>
        <div className="flex-1" />
        <div className="flex items-center gap-2 px-3">
          {saveError && <span className="text-xs text-semantic-error truncate max-w-[220px]">{saveError}</span>}
          {saveSuccess && !isDirty && (
            <span className="text-xs text-semantic-success flex items-center gap-1">
              <Check size={12} /> Saved
            </span>
          )}
          <label className="flex items-center gap-2 text-[11px] text-zinc-500">
            Display name
            <input
              value={name}
              onChange={(e) => onNameChange(e.target.value)}
              required
              placeholder="Your display name"
              className="w-48 h-7 bg-zinc-950 border border-zinc-800 rounded-[3px] px-2 text-xs text-zinc-100 placeholder-zinc-600 focus:outline-none focus:border-zinc-600"
            />
          </label>
          <button
            type="button"
            disabled={saving || !isDirty || !name.trim()}
            onClick={() => onSave(serializeAvatarConfig(config))}
            className="h-7 px-3 inline-flex items-center gap-1.5 rounded-[3px] bg-primary hover:bg-primary-hover text-primary-foreground text-xs font-medium transition disabled:opacity-40"
          >
            <Check size={13} />
            {saving ? 'Saving…' : 'Save profile'}
          </button>
        </div>
      </div>

      <div className="flex-1 flex min-h-0">
        {/* Option list */}
        <nav aria-label="Avatar options" onKeyDown={onListKeyDown} className="w-56 flex-shrink-0 border-r border-zinc-800/80 overflow-y-auto pb-2">
          {heading('General')}
          {general.map((g) => {
            const entry: PlaygroundEntry = { kind: 'general', id: g.id };
            return (
              <div key={g.id} className="flex">
                <button type="button" className={rowCls(isSel(entry))} aria-pressed={isSel(entry)} onClick={() => setSelected(entry)} {...rowProps(entry)}>
                  <span className="flex-1 truncate">{g.label}</span>
                  {g.id === 'presets' ? (
                    <span className="font-mono text-[10px] text-zinc-500 pr-2">{activePreset?.name ?? 'Custom'}</span>
                  ) : (
                    isEntryChanged(entry, options) && <span className="pr-2">{dot}</span>
                  )}
                </button>
              </div>
            );
          })}

          {components.length > 0 && heading('Components')}
          {components.map((c) => {
            const entry: PlaygroundEntry = { kind: 'component', name: c.name };
            const hidden = isComponentHidden(c, options);
            return (
              <div key={c.name} className={`flex ${hidden ? 'opacity-50' : ''}`}>
                <button type="button" className={rowCls(isSel(entry))} aria-pressed={isSel(entry)} onClick={() => setSelected(entry)} {...rowProps(entry)}>
                  <span className={`flex-1 truncate ${hidden ? 'line-through' : ''}`}>{entryTitle(entry)}</span>
                  {isEntryChanged(entry, options) && dot}
                  <span className="font-mono tabular-nums text-[10px] text-zinc-500">
                    {componentSummary(c, options)}
                  </span>
                </button>
                {c.hasProbability && (
                  <button
                    type="button"
                    onClick={() => commitOptions(toggleComponentHidden(c, options))}
                    aria-pressed={hidden}
                    aria-label={hidden ? `Show ${entryTitle(entry)}` : `Hide ${entryTitle(entry)}`}
                    title={hidden ? 'Show on every seed' : 'Hide on every seed'}
                    className={`w-7 h-7 flex-shrink-0 flex items-center justify-center transition ${
                      isSel(entry) ? 'bg-zinc-800' : ''
                    } text-zinc-500 hover:text-zinc-100`}
                  >
                    {hidden ? <EyeOff size={12} /> : <Eye size={12} />}
                  </button>
                )}
              </div>
            );
          })}

          {colors.length > 0 && heading('Colors')}
          {colors.map((c) => {
            const entry: PlaygroundEntry = { kind: 'color', name: c.name };
            const swatches = (Array.isArray(options[c.key]) ? (options[c.key] as string[]) : c.defaultValues).slice(0, 4);
            return (
              <div key={c.key} className="flex">
                <button type="button" className={rowCls(isSel(entry))} aria-pressed={isSel(entry)} onClick={() => setSelected(entry)} {...rowProps(entry)}>
                  <span className="flex -space-x-1">
                    {swatches.length === 0 ? (
                      <span className="w-2.5 h-2.5 rounded-full border border-zinc-600" />
                    ) : (
                      swatches.map((hex) => (
                        <span key={hex} className="w-2.5 h-2.5 rounded-full border border-zinc-500" style={{ backgroundColor: `#${hex}` }} />
                      ))
                    )}
                  </span>
                  <span className="flex-1 truncate">{entryTitle(entry)}</span>
                  {isEntryChanged(entry, options) && dot}
                  <span className="font-mono tabular-nums text-[10px] text-zinc-500 pr-2">{colorCount(c, options)}</span>
                </button>
              </div>
            );
          })}
        </nav>

        {/* Stage */}
        <section className="flex-1 min-w-0 flex flex-col">
          <div className="flex-1 min-h-0 overflow-auto flex flex-col items-center justify-center gap-4 p-6">
            <div
              className="w-[min(320px,100%)] aspect-square border border-zinc-800 flex items-center justify-center"
              style={CHECKERBOARD_STYLE}
            >
              {mainSvg ? (
                <img src={svgToDataUri(mainSvg)} alt={`Avatar for the seed ${seed}`} draggable={false} className="w-full h-full" />
              ) : (
                <span className="text-xs text-zinc-500">Loading style…</span>
              )}
            </div>

            <div className="w-[min(320px,100%)] h-9 flex items-stretch border border-zinc-700 rounded-[3px] bg-zinc-950 focus-within:border-zinc-500">
              <span className="px-2.5 flex items-center text-[10px] font-semibold uppercase tracking-wider text-zinc-500 border-r border-zinc-800">
                Seed
              </span>
              <input
                value={typeof options.seed === 'string' ? options.seed : ''}
                onChange={(e) => setSeed(e.target.value, 'seed-typing')}
                spellCheck={false}
                aria-label="Seed"
                placeholder="Any text"
                className="flex-1 min-w-0 bg-transparent px-2.5 text-sm font-medium text-zinc-100 placeholder-zinc-600 focus:outline-none"
              />
              <button
                type="button"
                onClick={shuffle}
                title="Random seed"
                aria-label="Random seed"
                className="w-9 flex items-center justify-center border-l border-zinc-800 text-zinc-300 hover:text-zinc-100 hover:bg-zinc-800 transition"
              >
                <Shuffle size={14} />
              </button>
            </div>

            <div className="flex gap-1.5" aria-label="Other seeds">
              {altSeeds.map((s) => (
                <button
                  key={s}
                  type="button"
                  onClick={() => setSeed(s)}
                  title={`Use the seed ${s}`}
                  aria-label={`Use the seed ${s}`}
                  className="w-11 h-11 border border-zinc-800 hover:border-zinc-500 rounded-[3px] overflow-hidden transition"
                  style={CHECKERBOARD_STYLE}
                >
                  <AvatarImage config={{ style: config.style, options: { ...options, seed: s } }} className="w-full h-full" />
                </button>
              ))}
            </div>
          </div>

          <footer className="h-8 flex items-center gap-3 px-4 border-t border-zinc-800/80 text-[11px] text-zinc-500 flex-shrink-0">
            <span className="font-mono tabular-nums" title="Upper bound: variants per component times colors per slot">
              {combos.toLocaleString()} combinations
            </span>
            {info && (
              <span className="truncate">
                <span className="text-zinc-300">{info.label}</span>
                {info.source && info.source !== info.label && <> is a remix of {info.source}</>}
                {info.creator && (
                  <>
                    {' '}by{' '}
                    {info.creatorUrl ? (
                      <button type="button" className="underline hover:text-zinc-200" onClick={() => openExternalUrl(info.creatorUrl!)}>
                        {info.creator}
                      </button>
                    ) : (
                      info.creator
                    )}
                  </>
                )}
                {info.license && (
                  <>
                    , licensed under{' '}
                    {info.licenseUrl ? (
                      <button type="button" className="underline hover:text-zinc-200" onClick={() => openExternalUrl(info.licenseUrl!)}>
                        {info.license}
                      </button>
                    ) : (
                      info.license
                    )}
                  </>
                )}
              </span>
            )}
          </footer>
        </section>

        {/* Inspector */}
        <aside className="w-80 flex-shrink-0 border-l border-zinc-800/80 flex flex-col min-h-0">
          <div className="h-9 flex items-center justify-between gap-2 px-3 border-b border-zinc-800/80 flex-shrink-0">
            <h3 className="text-xs font-semibold text-zinc-100 truncate">{entryTitle(selected, generalLabels)}</h3>
            {isEntryChanged(selected, options) && (
              <FieldReset label="Reset this entry" onClick={() => commitOptions(resetEntry(selected, options))} />
            )}
          </div>
          <div className="flex-1 min-h-0 overflow-y-auto px-3 py-3">{inspector}</div>
          <div className="border-t border-zinc-800/80 p-2 flex gap-1.5 flex-shrink-0">
            <button
              type="button"
              onClick={copySvg}
              disabled={!mainSvg}
              className="flex-1 h-7 inline-flex items-center justify-center gap-1.5 rounded-[3px] border border-zinc-800 text-xs text-zinc-200 hover:bg-zinc-800 transition disabled:opacity-40"
            >
              {copied ? <Check size={12} className="text-semantic-success" /> : <Copy size={12} />}
              {copied ? 'Copied' : 'Copy SVG'}
            </button>
            <button
              type="button"
              onClick={downloadSvg}
              disabled={!mainSvg}
              className="flex-1 h-7 inline-flex items-center justify-center gap-1.5 rounded-[3px] border border-zinc-800 text-xs text-zinc-200 hover:bg-zinc-800 transition disabled:opacity-40"
            >
              <Download size={12} /> SVG
            </button>
            <button
              type="button"
              onClick={downloadPng}
              disabled={!mainSvg}
              className="flex-1 h-7 inline-flex items-center justify-center gap-1.5 rounded-[3px] border border-zinc-800 text-xs text-zinc-200 hover:bg-zinc-800 transition disabled:opacity-40"
            >
              <ImageIcon size={12} /> PNG
            </button>
          </div>
          {exportError && <div className="px-3 pb-2 text-[11px] text-semantic-error">{exportError}</div>}
        </aside>
      </div>
    </div>
  );
};
