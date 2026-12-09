import { Component, computed, effect, inject, input, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { IonBackButton, IonButtons, IonContent, IonHeader, IonIcon, IonSpinner, IonTitle, IonToolbar, NavController } from '@ionic/angular';
import { Api } from '../core/api';
import { I18n } from '../core/i18n';
import { Ui } from '../core/ui';
import type { GeoFix } from '../core/geo';
import { PIN_ACCURACY_M, UnitLocations, freshFix, type UnitLocation } from '../core/unit-location';

/**
 * Where a polling unit really is, for directions on election day. Its agent stands there and pins it, with what is
 * near it (a landmark people can say on a call). A coordinator above the unit confirms the agent's pin, or pins it
 * from where they stand. INEC's list has no position for most units, and a map search by name often finds the wrong school.
 */
@Component({
  selector: 'page-pin-unit',
  imports: [FormsModule, IonBackButton, IonButtons, IonContent, IonHeader, IonIcon, IonSpinner, IonTitle, IonToolbar],
  template: `
  <ion-header><ion-toolbar><ion-buttons slot="start"><ion-back-button [defaultHref]="mineMode() ? '/tabs/today' : '/unit-view/' + pu()" /></ion-buttons>
    <ion-title>{{ t(mineMode() ? "Your unit's location" : 'Unit location') }}</ion-title></ion-toolbar></ion-header>
  <ion-content class="ion-padding">
    @if (loc(); as l) {
      <div class="card status" [class]="'card status ' + l.status">
        <span class="ico" [class]="'ico ' + tone(l)"><ion-icon [name]="l.status === 'confirmed' ? 'checkmark-circle' : l.status === 'none' ? 'help-circle' : 'location'" /></span>
        <span class="grow">
          <b>{{ t(title(l)) }}</b>
          <small>{{ sub(l) }}</small>
          @if (l.landmark) { <small class="lm"><ion-icon name="flag" /> {{ l.landmark }}</small> }
          @if (l.differs_m) { <small class="warn">{{ t("The coordinator's pin is") }} {{ km(l.differs_m) }} {{ t("from the agent's") }}</small> }
          @if (l.lat != null) { <a class="map" [href]="mapOf(l.lat, l.lng!)" target="_blank">{{ t('See it on the map') }} <ion-icon name="open-outline" /></a> }
        </span>
      </div>
      @if (!mineMode() && l.status === 'agent') {
        <button class="primary wide" (click)="confirm()" [disabled]="busy()"><ion-icon name="checkmark-circle" />{{ t("Confirm the agent's pin") }}</button>
        <p class="hint">{{ t('Confirm only if you know the unit is there. Or go there and pin it yourself below.') }}</p>
      }

      @if (canPin(l)) {
        <p class="section-title">{{ t(l.status === 'agent' || l.status === 'confirmed' ? 'Pin it again' : 'Pin it') }}</p>
        <div class="card pin">
          <ol class="how">
            <li>{{ t('Stand at the unit: by the gate, or where voting happens.') }}</li>
            <li>{{ t('Go outside, away from roofs and walls, so the phone finds you exactly.') }}</li>
          </ol>
          @if (fixing()) {
            <div class="fixing"><ion-spinner name="crescent" /> {{ t('Finding where you are…') }}</div>
          } @else if (fix(); as f) {
            @if (f.accuracy <= limit) {
              <div class="found ok"><ion-icon name="checkmark-circle" /><span><b>{{ t('Found you') }}</b> · ±{{ f.accuracy }} m
                <a [href]="mapOf(f.lat, f.lng)" target="_blank">{{ t('Check on the map') }}</a></span></div>
            } @else {
              <div class="found weak"><ion-icon name="alert-circle" /><span><b>{{ t('Not precise enough') }}</b> (±{{ f.accuracy }} m).
                {{ t('Step outside, wait a few seconds and try again.') }}</span></div>
            }
            <button class="ghost wide" (click)="find()"><ion-icon name="locate" />{{ t('Try again') }}</button>
          } @else {
            @if (failed()) { <div class="found weak"><ion-icon name="alert-circle" /><span>{{ t('Could not get your location. Turn on location and try again.') }}</span></div> }
            <button class="primary wide" (click)="find()"><ion-icon name="locate" />{{ t('I am at the unit now') }}</button>
          }
        </div>
      }

      @if (canPin(l) || (!mineMode())) {
        <p class="section-title">{{ t("What's near it") }}</p>
        <div class="card">
          <textarea rows="2" maxlength="200" [(ngModel)]="landmark" [placeholder]="t('For example: Agalawa Primary School, beside the central mosque')"></textarea>
          <small class="hint">{{ t('Something people can find by asking. It is read out on calls.') }}</small>
        </div>
        <button class="primary wide save" (click)="save()" [disabled]="busy() || !canSave()"><ion-icon name="save" />{{ t('Save') }}</button>
      }
    } @else { <p class="hint">{{ t('Loading…') }}</p> }
  </ion-content>`,
  styles: `
    .status { display: flex; gap: 12px; align-items: flex-start; }
    .grow { flex: 1; min-width: 0; } .grow b { display: block; font-size: 16px; } .grow small { display: block; color: var(--r-muted); font-size: 13px; margin-top: 2px; }
    .lm { color: var(--r-ink) !important; } .lm ion-icon { vertical-align: -2px; color: var(--r-accent); }
    .warn { color: #b45309 !important; font-weight: 600; }
    .map { display: inline-flex; align-items: center; gap: 4px; margin-top: 8px; font-weight: 700; font-size: 13.5px; color: var(--r-accent); text-decoration: none; }
    .how { margin: 0 0 12px; padding-left: 20px; color: var(--r-ink-2); font-size: 14.5px; } .how li { margin: 4px 0; }
    .fixing { display: flex; align-items: center; gap: 10px; padding: 12px 0; font-weight: 600; color: var(--r-ink-2); }
    .found { display: flex; gap: 10px; align-items: flex-start; padding: 10px 12px; border-radius: 12px; margin-bottom: 10px; font-size: 14px; }
    .found ion-icon { font-size: 22px; flex: none; } .found a { margin-left: 6px; color: var(--r-accent); font-weight: 700; }
    .found.ok { background: #ecfdf3; color: #166534; } .found.weak { background: #fff7ed; color: #9a3412; }
    textarea { width: 100%; border: 1px solid var(--r-line); border-radius: 12px; padding: 10px 12px; font: inherit; font-size: 15px; resize: none; background: #fff; }
    .hint { display: block; color: var(--r-muted); font-size: 13px; margin: 6px 2px 0; }
    .wide { width: 100%; justify-content: center; }
    .primary, .ghost { display: flex; align-items: center; gap: 8px; border-radius: 14px; padding: 14px 16px; font: inherit; font-weight: 700; font-size: 15.5px; }
    .primary { border: 0; background: var(--r-accent); color: #fff; } .primary:disabled { opacity: .5; }
    .ghost { border: 1px solid var(--r-line); background: #fff; color: var(--r-ink); }
    .save { margin-top: 14px; }
  `,
})
export default class PinUnitPage {
  private api = inject(Api);
  private ui = inject(Ui);
  private nav = inject(NavController);
  private units = inject(UnitLocations);
  t = inject(I18n).t;
  /** A unit a coordinator opened; none: my own unit */
  code = input<string | undefined>(undefined);
  readonly limit = PIN_ACCURACY_M;

  pu = computed(() => this.code() ?? this.api.me()?.area_code ?? '');
  mineMode = computed(() => !this.code() || this.code() === this.api.me()?.area_code);
  other = signal<UnitLocation | null>(null);
  loc = computed(() => (this.mineMode() ? this.units.mine() : this.other()));
  fix = signal<GeoFix | null>(null);
  fixing = signal(false);
  failed = signal(false);
  busy = signal(false);
  landmark = '';

  constructor() {
    effect(() => {
      if (this.mineMode()) { void this.units.load().then(() => (this.landmark ||= this.units.mine().landmark ?? '')); this.landmark = this.units.mine().landmark ?? ''; }
      else void this.load();
    });
  }
  async load() {
    try { const l = await this.api.get<UnitLocation>(`/units/${this.pu()}/location`); this.other.set(l); this.landmark = l.landmark ?? ''; }
    catch (e) { await this.ui.error(e); }
  }

  /** Its agent until a coordinator confirms it; a coordinator any time */
  canPin(l: UnitLocation) { return !this.mineMode() || l.status !== 'confirmed'; }
  canSave() {
    const f = this.fix();
    if (f) return f.accuracy <= this.limit;
    // the landmark alone, once there is a pin (mine: until confirmed)
    const l = this.loc();
    return !!l && (l.lat != null || !this.mineMode()) && this.landmark.trim() !== (l.landmark ?? '');
  }

  async find() {
    this.fixing.set(true); this.failed.set(false); this.fix.set(null);
    const f = await freshFix();
    this.fixing.set(false);
    if (!f) this.failed.set(true); else this.fix.set(f);
  }

  async save() {
    const f = this.fix();
    this.busy.set(true);
    try {
      if (this.mineMode() && f) {
        await this.units.pin(f, this.landmark);
        await this.ui.toast(this.api.live() ? 'Saved. Your coordinator will confirm it.' : 'Saved on the phone. It goes when there is signal.');
      } else {
        const body = f ? { lat: f.lat, lng: f.lng, accuracy: f.accuracy, landmark: this.landmark } : { landmark: this.landmark };
        const l = await this.api.put<UnitLocation>(`/units/${this.pu()}/location`, body);
        if (this.mineMode()) await this.units.load(); else this.other.set(l);
        await this.ui.toast('Saved');
      }
      this.fix.set(null);
      this.nav.back();
    } catch (e) { await this.ui.error(e); } finally { this.busy.set(false); }
  }

  async confirm() {
    this.busy.set(true);
    try { this.other.set(await this.api.post<UnitLocation>(`/units/${this.pu()}/location/confirm`, {})); await this.ui.toast('Confirmed'); }
    catch (e) { await this.ui.error(e); } finally { this.busy.set(false); }
  }

  title(l: UnitLocation) {
    return { none: 'Not pinned yet', official: "From INEC's list", agent: this.mineMode() ? 'Pinned by you' : "Pinned by the unit's agent", confirmed: 'Confirmed' }[l.status];
  }
  sub(l: UnitLocation): string {
    const when = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) : '');
    switch (l.status) {
      case 'none': return this.t(this.mineMode() ? 'Coordinators use it to find your unit on election day.' : 'Nobody has pinned this unit yet. Its agent can pin it, or you can from there.');
      case 'official': return this.t('It may not be exact. Pin it if you are there.');
      case 'agent': return `${l.set_by ?? ''} · ${when(l.set_at)}${l.accuracy_m != null ? ` · ±${l.accuracy_m} m` : ''} · ${this.t(this.mineMode() ? 'waiting for your coordinator to confirm' : 'not confirmed yet')}`;
      case 'confirmed': return `${this.t('by')} ${l.confirmed_by ?? ''} · ${when(l.confirmed_at)}${this.mineMode() ? ' · ' + this.t('ask them if it needs to change') : ''}`;
    }
  }
  tone(l: UnitLocation) { return l.status === 'confirmed' ? 'teal' : l.status === 'none' ? 'orange' : 'blue'; }
  km(m: number) { return m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${m} m`; }
  mapOf(lat: number, lng: number) { return `https://www.google.com/maps/search/?api=1&query=${lat},${lng}`; }
}
