import { Component, OnDestroy, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatTooltipModule } from '@angular/material/tooltip';
import { DatePipe } from '@angular/common';
import { Api } from '../core/api';
import { Calls } from '../core/calls';
import { GroupCall, type GroupPerson } from '../core/group-call';
import { WavRecorder } from '../core/wav-recorder';
import { AgoPipe, Ui, label } from '../core/ui';

type Need = 'callback' | 'notin' | 'silent' | 'trouble' | 'turnout';
interface Person {
  id: string; full_name: string; phone: string; network: string | null; role: string; level: string; area_code: string; place: string;
  checked_in_at: string | null; last_heard: string | null; needs: Need[]; followed: { need: Need; at: string }[];
}
interface Child { code: string; name: string; coordinator: { id: string; full_name: string } | null; agents: number; inPlace: number; todo: number }
interface Team {
  area: string; name: string; scope: string; childLevel: string; counts: Record<Need | 'any' | 'people', number>;
  children: Child[]; people: Person[]; rules: { silentMinutes: number; turnoutMinutes: number; snoozeMinutes: number };
}

/** What each need means, in the order they matter; colours shared by the cards and the chips */
/** One announcement in the "Recent" list: text or voice; seen by; a voice message's phone calls */
interface SentAnnouncement {
  id: string; kind: 'text' | 'voice'; body: string; area_code: string; created_at: string; duration_s: number | null; copied: boolean;
  sender: string | null; sent: number; seen: number; voice_id: string | null; voice_status: string | null; calls: Record<string, number> | null;
}
const NEED: Record<Need, { name: string; hint: string; cls: string }> = {
  callback: { name: 'Asked for a call', hint: 'waiting for someone to ring', cls: 'n-call' },
  notin: { name: 'Not checked in', hint: 'no check-in at their unit yet', cls: 'n-urgent' },
  silent: { name: 'Silent', hint: 'nothing from them for an hour', cls: 'n-high' },
  trouble: { name: 'Phone or app trouble', hint: 'reported a phone or app problem', cls: 'n-low' },
  turnout: { name: 'No turnout update', hint: 'no accredited figure for 2 hours', cls: 'n-medium' },
};
const ORDER: Need[] = ['callback', 'notin', 'silent', 'trouble', 'turnout'];
const CHILD_NAME: Record<string, string> = { state: 'States', lga: 'LGAs', ward: 'Wards', pu: 'Polling units' };

/**
 * My field team: who in my area needs a call right now, by what they need; the sub-areas with their
 * coordinators; and one announcement to everyone (in the app, by SMS for those offline).
 */
@Component({
  selector: 'app-team',
  imports: [DatePipe, FormsModule, MatButtonModule, MatIconModule, MatTooltipModule, AgoPipe],
  template: `
  <div class="page">
    <header class="head">
      <h1>My field team</h1>
      <p class="muted">Who needs a call right now, in your area, by what they need.</p>
    </header>

    <!-- Where you are: the path (click to go back up), the sub-area picker, and what you can do here -->
    <div class="areabar r-card">
      <mat-icon class="pin" aria-hidden="true">place</mat-icon>
      <nav class="crumbs" aria-label="Area">
        @for (s of stack(); track s.code; let i = $index, last = $last) {
          @if (last) { <b>{{ s.name }}</b> } @else { <button class="crumb" (click)="goTo(i)">{{ s.name }}</button><mat-icon class="sep" aria-hidden="true">chevron_right</mat-icon> }
        }
      </nav>
      @if (t()?.children?.length) {
        <select class="sub" [ngModel]="child() ?? ''" (ngModelChange)="setChild($event || null)" [attr.aria-label]="'Show one of the ' + childName()">
          <option value="">All {{ childName().toLowerCase() }}</option>
          @for (k of t()!.children; track k.code) { <option [value]="k.code">{{ k.name }}{{ k.todo ? ' · ' + k.todo + ' to follow up' : '' }}</option> }
        </select>
        @if (child() && t()!.childLevel !== 'pu') { <button mat-button class="open" (click)="go(child()!, childLabel())">Open {{ childLabel() }} <mat-icon iconPositionEnd>chevron_right</mat-icon></button> }
      }
      <span class="muted sm people">{{ t()?.counts?.people ?? 0 }} people</span>
      <span class="spacer"></span>
      @if (canGroupCall()) { <button mat-stroked-button (click)="openGroup()"><mat-icon>groups</mat-icon> Group call</button> }
      <button mat-flat-button (click)="openAnnounce()"><mat-icon>campaign</mat-icon> Announce</button>
    </div>

    <!-- Announce: one message box, like a chat app: type it, or record it. It goes to each person's Announcements in the
         app (any level) with a notification; voice can also ring phones, text can also go by SMS (Settings) -->
    @if (announcing()) {
      <aside class="drawer" role="dialog" aria-label="Announce">
        <div class="a-head"><h2>Announce to {{ groupAreaName() }}</h2>
          <button mat-icon-button (click)="closeAnnounce()" aria-label="Close"><mat-icon>close</mat-icon></button></div>
        <div class="dtabs" role="tablist">
          <button role="tab" [class.on]="annTab() === 'write'" [attr.aria-selected]="annTab() === 'write'" (click)="annTab.set('write')">Write</button>
          <button role="tab" [class.on]="annTab() === 'sent'" [attr.aria-selected]="annTab() === 'sent'" (click)="annTab.set('sent'); loadSent()">Sent{{ sentList().length ? ' (' + sentList().length + ')' : '' }}</button>
        </div>
        @if (annTab() === 'write') {
        <div class="g-roles" role="group" aria-label="Who it goes to">
          <span class="sm b">Who</span>
          @for (r of groupRoles; track r.id) {
            <label class="chk"><input type="checkbox" [checked]="annRoles().includes(r.id)" (change)="toggleAnnRole(r.id)" /> {{ r.label }}</label>
          }
          <label class="chk" [class.muted]="!listIds().length"><input type="checkbox" [checked]="onlyList()" [disabled]="!listIds().length" (change)="toggleOnlyList()" />
            Only those in the list below ({{ listIds().length }})</label>
        </div>
        <div class="composer">
          @if (recording()) {
            <div class="recbar"><span class="pulse" aria-hidden="true"></span><span class="grow sm">Recording… speak now · {{ recSecs() }}s (up to 60)</span>
              <button mat-flat-button class="stop" (click)="stopRec()"><mat-icon>stop</mat-icon> Stop</button></div>
          } @else if (clip(); as c) {
            <div class="clip"><mat-icon class="mic-on">mic</mat-icon><audio [src]="c.url" controls></audio><span class="muted sm">{{ c.seconds }} s</span>
              <button mat-icon-button (click)="startRec()" matTooltip="Record again" aria-label="Record again"><mat-icon>replay</mat-icon></button>
              <button mat-icon-button (click)="dropClip()" matTooltip="Delete the recording" aria-label="Delete the recording"><mat-icon>delete</mat-icon></button></div>
            <input class="vtitle" maxlength="120" [(ngModel)]="voiceTitle" placeholder="Title (optional), e.g. Polls close at 2:30" aria-label="Title" />
          } @else {
            <!-- Type it, or record it: the record button sits right under the box, small but in colour -->
            <textarea class="msgbox" rows="3" maxlength="480" [(ngModel)]="text" aria-label="Message"
              placeholder="Type a message, e.g. Polls close at 2:30. Send your turnout figure now, then stay at your unit for the count."></textarea>
            <div class="say-foot">
              @if (canGroupCall()) {
                <button class="recpill" (click)="startRec()" [disabled]="!!text.trim()"
                  [matTooltip]="text.trim() ? 'Clear the text to record instead' : 'Up to 1 minute. Agents hear your voice in the app.'">
                  <mat-icon>mic</mat-icon> Record voice</button>
                <span class="muted xs">or type above</span>
              }
              <span class="muted xs grow-r">{{ text.length }}/480 · signed with your name</span>
            </div>
          }
        </div>
        <div class="a-foot">
          <span class="muted sm">
            @if (annPreview(); as pv) { @if (pv.more) { Too many people for a voice message: choose a smaller area or fewer people. } @else if (pv.names.length) { {{ pv.count }} {{ pv.count === 1 ? 'person' : 'people' }}: {{ pv.names.join(', ') }}{{ pv.count > pv.names.length ? ' and ' + (pv.count - pv.names.length) + ' more' : '' }}. } }
            Arrives in each person's Announcements in the app, with a notification.
            @if (clip()) {
              @if (annPreview()?.canCall) { <label class="chk inline"><input type="checkbox" [checked]="callPhones()" (change)="callPhones.set(!callPhones())" /> Also ring their phones and play it (paid minutes)</label> }
            } @else if (api.smsAnnouncements()) { People not seen in the app for a while also get it by SMS (about ₦7 an SMS page each). }
          </span>
          <button mat-flat-button (click)="sendAnn()" [disabled]="!canSend()"><mat-icon>send</mat-icon> Send to {{ sendCount() }}</button>
        </div>
        @if (sentNote(); as n) { <p class="sent"><mat-icon>check_circle</mat-icon>{{ n }} <button class="linkish" (click)="annTab.set('sent')">See who has seen it</button></p> }
        } @else {
        <!-- Everything sent lately, text and voice: who has seen it (call those who haven't), listen again, phone calls -->
        @if (!sentList().length) { <p class="muted sm">Nothing sent yet from here.</p> }
        @if (sentList().length) {
          <div class="sentlist">
            @for (x of sentList(); track x.id) {
              <div class="sx">
                @if (x.kind === 'voice') {
                  <button mat-icon-button (click)="replay(x.id)" [attr.aria-label]="(playingVoice() === x.id ? 'Stop ' : 'Play ') + x.body"
                    [matTooltip]="playingVoice() === x.id ? 'Stop' : 'Listen again'" [disabled]="loadingVoice() === x.id">
                    <mat-icon>{{ playingVoice() === x.id ? 'stop_circle' : 'play_circle' }}</mat-icon></button>
                } @else { <mat-icon class="kind" aria-hidden="true">chat</mat-icon> }
                <div class="sx-main"><span class="sx-body">{{ x.body }}@if (x.kind === 'voice' && x.duration_s) { <span class="muted"> · {{ x.duration_s }}s</span> }</span>
                  <span class="muted xs">{{ x.created_at | date: 'd MMM, HH:mm' }} · {{ x.sender }} · to {{ x.area_code }}
                    @if (callsTotal(x)) { · {{ x.calls?.['heard'] ?? 0 }} of {{ callsTotal(x) }} heard by phone@if (x.voice_status === 'sending' && callsTrying(x)) { · {{ callsTrying(x) }} still trying } }</span></div>
                @if (x.voice_status === 'sending' && x.voice_id) { <button mat-button (click)="cancelVoice(x.voice_id)">Stop calls</button> }
                @if (x.copied) { <span class="muted xs nowrap" matTooltip="Sent before Rumfa kept who has seen announcements">In the app</span> }
                @else {
                  <button class="seen" (click)="toggleUnseen(x.id)" [attr.aria-expanded]="openUnseen() === x.id"
                    [matTooltip]="x.seen < x.sent ? 'Show who has not seen it' : 'Everyone has seen it'"><b>{{ x.seen }}</b>/{{ x.sent }} seen</button>
                }
              </div>
              @if (openUnseen() === x.id) {
                <div class="unseen">
                  @for (p of unseen(); track p.id) { <span>{{ p.full_name }} · {{ p.role }} · {{ p.area_code }}@if (p.phone) { · <a [href]="'tel:' + p.phone">{{ p.phone }}</a> }</span> }
                  @empty { <span class="muted">Everyone has seen it.</span> }
                </div>
              }
            }
          </div>
        }
        }
      </aside>
    }

    <!-- Group call: everyone of the chosen roles in an area, in the app first; phones only if you say so -->
    @if (grouping() || group.state()) {
      <aside class="drawer" role="dialog" aria-label="Group call">
        @if (group.state(); as g) {
          <div class="a-head"><h2>{{ g.title }} · {{ group.joined().length }} of {{ g.people.length }} joined</h2>
            <button mat-flat-button (click)="group.end(); grouping.set(false)"><mat-icon>call_end</mat-icon> End call</button></div>
          <div class="gp">
            @for (p of g.people; track p.id) {
              <span class="gpp" [class]="'gpp ' + legClass(p)"><b>{{ p.full_name }}</b> · {{ legText(p) }}</span>
            }
          </div>
          <div class="a-foot">
            <span class="muted sm">People answer in the app. {{ g.canPhone ? 'Anyone who doesn\'t can be phoned in; you\'ll be asked first.' : 'Phoning people in isn\'t set up yet, so those who miss it need a call back.' }}</span>
            <span class="row-btns">
              <button mat-stroked-button (click)="group.toggleMute()"><mat-icon>{{ group.muted() ? 'mic' : 'mic_off' }}</mat-icon> {{ group.muted() ? 'Unmute' : 'Mute' }}</button>
              @if (group.missed().length && g.canPhone) { <button mat-stroked-button (click)="group.phoneMissed()"><mat-icon>call</mat-icon> Phone {{ group.missed().length }} who missed it</button> }
            </span>
          </div>
        } @else {
          <div class="a-head"><h2>Group call in {{ groupAreaName() }}</h2>
            <button mat-icon-button (click)="grouping.set(false)" aria-label="Close"><mat-icon>close</mat-icon></button></div>
          <div class="g-roles">
            <span class="sm b">Who</span>
            @for (r of groupRoles; track r.id) {
              <label class="chk"><input type="checkbox" [checked]="gRoles().includes(r.id)" (change)="toggleGroupRole(r.id)" /> {{ r.label }}</label>
            }
            @if (child()) { <span class="muted sm">· only {{ childLabel() }} (picked below; click it again for all of {{ stack().at(-1)?.name }})</span> }
          </div>
          <div class="a-foot">
            <span class="muted sm">@if (gPreview(); as pv) { {{ pv.more ? 'More than ' + pv.people.length + ' people: choose a smaller area or fewer roles.' : pv.people.length + (pv.people.length === 1 ? ' person' : ' people') + ' will be rung in the app' + (pv.people.length ? ': ' + previewNames(pv.people) : '.') }} } @else { Counting… }</span>
            <button mat-flat-button (click)="startGroup()" [disabled]="!gPreview()?.people?.length || gPreview()?.more || starting()"><mat-icon>call</mat-icon> Start group call</button>
          </div>
        }
      </aside>
    }

    <div class="grid">
      <div class="main">
      <!-- What needs following up: compact chips, each a filter for the list -->
      <div class="needs" role="tablist" aria-label="Follow up">
        <button class="need r-focus" role="tab" [class.on]="filter() === 'any'" [attr.aria-selected]="filter() === 'any'" (click)="filter.set('any')">
          Need follow-up <b>{{ t()?.counts?.any ?? 0 }}</b></button>
        @for (n of order; track n) {
          <button role="tab" [class]="'need r-focus ' + needInfo[n].cls" [class.on]="filter() === n" [attr.aria-selected]="filter() === n" (click)="filter.set(n)"
            [matTooltip]="needInfo[n].hint">{{ needInfo[n].name }} <b>{{ t()?.counts?.[n] ?? 0 }}</b></button>
        }
      </div>
      <!-- The list -->
      <section class="r-card list" aria-label="People to follow up">
        <div class="l-head">
          <h2>{{ listTitle() }}</h2>
          <button mat-button (click)="showFollowed.set(!showFollowed())">{{ showFollowed() ? 'Hide followed up' : 'Show followed up (' + followedCount() + ')' }}</button>
        </div>
        <div class="scroll">
          <table>
            <thead><tr><th>Person</th><th>Where</th><th>Needs</th><th>Last heard</th><th class="r"><span class="visually-hidden">Actions</span></th></tr></thead>
            <tbody>
              @for (p of rows(); track p.id) {
                <tr [class.dim]="!p.needs.length">
                  <td><b>{{ p.full_name }}</b><div class="muted xs">{{ label(p.role) }} · {{ p.phone }}{{ p.network ? ' · ' + p.network.toUpperCase() : '' }}</div></td>
                  <td>{{ p.place }}</td>
                  <td><div class="chips">
                    @for (n of p.needs; track n) { <span class="chip" [class]="'chip ' + needInfo[n].cls">{{ needInfo[n].name }}</span> }
                    @for (f of p.followed; track f.need) { <span class="chip done" [matTooltip]="'Back on the list ' + backAt(f.at) + ' if it is still a problem'">{{ needInfo[f.need].name }} · followed up {{ f.at | ago }}</span> }
                  </div></td>
                  <td class="muted">{{ p.last_heard ? (p.last_heard | ago) : 'never' }}</td>
                  <td class="r acts">
                    <button mat-icon-button class="act" (click)="call(p)" [matTooltip]="'Call ' + p.full_name" [attr.aria-label]="'Call ' + p.full_name"><mat-icon>call</mat-icon></button>
                    <button mat-icon-button class="act" (click)="message(p)" [matTooltip]="'Message ' + p.full_name" [attr.aria-label]="'Message ' + p.full_name"><mat-icon>chat</mat-icon></button>
                    @if (p.needs.length) { <button mat-flat-button (click)="done(p)" [matTooltip]="'Off the list for an hour'"><mat-icon>check</mat-icon> Done</button> }
                    @else { <button mat-button (click)="undo(p)">Undo</button> }
                  </td>
                </tr>
              } @empty {
                <tr><td colspan="5"><div class="calm"><mat-icon>verified</mat-icon>{{ emptyText() }}</div></td></tr>
              }
            </tbody>
          </table>
        </div>
        @if (t(); as d) { <p class="muted xs rules">Silent: nothing for {{ d.rules.silentMinutes }} min. No turnout update: none for {{ d.rules.turnoutMinutes / 60 }} hours after check-in. Done takes someone off for {{ d.rules.snoozeMinutes }} min.</p> }
      </section>
      </div>
      <div class="rail">
      <!-- Sub-areas: how each is doing; click to see only its people, the arrow to go in -->
      @if (t()?.children?.length) {
        <section class="r-card railcard" aria-label="Sub-areas">
          <div class="rc-head"><h2>{{ childName() }}</h2>@if (child()) { <button class="linkish" (click)="setChild(null)">Show all</button> }</div>
          <div class="kids">
            @for (k of kidsShown(); track k.code) {
              <div class="kid" [class.on]="child() === k.code">
                <button class="k-main r-focus" (click)="pickChild(k.code)" [attr.aria-pressed]="child() === k.code"
                  [matTooltip]="k.coordinator ? 'Coordinator: ' + k.coordinator.full_name : 'No coordinator yet'">
                  <span class="k-top"><b>{{ k.name }}</b><span class="xs" [class.bad]="k.todo" [class.good]="!k.todo">{{ k.todo ? k.todo + ' to follow up' : 'All good' }}</span></span>
                  @if (k.agents) { <span class="bar" aria-hidden="true"><span [style.width.%]="pct(k.inPlace, k.agents)"></span></span>
                    <span class="muted xs">{{ pct(k.inPlace, k.agents) }}% of {{ k.agents }} agents in place</span> }
                </button>
                @if (t()!.childLevel !== 'pu') { <button class="k-open" (click)="go(k.code, k.name)" [attr.aria-label]="'Open ' + k.name" matTooltip="Go in"><mat-icon>chevron_right</mat-icon></button> }
              </div>
            }
          </div>
          @if (t()!.children.length > kidsLimit()) { <button class="linkish more" (click)="kidsAll.set(!kidsAll())">{{ kidsAll() ? 'Show fewer' : 'Show all ' + t()!.children.length }}</button> }
        </section>
      }
      <!-- The last few announcements and who has seen them -->
      <section class="r-card railcard" aria-label="Recent announcements">
        <div class="rc-head"><h2>Announcements</h2><button class="linkish" (click)="openAnnounce('sent')">See all</button></div>
        @for (x of sentList().slice(0, 4); track x.id) {
          <button class="ann-row" (click)="openAnnounce('sent')">
            <mat-icon aria-hidden="true">{{ x.kind === 'voice' ? 'play_circle' : 'chat' }}</mat-icon>
            <span class="grow ell">{{ x.body }}</span>
            <span class="muted xs nowrap">@if (x.copied) { in the app } @else { {{ x.seen }}/{{ x.sent }} seen }</span>
          </button>
        } @empty { <p class="muted sm">Nothing sent yet. <button class="linkish" (click)="openAnnounce()">Announce</button></p> }
      </section>
      </div>
    </div>
    @if (!announcing()) { <button class="fab" (click)="openAnnounce()"><mat-icon>campaign</mat-icon> Announce</button> }
  </div>`,
  styles: `
    .page { display: flex; flex-direction: column; gap: 16px; max-width: 1500px; }
    .head { display: flex; flex-direction: column; gap: 2px; }
    .areabar { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; padding: 10px 14px; position: sticky; top: 0; z-index: 5; }
    .areabar .pin { color: var(--r-muted); } .crumbs { display: flex; align-items: center; gap: 2px; flex-wrap: wrap; font-size: 15px; }
    .crumb { border: 0; background: none; padding: 2px 4px; font: inherit; color: #0f5e8c; cursor: pointer; border-radius: 6px; } .crumb:hover { background: #eaf2f8; }
    .sep { font-size: 18px; width: 18px; height: 18px; color: var(--r-muted); }
    .sub { height: 34px; padding: 0 8px; border: 1px solid var(--r-line); border-radius: 8px; font: inherit; font-size: 14px; background: #fff; max-width: 240px; }
    .spacer { flex: 1; } .people { white-space: nowrap; }
    .grid { display: grid; grid-template-columns: minmax(0, 1fr) 320px; gap: 16px; align-items: start; }
    .main { display: flex; flex-direction: column; gap: 12px; min-width: 0; } .rail { display: flex; flex-direction: column; gap: 12px; position: sticky; top: 72px; }
    .railcard { padding: 12px 14px; } .rc-head { display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 8px; }
    .rc-head h2 { font-size: 15px; }
    .linkish { border: 0; background: none; padding: 0; font: inherit; font-size: 13px; color: #0f5e8c; cursor: pointer; } .linkish:hover { text-decoration: underline; }
    .more { margin-top: 6px; }
    .ann-row { display: flex; align-items: center; gap: 8px; width: 100%; border: 0; background: none; padding: 6px 0; font: inherit; font-size: 13.5px;
      text-align: left; cursor: pointer; border-top: 1px solid var(--r-line-soft); color: var(--r-ink); }
    .ann-row mat-icon { font-size: 18px; width: 18px; height: 18px; color: var(--r-muted); } .ann-row:hover .ell { text-decoration: underline; }
    .ell { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    /* Announce and Group call: a side drawer over the page (the page stays in view; a phone gets the whole screen) */
    .drawer { position: fixed; top: 0; right: 0; bottom: 0; width: min(460px, 100vw); z-index: 40; background: #fff; border-left: 1px solid var(--r-line);
      box-shadow: -8px 0 24px rgba(15, 23, 42, .10); padding: 16px 18px; display: flex; flex-direction: column; gap: 12px; overflow-y: auto; }
    .dtabs { display: flex; gap: 18px; border-bottom: 1px solid var(--r-line); }
    .dtabs button { border: 0; background: none; padding: 6px 0; font: inherit; font-size: 14px; color: var(--r-muted); cursor: pointer; border-bottom: 2px solid transparent; margin-bottom: -1px; }
    .dtabs button.on { color: var(--r-ink); font-weight: 700; border-bottom-color: var(--r-ink); }
    .fab { display: none; }
    h1 { margin: 2px 0 4px; font-size: 26px; font-weight: 800; letter-spacing: -.01em; } h2 { margin: 0; font-size: 17px; font-weight: 700; }
    p { margin: 0; } .muted { color: var(--r-muted); } .sm { font-size: 13px; } .xs { font-size: 12px; } .b { font-weight: 600; }
    .back { display: inline-flex; align-items: center; gap: 4px; border: 0; background: none; color: #0f5e8c; font: inherit; font-weight: 600; padding: 0; cursor: pointer; }
    .back mat-icon { font-size: 18px; width: 18px; height: 18px; }

    .a-head, .a-foot { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; }
    .field { display: flex; flex-direction: column; gap: 6px; font-size: 13px; font-weight: 600; color: var(--r-ink-2); }
    textarea { font: inherit; font-size: 15px; font-weight: 400; padding: 10px 12px; border: 1px solid #c9d1dc; border-radius: 10px; resize: vertical; }
    textarea:focus { outline: 2px solid var(--r-accent); outline-offset: 0; border-color: transparent; }
    .sent { display: flex; align-items: center; gap: 8px; background: #eaf5f3; color: var(--r-accent-strong); font-weight: 600; border-radius: 10px; padding: 10px 12px; }
    .composer { display: flex; flex-direction: column; gap: 6px; margin: 10px 0 4px; }
    .msgbox { width: 100%; box-sizing: border-box; padding: 10px 12px; border: 1px solid var(--r-line); border-radius: 12px; font: inherit; resize: vertical; min-height: 84px; }
    .say-foot { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; } .grow-r { margin-left: auto; }
    .recpill { display: inline-flex; align-items: center; gap: 4px; height: 32px; padding: 0 12px 0 8px; border: 0; border-radius: 999px;
      background: var(--r-accent); color: #fff; font: inherit; font-size: 13px; font-weight: 600; cursor: pointer; }
    .recpill mat-icon { font-size: 18px; width: 18px; height: 18px; }
    .recpill:hover:not(:disabled) { filter: brightness(.95); } .recpill:disabled { background: #e7ebf0; color: var(--r-muted); cursor: default; }
    .recbar { display: flex; align-items: center; gap: 10px; padding: 10px 12px; border-radius: 12px; background: #fdecec; }
    .clip { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; } .clip audio { height: 36px; } .mic-on { color: var(--r-accent); }
    .vtitle { padding: 8px 10px; border: 1px solid var(--r-line); border-radius: 8px; font: inherit; }
    .chk.inline { display: inline-flex; align-items: center; gap: 6px; margin-left: 4px; font-weight: 600; color: var(--r-ink); }
    .sx .kind { color: var(--r-muted); margin: 0 8px; } .nowrap { white-space: nowrap; }
    .sentlist { margin-top: 14px; border-top: 1px solid var(--r-line); padding-top: 10px; } .sentlist h3 { margin: 0 0 6px; font-size: 14px; }
    .sx { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 7px 0; border-bottom: 1px solid var(--r-line); }
    .sx-main { display: flex; flex-direction: column; min-width: 0; } .sx-body { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 14px; }
    .seen { flex: none; border: 1px solid var(--r-line); background: #fff; border-radius: 999px; padding: 4px 10px; font: inherit; font-size: 13px; cursor: pointer; }
    .unseen { display: flex; flex-direction: column; gap: 3px; padding: 6px 0 8px 10px; font-size: 13px; }

    .needs { display: flex; gap: 6px; flex-wrap: wrap; }
    .need { display: inline-flex; align-items: center; gap: 6px; height: 32px; padding: 0 12px; border-radius: 999px; border: 1px solid var(--r-line);
      background: #fff; font: inherit; font-size: 13.5px; color: var(--r-ink); cursor: pointer; }
    .need b { font-size: 14px; } .need:hover { border-color: #9aa6b6; } .need.on { background: var(--r-ink); color: #fff; border-color: var(--r-ink); }
    .need.n-urgent b { color: var(--r-urgent); } .need.n-high b { color: var(--r-high); } .need.n-medium b { color: var(--r-medium); } .need.n-call b { color: #5b3fa8; }
    .need.on b { color: #fff; }
    .row-head, .l-head { display: flex; justify-content: space-between; align-items: baseline; gap: 10px; flex-wrap: wrap; margin-bottom: 8px; }
    .kids { display: flex; flex-direction: column; }
    .kid { display: flex; align-items: stretch; border-top: 1px solid var(--r-line-soft); } .kid.on { background: #f3f6fa; }
    .k-main { flex: 1; min-width: 0; border: 0; background: none; text-align: left; padding: 8px 4px; display: flex; flex-direction: column; gap: 4px; font: inherit;
      color: var(--r-ink); cursor: pointer; } .k-main:hover { background: #fafbfc; }
    .k-top { display: flex; justify-content: space-between; gap: 8px; font-size: 13.5px; }
    .bar { height: 5px; border-radius: 3px; background: #e7ebf0; overflow: hidden; display: block; } .bar span { display: block; height: 100%; background: var(--r-accent); }
    .bad { color: var(--r-urgent); font-weight: 700; white-space: nowrap; } .good { color: var(--r-accent-strong); font-weight: 700; white-space: nowrap; }
    .k-open { border: 0; background: none; color: #0f5e8c; cursor: pointer; padding: 0 2px; } .k-open:hover { background: #eaf2f8; }
    .list { padding: 16px 0 8px; } .l-head { padding: 0 18px; }
    .scroll { overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; font-size: 14px; min-width: 640px; }
    th { text-align: left; font-size: 12px; font-weight: 700; letter-spacing: .05em; text-transform: uppercase; color: var(--r-muted); padding: 8px 12px; }
    th:first-child, td:first-child { padding-left: 18px; } th.r, td.r { padding-right: 18px; text-align: right; }
    td { padding: 10px 12px; border-top: 1px solid var(--r-line-soft); vertical-align: top; }
    tr.dim { opacity: .65; }
    .rec { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; min-height: 44px; }
    .rec audio { height: 36px; } .stop { --mdc-filled-button-container-color: var(--r-urgent); }
    .pulse { width: 10px; height: 10px; border-radius: 50%; background: var(--r-urgent); animation: pl 1s infinite; }
    @keyframes pl { 50% { opacity: .2; } }
    .vlist { border-top: 1px solid var(--r-line-soft); padding-top: 8px; display: flex; flex-direction: column; gap: 4px; }
    .vlist p { margin: 0 0 4px; } .vrow { display: flex; align-items: center; gap: 10px; font-size: 13.5px; } .grow { flex: 1; min-width: 0; }
    .g-roles { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; }
    .chk { display: inline-flex; align-items: center; gap: 6px; font-size: 14px; }
    .row-btns { display: flex; gap: 8px; }
    .gp { display: flex; flex-wrap: wrap; gap: 6px; }
    .gpp { font-size: 12.5px; border-radius: 999px; padding: 3px 10px; background: var(--r-low-bg); color: var(--r-ink-2); }
    .gpp.in { background: #e3f4ea; color: #146c3a; } .gpp.ring { background: var(--r-medium-bg); color: var(--r-medium); }
    .gpp.miss { background: var(--r-high-bg); color: #7a2e0b; }
    .chips { display: flex; flex-wrap: wrap; gap: 4px; }
    .chip { font-size: 12px; font-weight: 700; padding: 3px 9px; border-radius: 999px; background: var(--r-low-bg); white-space: nowrap; }
    .act { border: 1px solid var(--r-line); width: 36px; height: 36px; padding: 0; vertical-align: middle; --mdc-icon-button-state-layer-size: 36px; }
    .act mat-icon { font-size: 19px; width: 19px; height: 19px; }
    .chip.n-urgent { background: var(--r-urgent); color: #fff; } .chip.n-high { background: var(--r-high-bg); color: #7a2e0b; }
    .chip.n-medium { background: var(--r-medium-bg); color: #1f3a5f; } .chip.n-call { background: #ece6f8; color: #3b2a6b; }
    .chip.done { background: #eaf5f3; color: var(--r-accent-strong); font-weight: 600; }
    .acts { white-space: nowrap; } .acts button { margin-left: 6px; }
    .calm { display: flex; align-items: center; gap: 8px; color: var(--r-accent-strong); padding: 12px 0; }
    .rules { padding: 8px 18px 0; }
    @media (max-width: 1000px) { .grid { grid-template-columns: minmax(0, 1fr); } .rail { position: static; } }
    @media (max-width: 700px) {
      .areabar { position: static; } .areabar > button[mat-flat-button] { display: none; }
      .needs { flex-wrap: nowrap; overflow-x: auto; padding-bottom: 4px; } .need { flex: none; }
      /* people as cards: name and needs on top, actions underneath */
      table { min-width: 0; } thead { display: none; } tr { display: grid; grid-template-columns: 1fr auto; gap: 4px 10px; padding: 10px 14px; border-top: 1px solid var(--r-line-soft); }
      td { border: 0; padding: 0 !important; } td:nth-child(2) { grid-column: 1; color: var(--r-muted); font-size: 13px; }
      td:nth-child(3) { grid-column: 1 / -1; } td:nth-child(4) { grid-row: 1; grid-column: 2; text-align: right; font-size: 12px; }
      td.acts { grid-column: 1 / -1; text-align: left; white-space: normal; } td.acts button { margin: 4px 6px 0 0; }
      .fab { display: inline-flex; position: fixed; right: 16px; bottom: 16px; z-index: 30; align-items: center; gap: 6px; height: 52px; padding: 0 18px;
        border: 0; border-radius: 26px; background: var(--r-ink); color: #fff; font: inherit; font-weight: 700; box-shadow: 0 6px 18px rgba(15,23,42,.25); }
    }
  `,
})
export class TeamPage implements OnDestroy {
  api = inject(Api);
  private ui = inject(Ui);
  private calls = inject(Calls);
  group = inject(GroupCall);
  readonly groupRoles = [{ id: 'coordinator', label: 'Coordinators' }, { id: 'agent', label: 'Agents' }, { id: 'volunteer', label: 'Volunteers' }];
  grouping = signal(false);
  starting = signal(false);
  gRoles = signal<string[]>(['coordinator']);
  gPreview = signal<{ people: { full_name: string }[]; more: boolean } | null>(null);
  canGroupCall = computed(() => ['coordinator', 'supervisor', 'admin'].includes(this.api.me()?.role ?? ''));
  /** The area a group call goes to: the sub-area picked below, or the one shown */
  groupArea = computed(() => this.child() ?? this.stack().at(-1)?.code ?? this.t()?.area ?? '');
  groupAreaName = computed(() => this.child() ? this.childLabel() : this.stack().at(-1)?.name ?? 'your area');
  label = label;
  readonly order = ORDER;
  readonly needInfo = NEED;

  t = signal<Team | null>(null);
  /** The areas walked through, from my own down to the one shown */
  stack = signal<{ code: string; name: string }[]>([]);
  filter = signal<Need | 'any'>('any');
  child = signal<string | null>(null);
  showFollowed = signal(false);
  announcing = signal(false);
  sending = signal(false);
  sentNote = signal<string | null>(null);
  /** Announcements sent lately (mine; supervisors and admins: all), with seen counts */
  sentList = signal<SentAnnouncement[]>([]);
  openUnseen = signal<string | null>(null);
  unseen = signal<{ id: string; full_name: string; phone: string | null; role: string; area_code: string }[]>([]);
  async loadSent() { const r = await this.api.get<any[]>('/announcements/sent').catch(() => null); if (r) this.sentList.set(r); }
  async toggleUnseen(id: string) {
    if (this.openUnseen() === id) { this.openUnseen.set(null); return; }
    this.unseen.set([]); this.openUnseen.set(id);
    const r = await this.api.get<any[]>(`/announcements/${id}/unseen`).catch(() => null);
    if (r) this.unseen.set(r);
  }
  text = '';
  private stopLive: () => void;
  private timer = setInterval(() => void this.load(), 60_000);

  areaPath = computed(() => this.stack().map((s) => s.name).join(' › ') || '…');
  childName = computed(() => CHILD_NAME[this.t()?.childLevel ?? 'ward'] ?? 'Areas');
  childLabel = computed(() => this.t()?.children.find((k) => k.code === this.child())?.name ?? '');

  rows = computed(() => {
    const d = this.t(); if (!d) return [];
    const f = this.filter(), c = this.child();
    const rank = (p: Person) => Math.min(...p.needs.map((n) => ORDER.indexOf(n)), 9);
    return d.people
      .filter((p) => (!c || p.area_code === c || p.area_code.startsWith(c + '-')))
      .filter((p) => (p.needs.length ? f === 'any' || p.needs.includes(f) : this.showFollowed() && (f === 'any' || p.followed.some((x) => x.need === f))))
      .sort((a, b) => rank(a) - rank(b) || a.full_name.localeCompare(b.full_name));
  });
  followedCount = computed(() => (this.t()?.people ?? []).filter((p) => !p.needs.length).length);
  listTitle = computed(() => (this.filter() === 'any' ? 'Need follow-up' : NEED[this.filter() as Need].name) + (this.child() ? ' · ' + this.childLabel() : ''));
  emptyText = computed(() => this.t() ? 'Nobody to follow up here. Well done.' : 'Loading…');


  constructor() {
    void this.load();
    void this.loadSent();   // the side column's recent announcements
    let pending: ReturnType<typeof setTimeout> | null = null;
    this.stopLive = this.api.onChange(() => { pending ??= setTimeout(() => { pending = null; void this.load(); }, 2000); },
      ['checkins', 'unit_figure_updates', 'callback_requests', 'cases']);
  }
  ngOnDestroy() { clearInterval(this.timer); this.stopLive(); this.voiceAudio?.pause(); this.voiceUrls.forEach((u) => URL.revokeObjectURL(u)); }

  async load() {
    const area = this.stack().at(-1)?.code;
    try {
      const d = await this.api.get<Team>('/team', { area });
      this.t.set(d);
      if (!this.stack().length) this.stack.set([{ code: d.area, name: d.name }]);
    } catch (e) { this.ui.error(e); }
  }
  go(code: string, name: string) { this.stack.update((s) => [...s, { code, name }]); this.child.set(null); this.t.set(null); void this.load(); if (this.grouping()) void this.previewGroup(); if (this.announcing()) void this.previewAnn(); }
  up() { this.goTo(this.stack().length - 2); }
  /** Back to an area further up the path */
  goTo(i: number) {
    if (i < 0 || i >= this.stack().length - 1) return;
    this.stack.update((s) => s.slice(0, i + 1)); this.child.set(null); this.t.set(null); void this.load();
    if (this.grouping()) void this.previewGroup(); if (this.announcing()) void this.previewAnn();
  }
  /** One sub-area's people only (from the picker), or all of them */
  setChild(code: string | null) {
    this.child.set(code); if (this.grouping()) void this.previewGroup(); if (this.announcing()) void this.previewAnn();
  }
  /** Sub-areas in the side column: the ones needing follow-up first; a long list shows the first 8 until asked */
  kidsAll = signal(false);
  kidsLimit = () => 8;
  kidsShown = computed(() => {
    const k = [...(this.t()?.children ?? [])].sort((a, b) => b.todo - a.todo || a.name.localeCompare(b.name));
    return this.kidsAll() ? k : k.slice(0, this.kidsLimit());
  });

  pct(a: number, b: number) { return b ? Math.round((a / b) * 100) : 0; }
  backAt(at: string) {
    const d = new Date(new Date(at).getTime() + (this.t()?.rules.snoozeMinutes ?? 60) * 60_000);
    return 'at ' + d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  call(p: Person) { void this.calls.call('volunteer', p.id, p.full_name); }
  async message(p: Person) {
    const body = await this.ui.prompt(`Message ${p.full_name}`, 'Message', { multiline: true, okLabel: 'Send' });
    if (!body) return;
    await this.ui.run(async () => {
      const { channelId } = await this.api.post<{ channelId: string }>('/channels/direct', { otherId: p.id });
      await this.api.post(`/channels/${channelId}/messages`, { body, clientId: crypto.randomUUID() });
    }, `Sent to ${p.full_name}. Their reply will show in Messages.`);
  }
  async done(p: Person) {
    const ok = await this.ui.run(() => Promise.all(p.needs.map((need) => this.api.post('/team/follow-ups', { volunteerId: p.id, need }))),
      `${p.full_name} is off the list for an hour`);
    if (ok) await this.load();
  }
  async undo(p: Person) {
    if (await this.ui.run(() => this.api.post('/team/follow-ups/undo', { volunteerId: p.id }), 'Back on the list')) await this.load();
  }

  // ---- Voice message ----
  recording = signal(false);
  recSecs = signal(0);
  clip = signal<{ blob: Blob; url: string; seconds: number } | null>(null);
  private rec: WavRecorder | null = null;
  private recTimer: ReturnType<typeof setInterval> | null = null;
  /** Listening again to a voice message from the list (one at a time) */
  playingVoice = signal<string | null>(null);
  loadingVoice = signal<string | null>(null);
  private voiceAudio: HTMLAudioElement | null = null;
  private voiceUrls = new Map<string, string>();
  async replay(id: string) {
    if (this.playingVoice() === id) { this.voiceAudio?.pause(); this.playingVoice.set(null); return; }
    this.voiceAudio?.pause(); this.playingVoice.set(null);
    this.loadingVoice.set(id);
    try {
      let src = this.voiceUrls.get(id);
      if (!src) {
        // Downloaded first and played as the WAV it is, so a link that fails says why
        const { url } = await this.api.post<{ url: string }>('/media/view-url', { kind: 'announcement', id });
        const res = await fetch(url);
        if (!res.ok) throw new Error(res.status === 404 || res.status === 400 ? 'This recording is not there any more.' : `Could not load the recording (error ${res.status}).`);
        src = URL.createObjectURL(new Blob([await res.blob()], { type: 'audio/wav' }));
        this.voiceUrls.set(id, src);
      }
      const a = new Audio(src);
      this.voiceAudio = a;
      a.onended = () => this.playingVoice.set(null);
      await a.play();
      this.playingVoice.set(id);
    } catch (e) { this.ui.error(e); }
    finally { this.loadingVoice.set(null); }
  }

  async startRec() {
    this.rec = new WavRecorder();
    try { await this.rec.start(); } catch (e) { this.ui.error(e); return; }
    this.recording.set(true); this.recSecs.set(0);
    this.recTimer = setInterval(() => { const s = Math.floor(this.rec?.seconds ?? 0); this.recSecs.set(s); if (s >= 60) void this.stopRec(); }, 250);
  }
  async stopRec() {
    if (!this.rec || !this.recording()) return;
    if (this.recTimer) clearInterval(this.recTimer);
    this.recording.set(false);
    const r = await this.rec.stop();
    if (r.seconds < 1) { this.ui.toast('Too short. Hold on and speak, then press Stop.'); return; }
    const old = this.clip(); if (old) URL.revokeObjectURL(old.url);
    this.clip.set({ blob: r.blob, url: URL.createObjectURL(r.blob), seconds: r.seconds });
  }
  async cancelVoice(id: string) { await this.ui.run(() => this.api.post(`/announcements/voice/${id}/cancel`), 'Stopped. Nobody else will be called.'); await this.loadSent(); }

  callsTotal(x: SentAnnouncement) { return Object.values(x.calls ?? {}).reduce((a, b) => a + b, 0); }
  callsTrying(x: SentAnnouncement) { const c = x.calls ?? {}; return (c['waiting'] ?? 0) + (c['calling'] ?? 0) + (c['no_answer'] ?? 0) + (c['busy'] ?? 0) + (c['failed'] ?? 0); }

  pickChild(code: string) { this.child.set(this.child() === code ? null : code); if (this.grouping()) void this.previewGroup(); if (this.announcing()) void this.previewAnn(); }
  openGroup() { this.grouping.set(true); this.closeAnnounce(); void this.previewGroup(); }
  toggleGroupRole(r: string) {
    this.gRoles.update((x) => x.includes(r) ? x.filter((y) => y !== r) : [...x, r]);
    if (this.grouping()) void this.previewGroup();
    if (this.announcing()) void this.previewAnn();
  }
  async previewGroup() {
    this.gPreview.set(null);
    if (!this.gRoles().length || !this.groupArea()) { this.gPreview.set({ people: [], more: false }); return; }
    const want = JSON.stringify([this.groupArea(), this.gRoles()]);
    const r = await this.api.post<{ people: { full_name: string }[]; more: boolean }>('/calls/group/preview', { area: this.groupArea(), roles: this.gRoles() }).catch((e) => { this.ui.error(e); return null; });
    if (r && want === JSON.stringify([this.groupArea(), this.gRoles()])) this.gPreview.set(r);
  }
  previewNames(p: { full_name: string }[]) { return p.slice(0, 4).map((x) => x.full_name).join(', ') + (p.length > 4 ? ` and ${p.length - 4} more` : ''); }
  async startGroup() {
    const roles = this.groupRoles.filter((r) => this.gRoles().includes(r.id)).map((r) => r.label.toLowerCase());
    const title = `${roles.join(' and ').replace(/^./, (c) => c.toUpperCase())} in ${this.groupAreaName()}`;
    this.starting.set(true);
    await this.group.start(this.groupArea(), this.gRoles(), title);
    this.starting.set(false);
  }
  legText(p: GroupPerson) {
    if (p.app === 'answered') return 'in the app';
    if (p.phone === 'answered') return 'on the phone';
    if (p.phone === 'ringing') return 'phone ringing';
    if (p.app === 'ringing') return 'ringing';
    if (p.app === 'busy') return 'on another call';
    if (p.app === 'completed' || p.phone === 'completed') return 'left';
    return 'no answer';
  }
  legClass(p: GroupPerson) {
    const t = this.legText(p);
    return t === 'in the app' || t === 'on the phone' ? 'in' : t.includes('ringing') ? 'ring' : t === 'left' ? '' : 'miss';
  }

  // ---- Announce: one message box for text and voice ----
  /** Who it goes to (in the area shown, or the ward or LGA picked below): the roles ticked, and only the list below if ticked */
  annRoles = signal<string[]>(['coordinator']);
  onlyList = signal(false);
  voiceTitle = '';
  callPhones = signal(true);
  annPreview = signal<{ count: number; more: boolean; names: string[]; canCall: boolean } | null>(null);
  /** The people in the follow-up list below (of the roles ticked) */
  listIds = computed(() => this.rows().filter((p) => p.needs.length).map((p) => p.id));
  private listOfRoles = () => this.rows().filter((p) => p.needs.length && this.annRoles().includes(p.role)).map((p) => p.id);
  toggleAnnRole(r: string) { this.annRoles.update((x) => (x.includes(r) ? x.filter((y) => y !== r) : [...x, r])); void this.previewAnn(); }
  toggleOnlyList() { this.onlyList.update((x) => !x); void this.previewAnn(); }
  /** How many it will reach: the server's count when this person may send voice (it counts exactly), else the page's */
  sendCount = computed(() => {
    const pv = this.annPreview();
    if (pv) return pv.count;
    if (this.onlyList()) return this.listOfRoles().length;
    const names = this.groupRoles.filter((r) => this.annRoles().includes(r.id)).map((r) => r.label.toLowerCase());
    return names.join(' and ') || 'nobody';
  });
  /** (a method, not computed: the text box isn't a signal) */
  canSend() {
    if (this.sending() || this.recording() || !this.annRoles().length || (this.onlyList() && !this.listOfRoles().length)) return false;
    return this.clip() ? !!this.annPreview()?.count && !this.annPreview()?.more : this.text.trim().length >= 2;
  }
  async previewAnn() {
    this.annPreview.set(null);
    if (!this.canGroupCall() || !this.groupArea() || !this.annRoles().length) return;
    const key = () => JSON.stringify([this.groupArea(), this.annRoles(), this.onlyList()]);
    const want = key();
    const r = await this.api.post<{ count: number; more: boolean; names: string[]; canCall: boolean }>('/announcements/voice/preview',
      { area: this.groupArea(), roles: this.annRoles(), ids: this.onlyList() ? this.listOfRoles() : undefined }).catch(() => null);
    if (r && want === key()) this.annPreview.set(r);
  }
  /** Write or Sent, in the Announce drawer */
  annTab = signal<'write' | 'sent'>('write');
  openAnnounce(tab: 'write' | 'sent' = 'write') {
    this.announcing.set(true); this.grouping.set(false); this.annTab.set(tab); this.sentNote.set(null); void this.loadSent(); void this.previewAnn();
  }
  closeAnnounce() { if (this.recording()) this.rec?.cancel(); this.recording.set(false); this.announcing.set(false); }
  dropClip() { const c = this.clip(); if (c) URL.revokeObjectURL(c.url); this.clip.set(null); this.voiceTitle = ''; }

  async sendAnn() {
    const area = this.groupArea(), roles = this.annRoles();
    if (!area || !roles.length) return;
    const c = this.clip();
    const ids = this.onlyList() ? this.listOfRoles() : undefined;
    this.sending.set(true);
    if (c) {
      // Voice: the recording, to each person's Announcements; their phones ring too when chosen (and set up)
      const pv = this.annPreview(); const n = pv?.count ?? 0;
      const ring = !!pv?.canCall && this.callPhones();
      if (!(await this.ui.confirm(`Send to ${n} ${n === 1 ? 'person' : 'people'}?`, `Your ${c.seconds}-second message goes to their Announcements in the app, with a notification`
        + (ring ? ', and each gets a phone call that plays it (paid minutes).' : '.'), 'Send'))) { this.sending.set(false); return; }
      const label = this.groupRoles.filter((r) => roles.includes(r.id)).map((r) => r.label.toLowerCase()).join(' and ');
      const ok = await this.ui.run(async () => {
        const path = await this.api.upload('announcement', c.blob, 'wav');
        return this.api.post<{ people: number }>('/announcements/voice', { area, roles, ids, audioPath: path, durationS: c.seconds, call: ring,
          title: this.voiceTitle.trim() || `To ${label} in ${this.groupAreaName()}` });
      });
      if (ok) {
        this.sentNote.set(`Sent to ${ok.people} ${ok.people === 1 ? 'person' : 'people'}: in their Announcements, with a notification` + (ring ? ', and calling their phones.' : '.'));
        this.dropClip();
      }
    } else {
      // Text: to each person's Announcements; by SMS too for those not in the app, when the client turned that on
      const body = ids ? { area, audience: 'list', ids, text: this.text.trim() } : { area, audience: 'all', roles, text: this.text.trim() };
      const r = await this.ui.run(() => this.api.post<{ sent: number; sms: number }>('/team/announce', body));
      if (r) {
        this.sentNote.set(`Sent to ${r.sent} ${r.sent === 1 ? 'person' : 'people'}: in their Announcements, with a notification` + (r.sms ? `, ${r.sms} also by SMS.` : '.'));
        this.text = '';
      }
    }
    this.sending.set(false);
    void this.loadSent();
  }
}
