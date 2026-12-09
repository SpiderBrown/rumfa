import { Component, computed, effect, inject, input, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { IonIcon } from '@ionic/angular';
import { Clock } from './clock';
import { I18n } from './i18n';
import { Outbox } from './outbox';
import { ResultStatus, diffLines, type MyResult } from './result-status';
import { Ui } from './ui';
import { Api } from './api';

/**
 * The check of the agent's result, right after it is sent: the sheet photo being read (usually under a minute), then
 * what the reading found. Shown on the result page straight after Send, while the agent still holds the sheet, and
 * pinned under the top panel on Today until it is settled. When the reading needs the agent (different figures, a
 * photo that can't be read, another unit's sheet), this is where they settle it.
 */
@Component({
  selector: 'result-check',
  imports: [RouterLink, IonIcon],
  template: `
  @if (view(); as v) {
    <section class="rc" id="result-check" [class.ok]="v === 'ok'" [class.act]="v === 'action'" [class.wait]="v === 'reading' || v === 'sending'">
      <small class="lbl">{{ t('Result check') }}</small>
      @switch (v) {
        @case ('sending') {
          <b class="ttl"><ion-icon name="cloud-upload-outline" />{{ outbox.online() ? t('Sending your result…') : t('Waiting for signal to send your result') }}</b>
          <p>{{ t('The check starts as soon as it arrives.') }}</p>
        }
        @case ('reading') {
          <b class="ttl"><ion-icon name="scan-outline" />{{ r()?.sheet_status === 'reading' ? t('Reading your sheet photo…') : t('Checking your result…') }}</b>
          @if (slow()) { <p>{{ t('Taking longer than usual. You can carry on: you will get a notification.') }}</p> }
          @else { <p>{{ t('Usually under a minute. Keep the signed sheet with you until it is done.') }}</p> }
          <div class="bar"><i></i></div>
        }
        @case ('ok') {
          <b class="ttl"><ion-icon name="checkmark-circle" />{{ r()?.review?.review === 'resolved' ? settledText(r()!) : t('Sheet read: it matches your figures.') }}</b>
          @if (r()?.outcome) { <p>{{ r()!.outcome }}</p> } @else { <p>{{ t('Nothing more to do for the result.') }}</p> }
        }
        @case ('info') {
          <b class="ttl"><ion-icon name="document-text-outline" />{{ r()?.sheet_status === 'not_read' ? t('Your sheet photo is saved. The situation room will look at it.') : t('Result received') }}</b>
          @if (r()?.outcome) { <p>{{ r()!.outcome }}</p> }
        }
        @case ('action') {
          @let x = r()!;
          @if (x.review?.review === 'needed' || x.sheet_status === 'differs') {
            <b class="ttl"><ion-icon name="alert-circle" />{{ t('Your sheet photo shows different figures') }}</b>
            @if (lines().length === 1 && x.review?.review === 'needed') {
              @let d = lines()[0];
              <!-- One figure: the two numbers themselves are the answers, so nobody has to work out "mine" or "the sheet" -->
              <p>{{ t('Look at the signed sheet.') }} <b>{{ t(d.label) }}</b>: {{ t('which number is on it?') }}</p>
              <div class="nums">
                <button (click)="settle('agent', d.mine)"><b>{{ d.mine ?? '–' }}</b><small>{{ t('is correct') }}</small><span>{{ t('what you typed') }}</span></button>
                <button (click)="settle('sheet', d.sheet)"><b>{{ d.sheet ?? '–' }}</b><small>{{ t('is correct') }}</small><span>{{ t('what we read on the photo') }}</span></button>
              </div>
              <button class="neither" routerLink="/result" [queryParams]="{ photo: 1 }"><ion-icon name="camera" />{{ t('Neither, or I can\'t tell: take the photo again') }}</button>
            } @else {
              <p>{{ t('Look at the signed sheet. Which figures are right?') }}</p>
              @if (lines().length) {
                <table>
                  <tr><th></th><th>{{ t('You typed') }}</th><th>{{ t('Sheet shows') }}</th></tr>
                  @for (d of lines(); track d.key) { <tr><td>{{ t(d.label) }}</td><td>{{ d.mine ?? '–' }}</td><td class="d">{{ d.sheet ?? '–' }}</td></tr> }
                </table>
              }
              @if (x.review?.review === 'needed') {
                <div class="two">
                  <button class="p" (click)="settle('agent')">{{ t('What I typed is right') }}</button>
                  <button (click)="settle('sheet')">{{ t('The photo is right') }}</button>
                </div>
              }
              <div class="two">
                <button routerLink="/result">{{ t('Correct my figures') }}</button>
                <button routerLink="/result" [queryParams]="{ photo: 1 }">{{ t('Take the photo again') }}</button>
              </div>
            }
            <!-- A number changed on the sheet itself is evidence: the legal desk looks at it -->
            @if (altered()) { <p class="flagged"><ion-icon name="flag" />{{ t('Sent to the legal desk: the sheet looks written over.') }}</p> }
            @else { <button class="flag" (click)="flagAltered()"><ion-icon name="flag" />{{ t('The sheet looks written over or changed') }}</button> }
          } @else if (x.sheet_status === 'wrong_unit') {
            <b class="ttl"><ion-icon name="alert-circle" />{{ t('This photo shows another unit\\'s sheet') }}</b>
            <p>{{ t('Take a photo of your own unit\\'s signed sheet. Your figures are already sent; only the photo is needed.') }}</p>
            <div class="two"><button class="p" routerLink="/result" [queryParams]="{ photo: 1 }"><ion-icon name="camera" />{{ t('Take the photo again') }}</button></div>
          } @else {
            <b class="ttl"><ion-icon name="camera" />{{ t('Your sheet photo could not be read clearly') }}</b>
            <p>{{ t('The whole sheet, flat, in good light, not blurred. Your figures are already sent; only the photo is needed.') }}</p>
            <div class="two"><button class="p" routerLink="/result" [queryParams]="{ photo: 1 }"><ion-icon name="camera" />{{ t('Take the photo again') }}</button></div>
          }
        }
      }
    </section>
  }`,
  styles: `
    .rc { display: block; padding: 14px 16px; border-radius: 18px; background: #fff; border: 1px solid var(--r-line); color: var(--r-ink); }
    .rc.ok { background: #f3faf5; border-color: #cfe9d7; } .rc.act { background: #fff7ed; border: 2px solid #f59e0b; box-shadow: 0 4px 14px rgba(245,158,11,.15); }
    .lbl { display: block; font-size: 12px; font-weight: 800; letter-spacing: .05em; text-transform: uppercase; color: var(--r-muted); }
    .rc.ok .lbl { color: #15803d; } .rc.act .lbl { color: #9a3412; }
    .ttl { display: flex; align-items: flex-start; gap: 8px; margin-top: 6px; font-size: 16px; font-weight: 800; line-height: 1.3; }
    .ttl ion-icon { font-size: 22px; flex: none; color: var(--r-accent); } .rc.ok .ttl ion-icon { color: #16a34a; } .rc.act .ttl ion-icon { color: #d97706; }
    p { margin: 6px 0 0; font-size: 14px; color: var(--r-ink-2); line-height: 1.4; }
    .bar { height: 5px; margin-top: 12px; border-radius: 3px; background: var(--r-accent-soft); overflow: hidden; }
    .bar i { display: block; width: 40%; height: 100%; border-radius: 3px; background: var(--r-accent); animation: mv 1.4s infinite ease-in-out; }
    @keyframes mv { 0% { margin-left: -40%; } 100% { margin-left: 100%; } }
    table { width: 100%; margin-top: 10px; border-collapse: collapse; font-size: 14px; }
    th { font-size: 12px; font-weight: 700; text-align: left; color: #9a3412; } td, th { padding: 5px 6px; border-bottom: 1px solid #fed7aa; }
    td.d { font-weight: 800; color: #9a3412; }
    .two { display: flex; gap: 8px; margin-top: 10px; }
    .two button { flex: 1; display: flex; align-items: center; justify-content: center; gap: 6px; min-height: 46px; padding: 6px 8px; border-radius: 12px;
      border: 1.5px solid #d5dae1; background: #fff; font: inherit; font-size: 14px; font-weight: 700; color: var(--r-ink); line-height: 1.2; }
    .two button.p { background: var(--r-accent); border-color: var(--r-accent); color: #fff; }
    .two button ion-icon { font-size: 18px; }
    .nums { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-top: 10px; }
    .nums button { display: flex; flex-direction: column; align-items: center; gap: 2px; padding: 12px 6px; border-radius: 16px; border: 2px solid #d5dae1; background: #fff; font: inherit; color: var(--r-ink); }
    .nums b { font-size: 30px; line-height: 1.1; } .nums small { font-size: 14px; font-weight: 800; } .nums span { font-size: 12px; color: var(--r-muted); }
    .nums button:active { border-color: var(--r-accent); background: var(--r-accent-soft); }
    .neither { display: flex; align-items: center; justify-content: center; gap: 6px; width: 100%; min-height: 44px; margin-top: 8px; border: 0; background: none;
      font: inherit; font-size: 14px; font-weight: 700; color: var(--r-blue); }
    .flag { display: flex; align-items: center; gap: 6px; margin-top: 10px; padding: 0; border: 0; background: none; font: inherit; font-size: 13.5px; font-weight: 700; color: #9a3412; }
    .flagged { display: flex; align-items: center; gap: 6px; font-weight: 700; color: #9a3412; }
  `,
})
export class ResultCheck {
  /** On the result page: the version just sent, and whether a photo went with it (until it arrives, say "sending") */
  expectVersion = input<number | null>(null);
  expectPhoto = input(false);
  /** On Today: hide a settled check a while after it was done */
  fade = input(false);

  rs = inject(ResultStatus);
  outbox = inject(Outbox);
  private ui = inject(Ui);
  private clock = inject(Clock);
  t = inject(I18n).t;
  r = this.rs.latest;
  lines = computed(() => { const r = this.r(); return r ? diffLines(r) : []; });

  /** When this screen first saw the reading start: after 2 minutes it says it is taking longer */
  private readingSince = signal<number | null>(null);
  private track = effect(() => {
    const reading = this.rs.check() === 'reading';
    if (reading && this.readingSince() === null) this.readingSince.set(Date.now());
    if (!reading && this.readingSince() !== null) this.readingSince.set(null);
  });
  slow = computed(() => { this.clock.sec(); const s = this.readingSince(); return s !== null && Date.now() - s > 120_000; });

  view = computed<'sending' | 'reading' | 'ok' | 'info' | 'action' | null>(() => {
    const r = this.r(), v = this.expectVersion();
    if (v !== null && (!r || r.version < v || (this.expectPhoto() && !r.has_photo))) return 'sending';
    const c = this.rs.check();
    if (!c || !r) return null;
    if (this.fade() && (c === 'ok' || c === 'info')) {
      this.clock.min();
      const done = Date.parse(r.review?.decided_at ?? r.processed_at ?? r.submitted_at);
      if (Date.now() - done > 10 * 60_000) return null;
    }
    return c;
  });

  /** The agent settles it: their figures, or the sheet reading's, become the final result */
  async settle(choice: 'agent' | 'sheet', n?: number | null) {
    const ok = await this.ui.confirm(n != null ? `${n} ${this.t('is correct?')}` : choice === 'agent' ? 'Keep your figures?' : 'Use the figures on the sheet?',
      choice === 'agent' ? 'Your figures become the final result for your unit. The situation room can still see both.'
        : 'The figures read from the sheet photo become the final result for your unit.', 'Yes', 'Cancel');
    if (!ok) return;
    try { await this.rs.resolve(choice); await this.ui.toast('Saved as the final result'); }
    catch (e) { await this.ui.error(e); }
  }
  /** "The sheet looks written over": a case for the legal desk, with the figures that differ */
  private api = inject(Api);
  altered = computed(() => { const r = this.r(); return !!r && this.flaggedFor() === `${r.id}`; });
  private flaggedFor = signal<string | null>(localStorage.getItem('rumfa.sheetflag'));
  async flagAltered() {
    const r = this.r(); if (!r) return;
    if (!(await this.ui.confirm('The sheet looks written over?', 'The legal desk is told, with your photo and both sets of figures.', 'Tell them', 'Cancel'))) return;
    const what = this.lines().map((d) => `${d.label}: typed ${d.mine ?? '–'}, photo ${d.sheet ?? '–'}`).join('; ');
    await this.outbox.add('incident', { pu: this.api.me()!.area_code, category: 'result_dispute', severity: 'high',
      description: `Result sheet looks written over or changed (result ${r.version}). ${what}` }, 'Sheet looks written over');
    localStorage.setItem('rumfa.sheetflag', r.id); this.flaggedFor.set(r.id);
    await this.ui.toast('Sent to the legal desk');
  }
  settledText(r: MyResult) {
    const who = r.review?.decided_by === 'you' ? this.t('You') : r.review?.decided_by === 'room' ? this.t('The situation room') : this.t('Your team');
    const what = r.review?.final_choice === 'sheet' ? this.t('kept the sheet figures') : r.review?.final_choice === 'custom' ? this.t('entered the checked figures')
      : this.t('kept your figures');
    return `${who} ${what}.`;
  }
}
