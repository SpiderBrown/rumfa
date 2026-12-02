import { Component, computed, inject, signal } from '@angular/core';
import { DatePipe, DecimalPipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { Api } from '../core/api';
import { Ui } from '../core/ui';

interface Bundle { id: string; provider: string; network: string; code: string; name: string; price_ngn: string; validity: string | null; active: boolean;
  provider_price_ngn: string | null; listed: boolean | null; checked_at: string | null; updated_at: string; updated_by_name: string | null }
interface ProviderInfo { id: string; name: string; configured: boolean; canImport: boolean }
interface List { bundles: Bundle[]; providers: ProviderInfo[] }

export const NETWORKS: [string, string][] = [['mtn', 'MTN'], ['airtel', 'Airtel'], ['glo', 'Glo'], ['9mobile', '9mobile']];

/**
 * Rumfa Console → Data plans: the data bundles client admins choose from (a dropdown with prices) when they make a
 * data top-up plan. Import AirtimeNigeria's list, add codes by hand (VTpass), change prices, hide what isn't offered.
 */
@Component({
  selector: 'page-data-plans',
  imports: [DatePipe, DecimalPipe, FormsModule, MatButtonModule, MatIconModule],
  template: `
  <div class="page">
    <div class="page-head">
      <h1>Data plans</h1>
      <span class="hint">The bundles client admins can choose for data top-ups, with what Rumfa pays</span>
      <span class="spacer"></span>
      @if (api.canEdit) {
        @if (changed().length) { <button mat-stroked-button (click)="usePrices()"><mat-icon>sync_alt</mat-icon> Use the new prices ({{ changed().length }})</button> }
        @for (p of importable(); track p.id) {
          <button mat-stroked-button (click)="importFrom(p)" [disabled]="busy()"><mat-icon>download</mat-icon> Import from {{ p.name }}</button>
        }
        <button mat-flat-button (click)="adding.set(!adding())"><mat-icon>add</mat-icon> Add a code</button>
      }
    </div>

    @if (adding()) {
      <div class="card add">
        <h2>Add a bundle code</h2>
        <div class="form">
          <label><span>Provider</span><select [(ngModel)]="n.provider">@for (p of providers(); track p.id) { <option [value]="p.id">{{ p.name }}</option> }</select></label>
          <label><span>Network</span><select [(ngModel)]="n.network">@for (x of networks; track x[0]) { <option [value]="x[0]">{{ x[1] }}</option> }</select></label>
          <label><span>Code (from the provider)</span><input [(ngModel)]="n.code" placeholder="mtn-10mb-100" /></label>
          <label class="wide"><span>Name people see</span><input [(ngModel)]="n.name" placeholder="MTN 1GB, 30 days" /></label>
          <label><span>Price (₦)</span><input type="number" min="1" step="0.01" [(ngModel)]="n.price" /></label>
          <label><span>Validity</span><input [(ngModel)]="n.validity" placeholder="30 days" /></label>
        </div>
        <p class="hint">The price is what Rumfa pays the provider: an order that would cost more is refused (the next provider is tried).</p>
        <div class="row"><span class="spacer"></span><button mat-button (click)="adding.set(false)">Cancel</button><button mat-flat-button (click)="add()">Add</button></div>
      </div>
    }

    <div class="filters">
      <select [(ngModel)]="fProvider" aria-label="Provider"><option value="">All providers</option>@for (p of providers(); track p.id) { <option [value]="p.id">{{ p.name }}</option> }</select>
      <select [(ngModel)]="fNetwork" aria-label="Network"><option value="">All networks</option>@for (x of networks; track x[0]) { <option [value]="x[0]">{{ x[1] }}</option> }</select>
      <input [(ngModel)]="fText" placeholder="Search name or code" aria-label="Search" />
      <label class="chk"><input type="checkbox" [(ngModel)]="fHidden" /> Show hidden</label>
      <span class="spacer"></span>
      <span class="hint">{{ shown().length }} of {{ list()?.bundles?.length ?? 0 }} · {{ activeCount() }} offered to clients</span>
    </div>

    @if (list(); as l) {
      <div class="scroll"><table class="grid">
        <tr><th>Network</th><th>Name and code</th><th class="r">Price (₦)</th><th class="r">Provider's price now</th><th>Validity</th><th>Offered</th></tr>
        @for (b of shown(); track b.id) {
          <tr [class.off]="!b.active">
            <td><span class="chip">{{ netName(b.network) }}</span><div class="hint xs">{{ provName(b.provider) }}</div></td>
            <td>@if (api.canEdit) { <input class="name" [ngModel]="b.name" (change)="edit(b, { name: $any($event.target).value })" [attr.aria-label]="'Name of ' + b.code" /> } @else { {{ b.name }} }
              <div><code>{{ b.code }}</code></div>
              @if (b.listed === false) { <div class="bad xs">No longer in {{ provName(b.provider) }}'s list</div> }</td>
            <td class="r">@if (api.canEdit) { <input class="price" type="number" min="1" step="0.01" [ngModel]="+b.price_ngn" (change)="edit(b, { priceNgn: +$any($event.target).value })" [attr.aria-label]="'Price of ' + b.code" /> }
              @else { {{ +b.price_ngn | number: '1.0-2' }} }</td>
            <td class="r">@if (b.provider_price_ngn != null) {
                @if (+b.provider_price_ngn !== +b.price_ngn) { <span class="warn-text">{{ +b.provider_price_ngn | number: '1.0-2' }}</span>
                  @if (api.canEdit) { <button mat-button class="sm" (click)="usePrices([b.id])">Use</button> } }
                @else { <span class="hint">same</span> }
              } @else { <span class="hint">—</span> }</td>
            <td class="hint">{{ b.validity ?? '—' }}</td>
            <td><label class="chk"><input type="checkbox" [checked]="b.active" [disabled]="!api.canEdit" (change)="edit(b, { active: $any($event.target).checked })" /> {{ b.active ? 'Yes' : 'Hidden' }}</label></td>
          </tr>
        } @empty { <tr><td colspan="6" class="hint empty">No bundles yet. Import them from AirtimeNigeria, or add a code.</td></tr> }
      </table></div>
      @if (lastImport()) { <p class="hint">Last import: {{ lastImport() | date: 'd MMM, HH:mm' }}</p> }
    } @else { <p class="hint">Loading…</p> }
  </div>`,
  styles: `
    .spacer { flex: 1; }
    .add { margin-bottom: 16px; } .add h2 { margin: 0 0 12px; font-size: 16px; }
    .form { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
    .form label { display: flex; flex-direction: column; gap: 4px; font-size: 12px; font-weight: 600; }
    .row { display: flex; gap: 8px; align-items: center; }
    select, input:not([type=checkbox]) { padding: 7px 9px; border: 1px solid var(--r-line); border-radius: 8px; font: inherit; font-size: 13.5px; background: #fff; }
    .filters { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-bottom: 12px; }
    .chk { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; white-space: nowrap; }
    .scroll { overflow-x: auto; border-radius: var(--r-radius); }
    code { font-size: 11.5px; color: var(--r-muted); padding-left: 9px; }
    input.name { width: 100%; min-width: 160px; box-sizing: border-box; border-color: transparent; background: transparent; }
    input.name:hover, input.name:focus, input.price:hover, input.price:focus { border-color: var(--r-line); background: #fff; }
    input.price { width: 90px; text-align: right; border-color: transparent; background: transparent; }
    .r { text-align: right; } .xs { font-size: 12px; } .empty { text-align: center; padding: 24px; }
    tr.off td { opacity: .6; }
    .warn-text { color: #8a4b00; font-weight: 700; } .bad { color: #7a1d16; }
    button.sm { min-width: 0; padding: 0 8px; height: 28px; }
    @media (max-width: 800px) { .form { grid-template-columns: 1fr; } }
  `,
})
export class DataPlansPage {
  api = inject(Api);
  private ui = inject(Ui);
  readonly networks = NETWORKS;
  list = signal<List | null>(null);
  adding = signal(false);
  busy = signal(false);
  n = { provider: 'vtpass', network: 'mtn', code: '', name: '', price: null as number | null, validity: '' };
  fProvider = ''; fNetwork = ''; fText = ''; fHidden = true;

  providers = computed(() => this.list()?.providers ?? []);
  importable = computed(() => this.providers().filter((p) => p.canImport && p.configured));
  changed = computed(() => (this.list()?.bundles ?? []).filter((b) => b.provider_price_ngn != null && +b.provider_price_ngn !== +b.price_ngn));
  activeCount = computed(() => (this.list()?.bundles ?? []).filter((b) => b.active).length);
  lastImport = computed(() => (this.list()?.bundles ?? []).map((b) => b.checked_at).filter(Boolean).sort().pop() ?? null);

  constructor() { void this.load(); }
  async load() { try { this.list.set(await this.api.get<List>('/platform/data-bundles')); } catch (e) { this.ui.error(e); } }

  shown() {
    const t = this.fText.trim().toLowerCase();
    return (this.list()?.bundles ?? []).filter((b) => (!this.fProvider || b.provider === this.fProvider) && (!this.fNetwork || b.network === this.fNetwork)
      && (this.fHidden || b.active) && (!t || b.name.toLowerCase().includes(t) || b.code.toLowerCase().includes(t)));
  }
  netName(n: string) { return NETWORKS.find((x) => x[0] === n)?.[1] ?? n; }
  provName(p: string) { return this.providers().find((x) => x.id === p)?.name ?? p; }

  async add() {
    const n = this.n;
    if (!n.code.trim() || !n.name.trim() || !n.price) { this.ui.error('Code, name and price are needed'); return; }
    const ok = await this.ui.run(() => this.api.post('/platform/data-bundles', { provider: n.provider, network: n.network, code: n.code.trim(),
      name: n.name.trim(), priceNgn: Number(n.price), validity: n.validity.trim() || undefined }), 'Added');
    if (ok) { this.n = { ...n, code: '', name: '', price: null, validity: '' }; this.adding.set(false); await this.load(); }
  }
  async edit(b: Bundle, change: { name?: string; priceNgn?: number; active?: boolean }) {
    if (change.priceNgn != null && !(change.priceNgn > 0)) { this.ui.error('Enter a price'); await this.load(); return; }
    if (change.name != null && !change.name.trim()) { await this.load(); return; }
    const row = await this.ui.run(() => this.api.patch<Bundle>(`/platform/data-bundles/${b.id}`, change), 'Saved');
    if (row) this.list.update((l) => l && { ...l, bundles: l.bundles.map((x) => x.id === b.id ? { ...x, ...row } : x) });
    else await this.load();
  }
  async importFrom(p: ProviderInfo) {
    this.busy.set(true);
    const r = await this.ui.run(() => this.api.post<List & { added: number; priceChanged: number; noLongerListed: number }>('/platform/data-bundles/import', { provider: p.id }));
    this.busy.set(false);
    if (!r) return;
    this.list.set(r);
    this.ui.toast(`${p.name}: ${r.added} new${r.priceChanged ? `, ${r.priceChanged} with a new price` : ''}${r.noLongerListed ? `, ${r.noLongerListed} no longer listed` : ''}`);
  }
  async usePrices(ids?: string[]) {
    const n = ids?.length ?? this.changed().length;
    if (!ids && !(await this.ui.confirm('Use the new prices?', `${n} bundle prices change to the provider's current price. Plans made from now on use them.`, 'Use them'))) return;
    const r = await this.ui.run(() => this.api.post<List & { updated: number }>('/platform/data-bundles/use-provider-prices', ids ? { ids } : {}));
    if (r) { this.list.set(r); this.ui.toast(`${r.updated} price${r.updated === 1 ? '' : 's'} updated`); }
  }
}
