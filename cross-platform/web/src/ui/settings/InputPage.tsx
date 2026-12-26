import { supportsPenButtons } from '../../canvas/penButtons';
import { PEN_BARREL_ACTIONS, PRESSURE_FEELS, type Preferences } from '../../model/preferences';
import type { AppStore } from '../../model/store';
import type { PlatformInfo } from '../../platform/types';
import { copy } from '../copy';
import { EraserOptions, LassoOptions, PenOptions } from '../ToolPopovers';
import { ChoiceRow, SettingsCard, SwitchRow } from './controls';
import { TryPadCard } from './TryPadCard';

const I = copy.settings.input;

/** 书写与输入: touch and pen behaviour, a pad to try it, and the defaults of the tools. */
export function InputPage({
  store,
  prefs,
  platformInfo,
  onChange,
}: {
  store: AppStore;
  prefs: Preferences;
  platformInfo: PlatformInfo;
  onChange: (patch: Partial<Preferences>) => void;
}) {
  return (
    <>
      <SettingsCard title={I.touchHeading}>
        <SwitchRow
          label={copy.view.palmRejection}
          hint={copy.view.palmRejectionHint}
          checked={prefs.palmRejection}
          onChange={(palmRejection) => onChange({ palmRejection })}
        />
        <ChoiceRow
          label={I.pressureLabel}
          hint={I.pressureHints[prefs.pressureFeel]}
          value={prefs.pressureFeel}
          options={PRESSURE_FEELS.map((value) => ({ value, label: I.pressureFeels[value] }))}
          onChange={(pressureFeel) => onChange({ pressureFeel })}
        />
        {supportsPenButtons(platformInfo) && (
          <>
            <SwitchRow label={I.eraserTip} hint={I.eraserTipHint} checked={prefs.penEraserTip} onChange={(penEraserTip) => onChange({ penEraserTip })} />
            <ChoiceRow
              label={I.barrelLabel}
              hint={I.barrelHint}
              value={prefs.penBarrel}
              options={PEN_BARREL_ACTIONS.map((value) => ({ value, label: I.barrelActions[value] }))}
              pairs
              onChange={(penBarrel) => onChange({ penBarrel })}
            />
          </>
        )}
      </SettingsCard>
      <TryPadCard store={store} />
      <SettingsCard title={I.toolsHeading} description={I.toolsHint}>
        <div className="tool-defaults">
          <PenOptions prefs={prefs} onChange={onChange} />
          <EraserOptions prefs={prefs} onChange={onChange} />
          <LassoOptions prefs={prefs} onChange={onChange} />
        </div>
      </SettingsCard>
    </>
  );
}
