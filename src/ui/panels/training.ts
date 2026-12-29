import type { Profile } from '../../neural/api.ts';
import { formatMinutes, TRAINING, type ExamRecord, type TrainingStep } from '../../neural/trainer.ts';
import { button, section, segmented } from '../controls.ts';
import { h, setText } from '../dom.ts';
import type { Panel } from './types.ts';

const EXAMS_SHOWN = 6;

export const trainingPanel: Panel = ({ trainer }) => {
  let profile: Profile = 'rules';
  const tabs = segmented(
    TRAINING.map(({ id, title }) => ({ value: id, label: title })),
    (id) => {
      profile = id;
      refresh();
    },
  );
  const pages = TRAINING.map(({ id, about, steps }) => {
    const views = steps.map((step) => stepView(step));
    return { id, views, el: h('div', {}, h('p', { className: 'note' }, about), h('ol', { className: 'steps' }, ...views.map((v) => v.el))) };
  });

  const message = h('p', { role: 'status' });
  const progress = h('progress', { max: 1 });
  const stop = button('Остановить', () => void trainer.stop().catch((e: Error) => trainer.say(e.message)));
  const job = h('div', { className: 'job' }, message, progress, stop);
  const exams = h('table');
  const examSection = section('Прошлые проверки', exams);
  const log = h('ol', { className: 'log' });
  const logSection = section('Последнее обучение', log);
  let drawnExams: ExamRecord[] | null = null;
  let drawnProfile: Profile | null = null;

  /** Кнопка шага, сколько записано и почему шаг пока закрыт. */
  function stepView(step: TrainingStep) {
    const run = button(step.title, () => trainer.start(step));
    const about = h('small');
    const amount = h('small', { className: 'amount' });
    const bar = h('progress', { max: step.data?.enough ?? 1 });
    return {
      el: h('li', {}, run, h('div', {}, about, step.data ? amount : null, step.data ? bar : null)),
      refresh() {
        const blocked = step.blocked(trainer);
        run.disabled = trainer.busy || trainer.recording !== null || blocked !== null;
        setText(about, blocked ?? step.about);
        if (!step.data) return;
        const minutes = trainer.minutes(step.data.source);
        bar.value = Math.min(minutes, step.data.enough);
        setText(amount, `Записано ${formatMinutes(minutes)}, хватает ${step.data.enough}`);
      },
    };
  }

  function refresh(): void {
    tabs.show(profile);
    for (const { id, el, views } of pages) {
      el.hidden = id !== profile;
      if (id === profile) for (const v of views) v.refresh();
    }
    setText(message, trainer.message);
    progress.value = trainer.progress;
    progress.hidden = stop.hidden = !trainer.busy;
    job.hidden = !trainer.message && !trainer.busy;

    const lines = trainer.status?.job.log ?? [];
    logSection.hidden = lines.length === 0;
    if (log.childElementCount !== lines.length) log.replaceChildren(...lines.map((line) => h('li', {}, line)));

    if (drawnExams === trainer.exams && drawnProfile === profile) return;
    drawnExams = trainer.exams;
    drawnProfile = profile;
    const mine = drawnExams.filter((e) => e.profile === profile).slice(0, EXAMS_SHOWN);
    examSection.hidden = mine.length === 0;
    const row = (tag: 'th' | 'td', cells: string[]) => h('tr', {}, ...cells.map((c) => h(tag, {}, c)));
    exams.replaceChildren(row('th', ['Когда', 'Доехала', 'Аварии', 'Люди', 'Красный']), ...mine.map((e) => row('td', examCells(e))));
  }

  trainer.onChange(refresh);
  refresh();
  return {
    id: 'training',
    title: 'Обучение',
    icon: 'training',
    width: 380,
    content: [tabs.el, ...pages.map((p) => p.el), job, examSection, logSection],
    onOpen: () => void trainer.refresh(),
  };
};

function examCells({ at, trips, outcomes: o, redLights }: ExamRecord): string[] {
  const when = new Date(at).toLocaleString('ru', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  return [when, `${o.finish ?? 0} из ${trips}`, String(o.crash ?? 0), String(o.pedestrian ?? 0), String(redLights)];
}
