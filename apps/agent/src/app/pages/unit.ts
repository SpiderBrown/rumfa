import { Component, computed, effect, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router, RouterLink } from '@angular/router';
import { IonButton, IonContent, IonFab, IonIcon } from '@ionic/angular';
import { AppBar } from '../core/app-bar';
import { type UnitFigures, UNIT_FIGURE_ITEMS, figureFlags, usedBallots } from '@rumfa/shared';
import { Api } from '../core/api';
import { I18n } from '../core/i18n';
import { Ui } from '../core/ui';
import { Outbox } from '../core/outbox';
import { Checkin } from '../core/checkin';
import { CheckinFlow } from '../core/checkin-flow';
import { Checklist, DAY_STAGES, type ChecklistItem, type DayStage } from '../core/checklist';
import { DayJourney } from '../core/day';
import { IrevChecks } from '../core/irev-checks';
import { TASK_TYPES, Tasks, type FieldTask } from '../core/tasks';
import { LiveCount } from '../core/live-count';
import { ResultStatus, diffLines, type MyResult } from '../core/result-status';
import { type Stage, UnitFiguresService } from '../core/unit-figures';

const ITEM = Object.fromEntries(UNIT_FIGURE_ITEMS.map((i) => [i.key, i]));

/**
 * My polling unit: the whole day in INEC's order, one stage after another. Each stage holds what happens in it:
 * the checklist questions, the times, the figures to send and the pages to open, so nothing is asked after the
 * moment has passed. The current stage is open; earlier ones can be reopened and show what is still unanswered.
 */
@Component({
  selector: 'page-unit',
  imports: [FormsModule, RouterLink, AppBar, IonButton, IonContent, IonFab, IonIcon],
  template: `
  <app-bar [title]="t('Today')" [sub]="api.brand() + ' · ' + (api.me()?.area_code ?? '')" [sos]="api.atUnit()" />
  <ion-content [scrollEvents]="true" (ionScroll)="onScroll($event)">
    @if (!api.atUnit()) {
      <div class="empty"><ion-icon name="today" /><b>{{ t('No polling unit assigned to you') }}</b>
        <p>{{ t('Your coordinator assigns polling units. Use Chats to reach them.') }}</p></div>
    } @else {
    <!-- Where the day stands: the stage now, the next thing to do, and quick ways out -->
    <div class="hero">
      <div class="hero-top">
        <span class="eyebrow">{{ current() ? t('Now') : t('All done') }}</span>
        <span class="count">{{ doneStages() }} / {{ stages.length }} {{ t('stages') }}</span>
      </div>
      <b class="stage-now">{{ currentTitle() }}</b>
      <div class="segs">@for (s of stages; track s.id) { <i [class.done]="stageDone(s.id)" [class.now]="current() === s.id"></i> }</div>
      @if (nextStep(); as n) { <p class="next"><ion-icon name="arrow-forward" /> {{ n }}</p> }
      @if (turnout() !== null) {
        <div class="turn"><b>{{ pct(turnout()!) }}</b><span>{{ t('turnout so far') }} · {{ latest().accredited }} / {{ latest().registered }}</span></div>
      }
      @if (figs.pendingCount()) { <div class="wait"><ion-icon name="cloud-offline" /> {{ figs.pendingCount() }} {{ t('saved on phone, will send when there is signal') }}</div> }
    </div>

    <div class="quick">
      <button (click)="report()"><span class="ico orange"><ion-icon name="warning" /></span>{{ t('Report') }}</button>
      <button routerLink="/count" [disabled]="ci.required()"><span class="ico teal"><ion-icon name="speedometer" /></span>{{ t('Live count') }}</button>
      <button routerLink="/result" [disabled]="ci.required()"><span class="ico blue"><ion-icon name="document-text" /></span>{{ t('Result') }}</button>
      <button routerLink="/callback"><span class="ico grey"><ion-icon name="call" /></span>{{ t('Ask to be called') }}</button>
    </div>

    <!-- Tasks the situation room or my coordinator sent me -->
    @for (k of tasks.open(); track k.id) {
      <button class="card roomtask" (click)="openTask(k.id)">
        <span class="ico blue"><ion-icon [name]="taskIcon(k)" /></span>
        <span class="rt"><small>{{ t(k.kind === 'direct' ? 'Task from your coordinator' : k.kind === 'group' ? 'Task for your team' : 'Task from the room') }}@if (!k.seen_at) { · <b class="new">{{ t('New') }}</b> }</small><b>{{ k.title }}</b></span>
        <ion-icon name="chevron-forward" />
      </button>
    }

    <p class="section-title">{{ t('Your day') }}</p>
    @for (s of stages; track s.id; let i = $index) {
      <section class="step" [class.done]="stageDone(s.id)" [class.now]="current() === s.id" [class.locked]="locked(s.id)">
        <button class="head" (click)="toggle(s.id)">
          <span class="dot">@if (stageDone(s.id)) { <ion-icon name="checkmark" /> } @else if (locked(s.id)) { <ion-icon name="lock-closed" /> } @else { {{ i + 1 }} }</span>
          <span class="ht"><b>{{ t(s.title) }}</b><small>{{ summary(s.id) || t(s.when) }}</small></span>
          @if (current() === s.id && !stageDone(s.id)) { <span class="tag">{{ t('Now') }}</span> }
          @else if (left(s.id) && isBefore(s.id)) { <span class="tag left">{{ left(s.id) }} {{ t('left') }}</span> }
        </button>

        @if (isOpen(s.id)) {
          <div class="body">
            @if (locked(s.id)) { <p class="hint">{{ t('Check in first. It tells the situation room you are in place.') }}</p> }
            @else {
              @for (task of tasksOf(s.id); track $index) {
                @switch (task.kind) {
                  @case ('checkin') {
                    <div class="task" [class.ok]="ci.checkedIn() && !ci.onlyOutside()">
                      @if (ci.checkedIn()) {
                        <div class="q">{{ ci.onlyOutside() ? t('Checked in outside your area') : t('Checked in') }} · {{ time(ci.state().arrival ?? ci.state().first!) }}</div>
                        @if (arrivedNote()) { <div class="sub">{{ t(arrivedNote()) }}</div> }
                        @if (ci.onlyOutside()) { <ion-button size="small" (click)="checkIn()">{{ t('Check in again from your area') }}</ion-button> }
                      } @else {
                        <div class="q">{{ t('Check in when you reach your polling unit') }}</div>
                        <ion-button expand="block" (click)="checkIn()"><ion-icon slot="start" name="location-outline" />{{ t('Check in') }}</ion-button>
                      }
                    </div>
                  }
                  @case ('question') {
                    <div class="task" [class.ok]="cl.status(task.item) === 'done'" [class.bad]="cl.status(task.item) === 'problem'">
                      <div class="q">{{ t(task.item.text) }}</div>
                      @if (task.item.hint) { <div class="sub">{{ t(task.item.hint) }}</div> }
                      @if (task.item.kind === 'yesno') {
                        <div class="yn">
                          <button class="yes" [class.on]="answer(task.item) === 'yes'" (click)="setAnswer(task.item, 'yes')">{{ t('Yes') }}</button>
                          <button class="no" [class.on]="answer(task.item) === 'no'" (click)="setAnswer(task.item, 'no')">{{ t('No') }}</button>
                        </div>
                      } @else if (task.item.kind === 'time') {
                        @if (answer(task.item) && editing() !== task.item.code) {
                          <div class="timev"><b>{{ clock12(answer(task.item)) }}</b>
                            <button class="link" (click)="editing.set(task.item.code)">{{ t('Change') }}</button></div>
                        } @else {
                          <div class="timeset">
                            <button class="now" (click)="setAnswer(task.item, nowHHMM())">{{ t('Now') }} · {{ clock12(nowHHMM()) }}</button>
                            <input type="time" [value]="answer(task.item) ?? ''" (change)="setAnswer(task.item, $any($event.target).value)" [attr.aria-label]="t(task.item.text)" />
                          </div>
                          <div class="sub">{{ t('Tap Now, or set the time if you are recording it later.') }}</div>
                        }
                      }
                    </div>
                  }
                  @case ('figures') {
                    <div class="task" [class.ok]="figuresDone(task.stage)">
                      @for (k of task.fields; track k) {
                        <label class="field">
                          <span class="lbl"><span class="item">{{ t('Item') }} {{ item(k).item }}</span> {{ t(fieldLabel(task.stage, k)) }}</span>
                          <input type="number" inputmode="numeric" min="0" [ngModel]="draft[task.stage + k]" (ngModelChange)="setDraft(task.stage + k, $event)"
                            [placeholder]="placeholder(k)" />
                        </label>
                      }
                      @for (w of draftWarnings(task.stage, task.fields); track w.flag) { <p class="warn">⚠ {{ w.message }}</p> }
                      <ion-button expand="block" (click)="sendFigures(task.stage, task.fields)" [disabled]="!hasDraft(task.stage, task.fields)">{{ t('Send') }}</ion-button>
                      @if (figuresSentAt(task.stage); as at) { <div class="sub">{{ at }}</div> }
                    </div>
                  }
                  @case ('accreditation') {
                    <div class="task" [class.ok]="figs.accreditationUpdates().length">
                      <span class="lbl"><span class="item">{{ t('Item') }} 2</span> {{ t('Accredited so far') }}</span>
                      <!-- Counting happens on its own screen (like the live count), so nothing else here can be pressed by mistake -->
                      @if (latest().accredited != null) {
                        <div class="acc-now"><b>{{ latest().accredited }}</b>
                          @if (latest().registered) { <span>{{ t('of') }} {{ latest().registered }} {{ t('on register') }} · {{ pct(latest().accredited! / latest().registered!) }}</span> }</div>
                      }
                      <ion-button expand="block" routerLink="/accredited"><ion-icon slot="start" name="people" />{{ t('Count accredited voters') }}</ion-button>
                      <div class="sub">{{ t('Send as often as you can. The final number is sent at the close of poll.') }}</div>
                      @if (figs.accreditationUpdates().length) {
                        <div class="hist">
                          @for (u of accreditationLog(); track u.reported_at) {
                            <div><span>{{ time(u.reported_at) }}</span><b>{{ u.figures.accredited }}</b>
                              @if (latest().registered) { <span class="sub">{{ pct(u.figures.accredited! / latest().registered!) }}</span> }
                              <span class="sub">{{ figs.isPending(u) ? t('on phone') : t('sent') }}</span></div>
                          }
                        </div>
                      }
                    </div>
                  }
                  @case ('count') {
                    <div class="task" [class.ok]="countDone()">
                      <div class="q">{{ t('Tap each ballot as it is called') }}</div>
                      @if (lc.state(); as c) { @if (c.seq) { <div class="sub">{{ total() }} {{ t('ballots called') }}{{ c.done ? ' · ' + t('finished') : '' }}</div> } }
                      <ion-button expand="block" routerLink="/count"><ion-icon slot="start" name="speedometer" />{{ t('Open live count') }}</ion-button>
                    </div>
                  }
                  @case ('result') {
                    <div class="task" [class.ok]="resultSent()">
                      <div class="q">{{ t('The announced figures, the votes for each party and a photo of the signed sheet') }}</div>
                      <div class="sub">{{ resultSent() ? t('Result sent') : t('The figures you already sent are filled in for you.') }}</div>
                      @if (resultStatus.latest(); as r) {
                        <!-- What the server found when it checked the result (also sent as a notification) -->
                        <div class="outcome" [class.review]="r.review_needed" [class.wait]="!r.processed_at">
                          <ion-icon [name]="!r.processed_at ? 'time-outline' : r.review_needed ? 'alert-circle' : 'checkmark-circle'" />
                          <span>{{ r.processed_at ? r.outcome : t('Saved. Checking it now…') }}</span>
                        </div>
                        <!-- The reading of the sheet photo, seconds after it is saved: tell the agent while they still hold the sheet -->
                        @switch (r.sheet_status) {
                          @case ('reading') { <div class="outcome wait"><ion-icon name="time-outline" /><span>{{ t('Reading your sheet photo…') }}</span></div> }
                          @case ('matches') { <div class="outcome"><ion-icon name="checkmark-circle" /><span>{{ t('Sheet read: it matches the figures you sent.') }}</span></div> }
                          @case ('differs') {
                            @if (!r.review) {
                              <div class="check">
                                <b><ion-icon name="alert-circle" /> {{ t('The sheet photo seems to show different figures') }}</b>
                                <span class="hint">{{ t('Look at the signed sheet. If you typed a figure wrong, correct it. If the photo is unclear, take it again.') }}</span>
                                <div class="two">
                                  <ion-button size="small" routerLink="/result">{{ t('Correct my figures') }}</ion-button>
                                  <ion-button size="small" fill="outline" routerLink="/result" [queryParams]="{ photo: 1 }">{{ t('Take the photo again') }}</ion-button>
                                </div>
                              </div>
                            }
                          }
                          @case ('unreadable') {
                            <div class="check">
                              <b><ion-icon name="camera" /> {{ t('Your sheet photo could not be read clearly') }}</b>
                              <span class="hint">{{ t('Take it again: the whole sheet, flat, in good light, not blurred.') }}</span>
                              <ion-button size="small" routerLink="/result" [queryParams]="{ photo: 1 }">{{ t('Take the photo again') }}</ion-button>
                            </div>
                          }
                          @case ('wrong_unit') {
                            <div class="check">
                              <b><ion-icon name="alert-circle" /> {{ t('This photo shows another unit\'s sheet') }}</b>
                              <span class="hint">{{ t('Take a photo of your own unit\'s signed sheet.') }}</span>
                              <ion-button size="small" routerLink="/result" [queryParams]="{ photo: 1 }">{{ t('Take the photo again') }}</ion-button>
                            </div>
                          }
                          @case ('not_read') { <div class="outcome wait"><ion-icon name="time-outline" /><span>{{ t('Your sheet photo is saved. The situation room will look at it.') }}</span></div> }
                        }
                        @if (r.review?.review === 'needed') {
                          <!-- The reading of the EC8A photo differs from what was typed: the agent can settle it here -->
                          <div class="check">
                            <b><ion-icon name="alert-circle" /> {{ t('The photo of your sheet shows different figures') }}</b>
                            <table>
                              <tr><th></th><th>{{ t('You typed') }}</th><th>{{ t('Sheet shows') }}</th></tr>
                              @for (d of lines(r); track d.key) { <tr><td>{{ t(d.label) }}</td><td>{{ d.mine ?? '–' }}</td><td>{{ d.sheet ?? '–' }}</td></tr> }
                            </table>
                            <span class="hint">{{ t('Look at the signed sheet. Which figures are right?') }}</span>
                            <div class="two">
                              <ion-button size="small" (click)="settle('agent')">{{ t('Mine are right') }}</ion-button>
                              <ion-button size="small" fill="outline" (click)="settle('sheet')">{{ t('The sheet is right') }}</ion-button>
                            </div>
                            <div class="two">
                              <ion-button size="small" fill="clear" routerLink="/result">{{ t('Neither: correct my figures') }}</ion-button>
                              <ion-button size="small" fill="clear" routerLink="/result" [queryParams]="{ photo: 1 }">{{ t('Take the photo again') }}</ion-button>
                            </div>
                          </div>
                        } @else if (r.review?.review === 'resolved') {
                          <div class="outcome"><ion-icon name="checkmark-circle" /><span>{{ settledText(r) }}</span></div>
                        }
                      }
                      <ion-button expand="block" [fill]="resultSent() ? 'outline' : 'solid'" routerLink="/result">
                        <ion-icon slot="start" name="document-text" />{{ resultSent() ? t('Correct the result') : t('Fill in the result sheet') }}</ion-button>
                    </div>
                  }

                }
              }
            }
          </div>
        }
      </section>
    }
    <!-- The last part: IReV. It looks different because it does not depend on the agent: it waits for INEC to upload the sheet -->
    @if (api.isAgent()) {
      <section class="irevstep" [class.ready]="irev.pending().length" [class.done]="irevState() === 'matches'" [class.bad]="irevState() === 'differs'">
        <div class="ih">
          <span class="cloud"><ion-icon [name]="irevState() === 'matches' ? 'cloud-done' : irev.pending().length ? 'alert-circle' : 'cloud-download-outline'" /></span>
          <div class="grow"><small>{{ t('Last step · waits for INEC') }}</small><b>{{ t('Check IReV') }}</b></div>
          @if (irev.pending().length) { <span class="tag">{{ t('Ready') }}</span> }
        </div>
        @switch (irevState()) {
          @case ('no_result') { <p>{{ t('Send your result first. Then Rumfa watches IReV for your unit and tells you when the sheet is there.') }}</p> }
          @case ('waiting') {
            <p>{{ t('Waiting for INEC to upload your sheet. Rumfa looks every 5 minutes and sends you a notification.') }}
              @if (irev.lastLook(); as at) { <span class="sub">{{ t('Last looked') }} {{ clock(at) }}</span> }</p>
            <ion-button expand="block" fill="outline" (click)="lookNow()" [disabled]="looking()">{{ t('Look now') }}</ion-button>
          }
          @case ('ready') {
            <p>{{ t('Your sheet is on IReV. Compare it with the one you signed: if anything is different, the room opens a case with both sheets as evidence.') }}</p>
            <ion-button expand="block" color="warning" routerLink="/irev-check"><ion-icon slot="start" name="alert-circle" />{{ t('Compare with IReV now') }}</ion-button>
          }
          @case ('matches') { <p><ion-icon name="checkmark-circle" class="okic" /> {{ t('IReV matches your sheet. Your day is done, thank you.') }}</p>
            <ion-button expand="block" fill="clear" routerLink="/irev-check">{{ t('See the IReV sheet') }}</ion-button> }
          @case ('differs') { <p>{{ t('You reported that IReV is different. The room has it, with both sheets.') }}</p>
            <ion-button expand="block" fill="clear" routerLink="/irev-check">{{ t('See your IReV check') }}</ion-button> }
        }
      </section>
    }
    <p class="foot hint">{{ t('Copy each figure exactly as announced or written. If a figure does not add up, send it anyway: the situation room needs to know.') }}</p>
    }
    <!-- Report a problem, from anywhere in the day (after check-in) -->
    @if (api.atUnit()) {
      <ion-fab slot="fixed" vertical="bottom" horizontal="end">
        <button class="report" [class.compact]="compact()" (click)="report()" [attr.aria-label]="t('Report a problem')">
          <ion-icon name="warning" />@if (!compact()) { <span>{{ t('Report') }}</span> }
        </button>
      </ion-fab>
    }
  </ion-content>`,
  styles: `
    .irevstep { margin: 14px 12px 0; padding: 14px; border-radius: 18px; border: 2px dashed #93c5fd; background: #f0f7ff; }
    .irevstep.ready { border-style: solid; border-color: #f59e0b; background: #fffbeb; box-shadow: 0 0 0 4px rgba(245,158,11,.15); }
    .irevstep.done { border-style: solid; border-color: #86efac; background: #f0fdf4; } .irevstep.bad { border-style: solid; border-color: #fca5a5; background: #fef2f2; }
    .irevstep .ih { display: flex; align-items: center; gap: 12px; } .irevstep .grow { flex: 1; }
    .irevstep .grow small { display: block; font-size: 12px; font-weight: 700; color: #1d4ed8; text-transform: uppercase; letter-spacing: .04em; }
    .irevstep .grow b { font-size: 18px; }
    .irevstep .cloud { width: 42px; height: 42px; border-radius: 12px; background: #dbeafe; color: #1d4ed8; display: grid; place-items: center; font-size: 24px; }
    .irevstep.ready .cloud { background: #fde68a; color: #92400e; } .irevstep.done .cloud { background: #bbf7d0; color: #166534; }
    .irevstep .tag { background: #f59e0b; color: #fff; font-size: 12px; font-weight: 800; padding: 3px 10px; border-radius: 999px; }
    .irevstep p { margin: 10px 0 6px; color: var(--r-ink-2); } .irevstep .sub { display: block; font-size: 12px; color: var(--r-muted); margin-top: 4px; }
    .okic { color: #16a34a; vertical-align: -3px; }
    .hero { margin: 12px 12px 0; padding: 16px; border-radius: 20px; background: linear-gradient(135deg, #0f766e, #115e59); color: #fff; box-shadow: 0 6px 18px rgba(15,118,110,.25); }
    .hero-top { display: flex; justify-content: space-between; align-items: center; font-size: 13px; }
    .eyebrow { font-weight: 800; letter-spacing: .06em; text-transform: uppercase; opacity: .85; } .count { opacity: .85; }
    .stage-now { display: block; font-size: 24px; font-weight: 800; margin: 4px 0 10px; }
    .segs { display: flex; gap: 4px; } .segs i { flex: 1; height: 6px; border-radius: 3px; background: rgba(255,255,255,.25); }
    .segs i.done { background: #fff; } .segs i.now { background: #fbbf24; }
    .next { display: flex; align-items: center; gap: 6px; margin: 12px 0 0; font-size: 15px; font-weight: 600; }
    .turn { display: flex; align-items: baseline; gap: 8px; margin-top: 10px; padding-top: 10px; border-top: 1px solid rgba(255,255,255,.2); font-size: 14px; }
    .turn b { font-size: 26px; }
    .wait { display: flex; align-items: center; gap: 6px; margin-top: 8px; font-size: 13px; background: rgba(255,255,255,.15); padding: 6px 10px; border-radius: 10px; }
    .roomtask { display: flex; align-items: center; gap: 12px; width: calc(100% - 24px); margin: 0 12px 10px; text-align: left; font: inherit; color: var(--r-ink); border-color: #c7d7ee; background: #f3f7fd; }
    .rt { flex: 1; min-width: 0; } .rt small { display: block; color: var(--r-blue); font-weight: 700; font-size: 12px; } .rt b { display: block; }
    .new { color: var(--r-urgent); }
    .quick { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; margin: 12px; }
    .quick button { display: flex; flex-direction: column; align-items: center; gap: 6px; padding: 10px 2px; border: 1px solid var(--r-line); border-radius: 16px;
      background: #fff; font: inherit; font-size: 12px; font-weight: 700; color: var(--r-ink); text-align: center; line-height: 1.2; }
    .quick button:disabled { opacity: .45; }
    .section-title { margin: 18px 16px 4px; }
    .step { margin: 8px 12px; border-radius: 18px; background: #fff; border: 1px solid var(--r-line); }
    .step.done { background: #f8fafb; }
    .step.now { border: 2px solid var(--r-accent); box-shadow: 0 4px 14px rgba(15,118,110,.12); }
    .step.locked { opacity: .6; }
    .head { width: 100%; display: flex; align-items: center; gap: 12px; padding: 12px; background: none; border: 0; text-align: left; font: inherit; color: inherit; }
    .dot { width: 34px; height: 34px; border-radius: 50%; display: grid; place-items: center; flex: none; font-weight: 700; background: #e2e8f0; color: #475569; }
    .step.done .dot { background: #16a34a; color: #fff; } .step.now .dot { background: var(--r-accent); color: #fff; }
    .ht { flex: 1; display: flex; flex-direction: column; } .ht b { font-size: 17px; font-weight: 700; } .ht small { color: var(--ion-color-medium); font-size: 13px; margin-top: 2px; }
    .tag { font-size: 12px; font-weight: 700; color: #fff; background: var(--r-accent); padding: 2px 8px; border-radius: 10px; white-space: nowrap; }
    .tag.left { background: #f59e0b; color: #111; }
    .body { padding: 0 12px 12px; }
    .task { border-left: 4px solid #cbd5e1; padding: 8px 0 10px 12px; margin: 6px 0; }
    .task.ok { border-left-color: #16a34a; } .task.bad { border-left-color: #d97706; } .task.plain { border-left-color: transparent; padding-left: 0; }
    .q { font-size: 16px; font-weight: 500; line-height: 1.3; } .sub { font-size: 13px; color: var(--ion-color-medium); margin-top: 3px; }
    .yn { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-top: 8px; }
    .yn button { min-height: 50px; border-radius: 14px; border: 2px solid #cbd5e1; background: #fff; font: inherit; font-size: 17px; font-weight: 600; color: var(--ion-text-color); }
    .yn .yes.on { background: #16a34a; border-color: #16a34a; color: #fff; } .yn .no.on { background: #d97706; border-color: #d97706; color: #fff; }
    .timeset { display: flex; gap: 10px; margin-top: 8px; }
    .timeset .now { flex: 1; min-height: 50px; border-radius: 14px; border: 0; background: var(--r-accent); color: #fff; font: inherit; font-weight: 600; font-size: 16px; }
    .timeset input { width: 130px; font-size: 18px; padding: 8px; border: 2px solid #cbd5e1; border-radius: 12px; background: #fff; }
    .timev { display: flex; align-items: baseline; gap: 12px; margin-top: 6px; } .timev b { font-size: 20px; }
    .link { background: none; border: 0; color: var(--ion-color-primary); font: inherit; font-weight: 600; padding: 0; }
    .field { display: block; margin: 10px 0; } .lbl { display: block; font-size: 14px; margin-bottom: 4px; }
    .item { font-size: 11px; font-weight: 700; color: var(--r-accent); background: var(--r-accent-soft); padding: 1px 6px; border-radius: 6px; margin-right: 4px; }
    .field input { width: 100%; font-size: 22px; padding: 12px 14px; border: 1.5px solid #d5dae1; border-radius: 14px; background: #fff; }
    input:focus { outline: none; border-color: var(--r-accent); box-shadow: 0 0 0 3px rgba(15,118,110,.15); }
    .warn { color: #b45309; font-size: 14px; margin: 6px 0; } .hint { color: var(--ion-color-medium); font-size: 13px; margin: 0 0 6px; }
    .outcome { display: flex; gap: 8px; align-items: flex-start; margin: 6px 0 8px; padding: 8px 10px; border-radius: 12px; background: #ecfdf3; color: #14532d; font-size: 13.5px; }
    .outcome ion-icon { font-size: 18px; flex: none; margin-top: 1px; }
    .check { margin: 6px 0 8px; padding: 10px 12px; border-radius: 12px; background: #fff7ed; color: #7c2d12; font-size: 13.5px; display: flex; flex-direction: column; gap: 6px; }
    .check b { display: flex; gap: 6px; align-items: center; } .check table { border-collapse: collapse; width: 100%; }
    .check th { font-size: 12px; font-weight: 600; text-align: left; color: #9a3412; } .check td, .check th { padding: 3px 6px; border-bottom: 1px solid #fed7aa; }
    .check td:nth-child(n+2) { font-weight: 800; } .check .two { display: flex; gap: 6px; flex-wrap: wrap; } .check .hint { font-size: 12.5px; }
    .outcome.review { background: #fff7ed; color: #7c2d12; } .outcome.wait { background: #f1f5f9; color: var(--r-ink-2); }
    .acc-now { display: flex; align-items: baseline; gap: 8px; margin: 6px 0 8px; } .acc-now b { font-size: 30px; } .acc-now span { color: var(--r-muted); font-size: 13px; }
    .center { text-align: center; }
    .hist { margin-top: 10px; font-size: 14px; } .hist div { display: flex; gap: 10px; align-items: baseline; padding: 4px 0; border-bottom: 1px solid #e5e7eb; }
    .hist b { min-width: 48px; } .foot { margin: 16px 16px 96px; }
    .empty { display: flex; flex-direction: column; align-items: center; text-align: center; gap: 8px; padding: 56px 32px; color: var(--ion-color-medium); }
    .empty ion-icon { font-size: 48px; color: var(--ion-color-primary); } .empty b { color: var(--ion-text-color); font-size: 17px; }
    .report { display: flex; align-items: center; gap: 8px; height: 54px; padding: 0 22px 0 18px; border: 0; border-radius: 27px; background: #ea580c;
      color: #fff; font: inherit; font-weight: 700; font-size: 16px; box-shadow: 0 4px 14px rgba(234,88,12,.4); transition: padding .2s, width .2s; }
    .report:active { background: #c2410c; transform: scale(.97); } .report ion-icon { font-size: 24px; }
    .report.compact { width: 54px; padding: 0; justify-content: center; }
  `,
})
export default class UnitPage {
  api = inject(Api);
  figs = inject(UnitFiguresService);
  cl = inject(Checklist);
  ci = inject(Checkin);
  lc = inject(LiveCount);
  private flow = inject(CheckinFlow);
  private outbox = inject(Outbox);
  private ui = inject(Ui);
  private router = inject(Router);
  t = inject(I18n).t;
  stages = DAY_STAGES;
  latest = this.figs.latest;
  draft: Record<string, number | null> = {};
  editing = signal<string | null>(null);
  private rev = signal(0);
  /** null: follow the current stage; 'none': all closed; otherwise the stage the agent opened */
  private opened = signal<DayStage | 'none' | null>(null);

  tasks = inject(Tasks);
  taskIcon(k: FieldTask) { return (TASK_TYPES[k.task_type] ?? TASK_TYPES.go_there).icon; }
  openTask(id: string) { void this.router.navigate(['/task', id]); }
  resultStatus = inject(ResultStatus);
  lines = diffLines;
  /** The agent settles a check: their figures, or the sheet reading's, become our final result */
  async settle(choice: 'agent' | 'sheet') {
    const ok = await this.ui.confirm(choice === 'agent' ? 'Keep your figures?' : 'Use the figures on the sheet?',
      choice === 'agent' ? 'Your figures become the final result for your unit. The situation room can still see both.'
        : 'The figures read from the sheet photo become the final result for your unit.', 'Yes', 'Cancel');
    if (!ok) return;
    try { await this.resultStatus.resolve(choice); await this.ui.toast('Saved as the final result'); }
    catch (e) { await this.ui.error(e); }
  }
  settledText(r: MyResult) {
    const who = r.review?.decided_by === 'you' ? this.t('You') : r.review?.decided_by === 'room' ? this.t('The situation room') : this.t('Your team');
    const what = r.review?.final_choice === 'sheet' ? this.t('kept the sheet figures') : r.review?.final_choice === 'custom' ? this.t('entered the checked figures')
      : this.t('kept your figures');
    return `${who} ${what}.`;
  }
  constructor() { this.tasks.start(); if (this.api.isAgent()) { void this.lc.open(); this.irev.watch(() => this.resultSent()); this.resultStatus.start(); } }

  /** The Report button shrinks to an icon while scrolling down, so it never covers what the agent is reading */
  compact = signal(false);
  onScroll(ev: CustomEvent) { this.compact.set((ev.detail as { scrollTop: number }).scrollTop > 120); }

  async report() {
    if (this.ci.required()) {
      if (!(await this.ui.confirm('Check in first', 'Check in at your polling unit before you start. It tells the situation room you are in place.', 'Check in now', 'Cancel'))) return;
      if (!(await this.flow.run())) return;
    }
    await this.router.navigateByUrl('/report');
  }

  day = inject(DayJourney);
  turnout = computed(() => { const l = this.latest(); return l.registered && l.accredited != null ? l.accredited / l.registered : null; });
  resultSent = this.day.resultSent;
  irev = inject(IrevChecks);
  looking = signal(false);
  /** Where the IReV step stands: no result yet, waiting for INEC, sheet ready to compare, or answered */
  irevState = computed<'no_result' | 'waiting' | 'ready' | 'matches' | 'differs'>(() => {
    if (this.irev.pending().length) return 'ready';
    const last = this.irev.list()[0];
    if (last?.status === 'matches' || last?.status === 'differs') return last.status;
    return this.resultSent() ? 'waiting' : 'no_result';
  });
  private seenReady = 0;
  /** The sheet appearing while the app is open: say so (the push notification covers the app being closed) */
  private readyAlert = effect(() => {
    const n = this.irev.pending().length;
    if (n > this.seenReady) { navigator.vibrate?.([300, 150, 300]); void this.ui.toast(this.t('Your sheet is on IReV. Compare it now.'), 'medium'); }
    this.seenReady = n;
  });
  async lookNow() {
    this.looking.set(true);
    try { await this.ui.toast(this.t(await this.irev.checkNow()), 'medium'); await this.irev.load(); } catch (e) { await this.ui.error(e); }
    this.looking.set(false);
  }
  clock(ms: number) { return new Date(ms).toLocaleTimeString('en-GB', { hour: 'numeric', minute: '2-digit', hour12: true }); }
  countDone = this.day.countDone;
  total = computed(() => { const c = this.lc.state(); return c ? Object.values(c.counts).reduce((a, b) => a + b, 0) + c.invalid : 0; });
  tasksOf(id: DayStage) { return this.day.tasksOf(id); }
  left(id: DayStage) { this.rev(); return this.day.left(id); }
  stageDone(id: DayStage) { return this.left(id) === 0; }
  doneStages = this.day.doneStages;
  currentTitle() { const c = this.current(); return c ? this.t(DAY_STAGES.find((s) => s.id === c)!.title) : this.t('Your day is complete'); }
  /** The first thing still to do in the current stage, said plainly */
  nextStep(): string {
    this.rev();
    const c = this.current(); if (!c) return '';
    if (this.locked(c) || (c === 'arrival' && !this.ci.checkedIn())) return this.t('Check in when you reach your polling unit');
    const task = this.tasksOf(c).find((x) => this.day.taskDone(x) === false);
    if (!task) return '';
    switch (task.kind) {
      case 'question': return this.t(task.item.text);
      case 'figures': return this.t('Send the figures for this stage');
      case 'accreditation': return this.t('Send how many are accredited so far');
      case 'count': return this.t('Open live count and tap each ballot');
      case 'result': return this.t('Fill in the result sheet');
      default: return '';
    }
  }
  progress = computed(() => this.doneStages() / DAY_STAGES.length);
  current = this.day.current;
  isBefore(id: DayStage) { const c = this.current(); return !!c && DAY_STAGES.findIndex((s) => s.id === id) < DAY_STAGES.findIndex((s) => s.id === c); }
  locked(id: DayStage) { return id !== 'arrival' && this.ci.required(); }
  isOpen(id: DayStage) { this.rev(); return (this.opened() ?? this.current()) === id; }
  toggle(id: DayStage) { this.opened.set(this.isOpen(id) ? 'none' : id); }

  // ---- arrival ----
  async checkIn() { if (await this.flow.run()) this.rev.update((x) => x + 1); }
  arrivedNote() { const a = this.cl.answers()['arrived']; return a === 'yes' ? 'Arrived by 7:30 am' : a === 'no' ? 'Arrived after 7:30 am' : ''; }

  // ---- questions ----
  answer(i: ChecklistItem) { return this.cl.answers()[i.code] ?? null; }
  async setAnswer(i: ChecklistItem, value: string) {
    if (!value) return;
    this.editing.set(null);
    await this.cl.answer(i.code, value);
    this.rev.update((x) => x + 1);
    if (value === 'no' && i.problem && await this.ui.confirm('Report this problem?', 'The situation room will be told straight away.', 'Report', 'Not now')) {
      await this.router.navigate(['/report'], { queryParams: { category: i.problem } });
    }
  }
  nowHHMM() { return new Date().toLocaleTimeString('en-GB', { timeZone: 'Africa/Lagos', hour: '2-digit', minute: '2-digit', hour12: false }); }
  clock12(hhmm: string) { const [h, m] = hhmm.split(':').map(Number); return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`; }

  // ---- figures ----
  item(k: keyof UnitFigures) { return ITEM[k]; }
  fieldLabel(stage: Stage, k: keyof UnitFigures) { return k === 'accredited' && stage === 'close' ? 'Accredited voters (final)' : ITEM[k].label; }
  placeholder(k: keyof UnitFigures) { const v = this.latest()[k]; return v != null ? String(v) : ''; }
  setDraft(key: string, v: unknown) { this.draft[key] = v === '' || v === null ? null : Number(v); this.rev.update((x) => x + 1); }
  private key(stage: Stage, k: keyof UnitFigures) { return stage === 'accreditation' ? 'acc' : stage + k; }
  hasDraft(stage: Stage, fields: (keyof UnitFigures)[]) { this.rev(); return fields.some((k) => this.draft[this.key(stage, k)] != null); }
  figuresDone(stage: Stage) { return this.day.figuresDone(stage); }
  figuresSentAt(stage: Stage) {
    const last = [...this.figs.history()].reverse().find((u) => u.stage === stage);
    return last ? (this.figs.isPending(last) ? this.t('Saved on phone, will send when there is signal') : `${this.t('Sent')} ${this.time(last.reported_at)}`) : '';
  }
  private values(stage: Stage, fields: (keyof UnitFigures)[]): UnitFigures {
    const out: UnitFigures = {};
    for (const k of fields) { const v = this.draft[this.key(stage, k)]; if (v != null && Number.isFinite(v) && v >= 0) out[k] = Math.round(v); }
    return out;
  }
  draftWarnings(stage: Stage, fields: (keyof UnitFigures)[]) {
    this.rev();
    const values = this.values(stage, fields);
    if (!Object.keys(values).length) return [];
    return figureFlags({ ...this.latest(), ...values }, { final: stage === 'close' || this.figs.final(),
      previousAccredited: values.accredited != null ? this.latest().accredited ?? null : null });
  }
  async sendFigures(stage: Stage, fields: (keyof UnitFigures)[]) {
    const values = this.values(stage, fields);
    if (stage === 'close' && values.accredited == null) {
      if (this.latest().accredited == null) { await this.ui.alert('Final accredited needed', 'Enter the final number of accredited voters announced at the close of poll.'); return; }
      values.accredited = this.latest().accredited!; // the last figure counts as final
    }
    if (!Object.keys(values).length) return;
    const flags = this.draftWarnings(stage, fields);
    if (flags.length && !(await this.ui.confirm('Figures do not add up', `${flags.map((f) => f.message).join('. ')}. ${this.t('Send exactly as announced?')}`, 'Send', 'Check again'))) return;
    await this.figs.send(stage, values);
    for (const k of fields) this.draft[this.key(stage, k)] = null;
    this.rev.update((x) => x + 1);
    await this.ui.toast(this.outbox.online() ? 'Sent to the situation room' : 'Saved on phone. It will send when there is signal.');
  }
  accreditationLog() { return [...this.figs.accreditationUpdates()].reverse(); }

  // ---- summaries on the stage headers ----
  summary(id: DayStage): string {
    this.rev();
    const l = this.latest(), a = this.cl.answers();
    const n = this.tasksOf(id).filter((t) => this.day.taskDone(t) === true).length, all = this.tasksOf(id).filter((t) => this.day.taskDone(t) !== null).length;
    const parts: string[] = [];
    switch (id) {
      case 'arrival': if (this.ci.checkedIn()) parts.push(`${this.t('Checked in')} ${this.time(this.ci.state().arrival ?? this.ci.state().first!)}`); break;
      case 'setup': if (l.registered != null) parts.push(`${l.registered} ${this.t('on register')} · ${l.ballots_received ?? '?'} ${this.t('ballot papers')}`); break;
      case 'voting': if (a['start_time']) parts.push(`${this.t('started')} ${this.clock12(a['start_time'])}`);
        if (l.accredited != null) parts.push(`${l.accredited} ${this.t('accredited')}`); break;
      case 'close': if (a['voting_ended']) parts.push(`${this.t('ended')} ${this.clock12(a['voting_ended'])}`);
        if (this.figuresDone('close')) parts.push(`${l.unused} ${this.t('unused')} · ${l.spoiled} ${this.t('spoiled')}`); break;
      case 'counting': if (this.total()) parts.push(`${this.total()} ${this.t('ballots called')}`); break;
      case 'result': if (l.total_valid != null) parts.push(`${l.total_valid} ${this.t('valid')} · ${this.t('used')} ${usedBallots(l) ?? '?'}`); break;
    }
    if (!parts.length && !n) return '';
    if (n < all) parts.push(`${n}/${all}`);
    return parts.join(' · ');
  }

  pct(x: number) { return `${Math.round(x * 100)}%`; }
  time(iso: string) { return new Date(iso).toLocaleTimeString('en-GB', { hour: 'numeric', minute: '2-digit', hour12: true }); }
}
