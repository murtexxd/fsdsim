import { cityPanel } from './city.ts';
import { drivingPanel } from './driving.ts';
import { keysPanel } from './keys.ts';
import { screensPanel } from './screens.ts';
import { trafficPanel } from './traffic.ts';
import { trainingPanel } from './training.ts';
import type { Panel } from './types.ts';
import { visionPanel } from './vision.ts';

/** Окна в том порядке, в котором стоят их кнопки и цифры на клавиатуре. */
export const PANELS: readonly Panel[] = [drivingPanel, trafficPanel, cityPanel, trainingPanel, visionPanel, screensPanel, keysPanel];
