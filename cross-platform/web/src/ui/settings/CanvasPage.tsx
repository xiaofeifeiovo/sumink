import { useEffect, useRef } from 'react';
import { drawGrid } from '../../canvas/draw';
import { GRID_SPACINGS, GRID_STYLES, type GridSpacing, type GridStyle, type Preferences } from '../../model/preferences';
import { copy } from '../copy';
import { ChoiceRow, SettingsCard, SwitchRow } from './controls';

const C = copy.settings.canvas;

/** 画布与显示: the background grid and the block outlines. */
export function CanvasPage({
  prefs,
  onChange,
  onShowSegmentation,
}: {
  prefs: Preferences;
  onChange: (patch: Partial<Preferences>) => void;
  onShowSegmentation: () => void;
}) {
  return (
    <>
      <SettingsCard title={C.gridHeading}>
        <SwitchRow label={C.showGrid} hint={C.showGridHint} checked={prefs.showDotGrid} onChange={(showDotGrid) => onChange({ showDotGrid })} />
        <ChoiceRow
          label={C.gridStyleLabel}
          value={prefs.gridStyle}
          disabled={!prefs.showDotGrid}
          options={GRID_STYLES.map((value) => ({ value, label: C.gridStyles[value] }))}
          onChange={(gridStyle) => onChange({ gridStyle })}
        />
        <ChoiceRow
          label={C.gridSpacingLabel}
          value={prefs.gridSpacing}
          disabled={!prefs.showDotGrid}
          options={GRID_SPACINGS.map((value) => ({ value, label: C.gridSpacings[value] }))}
          onChange={(gridSpacing) => onChange({ gridSpacing })}
        />
        <GridPreview shown={prefs.showDotGrid} style={prefs.gridStyle} spacing={prefs.gridSpacing} />
      </SettingsCard>
      <SettingsCard title={C.blocksHeading}>
        <SwitchRow label={C.showBlocks} hint={C.showBlocksHint} checked={prefs.showBlocks} onChange={(showBlocks) => onChange({ showBlocks })} />
        <button type="button" className="link-button" onClick={onShowSegmentation}>
          {C.segmentationLink}
        </button>
      </SettingsCard>
    </>
  );
}

/** The grid at 100 % (this window covers the board), drawn by the very function the board uses. */
function GridPreview({ shown, style, spacing }: { shown: boolean; style: GridStyle; spacing: GridSpacing }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current!;
    const paint = () => {
      const ctx = canvas.getContext('2d');
      const { clientWidth: width, clientHeight: height } = canvas;
      if (!ctx || width === 0) return;
      const dpr = Math.max(1, Math.min(window.devicePixelRatio || 1, 3));
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      if (!shown) return;
      // Half a step in from the corner, so the first marks are not cut off.
      ctx.setTransform(dpr, 0, 0, dpr, (spacing / 2) * dpr, (spacing / 2) * dpr);
      drawGrid(ctx, { x: -spacing / 2, y: -spacing / 2, width, height }, 1, style, spacing);
    };
    paint();
    const observer = new ResizeObserver(paint);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [shown, style, spacing]);
  return <canvas ref={ref} className="grid-preview" role="img" aria-label={C.previewLabel} />;
}
