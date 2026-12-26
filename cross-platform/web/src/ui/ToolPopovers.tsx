import type { Preferences } from '../model/preferences';
import { colorToCss, colorToRgbHex, isLightColor, parseHexColor, sameColor } from '../model/color';
import { ERASER_PRESETS, ERASER_RANGE, PEN_COLORS, PEN_WIDTHS, eraserPreset } from '../model/tools';
import { copy } from './copy';
import { CheckIcon, ColorWheelIcon, LassoIcon, MarqueeIcon } from './icons';

/** Stops toolbar controls from taking focus, so canvas single-key shortcuts keep working. */
export const keepFocus = (e: React.PointerEvent | React.MouseEvent) => {
  if (!(e.target instanceof HTMLInputElement)) e.preventDefault();
};

export interface ToolOptionsProps {
  prefs: Preferences;
  /** The toolbar also switches to the tool; 设置 only changes its defaults. */
  onChange: (patch: Partial<Preferences>) => void;
}

export function PenOptions({ prefs, onChange }: ToolOptionsProps) {
  const custom = !PEN_COLORS.some((c) => sameColor(c.color, prefs.penColor));
  return (
    <div className="tool-options">
      <div className="tool-options__label">{copy.penOptions.widthLabel}</div>
      <div className="segmented" role="radiogroup" aria-label={copy.penOptions.widthLabel}>
        {PEN_WIDTHS.map((w) => {
          const active = Math.abs(w.value - prefs.penWidth) < 0.001;
          return (
            <button
              key={w.id}
              type="button"
              role="radio"
              aria-checked={active}
              className={`segmented__item${active ? ' is-active' : ''}`}
              onPointerDown={keepFocus}
              onClick={() => onChange({ penWidth: w.value })}
            >
              <span className="width-dot" style={{ width: w.dot, height: w.dot, background: colorToCss(prefs.penColor) }} />
              <span>{copy.penOptions[w.id]}</span>
            </button>
          );
        })}
      </div>

      <div className="tool-options__label">{copy.penOptions.colorLabel}</div>
      <div className="swatches" role="radiogroup" aria-label={copy.penOptions.colorLabel}>
        {PEN_COLORS.map((c) => {
          const active = sameColor(c.color, prefs.penColor);
          return (
            <button
              key={c.id}
              type="button"
              role="radio"
              aria-checked={active}
              aria-label={copy.penOptions.colors[c.id]}
              title={copy.penOptions.colors[c.id]}
              className={`swatch${active ? ' is-active' : ''}`}
              style={{ ['--swatch' as string]: c.hex }}
              onPointerDown={keepFocus}
              onClick={() => onChange({ penColor: c.color })}
            >
              {active && <CheckIcon size={14} className="swatch__check" />}
            </button>
          );
        })}
      </div>
      <label className={`custom-color${custom ? ' is-active' : ''}`}>
        <span className="custom-color__chip" style={{ background: colorToCss(prefs.penColor) }}>
          {custom ? (
            <CheckIcon size={14} className={isLightColor(prefs.penColor) ? 'check--dark' : 'check--light'} />
          ) : (
            <ColorWheelIcon size={20} />
          )}
        </span>
        <span>{copy.penOptions.customColor}</span>
        <input
          type="color"
          className="visually-hidden"
          value={colorToRgbHex(prefs.penColor)}
          onChange={(e) => {
            const color = parseHexColor(e.target.value);
            if (color) onChange({ penColor: { ...color, alpha: 255 } });
          }}
        />
      </label>
    </div>
  );
}

export function EraserOptions({ prefs, onChange }: ToolOptionsProps) {
  const active = eraserPreset(prefs.eraserRadius);
  const radius = prefs.eraserRadius;
  return (
    <div className="tool-options tool-options--eraser">
      <div className="tool-options__label">{copy.eraserOptions.sizeLabel}</div>
      <div className="segmented segmented--4" role="radiogroup" aria-label={copy.eraserOptions.sizeLabel}>
        {ERASER_PRESETS.map((p) => (
          <button
            key={p.id}
            type="button"
            role="radio"
            aria-checked={active?.id === p.id}
            className={`segmented__item${active?.id === p.id ? ' is-active' : ''}`}
            onPointerDown={keepFocus}
            onClick={() => onChange({ eraserRadius: p.radius })}
          >
            <span className="eraser-dot" style={{ width: Math.min(22, 4 + p.radius * 0.62), height: Math.min(22, 4 + p.radius * 0.62) }} />
            <span>{copy.eraserOptions.presets[p.id]}</span>
          </button>
        ))}
      </div>
      <div className="slider-row">
        <input
          type="range"
          min={ERASER_RANGE.min}
          max={ERASER_RANGE.max}
          step={1}
          value={Math.round(radius)}
          aria-label={copy.eraserOptions.sizeLabel}
          onChange={(e) => onChange({ eraserRadius: Number(e.target.value) })}
          style={{ ['--fill' as string]: `${((radius - ERASER_RANGE.min) / (ERASER_RANGE.max - ERASER_RANGE.min)) * 100}%` }}
        />
        <output className="slider-row__value">
          {Math.round(radius)} {copy.eraserOptions.radiusUnit}
        </output>
      </div>
      <div className="eraser-preview" aria-label={copy.eraserOptions.previewLabel}>
        <span className="eraser-preview__label">{copy.eraserOptions.previewLabel}</span>
        {/* 1:1 on screen: the ring is exactly the eraser's on-screen size. */}
        <span className="eraser-preview__ring" style={{ width: radius * 2, height: radius * 2 }} />
      </div>
    </div>
  );
}

export function LassoOptions({ prefs, onChange }: ToolOptionsProps) {
  const modes = [
    { id: 'freeform' as const, title: copy.lassoOptions.freeform, hint: copy.lassoOptions.freeformHint, Icon: LassoIcon },
    { id: 'rectangle' as const, title: copy.lassoOptions.rectangle, hint: copy.lassoOptions.rectangleHint, Icon: MarqueeIcon },
  ];
  return (
    <div className="tool-options">
      <div className="tool-options__label">{copy.lassoOptions.modeLabel}</div>
      <div className="mode-list" role="radiogroup" aria-label={copy.lassoOptions.modeLabel}>
        {modes.map(({ id, title, hint, Icon }) => {
          const active = prefs.selectionMode === id;
          return (
            <button
              key={id}
              type="button"
              role="radio"
              aria-checked={active}
              className={`mode-item${active ? ' is-active' : ''}`}
              onPointerDown={keepFocus}
              onClick={() => onChange({ selectionMode: id })}
            >
              <span className="mode-item__icon">
                <Icon size={22} />
              </span>
              <span className="mode-item__text">
                <span className="mode-item__title">{title}</span>
                <span className="mode-item__hint">{hint}</span>
              </span>
              {active && <CheckIcon size={16} className="mode-item__check" />}
            </button>
          );
        })}
      </div>
    </div>
  );
}
