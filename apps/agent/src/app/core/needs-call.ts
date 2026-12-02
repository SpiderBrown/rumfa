import { Component, OnDestroy, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { IonIcon } from '@ionic/angular';
import { Api } from './api';
import { Calls } from './calls';
import { I18n } from './i18n';
import { Ui } from './ui';

type Need = 'callback' | 'notin' | 'silent' | 'trouble' | 'turnout';
export interface NeedPerson { id: string; full_name: string; phone: string; role: string; level: string; area_code: string; place: string; needs: Need[] }
const NEED: Record<Need, { text: string; tone: string }> = {
  callback: { text: 'Asked for a call', tone: 'blue' }, notin: { text: 'Not checked in', tone: 'orange' }, silent: { text: 'Silent', tone: 'grey' },
  trouble: { text: 'Phone or app trouble', tone: 'red' }, turnout: { text: 'No turnout update', tone: 'orange' },
};

/**
 * People in my area who need a call now (asked for one, not checked in, silent, phone trouble, no turnout update),
 * with call and "followed up" buttons. Lives in Tasks: it is the everyday to-do list of a coordinator.
 */
@Component({
  selector: 'needs-call',
  imports: [IonIcon],
  template: `
  @if (people().length) {
    <p class="section-title">{{ t('Needs a call') }} <span class="count">{{ people().length }}</span></p>
    <div class="card flat">
      @for (p of people().slice(0, all() ? 300 : 8); track p.id) {
        <div class="row-item">
          <button class="av sm" (click)="person(p.id)">{{ initials(p.full_name) }}</button>
          <button class="grow plain" (click)="person(p.id)"><b>{{ p.full_name }}</b>
            <small>{{ p.place }}</small>
            <span class="needs">@for (n of p.needs; track n) { <i [class]="need(n).tone">{{ t(need(n).text) }}</i> }</span></button>
          <button class="round green" (click)="call(p)" [attr.aria-label]="t('Call')"><ion-icon name="call" /></button>
          <button class="round" (click)="done(p)" [attr.aria-label]="t('Followed up')"><ion-icon name="checkmark" /></button>
        </div>
      }
      @if (people().length > 8 && !all()) { <button class="more" (click)="all.set(true)">{{ t('Show all') }} ({{ people().length }})</button> }
    </div>
  }`,
  styles: `
    .grow { flex: 1; min-width: 0; } .grow b { display: block; } .grow small { display: block; color: var(--r-muted); font-size: 13px; }
    .plain { border: 0; background: none; padding: 0; text-align: left; font: inherit; color: var(--r-ink); }
    .count { background: var(--r-urgent); color: #fff; border-radius: 999px; padding: 1px 8px; font-size: 12px; letter-spacing: 0; margin-left: 4px; }
    .av.sm { width: 40px; height: 40px; border: 0; font: inherit; font-weight: 800; font-size: 14px; }
    .needs { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 3px; }
    .needs i { font-style: normal; font-size: 11px; font-weight: 700; padding: 1px 7px; border-radius: 999px; background: #eef1f4; color: var(--r-ink-2); }
    .needs i.orange { background: #fde7d6; color: var(--r-high); } .needs i.red { background: #fdecea; color: var(--r-urgent); } .needs i.blue { background: #e3ecf7; color: var(--r-blue); }
    .round { width: 38px; height: 38px; border-radius: 50%; border: 0; background: var(--r-accent-soft); color: var(--r-accent); display: grid; place-items: center; font-size: 18px; flex: none; }
    .round.green { background: #16a34a; color: #fff; }
    .more { width: 100%; border: 0; background: none; padding: 12px; font: inherit; font-weight: 700; color: var(--r-accent); }
  `,
})
export class NeedsCall implements OnDestroy {
  private api = inject(Api);
  private calls = inject(Calls);
  private router = inject(Router);
  private ui = inject(Ui);
  t = inject(I18n).t;
  people = signal<NeedPerson[]>([]);
  all = signal(false);
  private stop: () => void;
  private timer: any;

  constructor() {
    void this.load();
    this.stop = this.api.onChange(() => { clearTimeout(this.timer); this.timer = setTimeout(() => void this.load(), 3000); },
      ['checkins', 'unit_figure_updates', 'callback_requests']);
  }
  ngOnDestroy() { this.stop(); clearTimeout(this.timer); }

  async load() {
    const tm = await this.api.get<{ people: NeedPerson[] }>('/team').catch(() => null);
    if (tm) this.people.set(tm.people.filter((p) => p.needs.length));
  }

  need(n: Need) { return NEED[n] ?? { text: n, tone: 'grey' }; }
  initials(n: string) { return n.replace(/[^\p{L}\s]/gu, '').split(' ').filter(Boolean).slice(0, 2).map((x) => x[0]).join('').toUpperCase(); }
  person(id: string) { void this.router.navigate(['/person', id]); }
  async call(p: NeedPerson) {
    try {
      const r = await this.api.post<{ channelId: string }>('/channels/direct', { otherId: p.id });
      await this.calls.fromChat(r.channelId, [{ id: p.id, full_name: p.full_name, role: p.role }]);
    } catch { window.location.href = `tel:${p.phone}`; }
  }
  /** Followed up: hides them for a while (each need separately) */
  async done(p: NeedPerson) {
    const note = await this.ui.prompt('Followed up', `${p.full_name}: what happened? (optional)`, { ok: 'Done' });
    if (note === null) return;
    try {
      for (const n of p.needs) await this.api.post('/team/follow-ups', { volunteerId: p.id, need: n, note: note || undefined });
      await this.load();
    } catch (e) { await this.ui.error(e); }
  }
}
