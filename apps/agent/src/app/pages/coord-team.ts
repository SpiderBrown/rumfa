import { Component, inject, signal } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { FormsModule } from '@angular/forms';
import { IonBackButton, IonButton, IonButtons, IonContent, IonHeader, IonIcon, IonInput, IonItem, IonLabel, IonList, IonListHeader, IonSelect, IonSelectOption, IonTitle, IonToolbar } from '@ionic/angular';
import { normaliseNgPhone, normalisePuCode } from '@rumfa/shared';
import { Api } from '../core/api';
import { I18n } from '../core/i18n';
import { Ui } from '../core/ui';

/** Coordinator: people in my area, and add people one level below me (or volunteers, or my deputy). */
@Component({
  selector: 'page-coord-team',
  imports: [FormsModule, IonBackButton, IonButton, IonButtons, IonContent, IonHeader, IonIcon, IonInput, IonItem, IonLabel, IonList, IonListHeader,
    IonSelect, IonSelectOption, IonTitle, IonToolbar],
  template: `
  <ion-header><ion-toolbar><ion-buttons slot="start"><ion-back-button defaultHref="/" /></ion-buttons>
    <ion-title>{{ t('My team') }}</ion-title></ion-toolbar></ion-header>
  <ion-content>
    <ion-list>
      <ion-list-header>Add a person</ion-list-header>
      <ion-item><ion-input label="Full name" labelPlacement="stacked" [(ngModel)]="n.name" /></ion-item>
      <ion-item><ion-input label="Phone" labelPlacement="stacked" type="tel" [(ngModel)]="n.phone" /></ion-item>
      <ion-item><ion-select [label]="t('Role')" [(ngModel)]="n.role" (ionChange)="roleChanged()">
        @for (r of roles; track r.value) { <ion-select-option [value]="r.value">{{ t(r.label) }}</ion-select-option> }</ion-select></ion-item>
      @if (n.role === 'deputy') {
        <ion-item lines="none"><ion-label class="ion-text-wrap"><p>{{ t('Your deputy works your area with you and can stand in for you.') }}</p></ion-label></ion-item>
      } @else {
        <ion-item><ion-input [label]="t(areaLabel())" labelPlacement="stacked" [(ngModel)]="n.area" /></ion-item>
      }
      <ion-button expand="block" class="ion-margin" (click)="add()"><ion-icon slot="start" name="person-add" />{{ t('Save') }}</ion-button>
      <ion-list-header>People ({{ people().length }})</ion-list-header>
      @for (p of people(); track p.id) {
        <ion-item>
          <ion-label><h2>{{ p.full_name }}</h2><p>{{ p.deputy_of === me.id ? t('Your deputy') : p.role }} · {{ p.area_code }} @if (!p.activated) { · not signed in yet }</p></ion-label>
          <ion-button slot="end" fill="clear" (click)="code(p)"><ion-icon slot="icon-only" name="key" /></ion-button>
          <ion-button slot="end" fill="clear" [href]="'tel:' + p.phone"><ion-icon slot="icon-only" name="call" /></ion-button>
        </ion-item>
      }
    </ion-list>
  </ion-content>`,
})
export default class CoordTeamPage {
  private api = inject(Api);
  private ui = inject(Ui);
  t = inject(I18n).t;
  people = signal<any[]>([]);
  me = this.api.me()!;
  /** Who I may add: one level down the chain, volunteers at units, and a deputy for myself (the API checks the same) */
  roles: { value: string; label: string; level: string }[] = [
    ...(this.me.level === 'ward' || this.me.level === 'lga' ? [{ value: 'agent', label: 'Polling unit agent', level: 'pu' }] : []),
    ...(this.me.level === 'lga' ? [{ value: 'coordinator', label: 'Ward coordinator', level: 'ward' }] : []),
    ...(this.me.level === 'state' ? [{ value: 'coordinator', label: 'LGA coordinator', level: 'lga' }] : []),
    { value: 'volunteer', label: 'Volunteer at a polling unit', level: 'pu' },
    { value: 'deputy', label: 'My deputy', level: this.me.level },
  ];
  n = { name: '', phone: '', role: this.roles[0].value, area: this.me.area_code + '-' };

  constructor() {
    // From "No agent: add now" on a unit
    const pu = inject(ActivatedRoute).snapshot.queryParamMap.get('pu');
    if (pu) { this.n.area = pu; this.n.role = this.roles.some((r) => r.value === 'agent') ? 'agent' : 'volunteer'; }
    void this.load();
  }
  private roleOf(v: string) { return this.roles.find((r) => r.value === v) ?? this.roles[0]; }
  areaLabel() {
    const l = this.roleOf(this.n.role).level;
    return l === 'pu' ? 'Polling unit code (e.g. 19-28-02-003)' : l === 'ward' ? 'Ward code (e.g. 19-28-02)' : 'LGA code (e.g. 19-28)';
  }
  roleChanged() { if (!this.n.area.startsWith(this.me.area_code)) this.n.area = this.me.area_code + '-'; }

  async load() {
    const me = this.api.me()!;
    const rows = await this.api.get<any[]>('/people', { area: me.area_code }).catch(() => this.people());
    this.people.set(rows.filter((p) => p.id !== me.id));
  }

  async add() {
    const me = this.api.me()!;
    const phone = normaliseNgPhone(this.n.phone);
    const deputy = this.n.role === 'deputy';
    const level = this.roleOf(this.n.role).level;
    const area = deputy ? me.area_code : level === 'pu' ? normalisePuCode(this.n.area) : this.n.area.trim();
    if (!this.n.name || !phone || !area) { await this.ui.error('Check the name, phone and code'); return; }
    try {
      await this.api.post('/people', { fullName: this.n.name, phone, role: deputy ? 'coordinator' : this.n.role, level, areaCode: area,
        deputyOf: deputy ? me.id : undefined });
    } catch (e) { await this.ui.error(e); return; }
    await this.ui.toast(`${this.n.name} added. They activate the app on ${phone}, or with an activation code from you.`);
    this.n = { name: '', phone: '', role: this.roles[0].value, area: me.area_code + '-' };
    await this.load();
  }

  /** One-time code the person types instead of an SMS code (valid 48 hours), given with the link to the app */
  async code(p: any) {
    const how = await this.ui.choose(`Activation code for ${p.full_name}`, 'It comes with the link to the app.', [
      { text: 'Send by SMS', value: 'sms' }, { text: 'Send on WhatsApp', value: 'whatsapp' }, { text: 'Show the code', value: 'show' }]);
    if (!how) return;
    try {
      const r = await this.api.post<{ code: string; expiresAt: string; message: string; phone: string | null }>(
        `/people/${p.id}/activation-code`, how === 'sms' ? { send: 'sms' } : {});
      // WhatsApp from the coordinator's own phone, with the message ready
      if (how === 'whatsapp') window.open(`https://wa.me/${(r.phone ?? '').replace(/\D/g, '')}?text=${encodeURIComponent(r.message)}`, '_system');
      if (how === 'sms') await this.ui.toast('Sent by SMS');
      await this.ui.confirm(`Activation code for ${p.full_name}`, `${r.code}\nValid until ${new Date(r.expiresAt).toLocaleString()}.`, 'Done');
    } catch (e) { await this.ui.error(e); }
  }
}
