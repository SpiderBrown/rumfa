import { Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { IonBackButton, IonButton, IonButtons, IonContent, IonFooter, IonHeader, IonIcon, IonTitle, IonToolbar } from '@ionic/angular';
import { figureFlags } from '@rumfa/shared';
import { Api } from '../core/api';
import { I18n } from '../core/i18n';
import { Outbox } from '../core/outbox';
import { Ui } from '../core/ui';
import { UnitFiguresService } from '../core/unit-figures';

/**
 * Accredited so far, on its own screen like the live count, so nothing else on the page can be pressed by mistake
 * while counting: one big + for each voter accredited, a smaller − to take back a wrong tap, the number itself
 * (tap it to type the BVAS figure), and Send. The number being counted stays on the phone until it is sent, even if
 * the agent leaves this screen or the app closes.
 */
@Component({
  selector: 'page-accredited',
  imports: [FormsModule, IonBackButton, IonButton, IonButtons, IonContent, IonFooter, IonHeader, IonIcon, IonTitle, IonToolbar],
  template: `
  <ion-header><ion-toolbar><ion-buttons slot="start"><ion-back-button defaultHref="/" /></ion-buttons>
    <ion-title>{{ t('Accredited so far') }}</ion-title>
  </ion-toolbar></ion-header>

  <ion-content class="ion-padding">
    <p class="hint">{{ t('Tap + for each voter accredited, or type the number the BVAS shows. Send it whenever you can.') }}</p>

    <!-- The number: tap to type it -->
    <div class="num">
      <input type="number" inputmode="numeric" min="0" [ngModel]="value()" (ngModelChange)="set($event)" [attr.aria-label]="t('Accredited so far')" />
      @if (registered(); as r) { <div class="of">{{ t('of') }} {{ r }} {{ t('on register') }} · {{ pct(value() / r) }}</div> }
      <div class="since" [class.unsent]="unsent()">
        @if (unsent()) { {{ t('Not sent yet') }}@if (lastSent() != null) { · {{ t('last sent') }} {{ lastSent() }} } }
        @else if (lastSent() != null) { {{ t('Sent') }} ✓ }
      </div>
    </div>

    @for (w of warnings(); track w.flag) { <p class="warn">⚠ {{ w.message }}</p> }

    <!-- Always in the same place: − small on the left, + big on the right -->
    <div class="pad">
      <button class="minus" (click)="step(-1)" [disabled]="value() <= 0" [attr.aria-label]="t('Minus 1')"><ion-icon name="remove" /></button>
      <button class="plus" (click)="step(1)" [attr.aria-label]="t('Plus 1')"><ion-icon name="add" /></button>
    </div>

    @if (log().length) {
      <h3>{{ t('Sent so far') }}</h3>
      <div class="hist">
        @for (u of log(); track u.reported_at) {
          <div><span>{{ time(u.reported_at) }}</span><b>{{ u.figures.accredited }}</b>
            @if (registered(); as r) { <span class="sub">{{ pct(u.figures.accredited! / r) }}</span> }
            <span class="sub">{{ figs.isPending(u) ? t('on phone') : t('sent') }}</span></div>
        }
      </div>
    }
  </ion-content>

  <ion-footer><ion-toolbar>
    <ion-button expand="block" class="send" (click)="send()" [disabled]="!unsent()">{{ t('Send update') }}</ion-button>
  </ion-toolbar></ion-footer>`,
  styles: `
    .hint { color: var(--ion-color-medium); font-size: 13px; margin: 0 0 8px; text-align: center; }
    .num { text-align: center; margin: 8px 0 4px; }
    .num input { width: 100%; border: 0; background: transparent; text-align: center; font: inherit; font-size: 68px; font-weight: 800;
      color: var(--r-ink); padding: 0; -moz-appearance: textfield; }
    .num input::-webkit-outer-spin-button, .num input::-webkit-inner-spin-button { -webkit-appearance: none; margin: 0; }
    .num input:focus { outline: 2px solid var(--r-accent); border-radius: 14px; }
    .of { color: var(--r-muted); font-size: 15px; }
    .since { min-height: 1.4em; margin-top: 4px; font-size: 13px; color: #15803d; font-weight: 600; }
    .since.unsent { color: #b45309; }
    .warn { color: #8a4b00; background: #fff7ed; border-radius: 10px; padding: 8px 10px; font-size: 13px; }
    .pad { display: grid; grid-template-columns: 1fr 2fr; gap: 14px; margin: 18px 0 20px; }
    .pad button { border: 0; border-radius: 22px; display: grid; place-items: center; min-height: 150px; font-size: 60px; color: #fff; }
    .pad button:active { transform: scale(.97); filter: brightness(1.1); }
    .pad .minus { background: #64748b; font-size: 44px; } .pad .plus { background: #16a34a; }
    .pad button:disabled { opacity: .45; }
    h3 { font-size: 14px; margin: 8px 0 6px; color: var(--r-muted); }
    .hist div { display: flex; gap: 10px; align-items: baseline; padding: 6px 0; border-bottom: 1px solid var(--r-line); font-size: 14px; }
    .hist b { font-size: 16px; } .hist .sub { color: var(--r-muted); font-size: 12px; }
    .send { --border-radius: 14px; height: 52px; font-size: 17px; font-weight: 800; margin: 4px 8px; }`,
})
export default class AccreditedPage {
  private api = inject(Api);
  private ui = inject(Ui);
  private outbox = inject(Outbox);
  figs = inject(UnitFiguresService);
  t = inject(I18n).t;

  /** The number being counted, kept on the phone until sent (per unit) */
  private readonly key = `rumfa.accredited.${this.api.me()?.area_code ?? ''}`;
  private draft = signal<number | null>(this.load());
  registered = computed(() => this.figs.latest().registered ?? null);
  lastSent = computed(() => this.figs.latest().accredited ?? null);
  value = computed(() => this.draft() ?? this.lastSent() ?? 0);
  unsent = computed(() => this.draft() != null && this.draft() !== this.lastSent());
  log = computed(() => [...this.figs.accreditationUpdates()].reverse());
  warnings = computed(() => this.unsent()
    ? figureFlags({ ...this.figs.latest(), accredited: this.value() }, { final: this.figs.final(), previousAccredited: this.lastSent() })
    : []);

  private load(): number | null {
    try { const v = localStorage.getItem(this.key); return v == null ? null : Math.max(0, Number(v)) || 0; } catch { return null; }
  }
  set(v: unknown) {
    const n = v === '' || v == null ? null : Math.max(0, Math.round(Number(v)));
    this.draft.set(n != null && Number.isFinite(n) ? n : null);
    try { if (this.draft() == null) localStorage.removeItem(this.key); else localStorage.setItem(this.key, String(this.draft())); } catch { /* private mode */ }
  }
  step(by: number) { this.set(Math.max(0, this.value() + by)); }

  async send() {
    if (!this.unsent()) return;
    const flags = this.warnings();
    if (flags.length && !(await this.ui.confirm('Figures do not add up', `${flags.map((f) => f.message).join('. ')}. ${this.t('Send exactly as announced?')}`, 'Send', 'Check again'))) return;
    await this.figs.send('accreditation', { accredited: this.value() });
    this.set(null);
    await this.ui.toast(this.outbox.online() ? 'Sent to the situation room' : 'Saved on phone. It will send when there is signal.');
  }

  pct(x: number) { return `${Math.round(x * 100)}%`; }
  time(iso: string) { return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); }
}
