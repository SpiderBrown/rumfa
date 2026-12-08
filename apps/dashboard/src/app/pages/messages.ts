import { Component, ElementRef, OnDestroy, computed, effect, inject, input, signal, untracked, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router, RouterLink } from '@angular/router';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatMenuModule } from '@angular/material/menu';
import { MatTooltipModule } from '@angular/material/tooltip';
import { INCIDENT_CATEGORIES } from '@rumfa/shared';
import { Api } from '../core/api';
import { Calls } from '../core/calls';
import { CallGlyph } from '../core/call-glyph';
import { LastPreview } from '../core/last-preview';
import { WavRecorder } from '../core/wav-recorder';
import { caseIcon, caseTone, SEVERITY_NAME } from '../core/case-look';
import { AgoPipe, Ui } from '../core/ui';
import { CallLog, CallRequest, Conversation, Inbox, REQUEST_REASON, convIcon, convSub, convTitle } from '../core/inbox';
import { MediaItem, MediaThumb, MediaViewer, mediaType } from '../core/media';
import { CaseStrip, type CaseActivity } from './room/case-strip';

type Filter = 'chats' | 'groups' | 'case' | 'calls';
/** A group in the Groups tab (a conversation, and whether I pinned it) */
type GroupRow = Conversation & { pinned: boolean };
/** One area in the Groups tab's tree: its own group (if it has one) and what is going on inside it */
interface AreaNode { code: string; name: string; level: 'state' | 'lga' | 'ward'; channel_id: string | null; pinned: boolean; unread: number;
  last_at: string | null; groups: number; can_open_inside: boolean; channel: GroupRow | null }
/** One person in Chats: their direct chat, their open call request, or both */
interface PersonRow { key: string; personId: string | null; name: string; conv: Conversation | null; req: CallRequest | null }
interface Msg { id: string; sender_id: string | null; sender_name?: string | null; kind: string; body: string | null; media_path: string | null; created_at: string;
  client_id?: string | null;
  /** mine, on its way (shown at once, before the server has it), or it couldn't be sent (tap to try again) */
  pending?: 'sending' | 'failed'; retry?: () => void }
/** The other person's side of a direct chat: when their app got my messages, and when they read them */
interface Receipts { delivered_at: string | null; read_at: string | null }
interface Person { id: string; full_name: string; role: string; level?: string; area_code: string; phone?: string; last_seen?: string | null }
interface PCall { id: string; caller_id: string | null; callee_id: string | null; route: string; status: string; duration_s: number | null; reason: string | null;
  case_id: string | null; callback_id: string | null; started_at: string; caller_name: string | null; callee_name: string | null }
interface PRequest { id: string; reason: string; status: string; channel: string; attempts: number; escalation_level: number; due_at: string; outcome: string | null;
  case_id: string | null; created_at: string; updated_at: string; has_voice_note: boolean; assigned_name: string | null }
/** One line in a conversation: a message, a call, or a call request */
type Line = { at: string; key: string } & ({ t: 'msg'; m: Msg } | { t: 'call'; c: PCall } | { t: 'req'; r: PRequest } | { t: 'act'; a: CaseActivity });

function readTab(): Filter | null {
  try { const t = localStorage.getItem('rumfa.messages.tab'); return t && ['chats', 'groups', 'case', 'calls'].includes(t) ? (t as Filter) : null; } catch { return null; }
}

const ROLE: Record<string, string> = { agent: 'Agent', volunteer: 'Volunteer', coordinator: 'Coordinator', operator: 'Operator', supervisor: 'Supervisor',
  analyst: 'Analyst', legal: 'Legal', security: 'Security', voice_ops: 'Voice outreach', admin: 'Admin' };

/**
 * Messages and calls: everything between the Room and people in the field, the way people know from WhatsApp.
 * People waiting for a call are pinned on top; a person's chat shows their messages, call requests and every call
 * with them in one timeline; the call log is one filter away.
 */
@Component({
  selector: 'app-messages',
  imports: [FormsModule, RouterLink, MatButtonModule, MatIconModule, MatMenuModule, MatTooltipModule, AgoPipe, MediaThumb, CallGlyph, LastPreview, CaseStrip],
  template: `
  <header class="head" [class.hide-narrow]="chatShown()">
    <div><p class="eyebrow">Chats, cases and calls</p><h1>Messages and calls</h1>
      <p class="lede">Anyone waiting for a call comes first. Team groups have their own tab: pin the ones you work in to keep them on top of Chats.</p></div>
    <button mat-flat-button (click)="startNew()"><mat-icon>edit_square</mat-icon> New message</button>
  </header>

  <div class="r-card panes" [class.chat-open]="chatShown()">
    <aside class="list" aria-label="Conversations and calls">
      <div class="tabs" role="tablist" aria-label="Show">
        @for (f of filters; track f.k) {
          <button type="button" role="tab" class="tab r-focus" [class.on]="filter() === f.k" [attr.aria-selected]="filter() === f.k" (click)="setFilter(f.k)">
            <mat-icon aria-hidden="true">{{ f.icon }}</mat-icon><span>{{ f.label }}</span>
            @if (countOf(f.k); as n) { <span class="n" [class.hot]="f.k === 'chats' && inbox.requests().length">{{ n > 99 ? '99+' : n }}</span> }
          </button>
        }
      </div>
      <div class="tools">
        <label class="search"><mat-icon aria-hidden="true">search</mat-icon><input [ngModel]="q()" (ngModelChange)="setQ($event)" [placeholder]="searchHint()" aria-label="Search" />
          @if (q()) { <button type="button" class="qclear r-focus" (click)="setQ('')" aria-label="Clear the search"><mat-icon>close</mat-icon></button> }</label>
      </div>

      <div class="rows">
        @if (filter() === 'chats') {
          @if (pinnedShown().length) {
            <div class="sect">Pinned groups <button class="sectlink" (click)="setFilter('groups')">All groups</button></div>
            <div class="teams">
              @for (c of pinnedShown(); track c.id) {
                <button type="button" class="team r-focus" [class.on]="c.id === openId()" [class.unread]="c.unread > 0" (click)="open(c.id)" [attr.aria-label]="title(c) + (c.unread ? ', ' + c.unread + ' unread' : '')">
                  <span class="tname"><mat-icon aria-hidden="true">groups</mat-icon>{{ teamName(c) }}</span>
                  <span class="tlevel">{{ teamLevel(c) }}</span>
                  @if (c.unread) { <span class="badge">{{ c.unread > 99 ? '99+' : c.unread }}</span> }
                </button>
              }
            </div>
          }
          <div class="sect">People @if (waitingCount()) { <span class="hotnote">· {{ waitingCount() }} waiting for a call</span> }</div>
          @for (p of people(); track p.key) {
            <div class="conv" [class.req]="!!p.req" [class.late]="p.req && late(p.req)" [class.on]="isOpen(p)" [class.unread]="(p.conv?.unread ?? 0) > 0">
              <button type="button" class="hit r-focus" (click)="openRow(p)" [attr.aria-label]="'Open ' + p.name"></button>
              <span class="av" [class.direct]="!p.req" [class.req]="!!p.req"><mat-icon aria-hidden="true">{{ p.req ? (p.req.status === 'calling' ? 'phone_in_talk' : 'phone_callback') : 'person' }}</mat-icon></span>
              <span class="txt">
                <span class="t1"><b>{{ p.name }}</b>
                  @if (p.req) { <span class="due">{{ waitText(p.req) }}</span> } @else if (p.conv?.last) { <span class="when">{{ p.conv!.last!.at | ago }}</span> }</span>
                @if (p.req) { <span class="t2 reqline">{{ p.req.status === 'calling' ? 'Being called' : 'Wants a call' }} · {{ reason(p.req.reason) }}{{ p.req.attempts ? ' · ' + p.req.attempts + (p.req.attempts === 1 ? ' try' : ' tries') : '' }}</span> }
                @else if (p.conv?.last) { <app-last-preview class="t2" [c]="p.conv!" who="mine" /> } @else { <span class="t2">{{ sub(p.conv!) }}</span> }
              </span>
              @if (p.req) { <button type="button" class="callbtn r-focus" (click)="callFor(p.req.requester_id, p.name, p.req)" [attr.aria-label]="'Call ' + p.name" matTooltip="Call now"><mat-icon aria-hidden="true">call</mat-icon></button> }
              @else if (p.conv?.unread) { <span class="badge" [attr.aria-label]="p.conv!.unread + ' unread'">{{ p.conv!.unread > 99 ? '99+' : p.conv!.unread }}</span> }
            </div>
          } @empty {
            <p class="empty">@if (!inbox.loaded()) { Loading… } @else if (q()) { Nobody matches "{{ q() }}". } @else { No chats with people yet. Use New message to write to someone. }</p>
          }
        } @else if (filter() === 'groups') {
          <!-- Every team group the room can open: the busy ones, or by area (unread totals lead the way down) -->
          <div class="fbar">
            <div class="seg" role="radiogroup" aria-label="Show groups">
              @for (v of groupViews; track v.k) {
                <button type="button" role="radio" [class.on]="groupView() === v.k" [attr.aria-checked]="groupView() === v.k" (click)="setGroupView(v.k)">{{ v.label }}</button>
              }
            </div>
            @if (groupView() !== 'area') {
              <button type="button" class="fbtn r-focus" [class.set]="groupLevel()" [matMenuTriggerFor]="lvlMenu" aria-label="Level">
                {{ groupLevel() ? levelName[groupLevel()] + 's' : 'All levels' }}<mat-icon aria-hidden="true">expand_more</mat-icon></button>
              <mat-menu #lvlMenu="matMenu">
                @for (l of levels; track l.k) {
                  <button mat-menu-item type="button" (click)="setGroupLevel(l.k)"><mat-icon>{{ groupLevel() === l.k ? 'check' : '' }}</mat-icon>{{ l.k ? l.label + 's' : 'All levels' }}</button>
                }
              </mat-menu>
            }
          </div>
          @if (groupView() !== 'area') {
            @for (c of groupRows(); track c.id) {
              <div class="conv" [class.on]="c.id === openId()" [class.unread]="c.unread > 0">
                <button type="button" class="hit r-focus" (click)="openGroup(c)" [attr.aria-label]="'Open ' + title(c)"></button>
                <span class="av grp"><mat-icon aria-hidden="true">groups</mat-icon></span>
                <span class="txt">
                  <span class="t1"><b>{{ title(c) }}</b>@if (c.last) { <span class="when">{{ c.last.at | ago }}</span> }</span>
                  @if (c.last) { <app-last-preview class="t2" [c]="c" /> } @else { <span class="t2">{{ sub(c) }}</span> }
                </span>
                <button type="button" class="pinbtn r-focus" [class.on]="c.pinned" (click)="togglePin(c.id, c.pinned)"
                  [matTooltip]="c.pinned ? 'Unpin from Chats' : 'Pin to Chats'" [attr.aria-label]="(c.pinned ? 'Unpin ' : 'Pin ') + title(c)"><mat-icon>{{ c.pinned ? 'star' : 'star_outline' }}</mat-icon></button>
                @if (c.unread) { <span class="badge">{{ c.unread > 99 ? '99+' : c.unread }}</span> }
              </div>
            } @empty {
              <p class="empty">@if (!groupsLoaded()) { Loading… } @else if (q()) { No group matches "{{ q() }}". } @else if (groupView() === 'all') { No groups yet. A group starts the first time its people open their chats. }
                @else { No group has had messages in the last two days.
                  <button type="button" class="sectlink inline" (click)="setGroupView('all')">See all groups</button> }</p>
            }
            @if (groupView() === 'all' && groupMore()) {
              <button type="button" class="more r-focus" (click)="loadMoreGroups()" [disabled]="groupsBusy()">{{ groupsBusy() ? 'Loading…' : 'Show more groups' }}</button>
            }
          } @else {
            <nav class="tpath" aria-label="Area">
              @for (n of treePath(); track n.code; let i = $index, last = $last) {
                @if (last) { <b>{{ n.name }}</b> } @else { <button type="button" class="crumb" (click)="treeUp(i)">{{ n.name }}</button><mat-icon class="sep" aria-hidden="true">chevron_right</mat-icon> }
              }
            </nav>
            @for (n of tree(); track n.code) {
              <div class="conv tnode" [class.on]="!!n.channel_id && n.channel_id === openId()" [class.unread]="n.unread > 0">
                <button type="button" class="hit r-focus" (click)="n.channel ? openGroup(n.channel) : treeGo(n)"
                  [attr.aria-label]="n.channel ? 'Open the ' + n.name + ' group' : 'Show the groups in ' + n.name"></button>
                <span class="av grp"><mat-icon aria-hidden="true">{{ n.channel ? 'groups' : 'folder_open' }}</mat-icon></span>
                <span class="txt">
                  <span class="t1"><b>{{ n.name }}</b>@if (n.last_at) { <span class="when">{{ n.last_at | ago }}</span> }</span>
                  <span class="t2">{{ levelName[n.level] }}{{ n.channel ? ' group' : ' (no group of its own yet)' }}@if (n.groups > 1) { · {{ n.groups - (n.channel ? 1 : 0) }} {{ n.groups - (n.channel ? 1 : 0) === 1 ? 'group' : 'groups' }} inside }</span>
                </span>
                @if (n.channel) {
                  <button type="button" class="pinbtn r-focus" [class.on]="n.pinned" (click)="togglePin(n.channel_id!, n.pinned)"
                    [matTooltip]="n.pinned ? 'Unpin from Chats' : 'Pin to Chats'" [attr.aria-label]="(n.pinned ? 'Unpin ' : 'Pin ') + n.name"><mat-icon>{{ n.pinned ? 'star' : 'star_outline' }}</mat-icon></button>
                }
                @if (n.unread) { <span class="badge">{{ n.unread > 99 ? '99+' : n.unread }}</span> }
                @if (n.can_open_inside && n.groups > (n.channel ? 1 : 0)) {
                  <button type="button" class="inbtn r-focus" (click)="treeGo(n)" [matTooltip]="'Groups in ' + n.name" [attr.aria-label]="'Groups in ' + n.name"><mat-icon>chevron_right</mat-icon></button>
                }
              </div>
            } @empty { <p class="empty">@if (!groupsLoaded()) { Loading… } @else { No groups here yet. A group starts the first time its people open their chats. }</p> }
          }
        } @else if (filter() === 'calls') {
          @for (c of callsShown(); track c.id) {
            <button type="button" class="conv r-focus" [class.on]="otherOf(c) === personId()" (click)="openCall(c)" [disabled]="!otherOf(c) || !!c.contact_id">
              <span class="av person">@if (c.contact_id) { <mat-icon aria-hidden="true">business</mat-icon> } @else { {{ initials(otherName(c)) }} }</span>
              <span class="txt">
                <span class="t1"><b [class.bad]="missed(c) && callDir(c) !== 'out'">{{ otherName(c) }}</b><span class="when">{{ c.started_at | ago }}</span></span>
                <span class="t2 calline"><app-call-glyph [way]="callDir(c)" [missed]="missed(c)" [label]="callWord(c)" />{{ callLine(c) }}</span>
              </span>
              <mat-icon class="route" [matTooltip]="routeName(c.route)" aria-hidden="true">{{ routeIcon(c.route) }}</mat-icon>
            </button>
          } @empty { <p class="empty">No calls yet.</p> }
        } @else {
          <!-- Open ones by default; Filter narrows by how serious, and by which desk handles that kind of problem -->
          <div class="fbar">
            <div class="seg" role="radiogroup" aria-label="Which cases">
              @for (s of caseStates; track s.k) {
                <button type="button" role="radio" [class.on]="caseState() === s.k" [attr.aria-checked]="caseState() === s.k" (click)="caseState.set(s.k)">
                  {{ s.label }}@if (s.k !== 'all') { <span class="n">{{ caseCounts()[s.k] }}</span> }</button>
              }
            </div>
            <button type="button" class="fbtn r-focus" [class.set]="caseSev() || caseDesk()" [matMenuTriggerFor]="caseMenu" aria-label="Filter cases">
              <mat-icon aria-hidden="true">tune</mat-icon><span class="flabel">Filter</span>@if (caseSev() || caseDesk()) { <span class="fn">{{ (caseSev() ? 1 : 0) + (caseDesk() ? 1 : 0) }}</span> }</button>
            <mat-menu #caseMenu="matMenu" class="case-filter-menu">
              <div class="fmenu" (click)="$event.stopPropagation()" role="group" aria-label="Filter cases">
                <p class="fh">Severity</p>
                <div class="lvls">
                  @for (s of caseSevs; track s.k) {
                    <button type="button" [class.on]="caseSev() === s.k" [attr.aria-pressed]="caseSev() === s.k" (click)="caseSev.set(caseSev() === s.k ? '' : s.k)">
                      @if (s.k) { <i class="dot" [class]="'dot sev-' + s.k" aria-hidden="true"></i> }{{ s.label }}</button>
                  }
                </div>
                <p class="fh">Desk</p>
                <div class="lvls">
                  @for (d of caseDesks; track d.k) {
                    <button type="button" [class.on]="caseDesk() === d.k" [attr.aria-pressed]="caseDesk() === d.k" (click)="caseDesk.set(caseDesk() === d.k ? '' : d.k)">
                      @if (d.icon) { <mat-icon aria-hidden="true">{{ d.icon }}</mat-icon> }{{ d.label }}</button>
                  }
                </div>
              </div>
            </mat-menu>
          </div>
          @if (caseSev() || caseDesk()) {
            <div class="fchips">
              @if (caseSev(); as s) { <button type="button" class="fchip" (click)="caseSev.set('')" [attr.aria-label]="'Remove ' + sevName[s] + ' filter'"><i class="dot" [class]="'dot sev-' + s"></i>{{ sevName[s] }}<mat-icon aria-hidden="true">close</mat-icon></button> }
              @if (caseDesk(); as d) { <button type="button" class="fchip" (click)="caseDesk.set('')" [attr.aria-label]="'Remove ' + deskName(d) + ' filter'">{{ deskName(d) }}<mat-icon aria-hidden="true">close</mat-icon></button> }
            </div>
          }
          @for (c of cases(); track c.id) {
            <button type="button" class="conv r-focus" [class.on]="c.id === openId()" [class.unread]="c.unread > 0" (click)="open(c.id)">
              <span class="av case" [class]="'av case ' + caseTone(c.label.severity, c.label.caseStatus === 'closed')"
                [matTooltip]="(c.label.caseStatus === 'closed' ? 'Closed' : sevName[c.label.severity ?? ''] ?? 'Open') + ' · ' + (c.label.category ?? 'Case')">
                <mat-icon aria-hidden="true">{{ caseIcon(c.label.categoryCode) }}</mat-icon></span>
              <span class="txt">
                <span class="t1"><b>{{ title(c) }}</b>
                  @if (c.label.caseStatus !== 'closed' && (c.label.severity === 'critical' || c.label.severity === 'high')) { <span class="sevtag" [class]="'sevtag ' + c.label.severity">{{ sevName[c.label.severity!] }}</span> }
                  @if (c.last) { <span class="when">{{ c.last.at | ago }}</span> }</span>
                @if (c.last) { <app-last-preview class="t2" [c]="c" /> } @else { <span class="t2">{{ sub(c) }}</span> }
              </span>
              @if (c.unread) { <span class="badge" [attr.aria-label]="c.unread + ' unread'">{{ c.unread > 99 ? '99+' : c.unread }}</span> }
            </button>
          } @empty {
            <p class="empty">@if (q()) { Nothing matches "{{ q() }}". } @else if (caseFiltered()) { No {{ caseState() === 'all' ? '' : caseState() }} case chats with these filters.
              <button type="button" class="sectlink inline" (click)="clearCaseFilters()">Show all cases</button> } @else { No case chats yet. }</p>
          }
        }
      </div>
    </aside>

    <section class="conv-pane" aria-label="Conversation">
      @if (picking()) {
        <div class="pick">
          <div class="ph"><h2>New message</h2><button mat-button (click)="picking.set(false)">Cancel</button></div>
          <label class="search big"><mat-icon aria-hidden="true">person_search</mat-icon>
            <input [ngModel]="pq" (ngModelChange)="pq = $event; findPeople()" placeholder="Name, phone or area" aria-label="Who to message" /></label>
          <div class="people">
            @for (p of found(); track p.id) {
              <button type="button" class="conv r-focus" (click)="openPerson(p.id)">
                <span class="av direct"><mat-icon aria-hidden="true">person</mat-icon></span>
                <span class="txt"><b>{{ p.full_name }}</b><span class="t2">{{ roleName(p.role) }} · {{ p.area_code }}</span></span>
                <mat-icon aria-hidden="true">chevron_right</mat-icon>
              </button>
            } @empty { <p class="empty">{{ pq.trim().length < 2 ? 'Type at least two letters.' : searching() ? 'Searching…' : 'Nobody found.' }}</p> }
          </div>
        </div>
      } @else if (current(); as c) {
        @if (c.kind !== 'case' || !c.case_id) {
        <div class="ch">
          @if (narrow()) { <button mat-icon-button class="back" (click)="back()" aria-label="Back to the list"><mat-icon>arrow_back</mat-icon></button> }
          <span class="av" [class]="c.kind"><mat-icon aria-hidden="true">{{ icon(c) }}</mat-icon></span>
          <div class="grow">
            <h2>{{ person()?.full_name ?? title(c) }}</h2>
            <p class="t2">@if (person(); as p) { {{ roleName(p.role) }} · {{ p.area_code }} · @if (p.last_seen) { app seen {{ p.last_seen | ago }} } @else { app not used yet } } @else { {{ sub(c) }} }</p>
          </div>
          @if (person(); as p) { @if (!openRequest()) { <button mat-flat-button (click)="callFor(p.id, p.full_name)"><mat-icon>call</mat-icon> Call</button> } }
        </div>
        } @else {
          <!-- A case chat: the case itself (its own header), its main actions, and its activity for the thread (room only) -->
          <app-case-strip [caseId]="c.case_id" [compact]="narrow()" (back)="back()" />
        }

        @if (openRequest(); as r) {
          <div class="banner" [class.late]="late(r)" role="status">
            <mat-icon aria-hidden="true">{{ r.status === 'calling' ? 'phone_in_talk' : 'phone_callback' }}</mat-icon>
            <div class="grow">
              <b>@if (r.status === 'calling') { Calling about their request } @else { Asked to be called · {{ waitText(r) }} }</b>
              <span>{{ reason(r.reason) }}{{ r.attempts ? ' · ' + r.attempts + (r.attempts === 1 ? ' try' : ' tries') : '' }}{{ r.status === 'escalated' ? ' · passed up to the room' : '' }}</span>
            </div>
            @if (r.voice_note_path) { <button mat-stroked-button (click)="playVoice(r.id)"><mat-icon>play_arrow</mat-icon> Voice note</button> }
            @if (r.status === 'calling') {
              <button mat-stroked-button (click)="finish(r, true)"><mat-icon>check</mat-icon> Sorted</button>
              <button mat-stroked-button (click)="finish(r, false)"><mat-icon>phone_missed</mat-icon> No answer</button>
              <button mat-stroked-button (click)="toCase(r)"><mat-icon>report</mat-icon> Open a case</button>
            } @else {
              <button mat-flat-button (click)="callFor(r.requester_id, r.requester.full_name, r)"><mat-icon>call</mat-icon> Call now</button>
            }
          </div>
        }

        <div class="msgs" #scroller (scroll)="onScroll()">
          <!-- Like a chat app: opens at the first unread message (or the latest); older ones load as you scroll up -->
          @if (hasMore()) {
            <div class="older">@if (loadingOlder()) { <span>Loading…</span> } @else { <button mat-button type="button" (click)="loadOlder()">Earlier messages</button> }</div>
          }
          @for (l of lines(); track l.key; let i = $index) {
            @if (dayBreak(i)) { <div class="day"><span>{{ day(l.at) }}</span></div> }
            @if (l.t === 'msg' && l.m.id === firstUnread()) {
              <div class="unread-line" id="first-unread"><span>{{ unreadCount() }} unread {{ unreadCount() === 1 ? 'message' : 'messages' }}</span></div>
            }
            @switch (l.t) {
              @case ('msg') {
                <div class="msg" [class.mine]="l.m.sender_id === api.me()?.id" [class.sys]="l.m.kind === 'system'">
                  @if (l.m.sender_id !== api.me()?.id && c.kind !== 'direct' && l.m.kind !== 'system') { <span class="who">{{ l.m.sender_name ?? 'Someone' }}</span> }
                  @if (l.m.media_path && l.m.kind === 'voice') {
                    <!-- a voice note plays right here, like a chat app -->
                    <button type="button" class="vnote r-focus" (click)="playNote(l.m.id)" [attr.aria-label]="(playingNote() === l.m.id ? 'Pause' : 'Play') + ' voice note'">
                      <mat-icon>{{ playingNote() === l.m.id ? 'pause_circle' : (loadingNote() === l.m.id ? 'hourglass_top' : 'play_circle') }}</mat-icon>
                      <span class="vbar" aria-hidden="true"><span [style.width.%]="playingNote() === l.m.id ? noteProgress() : 0"></span></span>
                      <span class="vtime">{{ noteTime(l.m.id) }}</span>
                    </button>
                  } @else if (l.m.media_path) { <app-media-thumb [items]="media()" [index]="mediaIndex(l.m.id)" [size]="220" [height]="165" /> }
                  @else if (l.m.pending && l.m.kind !== 'text') { <span class="upl"><mat-icon>{{ l.m.kind === 'voice' ? 'mic' : 'photo_camera' }}</mat-icon>{{ l.m.kind === 'voice' ? 'Voice note' : 'Photo' }}</span> }
                  @if (l.m.body) { <span class="body">{{ l.m.body }}</span> }
                  <span class="at">{{ time(l.at) }}
                    @if (l.m.sender_id === api.me()?.id && l.m.kind !== 'system') {
                      @switch (tickOf(l.m)) {
                        @case ('sending') { <mat-icon class="tk" aria-label="Sending">schedule</mat-icon> }
                        @case ('failed') { <button type="button" class="tk fail" (click)="l.m.retry?.()" matTooltip="Not sent. Click to try again" aria-label="Not sent: try again"><mat-icon>error</mat-icon></button> }
                        @case ('sent') { <mat-icon class="tk" aria-label="Sent">done</mat-icon> }
                        @case ('delivered') { <mat-icon class="tk" aria-label="Delivered">done_all</mat-icon> }
                        @case ('read') { <mat-icon class="tk read" aria-label="Read">done_all</mat-icon> }
                      }
                    }</span>
                </div>
              }
              @case ('call') {
                <div class="event" [class.bad]="missed(l.c)">
                  <app-call-glyph [way]="callDir(l.c)" [missed]="missed(l.c)" [size]="18" [label]="callWord(l.c)" />
                  <span><b>{{ pcallTitle(l.c) }}</b> · {{ pcallLine(l.c) }}</span>
                  <span class="at">{{ time(l.at) }}</span>
                  @if (l.c.case_id) { <a [routerLink]="['/room/case', l.c.case_id]">case</a> }
                </div>
              }
              @case ('act') {
                <!-- the case's activity: room only (the field's chat never has these) -->
                <div class="act" [class.note]="l.a.note" [class.alert]="l.a.alert">
                  <mat-icon aria-hidden="true">{{ l.a.icon }}</mat-icon>
                  <span class="atx"><b>{{ l.a.text }}</b>@if (l.a.note) { <span class="ronly">Room only</span> }
                    @if (l.a.body) { <span class="abody">{{ l.a.body }}</span> }</span>
                  <span class="at">{{ time(l.at) }}</span>
                </div>
              }
              @case ('req') {
                <div class="event req">
                  <mat-icon aria-hidden="true">phone_callback</mat-icon>
                  <span><b>Asked to be called</b> · {{ reason(l.r.reason) }}{{ l.r.channel === 'sms' ? ' · by SMS' : '' }} · {{ reqOutcome(l.r) }}</span>
                  @if (l.r.has_voice_note) { <button mat-button (click)="playVoice(l.r.id)"><mat-icon>play_arrow</mat-icon> Voice note</button> }
                  <span class="at">{{ time(l.at) }}</span>
                  @if (l.r.case_id) { <a [routerLink]="['/room/case', l.r.case_id]">case</a> }
                </div>
              }
            }
          } @empty { <p class="empty center">No messages or calls yet. Say hello.</p> }
          @if (!atBottom()) {
            <!-- back to the latest, with how many came in while reading higher up -->
            <button type="button" class="tobottom r-focus" (click)="toBottom(true)" aria-label="Latest messages" matTooltip="Latest messages">
              @if (newBelow()) { <b>{{ newBelow() }}</b> }<mat-icon>keyboard_arrow_down</mat-icon></button>
          }
        </div>
        @if (recording()) {
          <!-- Recording a voice note: stop sends it, the bin throws it away -->
          <div class="send recbar">
            <button mat-icon-button type="button" (click)="cancelNote()" matTooltip="Delete" aria-label="Delete the recording"><mat-icon>delete</mat-icon></button>
            <span class="rdot" aria-hidden="true"></span><span class="rtime">{{ recClock() }}</span><span class="muted grow">Recording… up to 2 minutes</span>
            <button mat-flat-button type="button" (click)="sendNote()"><mat-icon>send</mat-icon> Send</button>
          </div>
        } @else {
        @if (c.kind === 'case' && c.case_id) {
          <!-- a message goes to everyone on the case; a room note stays in the room -->
          <div class="wrow" [class.notemode]="noteMode()">
            <div class="wseg" role="radiogroup" aria-label="Write a">
              <button type="button" role="radio" [class.on]="!noteMode()" [attr.aria-checked]="!noteMode()" (click)="noteMode.set(false)"><mat-icon>chat</mat-icon>Message</button>
              <button type="button" role="radio" [class.on]="noteMode()" [attr.aria-checked]="noteMode()" (click)="noteMode.set(true)"><mat-icon>lock</mat-icon>Room note</button>
            </div>
            <span class="whint">{{ noteMode() ? 'Only the room sees it' : 'Everyone on the case sees it' }}</span>
          </div>
        }
        <form class="send" [class.notemode]="noteMode()" (submit)="$event.preventDefault(); send()">
          @if (!noteMode()) {
            <input #file type="file" accept="image/*" hidden (change)="attach($event)" />
            <button mat-icon-button type="button" (click)="file.click()" matTooltip="Send a photo" aria-label="Send a photo" [disabled]="sending()"><mat-icon>add_photo_alternate</mat-icon></button>
          }
          <textarea #box [ngModel]="draft()" (ngModelChange)="draft.set($event)" name="draft" rows="1" [placeholder]="noteMode() ? 'A note only the room sees (the field never does)' : 'Write a message'"
            [attr.aria-label]="noteMode() ? 'Room note' : 'Message'" (keydown.enter)="enter($any($event))"></textarea>
          @if (noteMode()) { <button mat-flat-button type="submit" [disabled]="sending() || !draft().trim()">Add note</button> }
          @else if (draft().trim()) { <button mat-flat-button type="submit" [disabled]="sending()">Send</button> }
          @else { <button mat-flat-button type="button" class="micbtn" (click)="startNote()" [disabled]="sending()" matTooltip="Record a voice note" aria-label="Record a voice note"><mat-icon>mic</mat-icon></button> }
        </form>
        }
      } @else {
        <div class="none"><mat-icon aria-hidden="true">forum</mat-icon>
          @if (inbox.requests().length) { <p>{{ inbox.requests().length }} {{ inbox.requests().length === 1 ? 'person is' : 'people are' }} waiting for a call. Pick one on the left.</p> }
          @else { <p>Pick a conversation, or start a new message to someone in the field.</p> }
        </div>
      }
    </section>
  </div>`,
  styles: `
    :host { display: block; }
    .head { display: flex; align-items: flex-end; justify-content: space-between; gap: 16px; flex-wrap: wrap; margin-bottom: 16px; }
    .eyebrow { margin: 0 0 4px; font-size: 13px; font-weight: 600; color: var(--r-muted); }
    h1 { margin: 0; font-size: 26px; font-weight: 800; letter-spacing: -.01em; }
    .lede { margin: 6px 0 0; color: var(--r-ink-2); }
    h2 { margin: 0; font-size: 16px; font-weight: 700; }
    .muted { color: var(--r-muted); font-weight: 500; text-transform: none; letter-spacing: 0; }
    .panes { display: grid; grid-template-columns: 380px minmax(0, 1fr); height: calc(100vh - 210px); min-height: 520px; overflow: hidden; }
    .list { border-right: 1px solid var(--r-line); display: flex; flex-direction: column; min-height: 0; }
    .tools { padding: 12px; display: flex; flex-direction: column; gap: 10px; border-bottom: 1px solid var(--r-line-soft); }
    .search { display: flex; align-items: center; gap: 6px; border: 1px solid var(--r-line); border-radius: 9px; padding: 0 10px; background: var(--r-ground); color: var(--r-muted); }
    .search:focus-within { outline: 2px solid var(--r-accent); outline-offset: 1px; }
    .search input { flex: 1; border: 0; background: none; padding: 9px 0; font: inherit; font-size: 14px; outline: none; color: var(--r-ink); }
    .qclear { flex: none; border: 0; background: none; padding: 2px; display: grid; place-items: center; cursor: pointer; color: var(--r-muted); border-radius: 50%; } .qclear:hover { background: #e7ebef; } .qclear mat-icon { font-size: 18px; width: 18px; height: 18px; }
    .search.big { margin: 0 18px; }
    .tabs { display: grid; grid-template-columns: repeat(4, 1fr); border-bottom: 1px solid var(--r-line); }
    .tab { position: relative; display: flex; flex-direction: column; align-items: center; gap: 2px; padding: 10px 4px 9px; border: 0; background: none; font: inherit; font-size: 12.5px; font-weight: 600; color: var(--r-muted); cursor: pointer; border-bottom: 2px solid transparent; margin-bottom: -1px; }
    .tab mat-icon { font-size: 20px; width: 20px; height: 20px; }
    .tab:hover { color: var(--r-ink); background: var(--r-ground); }
    .tab.on { color: var(--r-accent); border-bottom-color: var(--r-accent); }
    .tab .n { position: absolute; top: 5px; left: calc(50% + 6px); background: var(--r-accent); color: #fff; border-radius: 9px; padding: 0 5px; font-size: 10.5px; font-weight: 700; line-height: 16px; }
    .tab .n.hot { background: #b42318; }
    .teams { display: grid; grid-template-columns: repeat(auto-fill, minmax(104px, 1fr)); gap: 8px; padding: 10px 14px 12px; border-bottom: 1px solid var(--r-line-soft); }
    .team { position: relative; display: flex; flex-direction: column; align-items: flex-start; gap: 2px; padding: 9px 10px; border: 1px solid var(--r-line); border-radius: 10px; background: #fff; font: inherit; text-align: left; cursor: pointer; color: var(--r-ink); min-width: 0; }
    .team:hover { border-color: #9aa6b6; } .team.on { border-color: var(--r-accent); box-shadow: 0 0 0 1px var(--r-accent); background: var(--r-accent-soft); }
    .tname { display: flex; align-items: center; gap: 5px; font-weight: 700; font-size: 13px; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .tname mat-icon { font-size: 16px; width: 16px; height: 16px; color: var(--r-accent); flex: none; }
    .tlevel { font-size: 11.5px; color: var(--r-muted); }
    .team .badge { position: absolute; top: 6px; right: 6px; }
    .team.unread .tname { color: var(--r-ink); }
    .hotnote { color: #b42318; text-transform: none; letter-spacing: 0; }
    .reqline { color: #b42318; font-weight: 600; }
    .rows { overflow-y: auto; flex: 1; }
    .sectlink { margin-left: auto; border: 0; background: none; padding: 0; font: inherit; font-size: 11.5px; font-weight: 700; color: #0f5e8c; cursor: pointer; text-transform: none; letter-spacing: 0; }
    .gbar { display: flex; flex-direction: column; gap: 8px; padding: 10px 14px; border-bottom: 1px solid var(--r-line-soft); background: #fafbfc; }
    .seg, .lvls { display: flex; gap: 6px; flex-wrap: wrap; }
    .seg button, .lvls button { border: 1px solid var(--r-line); background: #fff; border-radius: 999px; padding: 4px 12px; font: inherit; font-size: 13px; cursor: pointer; color: var(--r-ink); }
    .seg button.on, .lvls button.on { background: var(--r-ink); color: #fff; border-color: var(--r-ink); }
    .lvls button { padding: 2px 10px; font-size: 12.5px; display: inline-flex; align-items: center; gap: 4px; }
    .lvls button mat-icon { font-size: 14px; width: 14px; height: 14px; }
    .seg .n { margin-left: 5px; font-size: 11.5px; font-weight: 700; opacity: .7; }
    .dot { width: 8px; height: 8px; border-radius: 50%; display: inline-block; }
    .dot.sev-critical { background: var(--r-urgent); } .dot.sev-high { background: #ea580c; } .dot.sev-medium { background: #e0a800; } .dot.sev-low { background: #3f9a52; }
    .fbar { display: flex; align-items: center; gap: 8px; padding: 8px 14px; border-bottom: 1px solid var(--r-line-soft); background: #fafbfc; }
    .fbar .seg { flex-wrap: nowrap; gap: 0; border: 1px solid var(--r-line); border-radius: 999px; overflow: hidden; background: #fff; }
    .fbar .seg button { border: 0; border-radius: 0; padding: 4px 11px; font-size: 12.5px; }
    .fbar .seg button + button { border-left: 1px solid var(--r-line); }
    .fbtn { margin-left: auto; display: inline-flex; align-items: center; gap: 3px; border: 1px solid var(--r-line); background: #fff; border-radius: 999px;
      padding: 3px 9px; font: inherit; font-size: 12.5px; cursor: pointer; color: var(--r-ink); white-space: nowrap; }
    .fbtn mat-icon { font-size: 16px; width: 16px; height: 16px; } .fbtn.set { border-color: var(--r-ink); font-weight: 700; }
    .fbtn .fn { background: var(--r-ink); color: #fff; border-radius: 999px; font-size: 10.5px; padding: 0 5px; margin-left: 2px; }
    .fmenu { padding: 4px 14px 10px; max-width: 280px; } .fmenu .fh { margin: 8px 0 6px; font-size: 11px; font-weight: 800; text-transform: uppercase; letter-spacing: .05em; color: var(--r-muted); }
    .fchips { display: flex; gap: 6px; flex-wrap: wrap; padding: 6px 14px; border-bottom: 1px solid var(--r-line-soft); }
    .fchip { display: inline-flex; align-items: center; gap: 4px; border: 0; background: #eef1f4; border-radius: 999px; padding: 2px 4px 2px 9px; font: inherit; font-size: 12px; cursor: pointer; }
    .fchip mat-icon { font-size: 14px; width: 14px; height: 14px; }
    .more { display: block; margin: 8px auto 12px; border: 1px solid var(--r-line); background: #fff; border-radius: 999px; padding: 5px 14px; font: inherit; font-size: 13px; cursor: pointer; }
    .sectlink.inline { display: block; margin: 6px auto 0; font-size: 13px; }
    .tpath { display: flex; align-items: center; flex-wrap: wrap; gap: 2px; padding: 8px 14px; font-size: 13.5px; border-bottom: 1px solid var(--r-line-soft); }
    .tpath .crumb { border: 0; background: none; padding: 2px 4px; font: inherit; color: #0f5e8c; cursor: pointer; border-radius: 6px; } .tpath .crumb:hover { background: #eaf2f8; }
    .tpath .sep { font-size: 16px; width: 16px; height: 16px; color: var(--r-muted); }
    .av.grp { background: #e6f2ef; color: var(--r-accent-strong); }
    .pinbtn, .inbtn { position: relative; z-index: 1; flex: none; border: 0; background: none; padding: 4px; border-radius: 8px; color: var(--r-muted); cursor: pointer; display: grid; place-items: center; }
    .pinbtn mat-icon, .inbtn mat-icon { font-size: 20px; width: 20px; height: 20px; } .pinbtn.on { color: #c58a00; } .pinbtn:hover, .inbtn:hover { background: #eef1f5; }
    .sect { display: flex; align-items: center; gap: 6px; padding: 10px 14px 6px; font-size: 11.5px; font-weight: 700; letter-spacing: .04em; text-transform: uppercase; color: var(--r-muted); background: #fafbfc; border-bottom: 1px solid var(--r-line-soft); }
    .sect mat-icon { font-size: 16px; width: 16px; height: 16px; color: #b42318; }
    .conv { position: relative; box-sizing: border-box; width: 100%; display: flex; align-items: center; gap: 11px; padding: 11px 14px; border: 0; border-bottom: 1px solid var(--r-line-soft); background: none; text-align: left; font: inherit; cursor: pointer; color: var(--r-ink); }
    .conv:hover { background: var(--r-ground); } .conv:disabled { cursor: default; }
    .conv.on { background: var(--r-accent-soft); box-shadow: inset 3px 0 0 var(--r-accent); }
    .conv.req { background: #fff8f7; } .conv.req .hit { border-radius: 0; } .conv.req.on { background: #fdecea; box-shadow: inset 3px 0 0 #b42318; }
    .hit { position: absolute; inset: 0; border: 0; background: none; cursor: pointer; }
    .callbtn { position: relative; flex: none; width: 36px; height: 36px; border-radius: 50%; border: 0; background: var(--r-accent); color: #fff; display: grid; place-items: center; cursor: pointer; }
    .callbtn:hover { background: var(--r-accent-strong); } .callbtn mat-icon { font-size: 19px; width: 19px; height: 19px; }
    .av { flex: none; width: 38px; height: 38px; border-radius: 11px; display: grid; place-items: center; background: #eef1f4; color: var(--r-ink-2); }
    .av mat-icon { font-size: 20px; width: 20px; height: 20px; }
    .av.direct { background: #e3ecf7; color: #1f4e8c; } .av.case { background: #fdeee4; color: #b4541a; } .av.ward, .av.lga, .av.state { background: #e6f4f2; color: var(--r-accent); }
    .av.req, .av.missed { background: #fdecea; color: #b42318; }
    .av.person { border-radius: 50%; background: #e3ecf7; color: #1f4e8c; font-weight: 800; font-size: 13px; }
    /* soft tints like the people's avatars: the colour says how serious, without shouting */
    .av.case.sev-critical { background: #fdecea; color: #b42318; } .av.case.sev-high { background: #fdeee4; color: #b4541a; }
    .av.case.sev-medium { background: #fdf3d8; color: #8a5a00; } .av.case.sev-low { background: #e3f1e6; color: #2f6b3a; }
    .av.case.closed { background: transparent; color: #94a3b8; box-shadow: inset 0 0 0 1.5px #d5dbe1; }
    .sevtag { margin-left: 6px; font-size: 10.5px; font-weight: 800; letter-spacing: .03em; text-transform: uppercase; padding: 1px 6px; border-radius: 5px; }
    .sevtag.critical { background: var(--r-urgent); color: #fff; } .sevtag.high { background: #fde3d3; color: #9a3412; }
    .calline { display: flex; align-items: center; gap: 3px; }
    mat-icon.dir { font-size: 16px; width: 16px; height: 16px; flex: none; color: #16a34a; } mat-icon.dir.miss { color: #dc2626; }
    mat-icon.route { flex: none; font-size: 20px; width: 20px; height: 20px; color: var(--r-muted); align-self: center; }
    b.bad { color: #b42318; }
    .txt { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
    .t1 { display: flex; justify-content: space-between; gap: 8px; } .t1 b { font-size: 14px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .when { font-size: 11.5px; color: var(--r-muted); flex: none; }
    .due { font-size: 11.5px; font-weight: 700; color: var(--r-ink-2); flex: none; } .late .due { color: #b42318; }
    .t2 { margin: 0; font-size: 12.5px; color: var(--r-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .t2.bad { color: #b42318; }
    .conv.unread .t2 { color: var(--r-ink); font-weight: 600; }
    .badge { flex: none; background: var(--r-accent); color: #fff; font-size: 11px; font-weight: 700; border-radius: 10px; padding: 1px 7px; }
    .empty { padding: 20px; color: var(--r-muted); font-size: 13.5px; } .center { text-align: center; }
    .conv-pane { display: flex; flex-direction: column; min-height: 0; min-width: 0; }
    .ch { display: flex; align-items: center; gap: 12px; padding: 12px 18px; border-bottom: 1px solid var(--r-line); } .grow { flex: 1; min-width: 0; }
    .banner { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; padding: 10px 18px; background: #fff7ed; border-bottom: 1px solid #fed7aa; color: #7a3306; }
    .banner.late { background: #fdecea; border-color: #f5c2bd; color: #7a1d14; }
    .banner .grow { display: flex; flex-direction: column; } .banner .grow span { font-size: 12.5px; }
    .msgs { flex: 1; overflow-y: auto; padding: 16px 18px; display: flex; flex-direction: column; gap: 8px; background: #fafbfc; }
    .older { text-align: center; font-size: 12.5px; color: var(--r-muted); }
    .unread-line { text-align: center; margin: 6px -18px; padding: 4px 0; background: rgba(15, 118, 110, .08); flex: none; }
    .unread-line span { font-size: 12.5px; font-weight: 700; color: var(--r-accent); }
    .tobottom { position: sticky; bottom: 4px; align-self: flex-end; flex: none; width: 40px; height: 40px; border-radius: 50%; border: 1px solid var(--r-line);
      background: #fff; box-shadow: 0 2px 8px rgba(15, 23, 42, .18); display: grid; place-items: center; color: var(--r-ink-2); cursor: pointer; padding: 0; margin-top: -40px; }
    .tobottom b { position: absolute; top: -6px; right: -4px; min-width: 20px; height: 20px; border-radius: 10px; background: var(--r-accent); color: #fff;
      font-size: 11px; display: grid; place-items: center; padding: 0 5px; }
    .day { text-align: center; margin: 8px 0; } .day span { font-size: 11.5px; font-weight: 600; color: var(--r-muted); background: #eef1f4; border-radius: 10px; padding: 2px 10px; }
    .msg { align-self: flex-start; max-width: 68%; background: #fff; border: 1px solid var(--r-line); border-radius: 12px 12px 12px 4px; padding: 7px 10px; display: flex; flex-direction: column; gap: 4px; }
    .msg.mine { align-self: flex-end; background: #dff3ef; border-color: #c4e6df; border-radius: 12px 12px 4px 12px; }
    .msg.sys { align-self: center; background: none; border: 0; color: var(--r-muted); font-size: 12.5px; }
    .who { font-size: 12px; font-weight: 700; color: #1f4e8c; } .body { white-space: pre-wrap; word-break: break-word; font-size: 14px; }
    .at { font-size: 11px; color: var(--r-muted); } .msg .at { align-self: flex-end; display: inline-flex; align-items: center; gap: 3px; }
    /* ticks: 🕓 on its way, ✓ saved, ✓✓ reached them, blue ✓✓ read, ⚠ not sent (click to try again) */
    .tk { font-size: 15px; width: 15px; height: 15px; color: var(--r-muted); } .tk.read { color: #2b8be6; }
    button.tk.fail { border: 0; background: none; padding: 0; cursor: pointer; width: auto; height: auto; display: inline-flex; }
    button.tk.fail mat-icon { font-size: 16px; width: 16px; height: 16px; color: #b42318; }
    .upl { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; color: var(--r-ink-2); } .upl mat-icon { font-size: 18px; width: 18px; height: 18px; }
    .event { align-self: center; display: flex; align-items: center; gap: 8px; max-width: 90%; background: #fff; border: 1px solid var(--r-line); border-radius: 18px; padding: 5px 12px; font-size: 12.5px; color: var(--r-ink-2); }
    .event mat-icon { font-size: 17px; width: 17px; height: 17px; color: var(--r-accent); flex: none; }
    .act { align-self: center; display: flex; align-items: flex-start; gap: 7px; max-width: 86%; padding: 4px 10px; font-size: 12.5px; color: var(--r-muted); }
    .act mat-icon { font-size: 16px; width: 16px; height: 16px; flex: none; margin-top: 1px; }
    .act b { font-weight: 600; color: var(--r-ink-2); } .act .atx { display: flex; flex-direction: column; min-width: 0; }
    .act .abody { color: var(--r-ink-2); white-space: pre-wrap; } .act .at { margin-left: 4px; white-space: nowrap; }
    .act.alert mat-icon { color: #b54708; }
    .act.note { background: #fff8db; border: 1px solid #f3e2a0; border-radius: 10px; align-self: center; } .act.note mat-icon { color: #8a6d00; }
    .ronly { display: inline-block; margin-left: 6px; font-size: 10.5px; font-weight: 800; text-transform: uppercase; letter-spacing: .04em; color: #8a6d00; }
    .wrow { display: flex; align-items: center; gap: 10px; padding: 6px 14px 0; border-top: 1px solid var(--r-line); background: #fff; }
    .wrow.notemode { background: #fffbea; } .whint { font-size: 12px; color: var(--r-muted); }
    .wrow + .send { border-top: 0; }
    .wseg { display: flex; flex: none; border: 1px solid var(--r-line); border-radius: 999px; overflow: hidden; align-self: center; }
    .wseg mat-icon { font-size: 14px; width: 14px; height: 14px; margin-right: 4px; vertical-align: -2px; }
    .wseg button { border: 0; background: #fff; padding: 4px 10px; font: inherit; font-size: 12px; cursor: pointer; color: var(--r-ink-2); }
    .wseg button + button { border-left: 1px solid var(--r-line); } .wseg button.on { background: var(--r-ink); color: #fff; }
    .send.notemode { background: #fffbea; } .send.notemode textarea { border-color: #f3e2a0; }
    .event.bad mat-icon { color: #b42318; } .event.req mat-icon { color: #b54708; }
    .send { display: flex; align-items: flex-end; gap: 8px; padding: 10px 14px; border-top: 1px solid var(--r-line); }
    .recbar { align-items: center; background: #fff7f7; } .rdot { width: 10px; height: 10px; border-radius: 50%; background: var(--r-urgent); animation: rp 1s infinite; }
    @keyframes rp { 50% { opacity: .2; } } .rtime { font-weight: 800; font-variant-numeric: tabular-nums; } .grow { flex: 1; } .muted { color: var(--r-muted); }
    .micbtn { min-width: 44px; padding: 0 10px; } .micbtn mat-icon { margin: 0; }
    .vnote { display: flex; align-items: center; gap: 8px; width: 230px; max-width: 100%; border: 0; background: none; padding: 2px 0; font: inherit; cursor: pointer; color: inherit; }
    .vnote mat-icon { font-size: 34px; width: 34px; height: 34px; color: var(--r-accent); flex: none; }
    .vbar { flex: 1; height: 4px; border-radius: 2px; background: rgba(15, 23, 42, .15); overflow: hidden; } .vbar span { display: block; height: 100%; background: var(--r-accent); }
    .vtime { font-size: 12px; color: var(--r-muted); font-variant-numeric: tabular-nums; min-width: 34px; text-align: right; }
    .send textarea { flex: 1; resize: none; max-height: 120px; border: 1px solid var(--r-line); border-radius: 10px; padding: 9px 12px; font: inherit; font-size: 14px; }
    .send textarea:focus { outline: 2px solid var(--r-accent); outline-offset: 1px; }
    .none { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px; color: var(--r-muted); text-align: center; padding: 24px; }
    .none mat-icon { font-size: 44px; width: 44px; height: 44px; color: #c5ccd6; }
    .pick { display: flex; flex-direction: column; min-height: 0; flex: 1; } .pick .ph { display: flex; justify-content: space-between; align-items: center; padding: 14px 18px; }
    .people { overflow-y: auto; margin-top: 10px; border-top: 1px solid var(--r-line-soft); }
    .back { flex: none; margin-left: -8px; }
    /* A phone or small tablet: the list, or the open chat, on the whole screen */
    @media (max-width: 900px) {
      .head.hide-narrow { display: none; }
      .panes { grid-template-columns: minmax(0, 1fr); height: auto; min-height: 0; overflow: visible; }
      .list { border-right: 0; }
      .panes:not(.chat-open) .conv-pane { display: none; }
      .panes.chat-open { height: calc(100dvh - 80px); min-height: 420px; overflow: hidden; }
      .panes.chat-open .list { display: none; }
      .ch { padding: 8px 12px; gap: 8px; } .msgs { padding: 12px; }
    }
    @media (max-width: 480px) {
      .fbtn .flabel { display: none; } .whint { display: none; } .fbar { padding: 8px 10px; } .fbar .seg button { padding: 4px 9px; }
    }
  `,
})
export class MessagesPage implements OnDestroy {
  api = inject(Api);
  inbox = inject(Inbox);
  calls = inject(Calls);
  private ui = inject(Ui);
  private router = inject(Router);
  private viewer = inject(MediaViewer);
  /** ?c= opens a conversation; ?f= picks the filter (the old Callback requests link lands on requests) */
  c = input<string | undefined>(undefined);
  f = input<string | undefined>(undefined);

  readonly filters: { k: Filter; label: string; icon: string }[] = [
    { k: 'chats', label: 'Chats', icon: 'chat' }, { k: 'groups', label: 'Groups', icon: 'groups' }, { k: 'case', label: 'Cases', icon: 'report' },
    { k: 'calls', label: 'Calls', icon: 'call_log' }];
  /** The tab, remembered on this computer */
  filter = signal<Filter>(readTab() ?? 'chats');
  /** Each tab keeps its own search: a group search doesn't empty Chats, and coming back finds it as it was */
  private qs = signal<Partial<Record<Filter, string>>>({});
  q = computed(() => this.qs()[this.filter()] ?? '');
  setQ(v: string) { const f = this.filter(); this.qs.update((m) => ({ ...m, [f]: v })); }
  openId = signal<string | null>(null);
  /** A phone or small tablet: the list and a chat take turns on the whole screen (back arrow and Back go to the list) */
  narrow = signal(false);
  chatShown = computed(() => this.narrow() && (!!this.openId() || this.picking()));
  /** We added the open chat to the browser's history (so back() can step back to the list) */
  private pushed = false;
  msgs = signal<Msg[]>([]);
  /** My messages sent from here that the server hasn't shown back yet (with their 🕓, or ⚠ to try again) */
  outgoing = signal<Msg[]>([]);
  receipts = signal<Receipts | null>(null);
  /** ✓ saved · ✓✓ reached their app · blue ✓✓ read (direct chats; a group shows ✓ once saved) */
  tickOf(m: Msg): 'sending' | 'failed' | 'sent' | 'delivered' | 'read' {
    if (m.pending) return m.pending;
    const r = this.receipts(), at = new Date(m.created_at).getTime();
    if (r?.read_at && new Date(r.read_at).getTime() >= at) return 'read';
    if (r?.delivered_at && new Date(r.delivered_at).getTime() >= at) return 'delivered';
    return 'sent';
  }
  person = signal<Person | null>(null);
  pcalls = signal<PCall[]>([]);
  preqs = signal<PRequest[]>([]);
  /** what's typed (a signal: clearing it on send redraws the box at once) */
  draft = signal('');
  sending = signal(false);
  picking = signal(false);
  pq = '';
  found = signal<Person[]>([]);
  searching = signal(false);
  private scroller = viewChild<ElementRef<HTMLElement>>('scroller');
  private stopFollow: (() => void) | null = null;
  private stopLive: () => void;
  private searchTimer: ReturnType<typeof setTimeout> | null = null;
  private reloadTimer: ReturnType<typeof setTimeout> | null = null;
  private tick = signal(Date.now());
  private clock = setInterval(() => this.tick.set(Date.now()), 30_000);

  /** The open conversation: from the inbox, or a group opened from the Groups tab (it may not be among the recent ones) */
  current = computed(() => this.inbox.list().find((c) => c.id === this.openId()) ?? this.groupSeen().get(this.openId() ?? '') ?? null);
  personId = computed(() => this.person()?.id ?? null);
  /** The open person's request that still needs a call (from the live list) */
  openRequest = computed<CallRequest | null>(() => {
    const id = this.personId();
    return id ? this.inbox.requests().find((r) => r.requester_id === id) ?? null : null;
  });
  private match(s: string) { const q = this.q().trim().toLowerCase(); return !q || s.toLowerCase().includes(q); }
  /** Area team chats, smallest area first (ward, LGA, state): usually just a few, pinned on top of Chats */
  teams = computed(() => {
    const order: Record<string, number> = { ward: 0, lga: 1, state: 2 };
    return this.inbox.list().filter((c) => ['ward', 'lga', 'state'].includes(c.kind) && this.match(`${convTitle(c)} ${convSub(c)}`))
      .sort((a, b) => (order[a.kind] ?? 9) - (order[b.kind] ?? 9));
  });
  /** People: anyone waiting for a call first (oldest first), then direct chats by latest message */
  people = computed<PersonRow[]>(() => {
    const me = this.api.me()?.id;
    const reqs = new Map(this.inbox.requests().map((r) => [r.requester_id, r]));
    const rows: PersonRow[] = this.inbox.list().filter((c) => c.kind === 'direct').map((c) => {
      const pid = c.member_a === me ? c.member_b : c.member_a;
      const req = pid ? reqs.get(pid) ?? null : null;
      if (pid) reqs.delete(pid);
      return { key: 'c' + c.id, personId: pid, name: c.label.person ?? 'Someone', conv: c, req };
    });
    for (const r of reqs.values()) rows.push({ key: 'r' + r.id, personId: r.requester_id, name: r.requester.full_name, conv: null, req: r });
    const at = (p: PersonRow) => p.conv?.last?.at ?? p.conv?.created_at ?? '';
    return rows.filter((p) => this.match(`${p.name} ${p.req ? this.reason(p.req.reason) + ' ' + p.req.requester.area_code : ''} ${p.conv?.last?.body ?? ''}`))
      .sort((a, b) => (a.req && b.req ? a.req.created_at.localeCompare(b.req.created_at) : a.req ? -1 : b.req ? 1 : at(b).localeCompare(at(a))));
  });
  waitingCount = computed(() => this.inbox.requests().length);
  /** Case chats: open ones by default, narrowed by severity and by the desk that handles that kind of problem */
  readonly caseStates = [{ k: 'open', label: 'Open' }, { k: 'closed', label: 'Closed' }, { k: 'all', label: 'All' }] as const;
  readonly caseSevs = [{ k: 'critical', label: 'Critical' }, { k: 'high', label: 'High' }, { k: 'medium', label: 'Medium' }, { k: 'low', label: 'Low' }];
  readonly caseDesks = [{ k: 'security', label: 'Security', icon: 'local_police' },
    { k: 'legal', label: 'Legal & results', icon: 'gavel' }, { k: 'state', label: 'Voting day', icon: 'how_to_vote' }, { k: 'helpdesk', label: 'App help', icon: 'support_agent' }];
  caseState = signal<'open' | 'closed' | 'all'>('open');
  caseSev = signal('');
  caseDesk = signal('');
  private caseChats = computed(() => this.inbox.list().filter((c) => c.kind === 'case' && this.match(`${convTitle(c)} ${convSub(c)} ${c.last?.body ?? ''}`)));
  /** how many open and closed, with the other filters applied */
  caseCounts = computed(() => {
    const n = { open: 0, closed: 0 };
    for (const c of this.caseChats()) if (this.caseFits(c)) n[c.label.caseStatus === 'closed' ? 'closed' : 'open']++;
    return n;
  });
  cases = computed(() => {
    const st = this.caseState();
    const rank: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };
    return this.caseChats()
      .filter((c) => this.caseFits(c) && (st === 'all' || (c.label.caseStatus === 'closed') === (st === 'closed')))
      // open ones: unread first, then the most serious, then the latest
      .sort((a, b) => st === 'closed' ? 0 : (+(b.unread > 0) - +(a.unread > 0)) || ((rank[a.label.severity ?? ''] ?? 2) - (rank[b.label.severity ?? ''] ?? 2)));
  });
  caseFiltered = computed(() => this.caseState() !== 'all' || !!this.caseSev() || !!this.caseDesk());
  private caseFits(c: Conversation) {
    return (!this.caseSev() || c.label.severity === this.caseSev()) && (!this.caseDesk() || c.label.desk === this.caseDesk());
  }
  deskName(k: string) { return this.caseDesks.find((d) => d.k === k)?.label ?? k; }
  clearCaseFilters() { this.caseState.set('all'); this.caseSev.set(''); this.caseDesk.set(''); }
  searchHint = computed(() => ({ chats: 'Search people and pinned groups', groups: 'Search a ward, LGA or state', case: 'Search case chats', calls: 'Search calls' })[this.filter()]);
  callsShown = computed(() => this.inbox.callLog().filter((c) => this.match(`${this.otherName(c)} ${c.reason ?? ''}`)));
  media = computed<(MediaItem & { id: string })[]>(() => this.msgs().filter((m) => m.media_path).map((m) => ({
    id: m.id, ref: { kind: 'message', id: m.id }, type: mediaType(m.kind === 'photo' ? m.media_path : m.kind),
    caption: `${m.sender_id === this.api.me()?.id ? 'You' : m.sender_name ?? 'Someone'}${m.body ? ' · ' + m.body : ''}`,
  })));
  /** Messages, calls and requests in one timeline, oldest first */
  lines = computed<Line[]>(() => this.timeline().filter((l) => l.t === 'msg' || l.at >= this.from()));
  /** with older messages still to load, calls and activity before the first one shown wait for them (the timeline stays in order) */
  private from = computed(() => (this.hasMore() && this.msgs().length ? this.msgs()[0].created_at : ''));
  private timeline = computed<Line[]>(() => [
    ...this.msgs().map((m) => ({ t: 'msg' as const, m, at: m.created_at, key: 'm' + (m.client_id ?? m.id) })),
    // mine still on the way (until the server's copy is in the list)
    ...this.outgoing().filter((o) => !this.msgs().some((m) => m.client_id === o.client_id)).map((m) => ({ t: 'msg' as const, m, at: m.created_at, key: 'm' + m.client_id })),
    ...this.pcalls().map((c) => ({ t: 'call' as const, c, at: c.started_at, key: 'c' + c.id })),
    ...this.preqs().map((r) => ({ t: 'req' as const, r, at: r.created_at, key: 'r' + r.id })),
    ...this.caseActivity().map((a) => ({ t: 'act' as const, a, at: a.at, key: a.key })),
  ].sort((a, b) => a.at.localeCompare(b.at)));
  /** A case chat: the case (summary, actions) and its activity, shown between the messages unless switched off */
  private caseStrip = viewChild(CaseStrip);
  private caseActivity = computed(() => { const k = this.caseStrip(); return k && k.showActivity() ? k.activity() : []; });
  /** A case's activity arriving after the messages: keeps the end in view if that's where you are */
  private toEnd = effect(() => { this.caseActivity().length; if (untracked(this.atBottom)) this.afterRender(() => this.toBottom(false)); });
  /** More messages before the first one shown (they load a page at a time as you scroll up) */
  hasMore = signal(false);
  loadingOlder = signal(false);
  /** The first message that was new when the chat opened, and how many were (the "N unread messages" line) */
  firstUnread = signal<string | null>(null);
  unreadCount = signal(0);
  /** Scrolled to the end; otherwise new messages are counted on the ↓ button instead of moving the thread */
  atBottom = signal(true);
  newBelow = signal(0);
  /** the chat whose first page is shown (its first load decides where it opens) */
  private shown: string | null = null;
  private newerTimer: ReturnType<typeof setTimeout> | null = null;
  /** In a case chat: write a room note instead of a message */
  noteMode = signal(false);

  constructor() {
    this.inbox.start();
    effect(() => {
      const id = this.c();
      if (id && id !== this.openId()) void this.open(id);
      // Back (the arrow, or the phone's own button) took the chat out of the address: show the list again
      else if (!id && untracked(this.openId)) untracked(() => this.closeChat());
    });
    const mq = window.matchMedia('(max-width: 900px)');
    this.narrow.set(mq.matches);
    const onMq = (e: MediaQueryListEvent) => this.narrow.set(e.matches);
    mq.addEventListener('change', onMq);
    this.stopMq = () => mq.removeEventListener('change', onMq);
    // ?f= from links (the old Callback requests page lands on requests; calls opens the call log)
    effect(() => {
      const f = this.f();
      if (f === 'requests' || f === 'chats') this.filter.set('chats');
      else if (f === 'calls' || f === 'case' || f === 'groups') this.filter.set(f);
    });
    // Groups: pinned ones for Chats now; the Groups tab when shown, and again as you search (a moment after typing)
    void this.loadPinned();
    if (this.filter() === 'groups') void this.loadGroups(); else void this.loadGroups().catch(() => undefined);
    let typing: ReturnType<typeof setTimeout> | null = null;
    effect(() => { this.q(); if (this.filter() !== 'groups') return; if (typing) clearTimeout(typing); typing = setTimeout(() => void this.loadGroups(), 300); });
    this.stopLive = this.api.onChange((ch: any) => {
      // a new message: only what came after the last one shown (a burst in a busy group is fetched once)
      if (ch.t === 'messages' && ch.channel_id && ch.channel_id === this.openId()) {
        if (this.newerTimer) clearTimeout(this.newerTimer);
        this.newerTimer = setTimeout(() => { this.newerTimer = null; void this.newer(); }, 250);
      }
      // the other person's app got, or read, this chat: my ticks turn
      if (ch.t === 'receipts' && ch.channel_id === this.openId() && ch.volunteer_id !== this.api.me()?.id) void this.loadReceipts();
      if ((ch.t === 'calls' || ch.t === 'callback_requests') && this.personId()) this.soonReload();
      // a new group message: the busy list, the tree's counts and the pinned ones (a moment later, once for many)
      if (ch.t === 'messages') this.groupsSoon ??= setTimeout(() => { this.groupsSoon = null; void this.loadPinned(); if (this.filter() === 'groups') void this.loadGroups(); }, 1500);
    }, ['messages', 'receipts', 'calls', 'callback_requests']);
  }
  private groupsSoon: ReturnType<typeof setTimeout> | null = null;
  ngOnDestroy() {
    if (this.newerTimer) clearTimeout(this.newerTimer);
    this.stopFollow?.(); this.stopLive(); this.stopMq(); clearInterval(this.clock); if (this.groupsSoon) clearTimeout(this.groupsSoon);
    this.cancelNote(); this.noteAudio?.pause(); this.noteUrls.forEach((u) => URL.revokeObjectURL(u));
  }
  private soonReload() { this.reloadTimer ??= setTimeout(() => { this.reloadTimer = null; void this.loadMsgs(); }, 1000); }

  // ---- words -------------------------------------------------------------------------------------------
  title = convTitle; sub = convSub; icon = convIcon;
  reason(code: string) { return REQUEST_REASON[code] ?? 'Something else'; }
  roleName(r: string) { return ROLE[r] ?? r; }
  /** Chats: people waiting for a call plus unread people and team messages; Cases: unread case messages */
  countOf(f: Filter) {
    if (f === 'calls') return 0;
    // Chats: people (and pinned groups); Groups: every group with unread messages (the busy ones)
    if (f === 'groups') return this.groupUnread();
    if (f === 'chats') return this.inbox.list().filter((c) => c.kind === 'direct').reduce((n, c) => n + c.unread, 0)
      + this.pinned().reduce((n, c) => n + c.unread, 0) + this.inbox.requests().length;
    return this.inbox.list().filter((c) => c.kind === 'case').reduce((n, c) => n + c.unread, 0);
  }

  // ---- Groups ---------------------------------------------------------------------------------------------
  readonly levels = [{ k: '', label: 'All' }, { k: 'state', label: 'State' }, { k: 'lga', label: 'LGA' }, { k: 'ward', label: 'Ward' }];
  readonly levelName: Record<string, string> = { state: 'State', lga: 'LGA', ward: 'Ward' };
  readonly groupViews = [{ k: 'active', label: 'Active' }, { k: 'all', label: 'All' }, { k: 'area', label: 'By area' }] as const;
  groupView = signal<'active' | 'all' | 'area'>('active');
  /** All: more groups to fetch after these, and whether a fetch is on */
  groupMore = signal(false);
  groupsBusy = signal(false);
  groupLevel = signal('');
  groupRows = signal<GroupRow[]>([]);
  groupsLoaded = signal(false);
  pinned = signal<GroupRow[]>([]);
  treePath = signal<{ code: string; name: string }[]>([{ code: 'NG', name: 'All states' }]);
  tree = signal<AreaNode[]>([]);
  /** Unread in busy groups (the Groups tab's count) */
  groupUnread = signal(0);
  /** Every group row seen in this tab, by id (to open one that isn't among the recent conversations) */
  groupSeen = signal(new Map<string, GroupRow>());
  pinnedShown = computed(() => this.pinned().filter((c) => this.match(`${convTitle(c)} ${convSub(c)}`)));
  private remember(rows: GroupRow[]) {
    if (!rows.length) return;
    this.groupSeen.update((m) => { const n = new Map(m); rows.forEach((r) => n.set(r.id, r)); return n; });
  }
  async loadGroups() {
    if (this.groupView() === 'area') { await this.loadTree(); return; }
    const view = this.groupView();
    const want = JSON.stringify([view, this.groupLevel(), this.q()]);
    const rows = await this.api.get<GroupRow[]>('/channels/groups', { view, level: this.groupLevel() || undefined, q: this.q().trim() || undefined }).catch(() => null);
    if (!rows || want !== JSON.stringify([this.groupView(), this.groupLevel(), this.q()])) return;
    this.groupRows.set(rows); this.remember(rows); this.groupsLoaded.set(true);
    this.groupMore.set(view === 'all' && rows.length === 200);
    if (view === 'active' && !this.groupLevel() && !this.q().trim()) this.groupUnread.set(rows.reduce((n, r) => n + r.unread, 0));
  }
  async loadMoreGroups() {
    if (this.groupsBusy()) return;
    this.groupsBusy.set(true);
    const want = JSON.stringify([this.groupView(), this.groupLevel(), this.q()]);
    const rows = await this.api.get<GroupRow[]>('/channels/groups', { view: 'all', level: this.groupLevel() || undefined, q: this.q().trim() || undefined,
      offset: String(this.groupRows().length) }).catch(() => null);
    this.groupsBusy.set(false);
    if (!rows || want !== JSON.stringify([this.groupView(), this.groupLevel(), this.q()])) return;
    this.groupRows.update((xs) => [...xs, ...rows.filter((r) => !xs.some((x) => x.id === r.id))]); this.remember(rows);
    this.groupMore.set(rows.length === 200);
  }
  async loadPinned() {
    const rows = await this.api.get<GroupRow[]>('/channels/groups', { view: 'pinned' }).catch(() => null);
    if (rows) { this.pinned.set(rows); this.remember(rows); }
  }
  async loadTree() {
    const parent = this.treePath().at(-1)!.code;
    const nodes = await this.api.get<AreaNode[]>('/channels/groups', { view: 'area', parent }).catch(() => null);
    if (!nodes || parent !== this.treePath().at(-1)!.code) return;
    this.tree.set(nodes); this.remember(nodes.filter((n) => n.channel).map((n) => n.channel!)); this.groupsLoaded.set(true);
  }
  setGroupView(v: 'active' | 'all' | 'area') { this.groupView.set(v); this.groupsLoaded.set(false); void this.loadGroups(); }
  setGroupLevel(l: string) { this.groupLevel.set(l); void this.loadGroups(); }
  treeGo(n: AreaNode) { if (!n.can_open_inside) return; this.treePath.update((p) => [...p, { code: n.code, name: n.name }]); this.tree.set([]); this.groupsLoaded.set(false); void this.loadTree(); }
  treeUp(i: number) { this.treePath.update((p) => p.slice(0, i + 1)); this.tree.set([]); this.groupsLoaded.set(false); void this.loadTree(); }
  openGroup(c: GroupRow) { this.remember([c]); void this.open(c.id); }
  async togglePin(id: string, on: boolean) {
    try {
      if (on) await this.api.delete(`/channels/${id}/pin`); else await this.api.post(`/channels/${id}/pin`);
      const flip = <T extends { pinned: boolean }>(r: T): T => ({ ...r, pinned: !on });
      this.groupRows.update((xs) => xs.map((x) => (x.id === id ? flip(x) : x)));
      this.tree.update((xs) => xs.map((x) => (x.channel_id === id ? flip(x) : x)));
      await this.loadPinned();
      this.ui.toast(on ? 'Unpinned: no longer on top of Chats' : 'Pinned: on top of Chats');
    } catch (e) { this.ui.error(e); }
  }
  teamName(c: Conversation) { return c.label.place ?? c.area_code ?? 'Team'; }
  teamLevel(c: Conversation) { return ({ ward: 'Ward', lga: 'LGA', state: 'State' } as Record<string, string>)[c.kind] ?? ''; }
  isOpen(p: PersonRow) { return p.conv ? p.conv.id === this.openId() : !!p.personId && p.personId === this.personId(); }
  openRow(p: PersonRow) { if (p.conv) void this.open(p.conv.id); else if (p.personId) void this.openPerson(p.personId); }
  preview(c: Conversation) { const l = c.last!; return l.body || ({ photo: 'Photo', video: 'Video', voice: 'Voice note' } as Record<string, string>)[l.kind] || 'Message'; }
  late(r: CallRequest) { this.tick(); return r.status !== 'calling' && new Date(r.due_at).getTime() < Date.now(); }
  waitText(r: CallRequest) {
    this.tick();
    const mins = Math.max(0, Math.round((Date.now() - new Date(r.created_at).getTime()) / 60_000));
    return r.status === 'calling' ? 'being called' : mins < 1 ? 'just now' : mins < 60 ? `${mins} min` : mins < 1440 ? `${Math.floor(mins / 60)} h ${mins % 60} min` : `${Math.floor(mins / 1440)} d`;
  }
  dur(s: number | null) { return s ? (s < 60 ? `${s} s` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`) : ''; }
  missed(c: { status: string }) { return ['no_answer', 'failed', 'busy'].includes(c.status); }
  private via(route: string) { return ({ inapp: 'app call', bridged: 'Rumfa call', webrtc_pstn: 'internet call', gsm_direct: 'phone' } as Record<string, string>)[route] ?? 'call'; }
  private outcome(c: { status: string; duration_s: number | null }) {
    return ({ no_answer: 'no answer', failed: 'didn\'t connect', busy: 'busy', ringing: 'ringing', initiated: 'started' } as Record<string, string>)[c.status]
      ?? (c.duration_s ? this.dur(c.duration_s) : 'answered');
  }
  // call log rows, from my point of view
  otherOf(c: CallLog) { const me = this.api.me()?.id; return c.caller_id === me ? c.callee_id : c.callee_id === me ? c.caller_id : (c.callee_id ?? c.caller_id); }
  otherName(c: CallLog) {
    if (c.contact_id) return `${c.contact_agency ?? 'Contact'} · ${c.contact_title ?? ''}`.trim();
    const me = this.api.me()?.id;
    if (c.caller_id === me) return c.callee_name ?? 'Unknown';
    if (c.callee_id === me) return c.caller_name ?? 'Unknown';
    return `${c.caller_name ?? '?'} → ${c.callee_name ?? '?'}`;
  }
  /** Which way a call went, from my side (calls between two others read from the caller's side) */
  callDir(c: { caller_id: string | null; callee_id?: string | null }): 'out' | 'in' {
    const me = this.api.me()?.id;
    return c.callee_id === me && c.caller_id !== me ? 'in' : 'out';
  }
  /** As in WhatsApp: ↗ out, ↙ in; red when nobody answered */
  callIcon(c: { status: string; caller_id: string | null; callee_id?: string | null }) {
    const out = this.callDir(c) === 'out';
    return this.missed(c) ? (out ? 'call_missed_outgoing' : 'call_missed') : (out ? 'call_made' : 'call_received');
  }
  callWord(c: { status: string; caller_id: string | null; callee_id?: string | null }) {
    const out = this.callDir(c) === 'out';
    return this.missed(c) ? (out ? 'Outgoing, not answered' : 'Missed call') : (out ? 'Outgoing call' : 'Incoming call');
  }
  routeIcon(route: string) { return route === 'inapp' || route === 'webrtc_pstn' ? 'wifi_calling_3' : 'call'; }
  routeName(route: string) { return route === 'inapp' ? 'Call in the app' : route === 'webrtc_pstn' ? 'Internet call to a phone' : route === 'bridged' ? 'Rumfa phone call' : 'Phone call'; }
  initials(name: string) { return name.replace(/[^\p{L}\s]/gu, ' ').split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase() || '?'; }
  readonly caseIcon = caseIcon; readonly caseTone = caseTone; readonly sevName = SEVERITY_NAME;
  callLine(c: CallLog) { return [this.outcome(c), this.via(c.route), c.reason].filter(Boolean).join(' · '); }
  // calls inside a person's timeline
  pcallTitle(c: PCall) {
    const me = this.api.me()?.id, p = this.personId();
    if (c.caller_id === me) return 'You called';
    if (c.callee_id === me) return 'Called you';
    if (c.callee_id === p) return `${c.caller_name ?? 'Someone'} called`;
    return `Called ${c.callee_name ?? 'someone'}`;
  }
  pcallLine(c: PCall) { return [this.outcome(c), this.via(c.route), c.reason].filter(Boolean).join(' · '); }
  reqOutcome(r: PRequest) {
    const by = r.assigned_name ? ` (${r.assigned_name})` : '';
    return ({ waiting: 'waiting', calling: 'being called' + by, no_answer: 'no answer yet' + by, escalated: 'passed up', done: 'sorted' + by + (r.outcome ? ': ' + r.outcome : ''),
      closed: r.outcome ?? 'closed', cancelled: 'cancelled by them', case_opened: 'case opened' } as Record<string, string>)[r.status] ?? r.status;
  }
  mediaIndex(id: string) { return Math.max(0, this.media().findIndex((x) => x.id === id)); }
  time(t: string) { return new Date(t).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }); }
  day(t: string) {
    const d = new Date(t), today = new Date(), y = new Date(); y.setDate(y.getDate() - 1);
    return d.toDateString() === today.toDateString() ? 'Today' : d.toDateString() === y.toDateString() ? 'Yesterday' : d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
  }
  dayBreak(i: number) { const l = this.lines(); return i === 0 || new Date(l[i].at).toDateString() !== new Date(l[i - 1].at).toDateString(); }

  // ---- navigation --------------------------------------------------------------------------------------
  setFilter(f: Filter) {
    this.filter.set(f);
    if (f === 'groups') void this.loadGroups();
    try { localStorage.setItem('rumfa.messages.tab', f); } catch { /* private mode */ }
    void this.router.navigate([], { queryParams: { f: null }, queryParamsHandling: 'merge', replaceUrl: true });
  }
  async open(id: string) {
    this.picking.set(false);
    if (this.openId() !== id) { this.msgs.set([]); this.pcalls.set([]); this.preqs.set([]); this.person.set(null); this.draft.set(''); this.noteMode.set(false); this.receipts.set(null);
      this.resetPaging(); }
    this.openId.set(id);
    this.stopFollow?.(); this.stopFollow = this.api.follow({ channel: id });
    // On a phone, opening a chat from the list is a step the Back button can undo; switching chats is not
    const push = this.narrow() && !this.c();
    if (push) this.pushed = true;
    void this.router.navigate([], { queryParams: { c: id }, queryParamsHandling: 'merge', replaceUrl: !push });
    this.inbox.read(id);
    await this.loadMsgs();
    if (!this.current()) await this.inbox.load();   // a conversation just started elsewhere
  }
  /** A person's direct conversation (made on first use) */
  async openPerson(personId: string) {
    const me = this.api.me()?.id ?? '';
    try {
      const existing = this.inbox.list().find((c) => c.kind === 'direct' && [c.member_a, c.member_b].includes(personId) && [c.member_a, c.member_b].includes(me));
      const id = existing?.id ?? (await this.api.post<{ channelId: string }>('/channels/direct', { otherId: personId })).channelId;
      if (!existing) await this.inbox.load();
      await this.open(id);
    } catch (e) { this.ui.error(e); }
  }
  openCall(c: CallLog) { const p = this.otherOf(c); if (p && !c.contact_id) void this.openPerson(p); }

  async loadReceipts() {
    const id = this.openId(); if (!id) return;
    const r = await this.api.get<Receipts | null>(`/channels/${id}/receipts`).catch(() => undefined);
    if (r !== undefined && this.openId() === id) this.receipts.set(r);
  }
  /** The chat: its latest page (or from the first unread message), with the person, calls and requests. Older pages already shown stay. */
  async loadMsgs() {
    const id = this.openId(); if (!id) return;
    try {
      const r = await this.api.get<{ messages: Msg[]; person: Person | null; calls: PCall[]; requests: PRequest[]; receipts: Receipts | null;
        has_more?: boolean; first_unread?: string | null; unread?: number }>(`/channels/${id}`);
      if (this.openId() !== id) return;
      const first = this.shown !== id;
      this.shown = id;
      const wasBottom = this.atBottom();
      if (first) {
        this.msgs.set(r.messages); this.hasMore.set(!!r.has_more);
        this.firstUnread.set(r.first_unread ?? null); this.unreadCount.set(r.unread ?? 0);
      } else this.merge(r.messages);
      this.person.set(r.person ?? null); this.pcalls.set(r.calls ?? []); this.preqs.set(r.requests ?? []);
      this.receipts.set(r.receipts ?? null);
      this.settle(r.messages);
      this.inbox.read(id);
      // opening: at the first unread message (with a little of what came before), else at the latest
      if (first) this.afterRender(() => r.first_unread ? this.toUnread() : this.toBottom(false));
      else if (wasBottom) this.afterRender(() => this.toBottom(false));
    } catch (e) { this.ui.error(e); }
  }
  /** New messages while the chat is open: only those after the last one shown (read at once, as they are on screen) */
  async newer() {
    const id = this.openId(); if (!id) return;
    const last = this.msgs().at(-1);
    if (!last || this.shown !== id) { await this.loadMsgs(); return; }
    try {
      const r = await this.api.get<{ messages: Msg[]; has_more: boolean }>(`/channels/${id}/messages`, { after: last.id });
      if (this.openId() !== id) return;
      // a long gap (the computer slept): the latest page fresh
      if (r.has_more) { this.resetPaging(); this.msgs.set([]); await this.loadMsgs(); return; }
      if (!r.messages.length) return;
      const wasBottom = this.atBottom();
      this.merge(r.messages);
      this.settle(r.messages);
      this.inbox.read(id);
      const me = this.api.me()?.id;
      if (wasBottom || r.messages.every((m) => m.sender_id === me)) this.afterRender(() => this.toBottom(true));
      else this.newBelow.update((n) => n + r.messages.filter((m) => m.sender_id !== me).length);
    } catch { /* the next change, or opening the chat again, catches up */ }
  }
  /** Scrolling up: the page before the first message shown, keeping the thread where it was */
  async loadOlder() {
    const id = this.openId(), first = this.msgs()[0];
    if (!id || !first || !this.hasMore() || this.loadingOlder()) return;
    this.loadingOlder.set(true);
    try {
      const r = await this.api.get<{ messages: Msg[]; has_more: boolean }>(`/channels/${id}/messages`, { before: first.id });
      if (this.openId() !== id) return;
      const el = this.scroller()?.nativeElement;
      const fromEnd = el ? el.scrollHeight - el.scrollTop : 0;
      this.merge(r.messages);
      this.hasMore.set(r.has_more);
      // the same message stays in front of you: what was added above pushes the scroll down by its height
      this.afterRender(() => { if (el) el.scrollTop = el.scrollHeight - fromEnd; });
    } catch (e) { this.ui.error(e); }
    finally { this.loadingOlder.set(false); }
  }
  private merge(list: Msg[]) {
    if (!list.length) return;
    const byId = new Map(this.msgs().map((m) => [m.id, m]));
    for (const m of list) byId.set(m.id, m);
    this.msgs.set([...byId.values()].sort((a, b) => a.created_at === b.created_at ? (a.id < b.id ? -1 : 1) : a.created_at.localeCompare(b.created_at)));
  }
  /** sent ones the server now shows: no longer "on the way" */
  private settle(list: Msg[]) {
    const have = new Set(list.map((m) => m.client_id));
    this.outgoing.update((o) => o.filter((x) => !have.has(x.client_id)));
  }

  // ---- where the thread is scrolled ----------------------------------------------------------------------
  /** once the new lines are drawn */
  private afterRender(fn: () => void) { setTimeout(() => requestAnimationFrame(fn), 0); }
  toBottom(smooth: boolean) {
    this.newBelow.set(0); this.atBottom.set(true);
    const el = this.scroller()?.nativeElement;
    el?.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
  }
  private toUnread() {
    const el = this.scroller()?.nativeElement, line = el?.querySelector('#first-unread') as HTMLElement | null;
    if (!el || !line) { this.toBottom(false); return; }
    el.scrollTop = Math.max(0, line.offsetTop - el.offsetTop - 60);
    this.atBottom.set(el.scrollHeight - el.scrollTop - el.clientHeight < 80);
  }
  onScroll() {
    const el = this.scroller()?.nativeElement; if (!el) return;
    const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    if (bottom !== this.atBottom()) this.atBottom.set(bottom);
    if (bottom && this.newBelow()) this.newBelow.set(0);
    // near the top: the page before (like a chat app, without a click)
    if (el.scrollTop < 250 && this.hasMore() && !this.loadingOlder() && this.shown === this.openId()) void this.loadOlder();
  }

  // ---- calls and requests -------------------------------------------------------------------------------
  /** Call someone; if they're waiting for a call, the request is marked as being called (one more try) */
  async callFor(personId: string, name: string, r?: CallRequest | null) {
    if (this.personId() !== personId) await this.openPerson(personId);
    const placed = await this.calls.call('volunteer', personId, name, r?.case_id ?? undefined, r ? 'callback' : 'from messages');
    // Only a call that went out counts as a try on their request (then Sorted / No answer / Open a case)
    if (placed && r && r.status !== 'calling') {
      await this.ui.run(async () => { await this.api.post(`/callbacks/${r.id}/start`); return true; });
      this.inbox.soon();
    }
    setTimeout(() => void this.loadMsgs(), 1500);
  }
  async finish(r: CallRequest, answered: boolean) {
    let outcome: string | undefined;
    if (answered) {
      const o = await this.ui.prompt('Sorted on the call', 'What was agreed? (optional)', { multiline: true, okLabel: 'Save' });
      if (o === null) return;
      outcome = o.trim() || 'Sorted on the call';
    }
    const ok = await this.ui.run(async () => { await this.api.post(`/callbacks/${r.id}/complete`, { answered, outcome }); return true; },
      answered ? 'Saved. The request is closed.' : 'Saved. They are told, and the request comes back for another try.');
    if (ok) { this.inbox.soon(); await this.loadMsgs(); }
  }
  async toCase(r: CallRequest) {
    const cat = await this.ui.choose('Open a case', 'What is happening at their polling unit?',
      INCIDENT_CATEGORIES.filter((c) => c.code !== 'sos').map((c) => ({ label: c.label, value: c.code })));
    if (!cat) return;
    const note = await this.ui.prompt('Open a case', 'What did they tell you?', { multiline: true, okLabel: 'Open case' });
    if (!note) return;
    const res = await this.ui.run(() => this.api.post<{ caseId: string }>(`/callbacks/${r.id}/convert`, { category: cat, note }), 'Case opened');
    if (res?.caseId) { this.inbox.soon(); await this.loadMsgs(); }
  }
  playVoice(id: string) { this.viewer.open([{ ref: { kind: 'callback', id }, type: 'audio', caption: 'Voice note with the call request' }]); }

  // ---- sending -----------------------------------------------------------------------------------------
  /** Empty the box. Also on the element itself: typing then Enter within one frame leaves the box's binding unchanged ('' → ''), so it wouldn't redraw */
  private box = viewChild<ElementRef<HTMLTextAreaElement>>('box');
  private clearBox() { this.draft.set(''); const el = this.box()?.nativeElement; if (el) el.value = ''; }
  enter(e: KeyboardEvent) { if (e.shiftKey) return; e.preventDefault(); void this.send(); }
  async send(mediaPath?: string, kind: 'photo' | 'voice' = 'photo') {
    const id = this.openId(), body = this.draft().trim();
    if (!id || (!body && !mediaPath)) return;
    if (this.noteMode() && !mediaPath) {
      const k = this.caseStrip();
      if (!k) return;
      this.sending.set(true);
      if (await k.addNote(body)) this.clearBox();
      this.sending.set(false);
      return;
    }
    if (!mediaPath) this.clearBox();
    await this.deliver(id, { body: mediaPath ? null : body, mediaPath: mediaPath ?? null, kind: mediaPath ? kind : 'text' });
  }
  /**
   * A message in the chat at once (🕓), the box already clear; the server's answer makes it ✓, and the live update
   * brings ✓✓ and blue. Failed: ⚠, tap to try again (same id, so never twice). `upload` first, for a photo or voice note.
   */
  private async deliver(channel: string, m: { body: string | null; mediaPath: string | null; kind: string }, upload?: () => Promise<string>) {
    const clientId = crypto.randomUUID();
    const local: Msg = { id: 'local-' + clientId, client_id: clientId, sender_id: this.api.me()?.id ?? null, kind: m.kind, body: m.body,
      media_path: null, created_at: new Date().toISOString(), pending: 'sending' };
    const set = (patch: Partial<Msg>) => this.outgoing.update((o) => o.map((x) => (x.client_id === clientId ? { ...x, ...patch } : x)));
    this.outgoing.update((o) => [...o, local]);
    this.afterRender(() => this.toBottom(true));
    let mediaPath = m.mediaPath;
    const go = async () => {
      set({ pending: 'sending', retry: undefined });
      try {
        if (upload && !mediaPath) mediaPath = await upload();
        const saved = await this.api.post<Msg>(`/channels/${channel}/messages`, { body: m.body ?? undefined, mediaPath: mediaPath ?? undefined, kind: m.kind, clientId });
        // ✓ now: the server's copy takes its place
        if (this.openId() === channel) this.msgs.update((xs) => (xs.some((x) => x.client_id === clientId) ? xs : [...xs, saved]));
        if (this.openId() === channel && this.atBottom()) this.afterRender(() => this.toBottom(true));
        this.outgoing.update((o) => o.filter((x) => x.client_id !== clientId));
        this.inbox.soon();
      } catch (e) {
        set({ pending: 'failed', retry: () => void go() });
        this.ui.error(e);
      }
    };
    await go();
  }
  async attach(ev: Event) {
    const input = ev.target as HTMLInputElement, f = input.files?.[0];
    input.value = '';
    if (!f) return;
    if (f.size > 10 * 1024 * 1024) { this.ui.error(new Error('That photo is over 10 MB')); return; }
    const ext = (f.name.split('.').pop() ?? 'jpg').toLowerCase().replace('jpeg', 'jpg');
    const id = this.openId(); if (!id) return;
    await this.deliver(id, { body: null, mediaPath: null, kind: 'photo' }, () => this.api.upload('chat', f, ext));
  }

  // ---- voice notes -----------------------------------------------------------------------------------------
  /** Recording one now: a clear WAV that every phone and browser plays */
  recording = signal(false);
  private rec: WavRecorder | null = null;
  private recTimer: ReturnType<typeof setInterval> | null = null;
  private recSecs = signal(0);
  recClock = computed(() => `${Math.floor(this.recSecs() / 60)}:${String(this.recSecs() % 60).padStart(2, '0')}`);
  async startNote() {
    this.rec = new WavRecorder(16000);
    try { await this.rec.start(); } catch (e) { this.ui.error(e); this.rec = null; return; }
    this.recording.set(true); this.recSecs.set(0);
    this.recTimer = setInterval(() => { const s = Math.floor(this.rec?.seconds ?? 0); this.recSecs.set(s); if (s >= 120) void this.sendNote(); }, 250);
  }
  private stopTimer() { if (this.recTimer) clearInterval(this.recTimer); this.recTimer = null; }
  cancelNote() { this.stopTimer(); this.rec?.cancel(); this.rec = null; this.recording.set(false); }
  async sendNote() {
    if (!this.rec || !this.recording()) return;
    this.stopTimer(); this.recording.set(false);
    const r = await this.rec.stop(); this.rec = null;
    if (r.seconds < 1) { this.ui.toast('Too short: hold on and speak, then press Send'); return; }
    const id = this.openId(); if (!id) return;
    await this.deliver(id, { body: null, mediaPath: null, kind: 'voice' }, () => this.api.upload('chat', r.blob, 'wav'));
  }
  /** Playing one in a bubble (one at a time); the recording is downloaded once */
  playingNote = signal<string | null>(null);
  loadingNote = signal<string | null>(null);
  noteProgress = signal(0);
  private noteLen = signal(new Map<string, number>());
  private noteAudio: HTMLAudioElement | null = null;
  private noteUrls = new Map<string, string>();
  noteTime(id: string) {
    const len = this.noteLen().get(id);
    const t = this.playingNote() === id && this.noteAudio ? this.noteAudio.currentTime : len;
    if (t == null || !Number.isFinite(t)) return 'Voice note';
    const s = Math.round(t); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }
  async playNote(id: string) {
    if (this.playingNote() === id) { this.noteAudio?.pause(); this.playingNote.set(null); return; }
    this.noteAudio?.pause(); this.playingNote.set(null);
    this.loadingNote.set(id);
    try {
      let src = this.noteUrls.get(id);
      if (!src) {
        const { url } = await this.api.post<{ url: string }>('/media/view-url', { kind: 'message', id });
        const res = await fetch(url);
        if (!res.ok) throw new Error(res.status === 404 || res.status === 400 ? 'This voice note is not there any more.' : `Could not load the voice note (error ${res.status}).`);
        const blob = await res.blob();
        src = URL.createObjectURL(blob.type && blob.type !== 'application/octet-stream' ? blob : new Blob([blob], { type: 'audio/wav' }));
        this.noteUrls.set(id, src);
      }
      const a = new Audio(src);
      this.noteAudio = a;
      a.onloadedmetadata = () => this.noteLen.update((m) => new Map(m).set(id, a.duration));
      a.ontimeupdate = () => { this.noteProgress.set(a.duration ? (a.currentTime / a.duration) * 100 : 0); this.noteLen.update((m) => new Map(m)); };
      a.onended = () => { this.playingNote.set(null); this.noteProgress.set(0); };
      await a.play();
      this.playingNote.set(id);
    } catch (e) { this.ui.error(e); }
    finally { this.loadingNote.set(null); }
  }

  startNew() { this.picking.set(true); this.pq = ''; this.found.set([]); }
  /** Back to the list (a phone): the browser's own step back when we added one, else the chat leaves the address */
  back() {
    if (this.picking() && !this.openId()) { this.picking.set(false); return; }
    if (this.pushed) { this.pushed = false; history.back(); return; }
    void this.router.navigate([], { queryParams: { c: null }, queryParamsHandling: 'merge', replaceUrl: true });
  }
  private closeChat() {
    this.stopFollow?.(); this.stopFollow = null;
    this.openId.set(null); this.picking.set(false); this.pushed = false;
    this.msgs.set([]); this.pcalls.set([]); this.preqs.set([]); this.person.set(null); this.draft.set(''); this.noteMode.set(false);
    this.resetPaging();
  }
  private resetPaging() { this.shown = null; this.hasMore.set(false); this.firstUnread.set(null); this.unreadCount.set(0); this.newBelow.set(0); this.atBottom.set(true); }
  private stopMq: () => void = () => undefined;
  findPeople() {
    if (this.searchTimer) clearTimeout(this.searchTimer);
    const q = this.pq.trim();
    if (q.length < 2) { this.found.set([]); this.searching.set(false); return; }
    this.searching.set(true);
    this.searchTimer = setTimeout(async () => {
      try {
        const r = (await this.api.get<Person[]>('/people', { q, status: 'active' })).filter((p) => p.id !== this.api.me()?.id).slice(0, 30);
        if (this.pq.trim() === q) this.found.set(r);
      } catch (e) { this.ui.error(e); }
      finally { if (this.pq.trim() === q) this.searching.set(false); }
    }, 250);
  }
}
