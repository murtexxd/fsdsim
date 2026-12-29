import type { Session } from '../../app/session.ts';
import type { Settings } from '../../app/settings.ts';
import type { Trainer } from '../../neural/trainer.ts';
import type { Hotkey } from '../hotkeys.ts';
import type { PanelSpec } from '../windows.ts';

/** Всё, чем может пользоваться окно. */
export interface PanelContext {
  settings: Settings;
  session: Session;
  trainer: Trainer;
  hotkeys: readonly Hotkey[];
}

export type Panel = (context: PanelContext) => PanelSpec;
