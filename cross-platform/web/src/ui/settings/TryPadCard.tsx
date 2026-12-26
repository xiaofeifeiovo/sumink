import { useEffect, useRef, useState } from 'react';
import { TryPad, type TryPadReading } from '../../canvas/tryPad';
import type { AppStore } from '../../model/store';
import { copy } from '../copy';
import { SettingsCard } from './controls';

const I = copy.settings.input;

function describe({ pointerType, part, source, pressure, ink }: TryPadReading): string {
  const pointer = part !== 'tip' ? I.penParts[part] : pointerType === 'pen' || pointerType === 'touch' ? I.pointerTypes[pointerType] : I.pointerTypes.mouse;
  const value = pressure.toFixed(2) === ink.toFixed(2) ? I.pressureValue(pressure) : I.pressureBent(pressure, ink);
  return [pointer, copy.settings.about.pressureSources[source], value].join(' · ');
}

/** 试写区: feel the pen and see what the device reports, on a canvas of its own. */
export function TryPadCard({ store }: { store: AppStore }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const reading = useRef<HTMLParagraphElement>(null);
  const pad = useRef<TryPad | null>(null);
  const [hasInk, setHasInk] = useState(false);

  useEffect(() => {
    const element = canvas.current!;
    const current = new TryPad(element, {
      engine: store.engine,
      pen: () => store.prefs,
      onReading: (r) => {
        store.lastPressureSource = r.source;
        // Written straight into the page: a pen reports far more often than React should render.
        if (reading.current) reading.current.textContent = describe(r);
      },
      onInkChange: setHasInk,
    });
    pad.current = current;
    const measure = () => current.resize(element.clientWidth, element.clientHeight, window.devicePixelRatio);
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    const detach = current.attach();
    return () => {
      observer.disconnect();
      detach();
      pad.current = null;
    };
  }, [store]);

  return (
    <SettingsCard
      title={I.tryHeading}
      description={I.tryNote}
      aside={
        <button type="button" className="link-button" disabled={!hasInk} onClick={() => pad.current?.clear()}>
          {I.tryClear}
        </button>
      }
    >
      <div className="try-pad">
        <canvas ref={canvas} className="try-pad__canvas" role="img" aria-label={I.tryHeading} />
        {!hasInk && <span className="try-pad__prompt">{I.tryPrompt}</span>}
      </div>
      <p ref={reading} className="try-pad__reading">
        {I.tryIdle}
      </p>
    </SettingsCard>
  );
}
