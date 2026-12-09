import { Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { IonBackButton, IonButtons, IonContent, IonFooter, IonHeader, IonIcon, IonSpinner, IonTitle, IonToolbar } from '@ionic/angular';
import { UNIT_FIGURE_ITEMS, checkResult, figureFlags, partyColour, usedBallots, type ResultFigures, type UnitFigures } from '@rumfa/shared';
import { Api } from '../core/api';
import { Outbox } from '../core/outbox';
import { I18n } from '../core/i18n';
import { Ui } from '../core/ui';
import { SheetCamera, type SheetShot } from '../core/sheet-camera';
import { IrevChecks } from '../core/irev-checks';
import { Originals } from '../core/originals';
import { UnitFiguresService } from '../core/unit-figures';
import { ResultCheck } from '../core/result-check';
import { ResultStatus } from '../core/result-status';

/**
 * EC8A result in the order the information arrives at the unit:
 * 1 the summary figures (registered, accredited, used, unused, spoiled, rejected, valid), 2 the votes for each party,
 * 3 a photo of the signed sheet (in-app camera), 4 read back and submit, then 5 the IReV check, which waits for INEC
 * to upload the sheet: the app looks every 5 minutes, and the agent can look now.
 * The arithmetic is checked before submitting; the agent can still submit what the sheet says.
 */
interface ResultDraft {
  figs?: Record<string, number | null>; votes?: Record<string, number | null>; usedDiffers?: boolean;
  /** The figures last sent: their version and what they were */
  sent?: { version: number; sig: string; at: number };
  photoSent?: boolean;
  savedAt?: number;
}
const draftKey = (pu: string) => `rumfa.result.draft.${pu}`;
/** This unit's draft; one from more than 3 days ago belongs to another election and is dropped */
function readDraft(pu: string): ResultDraft {
  try {
    const d: ResultDraft = JSON.parse(localStorage.getItem(draftKey(pu)) ?? '{}') ?? {};
    return d.savedAt && Date.now() - d.savedAt > 3 * 86_400_000 ? {} : d;
  } catch { return {}; }
}

@Component({
  selector: 'page-result',
  imports: [FormsModule, RouterLink, IonBackButton, IonButtons, IonContent, IonFooter, IonHeader, IonIcon, IonSpinner, IonTitle, IonToolbar, SheetCamera, ResultCheck],
  template: `
  <ion-header><ion-toolbar>
    <ion-buttons slot="start"><ion-back-button defaultHref="/" /></ion-buttons>
    <ion-title>{{ t('Send result') }} · EC8A</ion-title></ion-toolbar>
    <div class="steps">
      @for (s of stepNames; track s; let i = $index) {
        <button class="st" [class.on]="step() === i" [class.done]="step() > i" [disabled]="!canGo(i)" (click)="go(i)">
          <span class="n">@if (step() > i) { <ion-icon name="checkmark" /> } @else { {{ i + 1 }} }</span><span class="l">{{ t(s) }}</span></button>
      }
    </div>
  </ion-header>
  <ion-content class="ion-padding">
    @switch (step()) {
      @case (0) {
        <p class="lede">{{ t('Polling unit') }} {{ pu }} · {{ t('copy the figures exactly as announced and written on the sheet.') }}</p>
        @if (draft.sent) { <p class="note ok"><ion-icon name="checkmark-circle" /> {{ t('Your figures are saved on the server. Change them only if the sheet says something else.') }}</p> }
        @else if (prefilled) { <p class="note ok"><ion-icon name="checkmark-circle" /> {{ t('Figures you already sent are filled in. Check them against the sheet.') }}</p> }
        <div class="card flat">
          @for (f of header; track f.key) {
            <label class="fig"><span class="it">{{ f.item }}</span><span class="fl">{{ t(f.label) }}</span>
              <input type="number" inputmode="numeric" min="0" [(ngModel)]="figs[f.key]" (ngModelChange)="bump()" /></label>
          }
          <div class="fig calc"><span class="it">8</span><span class="fl">{{ t('Total used ballot papers') }}<small>{{ t('Spoiled + rejected + valid') }}</small></span>
            <b>{{ used() ?? '…' }}</b></div>
          <button class="link" (click)="usedDiffers = !usedDiffers; bump()">{{ usedDiffers ? t('Item 8 is the same as the sheet') : t('The sheet shows a different item 8') }}</button>
          @if (usedDiffers) {
            <label class="fig"><span class="it">8</span><span class="fl">{{ t('Item 8 as written on the sheet') }}</span>
              <input type="number" inputmode="numeric" min="0" [(ngModel)]="figs['used']" (ngModelChange)="bump()" /></label>
          }
        </div>
        @for (w of ballotIssues(); track w.flag) { <p class="warn"><ion-icon name="alert-circle" /> {{ w.message }}</p> }
      }
      @case (1) {
        <p class="lede">{{ t('Votes for each party, as called out and written on the sheet.') }}</p>
        <div class="card flat">
          @for (p of parties(); track p) {
            <label class="fig party"><span class="dot" [style.background]="colour(p)"></span><span class="fl"><b>{{ p }}</b></span>
              <input type="number" inputmode="numeric" min="0" [(ngModel)]="votes[p]" (ngModelChange)="bump()" /></label>
          }
        </div>
        <div class="sum" [class.bad]="sum() !== (figs['totalValid'] ?? 0)">
          <span>{{ t('Party votes add up to') }} <b>{{ sum() }}</b></span>
          <span>{{ t('Total valid on sheet') }} <b>{{ figs['totalValid'] ?? 0 }}</b></span>
        </div>
      }
      @case (2) {
        @if (draft.sent) { <p class="note ok"><ion-icon name="cloud-done" /> {{ outbox.online() ? t('Figures and votes are saved. The photo follows them.') : t('Figures and votes are saved on the phone and go first when there is signal. The photo follows them.') }}</p> }
        @if (draft.photoSent) { <p class="hint">{{ t('A photo was already added. Take another only if the first one did not show the sheet well.') }}</p> }
        <p class="lede">{{ t('Now a photo of the signed and stamped sheet. Lay it flat in good light; all four corners and every figure must show.') }}</p>
        @if (photoUrl()) {
          <button class="shot" (click)="camera.set(true)"><img [src]="photoUrl()" alt="{{ t('Your photo of the sheet') }}" /><span><ion-icon name="refresh" /> {{ t('Retake') }}</span></button>
        } @else {
          <button class="snap" (click)="camera.set(true)"><span class="ico teal"><ion-icon name="camera" /></span>
            <b>{{ t('Take photo of signed sheet') }}</b><small>{{ t('Time and place are printed on the photo') }}</small></button>
        }
        <p class="hint">{{ t('A clear copy is sent now; the full-size photo stays on your phone in case the room needs it.') }}</p>
      }
      @case (3) {
        <p class="lede">{{ t('Read everything back against the sheet before you send.') }}</p>
        @if (photoUrl()) { <button class="thumb" (click)="big.set(!big())"><img [src]="photoUrl()" [class.big]="big()" alt="" /><span>{{ big() ? t('Tap to make smaller') : t('Your photo: tap to make bigger') }}</span></button> }
        @else { <p class="warn"><ion-icon name="alert-circle" /> {{ t('No photo of the sheet. Go back and take one if you can.') }}</p> }
        <div class="card flat rb">
          <div class="rh"><span>{{ t('Summary') }}</span><button class="link" (click)="step.set(0)">{{ t('Edit') }}</button></div>
          @for (f of header; track f.key) { <div class="rr"><span>{{ f.item }} · {{ t(f.label) }}</span><b>{{ figs[f.key] ?? 0 }}</b></div> }
          <div class="rr"><span>8 · {{ t('Total used ballot papers') }}</span><b>{{ usedDiffers ? figs['used'] : used() }}</b></div>
          <div class="rh"><span>{{ t('Votes') }}</span><button class="link" (click)="step.set(1)">{{ t('Edit') }}</button></div>
          @for (p of parties(); track p) { <div class="rr"><span><i class="dot" [style.background]="colour(p)"></i>{{ p }}</span><b>{{ votes[p] ?? 0 }}</b></div> }
        </div>
        @for (i of issues(); track i.code) { <p class="warn"><ion-icon name="alert-circle" /> {{ i.message }}</p> }
        @for (w of ballotIssues(); track w.flag) { <p class="warn"><ion-icon name="alert-circle" /> {{ w.message }}</p> }
        @if (issues().length) { <p class="hint">{{ t('If the sheet itself has these figures, submit anyway: the situation room will look at it.') }}</p> }
      }
      @case (4) {
        <div class="sent"><ion-icon name="checkmark-circle" /><b>{{ t('Result saved') }}</b>
          <span>{{ outbox.online() ? t('It is on its way to the situation room.') : t('No internet: it will send by itself, or send it by SMS from the waiting list.') }}</span></div>
        <!-- The reading of the sheet photo, seconds after it arrives: the agent still has the sheet in hand -->
        <result-check class="check" [expectVersion]="draft.sent?.version ?? null" [expectPhoto]="!!draft.photoSent" />
        <p class="section-title">{{ t('Later: check IReV') }}</p>
        <div class="card irev">
          @if (irev.pending().length) {
            <span class="ico orange"><ion-icon name="document-text" /></span>
            <div><b>{{ t('Your sheet is on IReV') }}</b><small>{{ t('Compare it with the sheet you signed.') }}</small></div>
            <button class="go" routerLink="/irev-check">{{ t('Compare') }}</button>
          } @else if (irev.list().length) {
            <span class="ico teal"><ion-icon name="checkmark-done" /></span>
            <div><b>{{ t('IReV checked') }}</b><small>{{ irev.list()[0].status === 'matches' ? t('You said it matches.') : t('You said it is different. The legal desk has it.') }}</small></div>
            <button class="go ghost" routerLink="/irev-check">{{ t('Open') }}</button>
          } @else {
            <span class="ico grey"><ion-icon name="hourglass" /></span>
            <div><b>{{ t('Waiting for INEC to upload') }}</b><small>{{ t('The app looks every 5 minutes and tells you when it is there.') }}@if (irev.lastLook()) { {{ t('Last looked') }} {{ time(irev.lastLook()!) }}. }</small></div>
            <button class="go" (click)="checkIrev()" [disabled]="looking()">@if (looking()) { <ion-spinner name="dots" /> } @else { {{ t('Check now') }} }</button>
          }
        </div>
        <p class="hint">{{ t('If IReV shows different figures, say so on the next screen: a copy of the IReV sheet is kept with your report as evidence.') }}</p>
      }
    }
  </ion-content>
  <ion-footer class="ion-no-border"><div class="foot">
    @if (step() === 4) { <button class="primary" routerLink="/">{{ t('Done') }}</button> }
    @else {
      @if (step() > 0) { <button class="ghost" (click)="step.set(step() - 1)">{{ t('Back') }}</button> }
      @if (step() < 3) { <button class="primary" (click)="next()">{{ t('Next') }}</button> }
      @else { <button class="primary send" (click)="submit()"><ion-icon name="send" />{{ t('Submit result') }}</button> }
    }
  </div></ion-footer>
  @if (camera()) { <sheet-camera [label]="'PU ' + pu" (taken)="photoTaken($event)" (closed)="camera.set(false)" /> }`,
  styles: `
    result-check.check { display: block; margin: 14px 0 4px; }
    .steps { display: flex; gap: 4px; padding: 6px 10px 10px; background: var(--ion-toolbar-background, #f3f4f6); overflow-x: auto; }
    .st { flex: 1; display: flex; flex-direction: column; align-items: center; gap: 3px; border: 0; background: none; font: inherit; color: var(--r-muted); padding: 0; min-width: 52px; }
    .st .n { width: 26px; height: 26px; border-radius: 50%; display: grid; place-items: center; background: #e5e7eb; font-size: 13px; font-weight: 800; }
    .st .l { font-size: 11px; font-weight: 700; }
    .st.on { color: var(--r-accent); } .st.on .n { background: var(--r-accent); color: #fff; }
    .st.done .n { background: #16a34a; color: #fff; } .st:disabled { opacity: .5; }
    .lede { margin: 4px 2px 12px; color: var(--r-ink-2); font-size: 15px; }
    .note { display: flex; gap: 6px; align-items: center; font-size: 14px; margin: 0 2px 10px; } .note.ok { color: #16a34a; }
    .fig { display: flex; align-items: center; gap: 12px; padding: 10px 14px; border-bottom: 1px solid var(--r-line-soft); }
    .it { width: 26px; height: 26px; border-radius: 8px; background: var(--r-accent-soft); color: var(--r-accent); display: grid; place-items: center; font-size: 13px; font-weight: 800; flex: none; }
    .fl { flex: 1; font-size: 15px; } .fl small { display: block; color: var(--r-muted); font-size: 12px; }
    .fig input { width: 112px; font: inherit; font-size: 22px; font-weight: 700; text-align: right; padding: 8px 10px; border: 1.5px solid #d5dae1; border-radius: 12px; background: #fff; }
    .fig input:focus { outline: none; border-color: var(--r-accent); box-shadow: 0 0 0 3px rgba(15,118,110,.15); }
    .fig.calc b { font-size: 22px; padding-right: 10px; }
    .dot { width: 14px; height: 14px; border-radius: 50%; flex: none; display: inline-block; margin-right: 6px; vertical-align: -1px; }
    .link { border: 0; background: none; color: var(--r-accent); font: inherit; font-weight: 700; font-size: 14px; padding: 10px 14px; }
    .sum { display: flex; justify-content: space-between; gap: 10px; padding: 12px 14px; border-radius: 14px; background: #e3f4ea; color: #146c3a; font-size: 14px; }
    .sum b { font-size: 18px; } .sum.bad { background: #fdecea; color: #b3261e; }
    .warn { display: flex; gap: 6px; align-items: flex-start; color: #b3261e; font-size: 14px; margin: 8px 2px; }
    .hint { color: var(--r-muted); font-size: 13px; margin: 10px 2px; }
    .snap { width: 100%; display: flex; flex-direction: column; align-items: center; gap: 8px; padding: 34px 16px; border: 2px dashed #c7cdd5; border-radius: 20px; background: #fff; font: inherit; color: var(--r-ink); }
    .snap .ico { width: 64px; height: 64px; border-radius: 20px; } .snap .ico ion-icon { font-size: 34px; } .snap b { font-size: 17px; } .snap small { color: var(--r-muted); }
    .shot { position: relative; width: 100%; border: 0; padding: 0; background: none; border-radius: 18px; overflow: hidden; }
    .shot img { width: 100%; display: block; } .shot span { position: absolute; right: 10px; bottom: 10px; background: rgba(0,0,0,.6); color: #fff; padding: 6px 12px; border-radius: 999px; font-weight: 700; font-size: 13px; display: flex; gap: 4px; align-items: center; }
    .thumb { display: flex; align-items: center; gap: 10px; width: 100%; border: 1px solid var(--r-line); background: #fff; border-radius: 14px; padding: 6px; margin-bottom: 10px; font: inherit; text-align: left; }
    .thumb img { width: 72px; height: 54px; object-fit: cover; border-radius: 10px; flex: none; } .thumb img.big { width: 100%; height: auto; }
    .thumb:has(img.big) { flex-direction: column; } .thumb span { font-size: 13px; color: var(--r-muted); }
    .rb .rh { display: flex; justify-content: space-between; align-items: center; padding: 4px 0 0 14px; background: #f8fafb; font-size: 12px; font-weight: 800; text-transform: uppercase; letter-spacing: .04em; color: var(--r-muted); }
    .rr { display: flex; justify-content: space-between; padding: 10px 14px; border-bottom: 1px solid var(--r-line-soft); font-size: 15px; } .rr b { font-size: 17px; font-variant-numeric: tabular-nums; }
    .sent { display: flex; flex-direction: column; align-items: center; text-align: center; gap: 4px; padding: 22px 12px; }
    .sent ion-icon { font-size: 56px; color: #16a34a; } .sent b { font-size: 22px; } .sent span { color: var(--r-muted); }
    .irev { display: flex; align-items: center; gap: 12px; } .irev > div { flex: 1; } .irev b { display: block; } .irev small { display: block; color: var(--r-muted); font-size: 13px; }
    .go { border: 0; border-radius: 12px; padding: 10px 14px; background: var(--r-accent); color: #fff; font: inherit; font-weight: 800; white-space: nowrap; }
    .go.ghost { background: var(--r-accent-soft); color: var(--r-accent); }
    .foot { display: flex; gap: 10px; padding: 10px 16px calc(10px + env(safe-area-inset-bottom)); background: var(--r-bg, #f3f4f6); }
    .foot button { flex: 1; border-radius: 16px; padding: 15px; font: inherit; font-size: 17px; font-weight: 800; display: flex; align-items: center; justify-content: center; gap: 8px; }
    .primary { border: 0; background: var(--r-accent); color: #fff; } .primary.send { background: #16a34a; }
    .ghost { border: 1.5px solid #d5dae1; background: #fff; color: var(--r-ink); flex: 0 0 34% !important; }
  `,
})
export default class ResultPage {
  constructor() {
    if (this.draft.sent && !this.draft.photoSent) this.step.set(2);
    // "Take the photo again" (the reading couldn't read it, or it was another unit's sheet): straight to the photo, once
    // the figures are here (this phone's draft, or the result already on the server). The same figures aren't a new version.
    const retake = !!this.route.snapshot.queryParamMap.get('photo');
    void this.fromServer().then(() => {
      if (retake && (this.draft.sent || this.figs['registered'] != null)) { this.step.set(2); this.camera.set(true); }
    });
  }
  private api = inject(Api);
  outbox = inject(Outbox);
  irev = inject(IrevChecks);
  private router = inject(Router);
  private ui = inject(Ui);
  t = inject(I18n).t;
  /** A coordinator entering the result of a unit in their area (no agent there, or the agent can't send): ?pu=CODE */
  private route = inject(ActivatedRoute);
  readonly forUnit = this.api.isCoordinator() ? this.route.snapshot.queryParamMap.get('pu') : null;
  pu = this.forUnit ?? this.api.me()!.area_code;
  parties = this.api.parties;
  private unitFigs = inject(UnitFiguresService);
  /** EC8A items 1 to 7 in sheet order (item 8 is worked out). `key` is the form field. */
  header = UNIT_FIGURE_ITEMS.filter((i) => i.item <= 7).map((i) => ({ ...i, key: i.key === 'total_valid' ? 'totalValid' : i.key }));
  readonly stepNames = this.forUnit ? ['Figures', 'Votes', 'Photo', 'Check'] : ['Figures', 'Votes', 'Photo', 'Check', 'IReV'];
  step = signal(0);
  private resultStatus = inject(ResultStatus);
  camera = signal(false);
  looking = signal(false);
  figs: Record<string, number | null> = this.draftOr('figs', () => this.prefill());
  usedDiffers = readDraft(this.pu).usedDiffers ?? (this.figs['used'] != null && this.figs['used'] !== usedBallots(this.unitFigures()));
  private draftOr<T>(k: 'figs' | 'votes', fallback: () => T): T { const d = readDraft(this.pu)[k]; return (d && Object.keys(d).length ? { ...d } : fallback()) as T; }
  prefilled = Object.values(this.figs).some((v) => v != null);
  votes: Record<string, number | null> = this.draftOr('votes', () => ({}));
  photoUrl = signal<string | null>(null);
  big = signal(false);
  private blob: Blob | null = null;
  private rev = signal(0);    // bumped on every edit so the totals and checks recompute
  bump() { this.rev.update((x) => x + 1); this.saveDraft(); }

  /**
   * What the agent typed and what went to the server, kept on the phone per unit: reopening the page shows the
   * figures again (to add a photo that failed, or correct a figure), and unchanged figures are not sent twice.
   */
  draft: ResultDraft = readDraft(this.pu);
  private saveDraft() {
    this.draft = { ...this.draft, figs: { ...this.figs }, votes: { ...this.votes }, usedDiffers: this.usedDiffers, savedAt: Date.now() };
    try { localStorage.setItem(draftKey(this.pu), JSON.stringify(this.draft)); } catch { /* storage full: the outbox still has what was sent */ }
  }

  sum = computed(() => { this.rev(); return Object.values(this.votes).reduce<number>((a, b) => a + (Number(b) || 0), 0); });
  figures = (): ResultFigures => ({
    registered: Number(this.figs['registered'] ?? 0), accredited: Number(this.figs['accredited'] ?? 0),
    rejected: Number(this.figs['rejected'] ?? 0), totalValid: Number(this.figs['totalValid'] ?? 0),
    votes: Object.fromEntries(this.parties().map((p) => [p, Number(this.votes[p] ?? 0)])),
  });
  issues = computed(() => { this.rev(); return checkResult(this.figures()); });
  used = computed(() => { this.rev(); return usedBallots(this.unitFigures()); });
  /** Ballot-paper checks the room also runs (balance with papers issued, item 8, over the register) */
  ballotIssues = computed(() => { this.rev(); return figureFlags(this.unitFigures()).filter((f) => f.flag !== 'over_registered' && f.flag !== 'over_accredited'); });

  /** Starts from the figures already sent today (setup, accreditation, close of poll) */
  private prefill(): Record<string, number | null> {
    const l: ReturnType<UnitFiguresService['latest']> = this.forUnit ? {} : inject(UnitFiguresService).latest();
    return { registered: l.registered ?? null, accredited: l.accredited ?? null, ballots_received: l.ballots_received ?? null,
      unused: l.unused ?? null, spoiled: l.spoiled ?? null, rejected: l.rejected ?? null, totalValid: l.total_valid ?? null, used: l.used ?? null };
  }

  /** The form as EC8A summary figures */
  unitFigures(): UnitFigures {
    const n = (k: string) => (this.figs[k] === null || this.figs[k] === undefined || (this.figs[k] as unknown) === '' ? undefined : Number(this.figs[k]));
    const f: UnitFigures = { registered: n('registered'), accredited: n('accredited'), ballots_received: n('ballots_received'), unused: n('unused'),
      spoiled: n('spoiled'), rejected: n('rejected'), total_valid: n('totalValid') };
    if (this.usedDiffers && n('used') !== undefined) f.used = n('used');
    return Object.fromEntries(Object.entries(f).filter(([, v]) => v !== undefined)) as UnitFigures;
  }

  colour(p: string) { return partyColour(p, this.parties(), this.api.partyColours()); }
  private headerFilled() { return !this.header.some((f) => this.figs[f.key] === null || this.figs[f.key] === undefined || (this.figs[f.key] as unknown) === ''); }
  /** Earlier steps can always be reopened; later ones once the ones before are filled; IReV only after sending */
  canGo(i: number) { return i === 4 ? this.step() === 4 : this.step() === 4 ? false : i <= this.step() || (i <= 3 && this.headerFilled()); }
  go(i: number) { if (this.canGo(i)) this.step.set(i); }

  async next() {
    if (this.step() === 0 && !this.headerFilled()) { await this.ui.error('Fill in items 1 to 7 (write 0 if none)'); return; }
    // Figures and votes go to the server before the photo: the result counts even if the photo never uploads
    if (this.step() === 1 && !(await this.sendFigures())) return;
    if (this.step() === 2 && !this.photoUrl() && !this.forUnit
      && !(await this.ui.confirm('No photo yet', 'The photo is how the room checks your figures. Continue without it?', 'Continue'))) return;
    this.step.set(this.step() + 1);
  }

  private original: Blob | null = null;
  private originals = inject(Originals);
  /** Full resolution kept on the phone; the clear copy (2000 px) goes with the result */
  photoTaken(p: SheetShot) { this.blob = p.small; this.original = p.original; this.photoUrl.set(p.url); this.camera.set(false); }

  async checkIrev() {
    this.looking.set(true);
    try { await this.ui.toast(this.t(await this.irev.checkNow()), 'medium'); await this.irev.load(); } catch (e) { await this.ui.error(e); }
    this.looking.set(false);
  }
  time(ms: number) { return new Date(ms).toLocaleTimeString('en-GB', { hour: 'numeric', minute: '2-digit', hour12: true }); }

  /** The figures and votes as sent (to see whether they changed since) */
  private signature() { const f = this.figures(); return JSON.stringify([f, this.unitFigures()]); }

  /**
   * Sends the figures and votes (no photo) when they are new or changed: a new version of the result. False if the
   * agent stopped because the figures don't add up.
   */
  private async sendFigures(): Promise<boolean> {
    const sig = this.signature();
    if (this.draft.sent?.sig === sig) return true;
    if (this.issues().length && !(await this.ui.confirm('Figures do not add up', 'Send exactly as written on the sheet?', 'Send'))) return false;
    const f = this.figures();
    const vKey = this.forUnit ? `rumfa.result.version.${this.pu}` : 'rumfa.result.version';
    const version = Number(localStorage.getItem(vKey) ?? '0') + 1;
    localStorage.setItem(vKey, String(version));
    await this.outbox.add('result', { pu: this.pu, version, registered: f.registered, accredited: f.accredited, rejected: f.rejected,
      total_valid: f.totalValid, votes: f.votes }, `Result for ${this.pu}`);
    this.draft = { ...this.draft, sent: { version, sig, at: Date.now() }, photoSent: false };
    this.saveDraft();
    // The summary figures (items 1 to 8) also go to "My polling unit", so the ballot checks run on the final sheet
    if (!this.forUnit) await this.unitFigs.send('result', this.unitFigures());
    await this.ui.toast(this.outbox.online() ? 'Figures saved. Now the photo of the sheet.' : 'Figures saved on the phone. They go first when there is signal.', 'success');
    return true;
  }

  async submit() {
    // Changed on the Check step? That is a new version, sent before the photo
    if (!(await this.sendFigures())) return;
    const sent = this.draft.sent!;
    if (this.blob) {
      // The photo follows the figures it belongs to (same figures and version: the server adds it to that result)
      const f = this.figures();
      const item = await this.outbox.add('result', { pu: this.pu, version: sent.version, registered: f.registered, accredited: f.accredited,
        rejected: f.rejected, total_valid: f.totalValid, votes: f.votes, photoOnly: true }, `Sheet photo for ${this.pu}`, this.blob);
      if (this.original) await this.originals.keep(item.id, this.pu, this.original).catch(() => undefined);
      this.blob = null; this.original = null;
      this.draft = { ...this.draft, photoSent: true };
      this.saveDraft();
    }
    if (this.forUnit) {
      // A coordinator's entry for a unit: no IReV step here (the unit page shows how it compares)
      await this.ui.toast(this.outbox.online() ? 'Result sent for ' + this.pu : 'Saved. It sends when there is signal.', 'success');
      await this.router.navigate(['/unit-view', this.pu], { replaceUrl: true });
      return;
    }
    // Next: the sheet reading (seconds), then IReV, which waits for INEC; the app keeps looking every 5 minutes
    this.resultStatus.start();
    void this.resultStatus.load();
    this.step.set(4);
    this.irev.watch(() => true);
    void this.irev.load();
  }

  /** No draft on this phone (new phone, app reinstalled): start from my last result on the server */
  private async fromServer() {
    if (this.forUnit || this.draft.sent || Object.keys(this.votes).length) return;
    const r = await this.api.get<any>('/results/mine').catch(() => null);
    if (!r?.votes || this.draft.sent) return;
    this.figs = { ...this.figs, registered: r.registered, accredited: r.accredited, rejected: r.rejected, totalValid: r.total_valid };
    this.votes = { ...r.votes };
    this.prefilled = true;
    this.bump();
  }
}
