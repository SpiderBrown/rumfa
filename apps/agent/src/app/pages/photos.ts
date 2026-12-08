import { Component, OnDestroy, effect, inject, signal } from '@angular/core';
import { IonBackButton, IonButtons, IonContent, IonHeader, IonIcon, IonTitle, IonToolbar } from '@ionic/angular';
import { I18n } from '../core/i18n';
import { MAX_PHOTOS, PhotoAlbum, saveToPhone, type KeptPhoto } from '../core/photo-album';
import { Ui } from '../core/ui';

const KIND: Record<string, string> = { chat: 'Chat', report: 'Report', sos: 'SOS', sheet: 'Result sheet', other: 'Photo' };

/**
 * Every photo taken in the app, kept on this phone (inside the app, not in the phone's gallery). Each one can be put in
 * the phone's own photos on purpose.
 */
@Component({
  selector: 'page-photos',
  imports: [IonBackButton, IonButtons, IonContent, IonHeader, IonIcon, IonTitle, IonToolbar],
  template: `
  <ion-header><ion-toolbar><ion-buttons slot="start"><ion-back-button defaultHref="/tabs/me" /></ion-buttons>
    <ion-title>{{ t('Photos on this phone') }}</ion-title></ion-toolbar></ion-header>
  <ion-content class="ion-padding">
    <p class="lede">{{ t('A copy of every photo you take in the app stays here, also after it is sent. They are not in your phone gallery: open one and tap Save to phone to put it there.') }}</p>
    @if (!loaded()) { <p class="empty">{{ t('Loading…') }}</p> }
    @else if (!photos().length) { <p class="empty">{{ t('No photos yet.') }}</p> }
    <div class="grid">
      @for (p of photos(); track p.id) {
        <button class="cell" (click)="open.set(p)" [attr.aria-label]="t(kind(p))">
          <img [src]="url(p)" alt="" loading="lazy" /><span class="tag">{{ t(kind(p)) }} · {{ when(p.at) }}</span></button>
      }
    </div>
    @if (photos().length) { <p class="note">{{ photos().length }} · {{ mb() }} MB · {{ t('the oldest go after') }} {{ max }}</p> }
    @if (open(); as p) {
      <div class="viewer">
        <img [src]="url(p)" alt="" />
        <div class="cap">{{ p.label }} · {{ full(p.at) }}</div>
        <div class="acts">
          <button class="save" (click)="save(p)"><ion-icon name="download-outline" /> {{ t('Save to phone') }}</button>
          <button class="close" (click)="open.set(null)"><ion-icon name="close" /> {{ t('Close') }}</button>
        </div>
      </div>
    }
  </ion-content>`,
  styles: `.lede { color: var(--r-muted); font-size: 13.5px; margin: 0 0 12px; } .empty { color: var(--r-muted); text-align: center; margin-top: 40px; }
    .grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 4px; }
    .cell { position: relative; border: 0; padding: 0; aspect-ratio: 1; overflow: hidden; border-radius: 8px; background: #eef1f4; }
    .cell img { width: 100%; height: 100%; object-fit: cover; display: block; }
    .tag { position: absolute; left: 0; right: 0; bottom: 0; padding: 3px 5px; background: linear-gradient(transparent, rgba(0,0,0,.6)); color: #fff;
      font-size: 10.5px; font-weight: 600; text-align: left; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .note { color: var(--r-muted); font-size: 12px; text-align: center; margin-top: 14px; }
    .viewer { position: fixed; inset: 0; z-index: 1000; background: rgba(0,0,0,.94); display: flex; flex-direction: column; align-items: center; justify-content: center; }
    .viewer img { max-width: 100%; max-height: 72%; }
    .acts { display: flex; gap: 10px; } .close { display: flex; align-items: center; gap: 6px; border: 1px solid rgba(255,255,255,.4); border-radius: 99px;
      padding: 11px 18px; background: transparent; color: #fff; font: inherit; font-weight: 700; }
    .cap { color: #e5e7eb; font-size: 13px; margin: 12px 16px; text-align: center; }
    .save { display: flex; align-items: center; gap: 6px; border: 0; border-radius: 99px; padding: 11px 18px; background: #fff; color: #14171f; font: inherit; font-weight: 700; }`,
})
export default class PhotosPage implements OnDestroy {
  private album = inject(PhotoAlbum);
  private ui = inject(Ui);
  t = inject(I18n).t;
  readonly max = MAX_PHOTOS;
  photos = signal<KeptPhoto[]>([]);
  loaded = signal(false);
  open = signal<KeptPhoto | null>(null);
  private urls = new Map<string, string>();

  constructor() {
    effect(() => { this.album.changed(); void this.album.mine().then((p) => { this.photos.set(p); this.loaded.set(true); }); });
  }
  ngOnDestroy() { this.urls.forEach((u) => URL.revokeObjectURL(u)); }

  url(p: KeptPhoto) { let u = this.urls.get(p.id); if (!u) { u = URL.createObjectURL(p.blob); this.urls.set(p.id, u); } return u; }
  kind(p: KeptPhoto) { return KIND[p.kind] ?? 'Photo'; }
  mb() { return (this.photos().reduce((n, p) => n + p.size, 0) / 1048576).toFixed(1); }
  when(at: number) { return new Date(at).toLocaleDateString([], { day: 'numeric', month: 'short' }); }
  full(at: number) { return new Date(at).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }); }
  async save(p: KeptPhoto) {
    const r = await saveToPhone(p.blob, `rumfa-${p.kind}-${new Date(p.at).toISOString().slice(0, 19).replace(/[:T]/g, '-')}.jpg`);
    if (r === 'downloaded') await this.ui.toast(this.t('Saved to your downloads'), 'medium');
  }
}
