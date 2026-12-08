import { Component, OnDestroy, computed, effect, inject, input, signal, untracked, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { WavRecorder } from '../core/wav-recorder';
import { IonBackButton, IonButton, IonButtons, IonContent, IonFooter, IonHeader, IonIcon, IonInput, IonTitle, IonToolbar } from '@ionic/angular';
import { Api } from '../core/api';
import { channelSubtitle, channelTitle } from '../core/channel-label';
import { I18n } from '../core/i18n';
import { Outbox } from '../core/outbox';
import { takePhoto } from '../core/photo';
import { Ui } from '../core/ui';
import { Calls, type Callee } from '../core/calls';
import { CallGlyph } from '../core/call-glyph';
import { ChatStore, type ChatHeader } from '../core/chat-store';
import { PhotoAlbum, saveToPhone } from '../core/photo-album';

interface PollCard { id: string; question: string; options: string[]; multi: boolean; closed: boolean; counts: number[]; voters: number; mine: number[];
  answers?: { name: string; choices: number[] }[] }
interface TaskCard { id: string; title: string; body: string | null; type: string; total: number; done: number; started: number; percent: number;
  mine: { taskId: string; status: string; progress: number | null } | null;
  people?: { name: string; status: string; progress: number | null; note: string | null }[] }
const STEPS = [25, 50, 75, 100];
/** messages shown per page (the server's page size) */
const PAGE = 40;
interface LogEntry { icon: string; tone: string; text: string; sub: string | null; link: string[] | null;
  /** a call: drawn like a chat app's call log (which way, answered or not) */
  call?: { way: 'out' | 'in'; missed: boolean } }
const REQ: Record<string, string> = { waiting: 'waiting', calling: 'being called', no_answer: 'no answer', escalated: 'passed up', done: 'done', cancelled: 'cancelled' };

/** A chat thread. Messages typed offline are queued and sent when there is signal. */
@Component({
  selector: 'page-chat',
  imports: [FormsModule, CallGlyph, IonBackButton, IonButton, IonButtons, IonContent, IonFooter, IonHeader, IonIcon, IonInput, IonTitle, IonToolbar],
  template: `
  <ion-header><ion-toolbar><ion-buttons slot="start"><ion-back-button defaultHref="/messages" /></ion-buttons>
    <ion-title><div class="t">{{ name() }}</div>@if (sub()) { <div class="st">{{ sub() }}</div> }</ion-title>
    <ion-buttons slot="end">
      <!-- Coordinators: the other person's work so far (stage, reports, timeline) -->
      @if (other(); as o) { <ion-button (click)="openPerson(o)" [attr.aria-label]="t('Their work today')"><ion-icon slot="icon-only" name="person-circle" /></ion-button> }
      @if (calls.modes().length) { <ion-button (click)="call()" aria-label="Call"><ion-icon slot="icon-only" name="call" /></ion-button> }
    </ion-buttons>
  </ion-toolbar>
  </ion-header>
  <ion-content class="ion-padding" [scrollEvents]="true" (ionScroll)="onScroll($event)">
    @if (offline()) {
      <!-- no signal: what's saved on this phone, and it catches up by itself when the signal is back -->
      <div class="offline"><ion-icon name="cloud-offline" />@if (messages().length) { {{ t('No signal · showing messages saved on this phone') }} }
        @else { {{ t('No signal. Messages will show when you are back online.') }} }</div>
    }
    <!-- Like a chat app: opens at the first unread message (or the latest), older ones load as you scroll up -->
    @if (hasMore()) {
      <div class="older">@if (loadingOlder()) { <span>{{ t('Loading…') }}</span> } @else { <button class="lnk" (click)="loadOlder()">{{ t('Earlier messages') }}</button> }</div>
    }
    <!-- Messages, and in a direct chat the calls, call requests and reports (coordinators) in the same timeline -->
    @for (r of rows(); track r.key; let i = $index) {
      @if (dayBreak(i)) { <div class="day"><span>{{ day(r.at) }}</span></div> }
      @if (r.m && r.m.id === firstUnread()) {
        <div class="unread-line" id="first-unread"><span>{{ unreadCount() }} {{ t(unreadCount() === 1 ? 'unread message' : 'unread messages') }}</span></div>
      }
      @if (r.m; as m) {
        <div class="msg" [class.mine]="m.sender_id === me" [class.card]="(m.kind === 'poll' && polls()[m.id]) || (m.kind === 'task' && tasks()[m.id])">
          <!-- who wrote it: in groups and case chats (a direct chat is one person: no name, like the Room) -->
          @if (m.sender_id !== me && !direct()) { <div class="who">{{ names()[m.sender_id] ?? '' }}</div> }
          @if (m.kind === 'poll' && polls()[m.id]; as p) {
            <!-- A poll from whoever leads the team: tap an answer (tap again to change it) -->
            <div class="card-h"><ion-icon name="stats-chart" /> {{ t('Poll') }}@if (p.closed) { · {{ t('closed') }} }</div>
            <b class="q">{{ p.question }}</b>
            @if (p.multi && !p.closed) { <small class="hint">{{ t('You can choose more than one') }}</small> }
            @for (o of p.options; track $index; let i = $index) {
              <button class="opt" [class.chosen]="p.mine.includes(i)" [disabled]="p.closed || busy()" (click)="vote(p, i)">
                <span class="bar" [style.width.%]="p.voters ? (p.counts[i] * 100 / p.voters) : 0"></span>
                <span class="ol">@if (p.mine.includes(i)) { <ion-icon name="checkmark-circle" /> } {{ o }}</span><span class="oc">{{ p.counts[i] }}</span>
              </button>
            }
            <small class="hint">{{ p.voters }} {{ t(p.voters === 1 ? 'answer' : 'answers') }}</small>
            @if (p.answers) {
              <div class="lead-row">
                <button class="lnk" (click)="toggle(p.id)">{{ t(open()[p.id] ? 'Hide who answered' : 'See who answered') }}</button>
                @if (!p.closed) { <button class="lnk" (click)="closePoll(p)">{{ t('Close poll') }}</button> }
              </div>
              @if (open()[p.id]) { @for (a of p.answers; track a.name) { <small class="who-line">{{ a.name }}: {{ answerText(p, a.choices) }}</small> } }
            }
          } @else if (m.kind === 'task' && tasks()[m.id]; as k) {
            <!-- A task for the whole team: everyone says how far they are -->
            <div class="card-h"><ion-icon name="clipboard" /> {{ t('Team task') }}</div>
            <b class="q">{{ k.title }}</b>
            @if (k.body) { <div class="tb">{{ k.body }}</div> }
            <div class="prog"><span [style.width.%]="k.percent"></span></div>
            <small class="hint">{{ k.percent }}% · {{ k.done }} {{ t('of') }} {{ k.total }} {{ t('done') }}@if (k.started) { · {{ k.started }} {{ t('started') }} }</small>
            @if (k.mine; as my) {
              <div class="steps">
                <span class="sl">{{ t('Me') }}:</span>
                @for (s of steps; track s) {
                  <button [class.on]="(my.progress ?? 0) >= s" [disabled]="busy()" (click)="setProgress(k, s)">{{ s === 100 ? t('Done') : s + '%' }}</button>
                }
              </div>
              <button class="lnk" (click)="openTask(my.taskId)">{{ t('Open the task') }}</button>
            }
            @if (k.people) {
              <button class="lnk" (click)="toggle(k.id)">{{ t(open()[k.id] ? 'Hide the team' : 'See each person') }}</button>
              @if (open()[k.id]) {
                @for (x of k.people; track x.name) {
                  <small class="who-line">{{ x.name }}: {{ x.status === 'done' ? t('Done') : x.progress ? x.progress + '%' : t('Not started') }}@if (x.note) { · “{{ x.note }}” }</small>
                }
              }
            }
          } @else if (m.media_path && m.kind === 'voice') {
            <!-- A voice note (e.g. a voice message from the coordinator or the room): tap to play -->
            <!-- like the Room's: ▶/⏸, a bar that fills as it plays, and how long (counting while it plays) -->
            <button class="vnote" (click)="play(m)" [attr.aria-label]="t(playing() === m.id ? 'Pause' : 'Play voice message')">
              <ion-icon [name]="loading() === m.id ? 'hourglass' : playing() === m.id ? 'pause-circle' : 'play-circle'" />
              <span class="vbar" aria-hidden="true"><span [style.width.%]="playing() === m.id ? progress() : 0"></span></span>
              <span class="vtime">{{ noteTime(m.id) }}</span></button>
            @if (m.body) { <div>{{ m.body }}</div> }
          } @else {
            @if (m.body) { {{ m.body }} }
            <!-- photos and videos show in the chat (loaded by themselves); a photo opens full screen -->
            @if (m.media_path) {
              @if (pics()[m.id]; as url) {
                @if (m.kind === 'video') { <video class="vid" [src]="url" controls playsinline preload="metadata"></video> }
                @else { <button class="pic" (click)="big.set(url)" [attr.aria-label]="t('Show the photo')"><img [src]="url" alt="" /></button> }
              } @else { <div class="pic loading" aria-hidden="true"><ion-icon [name]="m.kind === 'video' ? 'videocam' : 'image'" /></div> }
            }
          }
          <div class="when">{{ time(m.created_at) }}
            @if (m.sender_id === me && m.kind !== 'system') {
              <!-- ✓ saved · ✓✓ reached their app · blue ✓✓ read (a direct chat; a group shows ✓) -->
              @switch (tickOf(m)) {
                @case ('read') { <ion-icon class="tk read" name="checkmark-done" [attr.aria-label]="t('Read')" /> }
                @case ('delivered') { <ion-icon class="tk" name="checkmark-done" [attr.aria-label]="t('Delivered')" /> }
                @default { <ion-icon class="tk" name="checkmark" [attr.aria-label]="t('Sent')" /> }
              }
            }</div>
        </div>
      } @else if (r.e; as e) {
        <button class="log" [class]="'log ' + e.tone" [class.link]="!!e.link" (click)="openLog(e.link)">
          @if (e.call; as k) { <app-call-glyph [way]="k.way" [missed]="k.missed" [size]="18" /> } @else { <ion-icon [name]="e.icon" /> }
          <span><b>{{ t(e.text) }}</b>@if (e.sub) { <small> · {{ e.sub }}</small> }</span><small class="lt">{{ time(r.at) }}</small>
          @if (e.link) { <ion-icon name="chevron-forward" class="go" /> }
        </button>
      }
    }
    @for (q of queued(); track q.id) {
      <!-- mine on its way: like a sent message, with 🕓 until the server has it (✓), or ⚠ to try again -->
      <div class="msg mine">@if (q.payload['kind'] === 'photo' && localPic(q); as url) { <button class="pic" (click)="big.set(url)"><img [src]="url" alt="" /></button> }
        @else { {{ q.payload['kind'] === 'voice' ? '🎤 ' + t('Voice note') : q.payload['kind'] === 'photo' ? '📷 ' + t('Photo') : q.payload['body'] }} }
        <div class="when">{{ time(isoOf(q.createdAt)) }}
          @if (q.status === 'failed') { <button class="tk fail" (click)="outbox.retry(q)" [attr.aria-label]="t('Not sent. Tap to try again')"><ion-icon name="alert-circle" /> {{ t('Not sent. Tap to try again') }}</button> }
          @else if (q.status === 'sent') { <ion-icon class="tk" name="checkmark" [attr.aria-label]="t('Sent')" /> }
          @else { <ion-icon class="tk" name="time-outline" [attr.aria-label]="t('Sending')" /> }
        </div></div>
    }
    @if (!atBottom()) {
      <!-- back to the latest (with how many came in while reading higher up) -->
      <button slot="fixed" class="tobottom" (click)="toBottom(true)" [attr.aria-label]="t('Latest messages')">
        @if (newBelow()) { <b>{{ newBelow() }}</b> }<ion-icon name="chevron-down" /></button>
    }
    @if (big(); as url) {
      <button class="viewer" (click)="big.set(null)" [attr.aria-label]="t('Close')"><img [src]="url" alt="" /></button>
      <!-- kept inside the app; this puts it in the phone's own photos on purpose -->
      <button class="savepic" (click)="savePic(url)"><ion-icon name="download-outline" /> {{ t('Save to phone') }}</button>
    }
  </ion-content>
  <ion-footer>
    @if (composing(); as c) {
      <!-- The team's leader: ask a poll or give everyone a task -->
      <div class="compose">
        <div class="tabs">
          <button [class.on]="c === 'poll'" (click)="composing.set('poll')"><ion-icon name="stats-chart" /> {{ t('Poll') }}</button>
          <button [class.on]="c === 'task'" (click)="composing.set('task')"><ion-icon name="clipboard" /> {{ t('Team task') }}</button>
          <span class="sp"></span><button class="x" (click)="composing.set(null)" [attr.aria-label]="t('Cancel')"><ion-icon name="close" /></button>
        </div>
        @if (c === 'poll') {
          <input [(ngModel)]="pq" [placeholder]="t('Question')" maxlength="300" />
          @for (o of po; track $index; let i = $index) {
            <div class="orow"><input [(ngModel)]="po[i]" [placeholder]="t('Answer') + ' ' + (i + 1)" maxlength="100" />
              @if (po.length > 2) { <button class="x" (click)="po.splice(i, 1)" [attr.aria-label]="t('Remove')"><ion-icon name="close" /></button> }</div>
          }
          @if (po.length < 8) { <button class="lnk" (click)="po.push('')">+ {{ t('Add an answer') }}</button> }
          <label class="chk"><input type="checkbox" [(ngModel)]="pm" /> {{ t('Allow more than one answer') }}</label>
          <button class="go" [disabled]="busy()" (click)="sendPoll()">{{ t('Ask the team') }}</button>
        } @else {
          <input [(ngModel)]="kt" [placeholder]="t('What should everyone do?')" maxlength="120" />
          <textarea [(ngModel)]="kb" [placeholder]="t('Details (optional)')" rows="2" maxlength="1000"></textarea>
          <small class="hint">{{ t('Everyone in the team below you gets it on their Tasks tab and says how far they are.') }}</small>
          <button class="go" [disabled]="busy()" (click)="sendTask()">{{ t('Give the team this task') }}</button>
        }
      </div>
    }
    @if (recording()) {
      <!-- Recording a voice note: the bin throws it away, the arrow sends it -->
      <ion-toolbar class="recbar">
        <ion-buttons slot="start"><ion-button (click)="cancelNote()" [attr.aria-label]="t('Delete')"><ion-icon slot="icon-only" name="trash" /></ion-button></ion-buttons>
        <div class="rec"><span class="rdot" aria-hidden="true"></span><b>{{ recClock() }}</b><span class="rhint">{{ t('Recording… up to 2 minutes') }}</span></div>
        <ion-buttons slot="end"><ion-button class="sendnote" (click)="sendNote()" [attr.aria-label]="t('Send')"><ion-icon slot="icon-only" name="send" /></ion-button></ion-buttons>
      </ion-toolbar>
    } @else {
    <ion-toolbar>
    <ion-buttons slot="start">
      @if (lead()) { <ion-button (click)="composing.set(composing() ? null : 'poll')" [attr.aria-label]="t('Poll or team task')"><ion-icon slot="icon-only" name="add-circle" /></ion-button> }
      <ion-button (click)="photo()"><ion-icon slot="icon-only" name="camera" /></ion-button></ion-buttons>
    <ion-input [(ngModel)]="draft" placeholder="Message" (keyup.enter)="send()" aria-label="Message" />
    <ion-buttons slot="end">
      @if (draft.trim()) { <ion-button (click)="send()" [attr.aria-label]="t('Send')"><ion-icon slot="icon-only" name="send" /></ion-button> }
      @else { <ion-button class="micbtn" (click)="startNote()" [attr.aria-label]="t('Record a voice note')"><ion-icon slot="icon-only" name="mic" /></ion-button> }
    </ion-buttons>
  </ion-toolbar>
    }
  </ion-footer>`,
  styles: `.recbar { --background: #fff5f5; } .rec { display: flex; align-items: center; gap: 8px; padding: 0 4px; font-size: 15px; }
    .rdot { width: 10px; height: 10px; border-radius: 50%; background: var(--r-urgent); animation: rp 1s infinite; } @keyframes rp { 50% { opacity: .2; } }
    .rec b { font-variant-numeric: tabular-nums; } .rhint { color: var(--r-muted); font-size: 13px; }
    .micbtn { --color: var(--ion-color-primary); } .sendnote { --color: var(--ion-color-primary); }
    .t { font-size: 17px; line-height: 1.2; overflow: hidden; text-overflow: ellipsis; }
    .st { font-size: 12px; font-weight: 400; opacity: .85; overflow: hidden; text-overflow: ellipsis; }
    .msg { background: #fff; border: 1px solid var(--r-line); border-radius: 18px 18px 18px 6px; padding: 9px 13px; margin: 6px 0; max-width: 82%; font-size: 15px; }
    /* mine: light green with dark text, like the Room's (and a chat app's) */
    .msg.mine { margin-left: auto; background: #dff3ef; color: var(--r-ink, #14171f); border-color: #c4e6df; border-radius: 18px 18px 6px 18px; }
    .msg.mine .when { color: var(--ion-color-medium); display: flex; align-items: center; justify-content: flex-end; gap: 3px; }
    /* ticks: grey ✓ / ✓✓, blue ✓✓ when read */
    .tk { font-size: 15px; color: var(--ion-color-medium); } .tk.read { color: #2b8be6; }
    button.tk.fail { border: 1px solid #f5c2bd; background: #fff; color: #b42318; border-radius: 8px; padding: 1px 6px; font: inherit; font-size: 11.5px; font-weight: 700; display: inline-flex; align-items: center; gap: 3px; } .who { font-size: 12px; font-weight: 600; }
    .when { font-size: 11px; color: var(--ion-color-medium); text-align: right; }
    .media { display: flex; align-items: center; gap: 8px; border: 0; background: rgba(0,0,0,.06); color: inherit; font: inherit; font-weight: 600;
      border-radius: 12px; padding: 8px 12px; margin: 2px 0; min-width: 170px; text-align: left; }
    .msg.mine .media { background: rgba(15, 118, 110, .08); }
    /* a photo or video in a bubble; a photo opens full screen */
    .pic { display: block; border: 0; padding: 0; margin: 2px 0; border-radius: 12px; overflow: hidden; background: #eef1f4; width: 230px; max-width: 100%; }
    .pic img { display: block; width: 100%; max-height: 300px; object-fit: cover; }
    .pic.loading { height: 170px; display: grid; place-items: center; } .pic.loading ion-icon { font-size: 30px; color: var(--ion-color-medium); }
    .vid { display: block; width: 240px; max-width: 100%; max-height: 300px; border-radius: 12px; background: #000; margin: 2px 0; }
    .viewer { position: fixed; inset: 0; z-index: 1000; background: rgba(0,0,0,.92); border: 0; padding: 0; display: grid; place-items: center; }
    .viewer img { max-width: 100%; max-height: 100%; }
    .savepic { position: fixed; z-index: 1001; left: 50%; bottom: calc(24px + env(safe-area-inset-bottom)); transform: translateX(-50%); display: flex;
      align-items: center; gap: 6px; border: 0; border-radius: 99px; padding: 11px 18px; background: rgba(255,255,255,.95); color: #14171f; font: inherit; font-weight: 700; }
    /* a voice note: like the Room's */
    .vnote { display: flex; align-items: center; gap: 8px; width: 220px; max-width: 100%; border: 0; background: none; padding: 2px 0; font: inherit; color: inherit; }
    .vnote ion-icon { font-size: 36px; color: var(--r-accent, #0f766e); flex: none; }
    .vbar { flex: 1; height: 4px; border-radius: 2px; background: rgba(15, 23, 42, .15); overflow: hidden; } .vbar span { display: block; height: 100%; background: var(--r-accent, #0f766e); }
    .vtime { font-size: 12px; color: var(--ion-color-medium); font-variant-numeric: tabular-nums; min-width: 34px; text-align: right; } .media ion-icon { font-size: 26px; flex: none; }
    /* calls and other events: a small line in the middle, like the Room's (and a chat app's call log) */
    .log { display: flex; align-items: center; gap: 8px; width: fit-content; max-width: 92%; margin: 8px auto; padding: 5px 12px;
      border: 1px solid var(--r-line, #e2e8f0); border-radius: 18px; background: #fff; font: inherit; font-size: 13px; text-align: left; color: var(--r-ink); }
    .log > ion-icon { font-size: 18px; flex: none; } .log span { min-width: 0; } .log b { font-weight: 700; }
    .log small { color: var(--r-muted); font-size: 12px; } .log .lt { flex: none; margin-left: 2px; } .log .go { font-size: 16px; color: var(--r-muted); }
    .log.green > ion-icon { color: #16a34a; } .log.red > ion-icon { color: var(--r-urgent); } .log.blue > ion-icon { color: var(--r-blue); }
    .msg.card { max-width: 92%; width: 92%; background: #fff; color: var(--r-ink); border-color: var(--r-line); }
    .msg.card .when { color: var(--ion-color-medium); }
    .card-h { display: flex; align-items: center; gap: 6px; font-size: 12px; font-weight: 700; color: var(--r-muted); text-transform: uppercase; letter-spacing: .03em; }
    .q { display: block; margin: 4px 0 6px; font-size: 15.5px; } .tb { font-size: 14px; margin-bottom: 6px; white-space: pre-line; }
    .hint { display: block; color: var(--r-muted); font-size: 12px; margin: 4px 0; }
    .opt { position: relative; display: flex; align-items: center; width: 100%; margin: 5px 0; padding: 10px 12px; border: 1px solid var(--r-line);
      border-radius: 12px; background: #fff; font: inherit; font-size: 14.5px; color: var(--r-ink); overflow: hidden; text-align: left; }
    .opt.chosen { border-color: var(--r-accent); font-weight: 700; }
    .opt .bar { position: absolute; left: 0; top: 0; bottom: 0; background: rgba(15, 118, 110, .12); }
    .opt .ol { position: relative; flex: 1; display: flex; align-items: center; gap: 6px; } .opt .oc { position: relative; font-weight: 700; }
    .opt ion-icon { color: var(--r-accent); font-size: 18px; }
    .prog { height: 8px; border-radius: 99px; background: #eef1f4; overflow: hidden; margin: 6px 0 2px; }
    .prog span { display: block; height: 100%; background: #16a34a; border-radius: 99px; }
    .steps { display: flex; align-items: center; gap: 6px; margin: 8px 0 4px; flex-wrap: wrap; } .steps .sl { font-size: 13px; font-weight: 700; }
    .steps button { border: 1px solid var(--r-line); background: #fff; border-radius: 99px; padding: 6px 11px; font: inherit; font-size: 13px; font-weight: 700; color: var(--r-ink); }
    .steps button.on { background: #16a34a; border-color: #16a34a; color: #fff; }
    .lnk { border: 0; background: none; padding: 4px 0; font: inherit; font-size: 13px; font-weight: 700; color: var(--r-accent); margin-right: 14px; }
    .lead-row { display: flex; flex-wrap: wrap; } .who-line { display: block; font-size: 13px; color: var(--r-ink-2); padding: 2px 0; }
    .compose { padding: 10px 12px; border-top: 1px solid var(--r-line); background: #fff; display: flex; flex-direction: column; gap: 8px; }
    .compose .tabs { display: flex; gap: 6px; align-items: center; } .compose .sp { flex: 1; }
    .compose .tabs button { display: flex; align-items: center; gap: 5px; border: 1px solid var(--r-line); background: #fff; border-radius: 99px; padding: 6px 12px; font: inherit; font-size: 13px; font-weight: 700; color: var(--r-ink); }
    .compose .tabs button.on { background: var(--r-accent); border-color: var(--r-accent); color: #fff; }
    .compose input:not([type=checkbox]), .compose textarea { width: 100%; box-sizing: border-box; padding: 10px 12px; border: 1px solid var(--r-line); border-radius: 12px; font: inherit; font-size: 15px; }
    .compose .orow { display: flex; gap: 6px; align-items: center; }
    .compose .x { border: 0; background: none; font-size: 20px; color: var(--r-muted); display: grid; place-items: center; padding: 4px; }
    .compose .chk { display: flex; align-items: center; gap: 8px; font-size: 14px; }
    .compose .go { border: 0; border-radius: 14px; padding: 12px; background: var(--r-accent); color: #fff; font: inherit; font-weight: 800; font-size: 15px; }
    .log.orange > ion-icon { color: var(--r-high); } .log.red b { color: #b42318; }
    .offline { position: sticky; top: 0; z-index: 2; display: flex; align-items: center; justify-content: center; gap: 6px; margin: -4px -4px 8px; padding: 6px 10px; border-radius: 10px;
      background: #fff7e6; color: #8a5a00; font-size: 12.5px; font-weight: 600; } .offline ion-icon { font-size: 16px; flex: none; }
    .older { text-align: center; padding: 4px 0 8px; font-size: 13px; color: var(--r-muted); } .older .lnk { margin: 0; }
    .day { text-align: center; margin: 12px 0 6px; } .day span { display: inline-block; background: #eef1f4; color: var(--r-ink-2, #475569);
      font-size: 12px; font-weight: 700; padding: 3px 10px; border-radius: 8px; }
    .unread-line { text-align: center; margin: 10px -16px; padding: 4px 0; background: rgba(15, 118, 110, .08); }
    .unread-line span { font-size: 12.5px; font-weight: 700; color: var(--r-accent, #0f766e); }
    .tobottom { position: absolute; right: 14px; bottom: 14px; width: 42px; height: 42px; border-radius: 50%; border: 1px solid var(--r-line);
      background: #fff; box-shadow: 0 2px 8px rgba(15, 23, 42, .18); display: grid; place-items: center; color: var(--r-ink-2, #475569); padding: 0; }
    .tobottom ion-icon { font-size: 22px; }
    .tobottom b { position: absolute; top: -6px; right: -4px; min-width: 20px; height: 20px; border-radius: 10px; background: var(--r-accent, #0f766e);
      color: #fff; font-size: 11px; display: grid; place-items: center; padding: 0 5px; }`,
})
export default class ChatPage implements OnDestroy {
  id = input.required<string>();
  private api = inject(Api);
  outbox = inject(Outbox);
  private ui = inject(Ui);
  calls = inject(Calls);
  me = this.api.me()!.id;
  name = signal('');
  sub = signal('');
  t = inject(I18n).t;
  private router = inject(Router);
  /** In a direct chat, the other person (coordinators can open their work page) */
  other = signal<string | null>(null);
  messages = signal<any[]>([]);
  /** a chat with one person */
  direct = signal(false);
  /** The other person's side of a direct chat: when their app got my messages, and when they read them */
  receipts = signal<{ delivered_at: string | null; read_at: string | null } | null>(null);
  tickOf(m: { created_at: string }): 'sent' | 'delivered' | 'read' {
    const r = this.receipts(), at = new Date(m.created_at).getTime();
    if (r?.read_at && new Date(r.read_at).getTime() >= at) return 'read';
    if (r?.delivered_at && new Date(r.delivered_at).getTime() >= at) return 'delivered';
    return 'sent';
  }
  isoOf(ms: number) { return new Date(ms).toISOString(); }
  async loadReceipts(id: string) {
    const r = await this.api.get<{ delivered_at: string | null; read_at: string | null } | null>(`/channels/${id}/receipts`).catch(() => undefined);
    if (r !== undefined && this.id() === id) this.receipts.set(r);
  }
  names = signal<Record<string, string>>({});
  /** Calls, call requests and (for coordinators) reports with the other person, shown between the messages */
  logs = signal<{ at: string; e: LogEntry }[]>([]);
  /**
   * Mine not on the list yet: waiting, sending, or sent but the list not reloaded yet (so a message never
   * disappears between sending and the reload; it goes once the list has it).
   */
  queued = computed(() => {
    const have = new Set(this.messages().map((m) => m.client_id).filter(Boolean));
    return this.outbox.items().filter((i) => i.kind === 'message' && i.payload['channel'] === this.id() && !have.has(i.id)
      && (i.status !== 'sent' || Date.now() - i.createdAt < 10 * 60_000));
  });
  rows = computed(() => {
    const msgs = this.messages();
    // with older messages still to load, calls and requests before the first one shown wait for them (the timeline stays in order)
    const from = this.hasMore() && msgs.length ? msgs[0].created_at as string : '';
    return [
      ...msgs.map((m) => ({ key: 'm' + m.id, at: m.created_at as string, m, e: null as LogEntry | null })),
      ...this.logs().filter((l) => l.at >= from).map((l, i) => ({ key: 'l' + l.at + i, at: l.at, m: null, e: l.e })),
    ].sort((a, b) => a.at.localeCompare(b.at));
  });
  /** More messages before the first one shown (they load a page at a time as you scroll up) */
  hasMore = signal(false);
  loadingOlder = signal(false);
  /** The first message that was new when the chat opened, and how many were (the "N unread messages" line) */
  firstUnread = signal<string | null>(null);
  unreadCount = signal(0);
  /** Scrolled to the end; otherwise new messages are counted on the ↓ button instead of moving the screen */
  atBottom = signal(true);
  newBelow = signal(0);
  private content = viewChild(IonContent);
  private store = inject(ChatStore);
  private album = inject(PhotoAlbum);
  /** the server couldn't be reached: showing what's saved on the phone */
  offline = signal(false);
  /** the chat whose saved copy is on screen (before the server answers) */
  private saved: string | null = null;
  /** this chat's first load (it decides where the chat opens) */
  private opened: string | null = null;
  private newerTimer: any;
  dayBreak(i: number) { const r = this.rows(); return i === 0 || new Date(r[i].at).toDateString() !== new Date(r[i - 1].at).toDateString(); }
  day(at: string) {
    const d = new Date(at), today = new Date(), y = new Date(Date.now() - 86_400_000);
    if (d.toDateString() === today.toDateString()) return this.t('Today');
    if (d.toDateString() === y.toDateString()) return this.t('Yesterday');
    return d.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });
  }
  draft = '';
  /** Team chats: whether I lead it, and the poll and team task cards */
  lead = signal(false);
  polls = signal<Record<string, PollCard>>({});
  tasks = signal<Record<string, TaskCard>>({});
  open = signal<Record<string, boolean>>({});
  busy = signal(false);
  composing = signal<'poll' | 'task' | null>(null);
  readonly steps = STEPS;
  pq = ''; po: string[] = ['', '']; pm = false; kt = ''; kb = '';
  private stopLive: () => void = () => undefined;
  private sentTimer: any;
  private unfollow: () => void = () => undefined;

  constructor() {
    // signal back after the server couldn't be reached: catch up
    effect(() => { if (this.outbox.online() && untracked(this.offline)) void this.load(untracked(this.id)); });
    // Sent from here but not on the list yet: reload once it has gone
    effect(() => {
      const missing = this.queued().some((i) => i.status === 'sent');
      if (missing) { clearTimeout(this.sentTimer); this.sentTimer = setTimeout(() => void this.newer(this.id()), 400); }
    });
    effect(() => {
      const id = this.id();
      untracked(() => { this.messages.set([]); this.logs.set([]); this.hasMore.set(false); this.firstUnread.set(null); this.unreadCount.set(0);
        this.newBelow.set(0); this.atBottom.set(true); this.opened = null; this.saved = null; this.offline.set(false); });
      void this.openChat(id);
      this.stopLive(); this.unfollow();
      this.unfollow = this.api.follow({ channel: id });
      this.stopLive = this.api.onChange((c) => {
        // the other person's app got, or read, this chat: my ticks turn (no reload)
        if (c.t === 'receipts') { if (c.channel_id === id && c.volunteer_id !== this.me) void this.loadReceipts(id); return; }
        // a new message: only what came after the last one here (a burst in a busy group is fetched once)
        if (c.t === 'messages' && c.channel_id === id) { clearTimeout(this.newerTimer); this.newerTimer = setTimeout(() => void this.newer(id), 250); return; }
        if ((c.t === 'calls' || c.t === 'callback_requests') && this.direct()) void this.load(id);
      }, ['messages', 'receipts', 'calls', 'callback_requests']);
    });
  }
  ngOnDestroy() { this.stopLive(); this.unfollow(); clearTimeout(this.sentTimer); clearTimeout(this.newerTimer); this.audio?.pause(); this.cancelNote(); this.urls.forEach((u) => URL.revokeObjectURL(u)); this.locals.forEach((u) => URL.revokeObjectURL(u)); }

  /** The voice note playing now (one at a time) */
  playing = signal<string | null>(null);
  private audio: HTMLAudioElement | null = null;
  private async mediaUrl(m: { id: string }) {
    return (await this.api.post<{ url: string }>('/media/view-url', { kind: 'message', id: m.id })).url;
  }
  loading = signal<string | null>(null);
  progress = signal(0);
  /** each note's length once known (shown as 0:07), and where the one playing is */
  private lens = signal(new Map<string, number>());
  private clock = signal(0);
  private urls = new Map<string, string>();
  noteTime(id: string) {
    this.clock();
    const t = this.playing() === id && this.audio ? this.audio.currentTime : this.lens().get(id);
    if (t == null || !Number.isFinite(t)) return '0:00';
    const s = Math.round(t); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }
  /** Play or pause a voice note (one at a time). Downloaded once, then played from the phone. */
  async play(m: { id: string }) {
    if (this.playing() === m.id) { this.audio?.pause(); this.playing.set(null); return; }
    this.audio?.pause(); this.playing.set(null);
    this.loading.set(m.id);
    try {
      let src = this.urls.get(m.id);
      if (!src) {
        const res = await fetch(await this.mediaUrl(m));
        if (!res.ok) throw new Error(this.t('Could not load the voice note. Try again.'));
        const blob = await res.blob();
        src = URL.createObjectURL(blob.type && blob.type !== 'application/octet-stream' ? blob : new Blob([blob], { type: 'audio/wav' }));
        this.urls.set(m.id, src);
      }
      const a = new Audio(src);
      this.audio = a;
      a.onloadedmetadata = () => this.lens.update((x) => new Map(x).set(m.id, a.duration));
      a.ontimeupdate = () => { this.progress.set(a.duration ? (a.currentTime / a.duration) * 100 : 0); this.clock.update((n) => n + 1); };
      a.onended = a.onerror = () => { if (this.playing() === m.id) this.playing.set(null); this.progress.set(0); };
      await a.play();
      this.playing.set(m.id);
    } catch (e) { this.playing.set(null); await this.ui.error(e); }
    finally { this.loading.set(null); }
  }
  /** Photos and videos in the chat: their addresses, fetched once each (the newest first) */
  pics = signal<Record<string, string>>({});
  big = signal<string | null>(null);
  private asked = new Set<string>();
  private async loadPics(list: any[]) {
    const want = list.filter((m) => m.media_path && (m.kind === 'photo' || m.kind === 'video') && !this.asked.has(m.id)).slice(-30).reverse();
    for (const m of want) {
      this.asked.add(m.id);
      // a photo taken on this phone: shown from the phone's copy (no download, and it shows with no signal)
      const kept = m.kind === 'photo' && m.client_id ? await this.album.get(m.client_id) : null;
      if (kept) { const u = URL.createObjectURL(kept.blob); this.locals.set('k' + m.id, u); this.pics.update((p) => ({ ...p, [m.id]: u })); continue; }
      const url = await this.mediaUrl(m).catch(() => null);
      if (url) this.pics.update((p) => ({ ...p, [m.id]: url }));
      else this.asked.delete(m.id);
    }
  }
  /** A photo on its way: shown from the phone at once */
  private locals = new Map<string, string>();
  localPic(q: { id: string; photo?: Blob | null }) {
    if (!q.photo) return null;
    let u = this.locals.get(q.id);
    if (!u) { u = URL.createObjectURL(q.photo); this.locals.set(q.id, u); }
    return u;
  }
  /** The photo open full screen, into the phone's own photos (the share sheet, or a download) */
  async savePic(url: string) {
    try {
      const blob = await (await fetch(url)).blob();
      const r = await saveToPhone(blob, `rumfa-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.jpg`);
      if (r === 'downloaded') await this.ui.toast(this.t('Saved to your downloads'), 'medium');
    } catch { await this.ui.error(this.t('Could not save the photo. Try again with signal.')); }
  }
  async view(m: { id: string }) {
    try { window.open(await this.mediaUrl(m), '_blank'); } catch (e) { await this.ui.error(e); }
  }

  /** Opening a chat: what's saved on the phone at once, then the server's latest (which replaces it) */
  private async openChat(id: string) {
    const [h, kept] = await Promise.all([this.store.header(id), this.store.latest(id, PAGE)]);
    if (this.id() === id && this.opened !== id && (h || kept.length)) {
      this.saved = id;
      if (h) this.showHeader(h);
      this.messages.set(kept);
      this.hasMore.set(kept.length >= PAGE || !!h?.has_more);
      this.addNames(kept);
      void this.loadPics(kept);
      this.afterRender(() => void this.toBottom(false));
    }
    await this.load(id);
  }

  /** The chat: its latest page (or from the first unread message), with the call log and cards. Older pages already shown stay. */
  async load(id: string) {
    const d = await this.api.get<ChatHeader & { messages: any[]; first_unread?: string | null; unread?: number }>(`/channels/${id}`).catch(() => null);
    if (this.id() !== id) return;
    if (!d) { this.offline.set(true); return; }
    this.offline.set(false);
    const first = this.opened !== id;
    this.opened = id;
    const wasBottom = this.atBottom();
    if (first) {
      // what was shown from the phone joins up with the server's page, unless messages came in between (then the server's page alone)
      const newest = this.saved === id ? this.messages().at(-1) : null;
      if (newest && (!d.has_more || d.messages.some((m) => m.id === newest.id))) { this.merge(d.messages); this.hasMore.set(this.hasMore() || !!d.has_more); }
      else { this.messages.set(d.messages); this.hasMore.set(!!d.has_more); }
      this.firstUnread.set(d.first_unread ?? null); this.unreadCount.set(d.unread ?? 0);
    } else this.merge(d.messages);
    this.showHeader(d);
    void this.loadPics(d.messages);
    this.addNames(d.messages);
    // saved for next time, and for no signal
    void this.store.put(id, d.messages);
    void this.store.saveHeader(id, { channel: d.channel, person: d.person, calls: d.calls, requests: d.requests, lead: d.lead, polls: d.polls,
      tasks: d.tasks, receipts: d.receipts, has_more: d.has_more });
    // opening: at the first unread message (a little of what came before above it), else at the latest; not if they've scrolled already
    if (first && wasBottom) this.afterRender(() => d.first_unread ? this.toUnread() : this.toBottom(false));
    else if (wasBottom) this.afterRender(() => this.toBottom(false));
  }

  /** The chat's title, cards, ticks and (a direct chat) the call log: from the server, or saved */
  private showHeader(d: ChatHeader) {
    this.receipts.set(d.receipts ?? null);
    // Same naming as the conversation list: the place, problem or person first, code last
    this.name.set(channelTitle(d.channel, this.t));
    this.sub.set(channelSubtitle(d.channel, this.t));
    this.lead.set(!!d.lead);
    this.polls.update((p) => ({ ...p, ...(d.polls ?? {}) }));
    this.tasks.update((k) => ({ ...k, ...(d.tasks ?? {}) }));
    this.direct.set(d.channel.kind === 'direct');
    if (d.channel.kind === 'direct') {
      const other: string | null = d.person?.id ?? null;
      if (other && this.api.isCoordinator()) this.other.set(other);
      void this.loadLogs(other, d.calls ?? [], d.requests ?? []);
    }
  }

  /** New messages while the chat is open: only those after the last one here (and they are read, as they are on screen) */
  async newer(id: string) {
    const last = this.messages().at(-1);
    if (!last) { await this.load(id); return; }
    const d = await this.api.get<{ messages: any[]; has_more: boolean; polls?: Record<string, PollCard>; tasks?: Record<string, TaskCard> }>(
      `/channels/${id}/messages`, { after: last.id }).catch(() => null);
    if (!d || this.id() !== id) return;
    // a long gap (the phone slept): load the latest page fresh
    if (d.has_more) { this.opened = null; this.saved = null; await this.load(id); return; }
    if (!d.messages.length) return;
    void this.store.put(id, d.messages);
    const wasBottom = this.atBottom();
    this.merge(d.messages);
    this.polls.update((p) => ({ ...p, ...(d.polls ?? {}) }));
    this.tasks.update((k) => ({ ...k, ...(d.tasks ?? {}) }));
    this.addNames(d.messages);
    void this.loadPics(d.messages);
    const mineOnly = d.messages.every((m) => m.sender_id === this.me);
    if (wasBottom || mineOnly) this.afterRender(() => this.toBottom(true));
    else this.newBelow.update((n) => n + d.messages.filter((m) => m.sender_id !== this.me).length);
  }

  /**
   * Scrolling up: the page before the first message shown, keeping the screen where it was. From the server when there's
   * signal (and saved), else from what's saved on the phone.
   */
  async loadOlder() {
    const id = this.id(), first = this.messages()[0];
    if (!first || !this.hasMore() || this.loadingOlder()) return;
    this.loadingOlder.set(true);
    try {
      const d = this.outbox.online() ? await this.api.get<{ messages: any[]; has_more: boolean; polls?: Record<string, PollCard>; tasks?: Record<string, TaskCard> }>(
        `/channels/${id}/messages`, { before: first.id }).catch(() => null) : null;
      const page = d ? d.messages : await this.store.older(id, first, PAGE);
      if (this.id() !== id) return;
      const el = await this.content()?.getScrollElement();
      const fromEnd = el ? el.scrollHeight - el.scrollTop : 0;
      this.merge(page);
      // with no signal, more only while the phone has older ones saved (scrolling up again online fetches the rest)
      this.hasMore.set(d ? d.has_more : page.length >= PAGE);
      if (d) {
        void this.store.put(id, d.messages);
        this.polls.update((p) => ({ ...p, ...(d.polls ?? {}) }));
        this.tasks.update((k) => ({ ...k, ...(d.tasks ?? {}) }));
      }
      this.addNames(page);
      void this.loadPics(page);
      // the same message stays under the finger: what was added above pushes the scroll down by its height
      this.afterRender(() => { if (el) el.scrollTop = el.scrollHeight - fromEnd; });
    } finally { this.loadingOlder.set(false); }
  }

  private merge(list: any[]) {
    if (!list.length) return;
    const byId = new Map(this.messages().map((m) => [m.id, m]));
    for (const m of list) byId.set(m.id, m);
    this.messages.set([...byId.values()].sort((a, b) => a.created_at === b.created_at ? (a.id < b.id ? -1 : 1) : a.created_at.localeCompare(b.created_at)));
  }
  private addNames(list: any[]) {
    const add = list.filter((m) => m.sender_id && !this.names()[m.sender_id]);
    if (add.length) this.names.update((n) => ({ ...n, ...Object.fromEntries(add.map((m) => [m.sender_id, m.sender_name ?? ''])) }));
  }

  // ---- where the chat is scrolled -------------------------------------------------------------------
  /** once the new rows are drawn */
  private afterRender(fn: () => void) { setTimeout(() => requestAnimationFrame(fn), 0); }
  async toBottom(smooth: boolean) {
    this.newBelow.set(0); this.atBottom.set(true);
    await this.content()?.scrollToBottom(smooth ? 250 : 0);
  }
  private async toUnread() {
    const el = await this.content()?.getScrollElement();
    const line = el?.querySelector('#first-unread') as HTMLElement | null;
    if (!el || !line) { await this.toBottom(false); return; }
    // the line near the top, with a little of what came before it showing above
    el.scrollTop = Math.max(0, line.offsetTop - 80);
    this.atBottom.set(el.scrollHeight - el.scrollTop - el.clientHeight < 120);
  }
  onScroll(ev: CustomEvent) {
    const top = (ev.detail as { scrollTop: number }).scrollTop;
    void this.content()?.getScrollElement().then((el) => {
      const bottom = el.scrollHeight - top - el.clientHeight < 120;
      if (bottom !== this.atBottom()) this.atBottom.set(bottom);
      if (bottom && this.newBelow()) this.newBelow.set(0);
    });
    // near the top: the page before (like a chat app, without a tap)
    if (top < 300 && this.hasMore() && !this.loadingOlder() && (this.opened === this.id() || this.saved === this.id())) void this.loadOlder();
  }

  /** The calls between us, their call requests, and (coordinators) what they reported today */
  private async loadLogs(other: string | null, calls: any[], requests: any[]) {
    const out: { at: string; e: LogEntry }[] = [];
    for (const c of calls) {
      const between = (c.caller_id === this.me && c.callee_id === other) || (c.caller_id === other && c.callee_id === this.me);
      if (!between) continue;
      const mine = c.caller_id === this.me;
      const ok = c.status === 'completed' || c.status === 'answered';
      const missed = ['no_answer', 'busy', 'failed'].includes(c.status);
      out.push({ at: c.started_at, e: {
        icon: ok ? 'call' : 'call-outline', tone: missed ? 'red' : 'green', call: { way: mine ? 'out' : 'in', missed },
        text: missed ? (mine ? 'Call not answered' : 'Missed call') : mine ? 'You called' : 'They called',
        sub: [c.route === 'inapp' ? this.t('app call') : c.route === 'phone' ? this.t('phone') : c.route, c.duration_s ? this.duration(c.duration_s) : '']
          .filter(Boolean).join(' · '), link: null } });
    }
    for (const r of requests) {
      out.push({ at: r.created_at, e: { icon: 'call', tone: 'blue', text: 'Asked to be called', sub: [r.reason, this.t(REQ[r.status] ?? r.status)].filter(Boolean).join(' · '), link: null } });
    }
    // Coordinators: their reports, SOS and IReV differences today, each opening the issue
    if (other && this.api.isCoordinator()) {
      const w = await this.api.get<{ timeline: { at: string; kind: string; text: string; detail: string | null; ref: string | null }[] }>(`/team/person/${other}`).catch(() => null);
      for (const e of w?.timeline ?? []) {
        if (!['report', 'sos', 'irev'].includes(e.kind) || (e.kind === 'irev' && !e.ref)) continue;
        out.push({ at: e.at, e: { icon: e.kind === 'sos' ? 'alert-circle' : 'warning', tone: e.kind === 'sos' ? 'red' : 'orange',
          text: e.kind === 'sos' ? 'SOS' : e.text, sub: e.detail, link: e.ref ? ['/issue', e.ref] : null } });
      }
    }
    this.logs.set(out);
  }
  toggle(id: string) { this.open.update((o) => ({ ...o, [id]: !o[id] })); }
  answerText(p: PollCard, choices: number[]) { return choices.map((i) => p.options[i]).join(', '); }
  openTask(id: string) { void this.router.navigate(['/task', id]); }

  /** Answer a poll: one answer replaces the last; with several allowed, tapping adds or removes */
  async vote(p: PollCard, i: number) {
    const choices = p.multi ? (p.mine.includes(i) ? p.mine.filter((x) => x !== i) : [...p.mine, i]) : [i];
    if (!choices.length) return;
    await this.busyRun(async () => {
      const card = await this.api.post<PollCard>(`/channels/${this.id()}/polls/${p.id}/vote`, { choices });
      this.polls.update((all) => Object.fromEntries(Object.entries(all).map(([k, v]) => [k, v.id === p.id ? card : v])));
    });
  }
  async closePoll(p: PollCard) {
    if (!(await this.ui.confirm('Close poll?', 'No more answers after this.', 'Close'))) return;
    await this.busyRun(async () => { await this.api.post(`/channels/${this.id()}/polls/${p.id}/close`, {}); await this.load(this.id()); });
  }
  async setProgress(k: TaskCard, percent: number) {
    const my = k.mine!;
    // Tapping the step you are on goes one back (a mistaken tap is easy to undo)
    const value = (my.progress ?? 0) === percent ? STEPS[STEPS.indexOf(percent) - 1] ?? 0 : percent;
    await this.busyRun(async () => { await this.api.post(`/tasks/${my.taskId}/progress`, { percent: value }); await this.load(this.id()); });
  }
  async sendPoll() {
    const question = this.pq.trim(), options = this.po.map((o) => o.trim()).filter(Boolean);
    if (question.length < 2 || options.length < 2) { await this.ui.error('Write the question and at least two answers'); return; }
    await this.busyRun(async () => {
      await this.api.post(`/channels/${this.id()}/polls`, { question, options, multi: this.pm, clientId: crypto.randomUUID() });
      this.pq = ''; this.po = ['', '']; this.pm = false; this.composing.set(null);
      await this.load(this.id());
    });
  }
  async sendTask() {
    const title = this.kt.trim();
    if (title.length < 2) { await this.ui.error('Write what everyone should do'); return; }
    await this.busyRun(async () => {
      await this.api.post(`/channels/${this.id()}/tasks`, { title, body: this.kb.trim() || undefined, clientId: crypto.randomUUID() });
      this.kt = ''; this.kb = ''; this.composing.set(null);
      await this.load(this.id());
    });
  }
  /** Polls and team tasks need the internet (the answers are counted as they come) */
  private async busyRun(fn: () => Promise<void>) {
    if (!this.outbox.online()) { await this.ui.error('No internet. Try again when you have signal.'); return; }
    this.busy.set(true);
    try { await fn(); } catch (e) { await this.ui.error(e); } finally { this.busy.set(false); }
  }

  openLog(link: string[] | null) { if (link) void this.router.navigate(link); }
  duration(s: number) { return s < 60 ? `${s}s` : `${Math.floor(s / 60)} min${s % 60 ? ` ${s % 60}s` : ''}`; }

  openPerson(id: string) { void this.router.navigate(['/person', id]); }
  time(t: string) { return new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); }

  async send() {
    const body = this.draft.trim();
    if (!body) return;
    this.draft = '';
    this.afterRender(() => void this.toBottom(true));
    await this.outbox.add('message', { channel: this.id(), body }, 'Message');
  }

  /** Phone someone in this chat: the other person in a direct chat, or pick from the people who wrote here. */
  async call() {
    if (!this.outbox.online()) { await this.ui.error('No internet. Call them from your contacts.'); return; }
    const people = await this.api.get<Callee[]>(`/channels/${this.id()}/people`).catch(async (e) => { await this.ui.error(e); return null; });
    if (people) await this.calls.fromChat(this.id(), people);
  }

  // ---- voice notes: recorded on the phone, sent through the outbox (so no signal loses nothing) ----
  recording = signal(false);
  private rec: WavRecorder | null = null;
  private recTimer: ReturnType<typeof setInterval> | null = null;
  private recSecs = signal(0);
  recClock = computed(() => `${Math.floor(this.recSecs() / 60)}:${String(this.recSecs() % 60).padStart(2, '0')}`);
  async startNote() {
    this.rec = new WavRecorder(16000);
    try { await this.rec.start(); } catch (e) { this.rec = null; await this.ui.error(e); return; }
    this.recording.set(true); this.recSecs.set(0);
    this.recTimer = setInterval(() => { const s = Math.floor(this.rec?.seconds ?? 0); this.recSecs.set(s); if (s >= 120) void this.sendNote(); }, 250);
  }
  private stopTimer() { if (this.recTimer) clearInterval(this.recTimer); this.recTimer = null; }
  cancelNote() { this.stopTimer(); this.rec?.cancel(); this.rec = null; this.recording.set(false); }
  async sendNote() {
    if (!this.rec || !this.recording()) return;
    this.stopTimer(); this.recording.set(false);
    const r = await this.rec.stop(); this.rec = null;
    if (r.seconds < 1) { await this.ui.toast('Too short: hold on and speak, then send', 'medium'); return; }
    await this.outbox.add('message', { channel: this.id(), kind: 'voice', body: null }, 'Voice note', r.blob);
  }

  async photo() {
    const p = await takePhoto();
    if (p) await this.outbox.add('message', { channel: this.id(), kind: 'photo', body: null }, 'Photo message', p.blob);
  }
}
