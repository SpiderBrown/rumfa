import { Component, DestroyRef, HostListener, computed, inject, signal } from '@angular/core';
import { NavigationEnd, Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { MatSidenavModule } from '@angular/material/sidenav';
import { MatToolbarModule } from '@angular/material/toolbar';
import { MatIconModule } from '@angular/material/icon';
import { MatButtonModule } from '@angular/material/button';
import { MatButtonToggleModule } from '@angular/material/button-toggle';
import { MatTooltipModule } from '@angular/material/tooltip';
import { MatMenuModule } from '@angular/material/menu';
import { Api } from './core/api';
import { Calls } from './core/calls';
import { GroupCall } from './core/group-call';
import { SearchBox } from './core/search-box';
import { Inbox } from './core/inbox';
import { WebPush } from './core/web-push';
import { Ui, label } from './core/ui';

interface NavItem { path: string; icon: string; text: string; roles?: string[]; addon?: 'voice' | 'airtime'; exact?: boolean; count?: 'inbox' }
interface NavGroup { title: string; items: NavItem[] }

const WATCH = ['operator', 'supervisor', 'analyst', 'legal', 'security', 'admin'];
/** The menu in four groups, by what people come to do. Items a role cannot use are left out (and empty groups). */
const NAV: NavGroup[] = [
  { title: 'Operate', items: [
    { path: '/room', icon: 'support_agent', text: 'Situation room' },
    { path: '/team', icon: 'diversity_3', text: 'My field team', roles: WATCH },
    { path: '/messages', icon: 'forum', text: 'Messages and calls', count: 'inbox' },
    { path: '/contacts', icon: 'contact_phone', text: 'Authority contacts' },
  ] },
  // One page for the day; its detailed views (check-ins, figures, live count, results, full map) open from it
  { title: 'Election day', items: [
    { path: '/election-day', icon: 'how_to_vote', text: 'Election day', roles: WATCH },
    { path: '/checkins', icon: 'where_to_vote', text: 'Check-ins', roles: WATCH },
    { path: '/live-count', icon: 'speed', text: 'Live count', roles: WATCH },
    { path: '/results', icon: 'bar_chart', text: 'Results', roles: ['analyst', 'supervisor', 'admin', 'legal', 'operator'] },
  ] },
  { title: 'Results data', items: [
    { path: '/irev', icon: 'cloud_download', text: 'IReV data', roles: ['analyst', 'supervisor', 'admin'], exact: true },
    { path: '/results/review', icon: 'rule', text: 'Results to review', roles: ['analyst', 'supervisor', 'admin', 'legal', 'operator'] },
    { path: '/irev/review', icon: 'fact_check', text: 'Sheet review', roles: ['analyst', 'supervisor', 'admin', 'legal'] },
  ] },
  { title: 'Organisation', items: [
    { path: '/people', icon: 'groups', text: 'People' },
    { path: '/shifts', icon: 'schedule', text: 'Shifts and queues', roles: ['supervisor', 'admin'] },
    { path: '/topups', icon: 'sim_card', text: 'Airtime and data', roles: ['admin'], addon: 'airtime' },
    { path: '/voice', icon: 'campaign', text: 'Voice outreach', roles: ['voice_ops', 'admin'], addon: 'voice' },
    { path: '/settings', icon: 'settings', text: 'Settings', roles: ['admin'] },
  ] },
];

function readFold() { try { return localStorage.getItem('rumfa.nav.slim') === '1'; } catch { return false; } }

@Component({
  selector: 'app-shell',
  imports: [SearchBox, RouterOutlet, RouterLink, RouterLinkActive, MatSidenavModule, MatToolbarModule, MatIconModule,
    MatButtonModule, MatButtonToggleModule, MatTooltipModule, MatMenuModule],
  template: `
  <mat-sidenav-container class="shell" autosize>
    <!-- A phone: the menu slides in over the page from the ☰ button, and closes once a page is picked -->
    <mat-sidenav [mode]="phone() ? 'over' : 'side'" [opened]="!phone() || drawer()" (closedStart)="drawer.set(false)"
                 class="nav" [class.slim]="slim() && !phone()" [class.phone]="phone()">
      <nav aria-label="Main">
        <div class="brand"><span class="mark" aria-hidden="true">{{ initial() }}</span>
          @if (!slim() || phone()) { <span class="bname"><b>{{ api.brand() }}</b><small>Rumfa Room</small></span> }
          @if (phone()) {
            <button type="button" class="fold" (click)="drawer.set(false)" aria-label="Close the menu"><mat-icon aria-hidden="true">close</mat-icon></button>
          } @else {
          <button type="button" class="fold" (click)="toggleNav()" [attr.aria-label]="slim() ? 'Expand the menu' : 'Collapse the menu'"
                  [attr.aria-expanded]="!slim()" [matTooltip]="(slim() ? 'Expand menu' : 'Collapse menu') + ' ( [ )'" matTooltipPosition="right">
            <mat-icon aria-hidden="true">{{ slim() ? 'left_panel_open' : 'left_panel_close' }}</mat-icon></button>
          }
        </div>
        @for (g of nav(); track g.title) {
          <div class="group">
            @if (thin()) { <div class="gsep" aria-hidden="true"></div> } @else { <div class="gtitle">{{ g.title }}</div> }
            @for (n of g.items; track n.path) {
              <a class="item" [routerLink]="n.path" routerLinkActive="active" [routerLinkActiveOptions]="{ exact: !!n.exact }" ariaCurrentWhenActive="page"
                 [matTooltip]="thin() ? n.text : ''" matTooltipPosition="right" [attr.aria-label]="thin() ? n.text : null">
                <mat-icon aria-hidden="true">{{ n.icon }}</mat-icon>@if (!thin()) { <span>{{ n.text }}</span> }
                @if (n.count === 'inbox' && inbox.attention(); as u) { <span class="cnt" [attr.aria-label]="u + ' waiting'">{{ u > 99 ? '99+' : u }}</span> }
              </a>
            }
          </div>
        }
      </nav>
    </mat-sidenav>
    <mat-sidenav-content>
      <mat-toolbar class="top" [class.phone]="phone()">
        @if (phone()) {
          <button mat-icon-button class="burger" (click)="drawer.set(true)" aria-label="Open the menu">
            <mat-icon>menu</mat-icon>@if (inbox.attention()) { <span class="bdot" aria-hidden="true"></span> }</button>
        }
        @if (api.isSupport()) { <span class="support" title="Signed in from Rumfa Console to help this client. Sign out to open another client.">Rumfa support access</span> }
        @if (api.isRoom()) { <app-search-box /> }
        <span class="spacer"></span>
        @if (api.liveElection(); as e) {
          <span class="live" [class.on]="e.status === 'live' || e.status === 'collation'" [matTooltip]="e.election_date">
            <i aria-hidden="true"></i>{{ e.status === 'live' ? 'Live' : e.status === 'collation' ? 'Collation' : e.status === 'closed' ? 'Closed' : 'Upcoming' }} · {{ e.name }}</span>
        }
        @if (api.isRoom() && phone()) {
          <!-- a phone: one button with a dot for my status, the three choices in its menu -->
          <button mat-stroked-button class="stbtn" [matMenuTriggerFor]="stMenu" [attr.aria-label]="'My status: ' + statusName(status())">
            <i class="sdot" [class]="'sdot ' + status()" aria-hidden="true"></i>{{ statusName(status()) }}</button>
          <mat-menu #stMenu="matMenu">
            @for (x of statuses; track x) {
              <button mat-menu-item (click)="setStatus(x)"><i class="sdot" [class]="'sdot ' + x" aria-hidden="true"></i> {{ statusName(x) }}</button>
            }
          </mat-menu>
        } @else if (api.isRoom()) {
          <mat-button-toggle-group [value]="status()" (change)="setStatus($event.value)" hideSingleSelectionIndicator>
            <mat-button-toggle value="available">Available</mat-button-toggle>
            <mat-button-toggle value="away">Away</mat-button-toggle>
            <mat-button-toggle value="offline">Offline</mat-button-toggle>
          </mat-button-toggle-group>
        }
        <!-- Notifications when the Room is in the background or closed: offered until they're on -->
        @if (push.state() === 'off' || push.state() === 'denied') {
          <button mat-icon-button class="pushbtn" [class.denied]="push.state() === 'denied'" (click)="turnOnPush()"
            [matTooltip]="push.state() === 'denied' ? 'Notifications are blocked for this site: allow them in the site settings of this browser' : 'Turn on notifications: new cases, calls and messages even when this tab is in the background'"
            aria-label="Turn on notifications"><mat-icon>{{ push.state() === 'denied' ? 'notifications_off' : 'notification_add' }}</mat-icon></button>
        }
        <span class="who" [matTooltip]="label(api.me()?.role) + ' · ' + api.me()?.area_code">{{ api.me()?.full_name }}</span>
        <button mat-icon-button matTooltip="Sign out" (click)="signOut()"><mat-icon>logout</mat-icon></button>
      </mat-toolbar>
      <main class="content"><router-outlet /></main>
      <!-- Calls float at the bottom of every page, so they are hard to miss and always in reach -->
      @if (calls.active() || group.state()) {
        <div class="callbar" role="status" [class.ringing]="calls.active()?.phase === 'incoming'">
          @if (calls.active(); as c) {
            @switch (c.phase) {
              @case ('incoming') {
                <span class="cico pulse"><mat-icon>ring_volume</mat-icon></span>
                <span class="ctext"><b>{{ c.label }}</b><small>App call ringing</small></span>
                <button mat-flat-button class="ok" (click)="calls.answer()"><mat-icon>call</mat-icon> Answer</button>
                <button mat-flat-button class="no" (click)="calls.hangup()"><mat-icon>call_end</mat-icon> Decline</button>
              }
              @case ('calling') {
                <span class="cico"><mat-icon>call</mat-icon></span>
                <span class="ctext"><b>{{ c.label }}</b><small>{{ c.rang ? 'Ringing…' : 'Calling…' }}</small></span>
                <button mat-flat-button class="no" (click)="calls.hangup()"><mat-icon>call_end</mat-icon> Cancel</button>
              }
              @default {
                <span class="cico on"><mat-icon>call</mat-icon></span>
                <span class="ctext"><b>{{ c.label }}</b>
                  <small>On call · {{ c.via === 'browser' ? 'headset' : c.via === 'app' ? 'app call' : 'your phone' }}</small></span>
                @if (c.via === 'app') { <button mat-stroked-button (click)="calls.toggleMute()"><mat-icon>{{ c.muted ? 'mic_off' : 'mic' }}</mat-icon> {{ c.muted ? 'Unmute' : 'Mute' }}</button> }
                <button mat-flat-button class="no" (click)="calls.hangup()"><mat-icon>call_end</mat-icon> Hang up</button>
              }
            }
          }
          @if (group.state(); as g) {
            <span class="cico on"><mat-icon>groups</mat-icon></span>
            <span class="ctext"><b>{{ g.title }}</b><small>{{ group.joined().length }} joined{{ group.ringing().length ? ', ' + group.ringing().length + ' ringing' : '' }}</small></span>
            @if (group.missed().length && g.canPhone) { <button mat-stroked-button (click)="group.phoneMissed()">Phone {{ group.missed().length }}</button> }
            <button mat-stroked-button (click)="group.toggleMute()"><mat-icon>{{ group.muted() ? 'mic_off' : 'mic' }}</mat-icon> {{ group.muted() ? 'Unmute' : 'Mute' }}</button>
            <button mat-flat-button class="no" (click)="group.end()"><mat-icon>call_end</mat-icon> End call</button>
          }
        </div>
      }
    </mat-sidenav-content>
  </mat-sidenav-container>`,
  styles: `
    .shell { height: 100vh; }
    .nav { width: 240px; border: 0; background: var(--r-nav); color: #fff; transition: width .18s ease; }
    .nav.slim { width: 68px; }
    .nav.phone { width: min(280px, 84vw); }
    .burger { position: relative; margin-left: -8px; }
    .bdot { position: absolute; top: 9px; right: 9px; width: 9px; height: 9px; border-radius: 50%; background: #b42318; border: 2px solid #fff; }
    .top.phone { gap: 6px; padding: 0 8px; } .top.phone .spacer { display: none; }
    .stbtn { flex: none; height: 34px; padding: 0 10px; font-size: 13px; border-radius: 999px; }
    .sdot { display: inline-block; width: 9px; height: 9px; border-radius: 50%; margin-right: 6px; background: #9aa3ae; vertical-align: 0; }
    .sdot.available { background: #1f9d55; } .sdot.away { background: #e0a800; } .sdot.offline { background: #9aa3ae; }
    .nav.slim nav { padding: 18px 10px 24px; }
    .nav.slim .brand { flex-direction: column; gap: 12px; padding: 0 0 4px; }
    .nav.slim .item { justify-content: center; padding: 9px 0; position: relative; }
    .nav.slim .item .cnt { position: absolute; top: 2px; right: 4px; padding: 0 5px; font-size: 10px; }
    .gsep { height: 1px; background: #253041; margin: 0 8px 8px; }
    .fold { margin-left: auto; width: 32px; height: 32px; border-radius: 8px; border: 0; background: none; color: #8693a4; display: grid; place-items: center; cursor: pointer; }
    .nav.slim .fold { margin-left: 0; }
    .fold:hover { background: #1e2836; color: #fff; } .fold:focus-visible { outline: 2px solid #5eead4; outline-offset: 1px; }
    .fold mat-icon { font-size: 20px; width: 20px; height: 20px; }
    .nav nav { display: flex; flex-direction: column; gap: 18px; padding: 18px 12px 24px; }
    .brand { display: flex; align-items: center; gap: 10px; padding: 0 6px 4px; }
    .mark { width: 32px; height: 32px; border-radius: 9px; background: var(--r-accent); display: grid; place-items: center; font-weight: 800; font-size: 15px; }
    .bname { display: flex; flex-direction: column; line-height: 1.2; } .bname b { font-size: 15px; } .bname small { font-size: 12px; color: #9aa6b6; }
    .group { display: flex; flex-direction: column; gap: 1px; }
    .gtitle { font-size: 11px; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; color: #8693a4; padding: 0 12px 6px; }
    .item { display: flex; align-items: center; gap: 10px; padding: 7px 12px; border-radius: 8px; color: #c9d1dc; text-decoration: none; font-size: 14px; }
    .item mat-icon { font-size: 19px; width: 19px; height: 19px; color: #8693a4; }
    .item:hover { background: #1e2836; color: #fff; } .item:hover mat-icon { color: #c9d1dc; }
    .item:focus-visible { outline: 2px solid #5eead4; outline-offset: 1px; }
    .item .cnt { margin-left: auto; background: #b42318; color: #fff; font-size: 11px; font-weight: 700; border-radius: 10px; padding: 1px 7px; }
    .item.active { background: var(--r-accent); color: #fff; font-weight: 600; } .item.active mat-icon { color: #fff; }
    .support { background: #fff1e0; border: 1px solid #fb923c; color: #7a3d00; border-radius: 12px; padding: 2px 10px; font-size: 12px; margin-right: 8px; }
    .top { position: sticky; top: 0; z-index: 2; gap: 12px; height: 56px; background: #fff; border-bottom: 1px solid var(--r-line); font: var(--mat-sys-body-medium); }
    .who { color: var(--r-ink-2); font-size: 13px; font-weight: 600; white-space: nowrap; }
    .live { display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; border-radius: 999px; background: var(--r-low-bg); color: var(--r-ink-2);
      font-size: 12.5px; font-weight: 700; white-space: nowrap; max-width: 280px; overflow: hidden; text-overflow: ellipsis; }
    .live i { width: 7px; height: 7px; border-radius: 50%; background: var(--r-muted); flex: none; }
    .live.on { background: #e3f4ea; color: #146c3a; } .live.on i { background: #1f9d55; }
    @media (max-width: 1100px) { .live, .who { display: none; } }
    .spacer { flex: 1; }
    .pushbtn { color: var(--r-accent); } .pushbtn.denied { color: var(--r-muted); }
    .callbar { position: fixed; left: 50%; bottom: 24px; transform: translateX(-50%); z-index: 1000; display: flex; align-items: center; gap: 12px;
      padding: 10px 12px 10px 10px; border-radius: 999px; background: #111827; color: #fff; box-shadow: 0 10px 30px rgba(0,0,0,.3); max-width: calc(100vw - 32px); }
    .callbar.ringing { background: #0f5132; }
    .cico { width: 42px; height: 42px; border-radius: 50%; display: grid; place-items: center; background: #374151; flex: none; }
    .cico.on { background: #16a34a; } .cico.pulse { background: #22c55e; animation: pulse 1s ease-in-out infinite; }
    @keyframes pulse { 50% { transform: scale(1.12); box-shadow: 0 0 0 8px rgba(34,197,94,.25); } }
    .ctext { display: flex; flex-direction: column; min-width: 0; margin-right: 6px; } .ctext b { font-size: 15px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .ctext small { font-size: 12px; color: #cbd5e1; }
    .callbar button { border-radius: 999px; } .callbar .mat-mdc-outlined-button { color: #fff; border-color: #4b5563; }
    .callbar .ok { background: #16a34a; color: #fff; } .callbar .no { background: #dc2626; color: #fff; }
    .content { padding: 20px 24px 32px; background: var(--r-ground); min-height: calc(100vh - 56px); box-sizing: border-box; }
    @media (max-width: 900px) { .content { padding: 12px 12px 24px; } .callbar { bottom: 12px; gap: 8px; } }
  `,
})
export class Shell {
  api = inject(Api);
  calls = inject(Calls);
  group = inject(GroupCall);
  private ui = inject(Ui);
  private router = inject(Router);
  label = label;
  status = signal('offline');
  // Premium add-ons (voice, airtime) show only when Rumfa has switched them on for the organisation
  inbox = inject(Inbox);
  push = inject(WebPush);
  async turnOnPush() {
    const s = await this.push.ensure(true);
    if (s === 'on') this.ui.toast('Notifications are on for this browser');
    else if (s === 'denied') this.ui.toast('Notifications are blocked: allow them for this site in the browser settings, then try again');
  }
  /** Menu folded to an icon rail; remembered on this computer */
  slim = signal(readFold());
  /** A phone or small tablet: the menu is a drawer over the page */
  phone = signal(false);
  drawer = signal(false);
  /** The menu as an icon rail (a choice on a computer; never on a phone, where it is a full drawer) */
  thin = computed(() => this.slim() && !this.phone());
  readonly statuses = ['available', 'away', 'offline'];
  statusName(s: string) { return ({ available: 'Available', away: 'Away', offline: 'Offline' } as Record<string, string>)[s] ?? s; }
  toggleNav() { if (this.phone()) { this.drawer.update((v) => !v); return; }
    this.slim.update((v) => !v); try { localStorage.setItem('rumfa.nav.slim', this.slim() ? '1' : '0'); } catch { /* private mode */ } }
  @HostListener('document:keydown', ['$event'])
  key(e: KeyboardEvent) {
    const t = e.target as HTMLElement | null;
    if (e.key === '[' && !e.ctrlKey && !e.metaKey && !e.altKey && !(t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)))) { e.preventDefault(); this.toggleNav(); }
  }
  nav = computed(() => {
    const role = this.api.me()?.role ?? '', addons = this.api.addons();
    return NAV.map((g) => ({ ...g, items: g.items.filter((n) => (!n.roles || n.roles.includes(role)) && (!n.addon || addons[n.addon])) }))
      .filter((g) => g.items.length);
  });
  initial = computed(() => (this.api.brand() || 'R').trim().charAt(0).toUpperCase());

  private stopCalls: () => void;

  constructor() {
    // a tapped notification while the app is open: the service worker says which screen to show
    if ('serviceWorker' in navigator) navigator.serviceWorker.addEventListener('message', (e) => {
      const p = e.data?.type === 'rumfa-open' ? e.data.path : null;
      if (typeof p === 'string' && p.startsWith('/') && !p.startsWith('//')) void this.router.navigateByUrl(p);
    });
    const s = this.api.staffStatus();
    if (s) this.status.set(s);
    // App calls ringing for me, answered or ended
    this.stopCalls = this.api.onChange((c) => this.calls.onCallChange(c), ['calls']);
    void this.calls.checkIncoming();
    this.calls.watch();
    // Unread messages on the menu, from anywhere in the Room
    this.inbox.start();
    // notifications already allowed in this browser: keep its subscription current
    void this.push.ensure(false);
    const mq = window.matchMedia('(max-width: 900px)');
    this.phone.set(mq.matches);
    const onMq = (e: MediaQueryListEvent) => { this.phone.set(e.matches); this.drawer.set(false); };
    mq.addEventListener('change', onMq);
    // picking a page closes the drawer
    const nav = this.router.events.subscribe((e) => { if (e instanceof NavigationEnd) this.drawer.set(false); });
    inject(DestroyRef).onDestroy(() => { this.stopCalls(); mq.removeEventListener('change', onMq); nav.unsubscribe(); });
  }

  async setStatus(s: string) {
    await this.ui.run(() => this.api.put('/me/status', { status: s }));
    this.status.set(s);
  }

  async signOut() {
    await this.api.signOut();
    await this.router.navigateByUrl('/login');
  }
}
