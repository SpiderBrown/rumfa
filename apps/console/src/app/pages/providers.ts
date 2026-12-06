import { Component, computed, inject, signal } from '@angular/core';
import { DatePipe, DecimalPipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { Api } from '../core/api';
import { Ui } from '../core/ui';
import { NETWORKS } from './data-plans';

type Service = 'sms' | 'topups';
interface Provider { id: string; name: string; services: Service[]; does: string; configured: boolean; missing: string[]; hasBalance: boolean;
  /** per service, where one needs more than the basics (Africa's Talking SMS: an approved sender ID) */
  missingFor?: Partial<Record<Service, string[]>> }
interface BundleOpt { id: string; provider: string; network: string; code: string; name: string; price_ngn: string; validity: string | null; active: boolean }
interface TestRow { id: string; phone: string; network: string; kind: string; amount_ngn: string; bundle_name: string | null; status: string; provider: string | null;
  provider_ref: string | null; cost_ngn: string | null; last_error: string | null; created_at: string; sent_by: string | null }
interface Night { mode: 'off' | 'next' | 'gateway'; gateway: string; from: string; to: string; mtnOnly: boolean }
interface Settings { order: Record<Service, string[]>; smsNight: Night; nightNow: boolean; updatedAt: string | null; updatedBy: string | null; providers: Provider[]; deliveryReports: boolean }

const SERVICES: { id: Service; title: string; hint: string }[] = [
  { id: 'sms', title: 'SMS', hint: 'Alerts, tasks and messages to people without the app. If the first refuses (no funds, sender not approved), the next one sends it.' },
  { id: 'topups', title: 'Airtime and data', hint: "Top-ups for agents. The next one is used only when the first refuses an order. If a provider doesn't answer, the top-up is marked “check manually” and never sent again." },
];
const SLOTS = ['First choice', 'If it fails', 'If that fails too'];
/** The network a number was issued on (a ported number may be on another: change it in the list) */
const PREFIXES: Record<string, string[]> = {
  mtn: ['0703', '0704', '0706', '07025', '07026', '0803', '0806', '0810', '0813', '0814', '0816', '0903', '0906', '0913', '0916'],
  airtel: ['0701', '0708', '0802', '0808', '0812', '0901', '0902', '0904', '0907', '0911', '0912'],
  glo: ['0705', '0805', '0807', '0811', '0815', '0905', '0915'],
  '9mobile': ['0809', '0817', '0818', '0908', '0909'],
};
function guessNetwork(local: string): string {
  let best = '', len = 0;
  for (const [net, list] of Object.entries(PREFIXES)) for (const x of list) if (local.startsWith(x) && x.length > len) { best = net; len = x.length; }
  return best;
}
/** 0803 123 4567, 2348031234567, +234 803… → 08031234567 (null when it isn't a Nigerian mobile number) */
function localNumber(raw: string): string | null {
  const d = raw.replace(/[^\d+]/g, '').replace(/^\+?234/, '0');
  return /^0[789][01]\d{8}$/.test(d) ? d : null;
}

/**
 * Rumfa Console → Providers: which company sends SMS and airtime/data for every client, and in which order.
 * Keys stay in the server's environment (this shows which are set up); balances are read from each provider.
 */
@Component({
  selector: 'page-providers',
  imports: [DatePipe, DecimalPipe, FormsModule, MatButtonModule, MatIconModule],
  template: `
  <div class="page">
    <div class="page-head">
      <h1>Providers</h1>
      <span class="hint">Who sends SMS and airtime/data, for every client</span>
      <span class="spacer"></span>
      <button mat-stroked-button (click)="loadBalances()"><mat-icon>account_balance_wallet</mat-icon> Check balances</button>
    </div>

    @if (s(); as s) {
      @if (!s.deliveryReports) {
        <div class="banner warn"><mat-icon>info</mat-icon><span>Delivery reports are off: this server's address (API_PUBLIC_URL) can't be reached from the internet, or WEBHOOK_KEY is not set.
          SMS and top-ups still go out; AirtimeNigeria top-ups will show “check manually” after 30 minutes.</span></div>
      }
      @for (svc of services; track svc.id) {
        <div class="card">
          <h2>{{ svc.title }}</h2>
          <p class="hint">{{ svc.hint }}</p>
          <div class="slots">
            @for (slot of slots; track $index; let i = $index) {
              <label><span>{{ slot }}</span>
                <select [ngModel]="draft()[svc.id][i] ?? ''" (ngModelChange)="pick(svc.id, i, $event)" [disabled]="!api.canEdit || (i > 0 && !draft()[svc.id][i - 1])">
                  @if (i > 0) { <option value="">None</option> }
                  @for (p of options(svc.id); track p.id) { <option [value]="p.id">{{ p.name }}{{ p.configured && !p.missingFor?.[svc.id]?.length ? '' : ' (not set up)' }}</option> }
                </select></label>
            }
          </div>
          <table class="grid">
            <tr><th>Provider</th><th>What it does</th><th>On this server</th><th class="r">Balance</th></tr>
            @for (p of options(svc.id); track p.id) {
              <tr>
                <td><b>{{ p.name }}</b>@if (rank(svc.id, p.id); as r) { <span class="chip accent">{{ r }}</span> }</td>
                <td class="hint">{{ p.does }}</td>
                <td>@if (p.missingFor?.[svc.id]?.length && p.configured) {
                    <span class="chip warn">Not used for this</span><div class="hint">Set {{ p.missingFor![svc.id]!.join(', ') }}</div>
                  } @else if (p.configured) { <span class="chip ok">Set up</span> }
                  @else { <span class="chip warn">Not set up</span><div class="hint">Set {{ p.missing.join(', ') }}</div> }</td>
                <td class="r">
                  @if (!p.hasBalance) { <span class="hint">—</span> }
                  @else if (balances()[p.id]; as b) {
                    @if (b.balance != null) { ₦{{ b.balance | number: '1.0-2' }} } @else { <span class="hint" [title]="b.error ?? ''">Couldn't read</span> }
                  } @else { <span class="hint">{{ p.configured ? '…' : '—' }}</span> }
                </td>
              </tr>
            }
          </table>
          @if (warn(svc.id); as w) { <p class="bad-text"><mat-icon>warning</mat-icon> {{ w }}</p> }
          @if (svc.id === 'sms') {
            <div class="night">
              <h3><mat-icon>bedtime</mat-icon> At night @if (s.nightNow) { <span class="chip warn">Night now</span> }</h3>
              <p class="hint">MTN holds BulkSMSNigeria's regular route from about 7:45pm to 8am: messages show as sent (and are charged) but arrive in the morning.</p>
              <div class="modes">
                <label class="mode"><input type="radio" name="nightMode" value="next" [checked]="night().mode === 'next'" (change)="setNight({ mode: 'next' })" [disabled]="!api.canEdit" />
                  <span><b>Send through the next provider</b><span class="hint">{{ nextName() }} sends it. BulkSMSNigeria is used only if it refuses (e.g. a DND number), and the message arrives in the morning.</span></span></label>
                <label class="mode"><input type="radio" name="nightMode" value="gateway" [checked]="night().mode === 'gateway'" (change)="setNight({ mode: 'gateway' })" [disabled]="!api.canEdit" />
                  <span><b>Use BulkSMSNigeria's night route</b><span class="hint">Its corporate route, which MTN delivers at night (needs approval from BulkSMSNigeria; costs more).</span>
                    @if (night().mode === 'gateway') { <input class="gw" [ngModel]="night().gateway" (ngModelChange)="setNight({ gateway: $event })" placeholder="direct-corporate" aria-label="Night gateway" [disabled]="!api.canEdit" /> }</span></label>
                <label class="mode"><input type="radio" name="nightMode" value="off" [checked]="night().mode === 'off'" (change)="setNight({ mode: 'off' })" [disabled]="!api.canEdit" />
                  <span><b>No change</b><span class="hint">Night messages to MTN numbers arrive in the morning.</span></span></label>
              </div>
              @if (night().mode !== 'off') {
                <div class="hours">
                  <label>From <input type="time" [ngModel]="night().from" (ngModelChange)="setNight({ from: $event })" [disabled]="!api.canEdit" /></label>
                  <label>to <input type="time" [ngModel]="night().to" (ngModelChange)="setNight({ to: $event })" [disabled]="!api.canEdit" /> (Lagos time)</label>
                  <label class="chk"><input type="checkbox" [ngModel]="night().mtnOnly" (ngModelChange)="setNight({ mtnOnly: $event })" [disabled]="!api.canEdit" />
                    Only MTN numbers <span class="hint">(by prefix: a number moved to MTN from another network is missed)</span></label>
                </div>
              }
            </div>
          }
        </div>
      }
      <div class="foot">
        @if (s.updatedAt) { <span class="hint">Last changed {{ s.updatedAt | date: 'd MMM, HH:mm' }}{{ s.updatedBy ? ' by ' + s.updatedBy : '' }}</span> }
        @else { <span class="hint">Not changed yet: Rumfa's default order is used</span> }
        <span class="spacer"></span>
        @if (api.canEdit) {
          <button mat-button (click)="reset()" [disabled]="!changed()">Undo</button>
          <button mat-flat-button (click)="save()" [disabled]="!changed() || saving()">Save</button>
        }
      </div>

      @if (api.canEdit) {
        <div class="card">
          <h2>Send a test SMS</h2>
          <p class="hint">Sends one SMS through the provider you choose. Each SMS page is charged; the count is under the message.</p>
          <div class="test">
            <input [(ngModel)]="testPhone" placeholder="0803 123 4567" aria-label="Phone number" />
            <select [(ngModel)]="testProvider" aria-label="Provider">
              @for (p of options('sms'); track p.id) { <option [value]="p.id" [disabled]="!p.configured">{{ p.name }}</option> }
            </select>
            <button mat-stroked-button (click)="testSms()" [disabled]="!testPhone.trim() || !testText.trim() || testing()"><mat-icon>sms</mat-icon> Send test</button>
          </div>
          <label class="hint ascode"><input type="checkbox" [(ngModel)]="testAsCode" /> Send it the way sign-in codes go (BulkSMSNigeria's OTP route, which reaches DND numbers)</label>
          <label class="msg"><span>Message</span>
            <textarea [(ngModel)]="testText" rows="3" maxlength="459" aria-label="Test message"></textarea></label>
          <div class="msg-foot">
            <span class="hint">{{ testText.length }} characters · {{ smsPages(testText) }} SMS {{ smsPages(testText) === 1 ? 'page' : 'pages' }}@if (hasUnicode(testText)) { (special characters: 70 a page) }</span>
            @if (testText !== defaultTestText) { <button mat-button (click)="testText = defaultTestText">Use the standard text</button> }
          </div>
          @if (testResult()) { <p class="hint">{{ testResult() }}</p> }
        </div>

        <div class="card">
          <h2>Send airtime or data to numbers</h2>
          <p class="hint">To test a provider, or top up someone who isn't registered. Real money from Rumfa's provider wallet; up to 20 numbers and ₦20,000 at a time; logged.</p>
          <label class="numbers"><span>Numbers, separated by commas</span>
            <textarea rows="2" [ngModel]="tNumbers()" (ngModelChange)="setNumbers($event)" placeholder="0809 090 6919, 0803 123 4567"></textarea></label>
          @if (parsed().length) {
            <div class="nums">
              @for (x of parsed(); track x.raw) {
                <span class="num" [class.badnum]="!x.phone">{{ x.phone ?? x.raw }}
                  @if (x.phone) {
                    <select [ngModel]="x.network" (ngModelChange)="setNet(x.phone, $event)" [attr.aria-label]="'Network of ' + x.phone">
                      <option value="">Network?</option>@for (n of networks; track n[0]) { <option [value]="n[0]">{{ n[1] }}</option> }
                    </select>
                  } @else { <span class="xs">not a Nigerian mobile number</span> }
                </span>
              }
            </div>
          }
          <div class="tt">
            <label><span>What</span><select [ngModel]="tKind()" (ngModelChange)="tKind.set($event)"><option value="airtime">Airtime</option><option value="data">Data</option></select></label>
            @if (tKind() === 'airtime') { <label><span>Amount each (₦)</span><input type="number" min="50" max="5000" [ngModel]="tAmount()" (ngModelChange)="tAmount.set(+$event)" /></label> }
            <label><span>Through</span><select [(ngModel)]="tProvider">
              <option value="">The order above (with its fallbacks)</option>
              @for (p of options('topups'); track p.id) { <option [value]="p.id" [disabled]="!p.configured">{{ p.name }} only</option> }
            </select></label>
          </div>
          @if (tKind() === 'data') {
            <div class="tt">
              @for (net of netsUsed(); track net) {
                <label><span>{{ netName(net) }} bundle</span>
                  <select [ngModel]="tBundles()[net] ?? ''" (ngModelChange)="setTBundle(net, $event)">
                    <option value="">{{ bundlesFor(net).length ? 'Choose…' : 'None offered: add one on Data plans' }}</option>
                    @for (b of bundlesFor(net); track b.id) { <option [value]="b.id">{{ b.name }} · ₦{{ +b.price_ngn | number: '1.0-2' }} · {{ provName(b.provider) }}</option> }
                  </select></label>
              } @empty { <p class="hint">Type the numbers first; a bundle is chosen for each of their networks.</p> }
            </div>
            @if (!allBundles().length) { <p class="hint">No data bundles yet: add them on the Data plans page.</p> }
          }
          <div class="row">
            <span class="hint">{{ tReady() ? tPeople() + ' number' + (tPeople() === 1 ? '' : 's') + ' · ₦' + (tTotal() | number) + ' in all' : '' }}</span>
            <span class="spacer"></span>
            <button mat-flat-button (click)="sendTopups()" [disabled]="!tReady() || tSending()"><mat-icon>send</mat-icon> {{ tSending() ? 'Sending…' : 'Send' }}</button>
          </div>
          @if (tests().length) {
            <div class="row"><h3>Last sends</h3><span class="spacer"></span><button mat-button (click)="loadTests()"><mat-icon>refresh</mat-icon> Refresh</button></div>
            <table class="grid">
              <tr><th>When</th><th>Number</th><th>What</th><th>Through</th><th>Result</th></tr>
              @for (t of tests(); track t.id) {
                <tr>
                  <td>{{ t.created_at | date: 'd MMM, HH:mm' }}<div class="hint xs">{{ t.sent_by }}</div></td>
                  <td>{{ t.phone }}<div class="hint xs">{{ netName(t.network) }}</div></td>
                  <td>{{ t.kind === 'data' ? (t.bundle_name ?? 'Data') : 'Airtime' }} · ₦{{ +t.amount_ngn | number: '1.0-2' }}</td>
                  <td>{{ t.provider ? provName(t.provider) : '—' }}@if (t.provider_ref) { <div class="hint xs">ref {{ t.provider_ref }}</div> }</td>
                  <td><span class="chip" [class.ok]="t.status === 'success'" [class.warn]="t.status === 'pending' || t.status === 'unknown'" [class.bad]="t.status === 'failed'">{{ statusName(t.status) }}</span>
                    @if (t.cost_ngn != null) { <span class="hint xs"> cost ₦{{ +t.cost_ngn | number: '1.0-2' }}</span> }
                    @if (t.last_error) { <div class="hint xs err">{{ t.last_error }}</div> }</td>
                </tr>
              }
            </table>
          }
        </div>
      }
    } @else { <p class="hint">Loading…</p> }
  </div>`,
  styles: `
    .slots { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; margin: 12px 0 16px; }
    .slots label, .test { display: flex; flex-direction: column; gap: 4px; font-size: 13px; font-weight: 600; }
    select, input { padding: 8px 10px; border: 1px solid var(--r-line); border-radius: 8px; font: inherit; background: #fff; }
    .r { text-align: right; }
    .foot { display: flex; align-items: center; gap: 8px; margin-bottom: 16px; } .spacer { flex: 1; }
    .night { margin-top: 16px; padding-top: 14px; border-top: 1px solid var(--r-line); }
    .night h3 { display: flex; align-items: center; gap: 6px; margin: 0 0 4px; font-size: 14px; } .night h3 mat-icon { font-size: 18px; width: 18px; height: 18px; }
    .modes { display: flex; flex-direction: column; gap: 8px; margin: 10px 0; }
    .mode { display: flex; gap: 10px; align-items: flex-start; font-size: 13.5px; cursor: pointer; }
    .mode > span { display: flex; flex-direction: column; gap: 2px; } .mode input[type=radio] { margin-top: 3px; }
    .gw { margin-top: 6px; width: 220px; }
    .hours { display: flex; gap: 14px; align-items: center; flex-wrap: wrap; font-size: 13px; }
    .hours label { display: inline-flex; gap: 6px; align-items: center; } .chk { font-weight: 400; }
    .test { flex-direction: row; flex-wrap: wrap; align-items: center; gap: 8px; } .test input { width: 180px; }
    .msg { display: flex; flex-direction: column; gap: 4px; font-size: 13px; font-weight: 600; margin-top: 10px; max-width: 560px; }
    .ascode { display: flex; align-items: center; gap: 6px; margin-top: 8px; }
    .msg textarea { padding: 8px 10px; border: 1px solid var(--r-line); border-radius: 8px; font: inherit; font-size: 13.5px; font-weight: 400; resize: vertical; }
    .msg-foot { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; max-width: 560px; }
    .banner { display: flex; gap: 10px; align-items: flex-start; padding: 12px 14px; border-radius: 10px; margin-bottom: 16px; font-size: 14px; }
    .banner.warn { background: #fdf3d8; color: #6b4a00; }
    .bad-text { display: flex; gap: 6px; align-items: center; color: #7a1d16; font-size: 13px; margin: 10px 0 0; }
    .bad-text mat-icon { font-size: 18px; width: 18px; height: 18px; }
    .numbers { display: flex; flex-direction: column; gap: 4px; font-size: 13px; font-weight: 600; }
    textarea { padding: 8px 10px; border: 1px solid var(--r-line); border-radius: 8px; font: inherit; resize: vertical; }
    .nums { display: flex; flex-wrap: wrap; gap: 6px; margin: 8px 0; }
    .num { display: inline-flex; align-items: center; gap: 6px; padding: 3px 4px 3px 10px; border: 1px solid var(--r-line); border-radius: 999px; font-size: 13px; }
    .num select { padding: 2px 6px; border-radius: 999px; font-size: 12px; }
    .num.badnum { border-color: #e7b4ae; color: #7a1d16; padding-right: 10px; }
    .tt { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 10px; margin: 10px 0; }
    .tt label { display: flex; flex-direction: column; gap: 4px; font-size: 13px; font-weight: 600; }
    .row { display: flex; align-items: center; gap: 8px; margin-top: 8px; } .row h3 { margin: 12px 0 4px; font-size: 14px; }
    .xs { font-size: 12px; } .err { color: #7a1d16; max-width: 360px; }
    .chip.bad { background: #fbe3e0; color: #7a1d16; }
    @media (max-width: 800px) { .slots { grid-template-columns: 1fr; } }
  `,
})
export class ProvidersPage {
  api = inject(Api);
  private ui = inject(Ui);
  readonly services = SERVICES;
  readonly slots = SLOTS;
  s = signal<Settings | null>(null);
  draft = signal<Record<Service, string[]>>({ sms: [], topups: [] });
  balances = signal<Record<string, { balance: number | null; error?: string }>>({});
  saving = signal(false);
  testing = signal(false);
  testResult = signal('');
  testPhone = '';
  readonly defaultTestText = 'Rumfa: test SMS from the Rumfa Console. No reply needed.';
  testText = this.defaultTestText;
  testAsCode = false;
  /** Characters outside the basic SMS alphabet (₦, emoji, curly quotes …) make every page shorter */
  hasUnicode(t: string) { return /[^\n\r -~£¥èéùìòÇØøÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ¡ÄÖÑÜ§¿äöñüà]/.test(t); }
  smsPages(t: string) {
    const n = t.length, u = this.hasUnicode(t);
    if (!n) return 1;
    return u ? (n <= 70 ? 1 : Math.ceil(n / 67)) : (n <= 160 ? 1 : Math.ceil(n / 153));
  }
  testProvider = 'bulksmsnigeria';
  night = signal<Night>({ mode: 'next', gateway: '', from: '19:45', to: '08:00', mtnOnly: false });
  changed = computed(() => JSON.stringify(this.draft()) !== JSON.stringify(this.s()?.order ?? null)
    || JSON.stringify(this.night()) !== JSON.stringify(this.s()?.smsNight ?? null));
  setNight(p: Partial<Night>) { this.night.update((n) => ({ ...n, ...p })); }
  /** Who sends at night instead of BulkSMSNigeria */
  nextName() {
    const ps = this.options('sms');
    const id = this.draft().sms.find((x) => x !== 'bulksmsnigeria' && ps.find((p) => p.id === x)?.configured);
    return id ? ps.find((p) => p.id === id)!.name : 'The next provider (none chosen yet)';
  }

  // ---- Airtime or data to typed-in numbers ----
  readonly networks = NETWORKS;
  tNumbers = signal('');
  private netOverride = signal<Record<string, string>>({});
  tKind = signal<'airtime' | 'data'>('airtime');
  tAmount = signal(100);
  tBundles = signal<Record<string, string>>({});
  tProvider = '';
  tSending = signal(false);
  tests = signal<TestRow[]>([]);
  allBundles = signal<BundleOpt[]>([]);
  parsed = computed(() => {
    const seen = new Set<string>();
    return this.tNumbers().split(/[,;\n]+/).map((raw) => raw.trim()).filter(Boolean).map((raw) => {
      const phone = localNumber(raw);
      return { raw, phone, network: phone ? (this.netOverride()[phone] ?? guessNetwork(phone)) : '' };
    }).filter((x) => !x.phone || (!seen.has(x.phone) && !!seen.add(x.phone)));
  });
  netsUsed = computed(() => [...new Set(this.parsed().filter((x) => x.phone && x.network).map((x) => x.network))]);
  tPeople = computed(() => this.parsed().filter((x) => x.phone).length);
  private priceFor(net: string) { const b = this.allBundles().find((x) => x.id === this.tBundles()[net]); return b ? Math.ceil(+b.price_ngn) : 0; }
  tTotal = computed(() => this.parsed().filter((x) => x.phone).reduce((t, x) => t + (this.tKind() === 'airtime' ? this.tAmount() : this.priceFor(x.network)), 0));
  tReady = computed(() => {
    const p = this.parsed();
    if (!p.length || p.length > 20 || p.some((x) => !x.phone || !x.network)) return false;
    if (this.tKind() === 'airtime') return this.tAmount() >= 50 && this.tAmount() <= 5000;
    return this.netsUsed().every((n) => !!this.tBundles()[n]);
  });
  setNumbers(v: string) { this.tNumbers.set(v); }
  setNet(phone: string, net: string) { this.netOverride.update((o) => ({ ...o, [phone]: net })); }
  setTBundle(net: string, id: string) { this.tBundles.update((b) => ({ ...b, [net]: id })); }
  bundlesFor(net: string) { return this.allBundles().filter((b) => b.active && b.network === net); }
  netName(n: string) { return NETWORKS.find((x) => x[0] === n)?.[1] ?? n; }
  provName(id: string) { return this.s()?.providers.find((p) => p.id === id)?.name ?? id; }
  statusName(s: string) { return ({ success: 'Delivered', pending: 'Accepted, waiting for report', unknown: 'Check on the provider', failed: 'Failed', sending: 'Sending' } as Record<string, string>)[s] ?? s; }
  async loadTests() {
    const [t, b] = await Promise.all([this.api.get<TestRow[]>('/platform/topup-tests').catch(() => []),
      this.api.get<{ bundles: BundleOpt[] }>('/platform/data-bundles').catch(() => ({ bundles: [] }))]);
    this.tests.set(t); this.allBundles.set(b.bundles);
  }
  async sendTopups() {
    const what = this.tKind() === 'airtime' ? `₦${this.tAmount()} airtime each` : 'data';
    const via = this.tProvider ? `through ${this.provName(this.tProvider)} only` : 'through the order above';
    if (!(await this.ui.confirm('Send real top-ups?', `${what} to ${this.tPeople()} number${this.tPeople() === 1 ? '' : 's'} (₦${this.tTotal().toLocaleString()} in all), ${via}. This spends real money.`, 'Send'))) return;
    this.tSending.set(true);
    const rows = await this.ui.run(() => this.api.post<TestRow[]>('/platform/topup-tests', {
      numbers: this.parsed().map((x) => ({ phone: x.phone, network: x.network })), kind: this.tKind(),
      amountNgn: this.tKind() === 'airtime' ? this.tAmount() : undefined,
      bundles: this.tKind() === 'data' ? Object.fromEntries(this.netsUsed().map((n) => [n, this.tBundles()[n]])) : undefined,
      provider: this.tProvider || undefined }));
    this.tSending.set(false);
    if (rows) {
      const ok = rows.filter((r) => r.status === 'success' || r.status === 'pending').length;
      this.ui.toast(`${ok} of ${rows.length} accepted${rows.length - ok ? `; ${rows.length - ok} not: see the list` : ''}`);
      await this.loadTests();
    }
  }

  constructor() { void this.load(); void this.loadTests(); }
  async load() {
    try {
      const s = await this.api.get<Settings>('/platform/providers');
      this.s.set(s); this.draft.set(structuredClone(s.order)); this.night.set({ ...s.smsNight });
      this.testProvider = s.order.sms[0] ?? 'bulksmsnigeria';
      void this.loadBalances();
    } catch (e) { this.ui.error(e); }
  }
  async loadBalances() { this.balances.set(await this.api.get('/platform/providers/balances').catch(() => ({}))); }

  options(svc: Service) { return (this.s()?.providers ?? []).filter((p) => p.services.includes(svc)); }
  rank(svc: Service, id: string) { const i = this.draft()[svc].indexOf(id); return i < 0 ? null : i === 0 ? '1st' : i === 1 ? '2nd' : '3rd'; }
  pick(svc: Service, i: number, id: string) {
    const d = structuredClone(this.draft());
    let list = d[svc].slice(0, i);
    if (id) list = [...list.filter((x) => x !== id), id, ...d[svc].slice(i + 1).filter((x) => x !== id)];
    d[svc] = list.slice(0, 3);
    this.draft.set(d);
  }
  /** Nothing usable in the order, or the first choice not set up */
  warn(svc: Service) {
    const list = this.draft()[svc], ps = this.options(svc);
    const ok = list.filter((id) => ps.find((p) => p.id === id)?.configured);
    if (!ok.length) return `None of these is set up on the server: ${svc === 'sms' ? 'no SMS' : 'no top-ups'} can be sent.`;
    if (ok[0] !== list[0]) return `${ps.find((p) => p.id === list[0])?.name} is not set up, so ${ps.find((p) => p.id === ok[0])?.name} is used first.`;
    return null;
  }
  reset() { const s = this.s(); if (s) { this.draft.set(structuredClone(s.order)); this.night.set({ ...s.smsNight }); } }
  async save() {
    this.saving.set(true);
    const s = await this.ui.run(() => this.api.put<Settings>('/platform/providers', { ...this.draft(), smsNight: this.night() }), 'Saved. It applies within a minute.');
    if (s) { this.s.set(s); this.draft.set(structuredClone(s.order)); this.night.set({ ...s.smsNight }); }
    this.saving.set(false);
  }
  async testSms() {
    this.testing.set(true); this.testResult.set('');
    const r = await this.ui.run(() => this.api.post<{ provider: string; ref: string | null; cost: number | null; gateway: string | null; notice: string | null }>('/platform/providers/test-sms',
      { phone: this.testPhone, provider: this.testProvider, message: this.testText.trim(), asCode: this.testAsCode || undefined }));
    if (r) this.testResult.set(`Sent through ${r.provider}${r.gateway ? ` (${this.testAsCode ? 'route' : 'night route'} ${r.gateway})` : ''}${r.cost != null ? ` · cost ₦${r.cost}` : ''}${r.ref ? ` · ref ${r.ref}` : ''}.`
      + (r.notice ? ` BulkSMSNigeria says: ${r.notice}` : ''));
    this.testing.set(false);
  }
}
