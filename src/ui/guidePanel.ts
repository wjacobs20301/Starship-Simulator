// The guided first flight's prompts on screen (what they say: game/firstFlight.ts), and the button they
// ask for lit up in the cockpit.

import type { FirstFlight } from '../game/firstFlight';
import type { Snapshot } from '../sim/simulation';
import type { Announcer } from './a11y';
import { withKeyNames, withKeys } from './keyLabels';

export class GuidePanel {
  private box = document.createElement('div');
  private last = '';
  private said = '';

  constructor(parent: HTMLElement, private guide: FirstFlight, private announcer: Announcer, private onDone: () => void) {
    this.box.id = 'guide';
    this.box.className = 'hidden';
    this.box.setAttribute('role', 'region');
    this.box.setAttribute('aria-label', 'Guided first flight');
    this.box.innerHTML = '<div class="gd-head"><span></span><button></button></div><b></b><p></p><div class="gd-bar" aria-hidden="true"><i></i></div>';
    this.box.querySelector('button')!.addEventListener('click', () => this.end());
    parent.append(this.box);
  }

  end(): void {
    this.guide.stop();
    this.hide();
  }

  private hide(): void {
    this.box.classList.add('hidden');
    document.body.removeAttribute('data-guide');
    this.last = this.said = '';
  }

  update(s: Snapshot): void {
    const step = this.guide.update(s);
    if (!step) return void (this.last && this.hide());
    const key = `${step.id}|${step.text}`;
    if (key === this.last) return;
    this.last = key;
    this.box.classList.remove('hidden');
    this.box.classList.toggle('warn', !!step.warn);
    this.box.querySelector('span')!.textContent = `First flight · ${step.n} of ${step.of}`;
    this.box.querySelector('b')!.textContent = step.title;
    this.box.querySelector('p')!.innerHTML = withKeys(step.text);
    this.box.querySelector<HTMLElement>('i')!.style.width = `${(100 * step.n) / step.of}%`;
    this.box.querySelector('button')!.textContent = step.id === 'done' ? 'Close' : 'End guide';
    document.body.dataset.guide = step.press ?? '';
    // (Said when the step changes, not every kilometre.)
    if (step.id !== this.said) {
      this.said = step.id;
      this.announcer.say(`${step.title}. ${withKeyNames(step.text)}`);
      if (step.id === 'done') this.onDone();
    }
  }
}
