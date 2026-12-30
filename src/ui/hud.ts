// The flight display: the webcast-style overlay along the bottom (webcast.ts), a quiet phase /
// orbit line up top, the status corner, and the full event log (hidden unless asked for).

import type { Snapshot } from '../sim/simulation';
import { onSettingsChange } from '../settings';
import type { MissionId } from '../game/missions';
import type { Announcer } from './a11y';
import { Webcast, formatClock } from './webcast';
import { keyText, withKeyNames } from './keyLabels';

export { formatClock };

const $ = <T extends HTMLElement>(sel: string) => document.querySelector(sel) as T;

export class Hud {
  readonly webcast = new Webcast(document.body);
  private phase = $('#phase');
  private log = $('#log');
  private status = $('#status');
  private orbit = $('#orbit');
  private lastStatus = '';

  constructor(private announcer?: Announcer) {
    onSettingsChange((s) => this.webcast.setShipName(`STARSHIP · ${s.shipSerial.toUpperCase()}`));
  }

  setMission(title: string, id: MissionId): void {
    this.webcast.setMission(title, id);
  }

  toggleLog(): void {
    this.log.classList.toggle('hidden');
  }

  update(
    s: Snapshot,
    info: { camera: string; tracked: string; warp: string; paused: boolean; armsPad: number; /** The player has the controls (else the autopilot flies). */ manual?: boolean; orbit?: { inclination: number; period: number } | null; weather?: string; payload?: string },
  ): void {
    this.webcast.update(s);
    // (On the pad: who flies once it lifts off, so nobody launches expecting the other.)
    const label =
      s.phase === 'prelaunch'
        ? info.manual
          ? `You fly this one · ${keyText('launch').toUpperCase()} to launch · ${keyText('manual')} for autopilot`
          : `Autopilot flies · ${keyText('launch').toUpperCase()} to launch · ${keyText('manual')} to fly it yourself`
        : (s.shipPhase && SHIP_PHASE_LABEL[s.shipPhase]) || PHASE_LABEL[s.phase];
    if (this.phase.textContent !== label) {
      this.phase.textContent = label;
      if (!document.body.classList.contains('menu-open')) this.announcer?.say(label);
    }
    const ship = s.vehicles.find((v) => v.id === 'ship');
    const orbit =
      ship && ship.telemetry.altitude > 80e3
        ? `Orbit ${Math.round(ship.telemetry.perigee / 1000)} × ${Math.round(ship.telemetry.apogee / 1000)} km` +
          (info.orbit ? ` · i ${info.orbit.inclination.toFixed(1)}°` + (info.orbit.period > 0 ? ` · ${(info.orbit.period / 60).toFixed(0)} min` : '') : '') +
          ` · downrange ${Math.round(ship.telemetry.downrange / 1000)} km`
        : '';
    if (this.orbit.textContent !== orbit) this.orbit.textContent = orbit;
    const arms = s.towers[info.armsPad];
    const status =
      `${info.camera} · ${info.tracked} · ${info.paused ? 'PAUSED' : info.warp}` +
      (arms
        ? `<br>Pad ${info.armsPad + 1} ` +
          (arms.down
            ? '<span class="bad">tower destroyed</span>'
            : arms.broken.L || arms.broken.R
              ? '<span class="bad">chopsticks wrecked</span>'
              : `arms: rails ${arms.top.toFixed(0)} m, open ${arms.angle.toFixed(0)}°${Math.abs(arms.slew) > 0.5 ? `, swung ${arms.slew.toFixed(0)}°` : ''}` + armsCue(arms))
        : '')
      + (info.weather ? `<br>Weather: ${info.weather}` : '')
      + (info.payload ? `<br>${info.payload}` : '');
    // (Only touch the DOM when the text changes: every write costs a style / layout pass.)
    if (status !== this.lastStatus) {
      this.status.innerHTML = status;
      this.lastStatus = status;
    }
    this.logEvents(s.events, true);
  }

  /** Add events to the log (a snapshot's new ones; a saved flight's whole log, on taking it up). */
  logEvents(events: readonly { missionTime: number | null; text: string }[], say = false): void {
    for (const e of events) {
      const row = document.createElement('div');
      if (say) this.announcer?.say(withKeyNames(e.text));
      row.innerHTML = `<b>${formatClock(e.missionTime)}</b> ${withKeyNames(e.text)}`;
      this.log.prepend(row);
    }
  }

  clearLog(): void {
    this.log.innerHTML = '';
    this.webcast.reset();
    this.announcer?.clear();
  }
}

const PHASE_LABEL: Record<Snapshot['phase'], string> = {
  prelaunch: 'Press SPACE to start the countdown',
  countdown: 'Terminal count',
  ascent: 'Ascent',
  hotstaging: 'Hot staging',
  shipburn: 'Ship insertion burn',
  coast: 'Coast',
  aborted: 'Aborted',
};

const SHIP_PHASE_LABEL: Record<string, string> = {
  coast: 'Coast',
  entry: 'Reentry',
  bellyflop: 'Belly-flop',
  flip: 'Landing flip',
  landing: 'Landing burn',
  landed: 'Splashdown',
  lost: 'Vehicle lost',
};

/**
 * What the arms are doing with a vehicle, after their numbers: holding one; stopped by one in
 * their way; or, with one standing where they could lift it, how far the rails are from its
 * lifting points (they take it only from within a metre: by eye, from most cameras, there is no
 * telling).
 */
function armsCue(arms: { holding?: string; lift?: { name: string; dz: number } | null; stopped?: string }): string {
  if (arms.holding) return ` · holding ${arms.holding}`;
  if (arms.stopped) return ` · <span class="bad">waiting: ${arms.stopped} in the way</span>`;
  if (!arms.lift) return '';
  const { name, dz } = arms.lift;
  if (Math.abs(dz) <= 1) return ` · <span class="good">level with ${name}'s lift points</span>`;
  return ` · ${name}'s lift points ${Math.abs(dz).toFixed(0)} m ${dz > 0 ? 'below' : 'above'}`;
}
