import { Component, computed, effect, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router, RouterLink } from '@angular/router';
import { IonButton, IonContent, IonFab, IonIcon } from '@ionic/angular';
import { AppBar } from '../core/app-bar';
import { type UnitFigures, UNIT_FIGURE_ITEMS, figureFlags, usedBallots } from '@rumfa/shared';
import { UnitLocations } from '../core/unit-location';
import { Api } from '../core/api';
import { I18n } from '../core/i18n';
import { Ui } from '../core/ui';
import { Outbox } from '../core/outbox';
import { Checkin } from '../core/checkin';
import { CheckinFlow } from '../core/checkin-flow';
import { Checklist, DAY_STAGES, PHASES, STAGES, stagesOf, type ChecklistItem, type DayStage, type Phase } from '../core/checklist';
import { DayJourney, type Task } from '../core/day';
import { IrevChecks } from '../core/irev-checks';
import { TASK_TYPES, Tasks, type FieldTask } from '../core/tasks';
import { LiveCount } from '../core/live-count';
import { ResultStatus } from '../core/result-status';
import { ResultCheck } from '../core/result-check';
import { Clock } from '../core/clock';
import { UnitDay } from '../core/unit-day';
import { MATERIALS, UNIT_STAGE_TITLES, UNIT_STRIP, dayEvent, type UnitStage } from '@rumfa/shared';
import { type Stage, UnitFiguresService } from '../core/unit-figures';

const ITEM = Object.fromEntries(UNIT_FIGURE_ITEMS.map((i) => [i.key, i]));

/**
 * My polling unit: the whole day in INEC's order, one stage after another. Each stage holds what happens in it:
 * the checklist questions, the times, the figures to send and the pages to open, so nothing is asked after the
 * moment has passed. The current stage is open; earlier ones can be reopened and show what is still unanswered.
 */
@Component({
  selector: 'page-unit',
  imports: [FormsModule, RouterLink, AppBar, IonButton, IonContent, IonFab, IonIcon, ResultCheck],
  template: `
  <app-bar [title]="t('Today')" [sub]="api.brand() + ' · ' + (api.me()?.area_code ?? '')" [sos]="api.atUnit()" />
  <ion-content [scrollEvents]="true" (ionScroll)="onScroll($event)">
    @if (!api.atUnit()) {
      <div class="empty"><ion-icon name="today" /><b>{{ t('No polling unit assigned to you') }}</b>
        <p>{{ t('Your coordinator assigns polling units. Use Chats to reach them.') }}</p></div>
    } @else {
    <!-- Before, election day, after: opens on the phase the agent is in; they can look at the others -->
    <div class="phases" role="tablist">
      @for (p of phases; track p.id) {
        <button role="tab" [class.on]="phase() === p.id" [attr.aria-selected]="phase() === p.id" (click)="pickPhase(p.id)">
          {{ t(p.title) }}@if (p.id === day.phase() && phase() !== p.id) { <i class="live" [attr.aria-label]="t('Now')"></i> }
        </button>
      }
    </div>

    <!-- Election day: where the unit is (setting up … after the result), and its day so far -->
    @if (phase() === 'day') {
      <div class="strip">
        <div class="strip-steps" [attr.aria-label]="t('Stage at your unit')">
          @for (st of strip; track st; let i = $index) {
            <span [class.done]="i < unit.stripIndex()" [class.now]="i === unit.stripIndex()" [class.stop]="i === unit.stripIndex() && unit.stage() === 'stopped'">
              <i></i><small>{{ t(stripTitle(st)) }}</small></span>
          }
        </div>
        <button class="tl" routerLink="/timeline"><ion-icon name="time-outline" />{{ t('Timeline') }}</button>
      </div>
      <!-- Stopped, moved to tomorrow, not held, cancelled: said first, with what to do -->
      @switch (unit.stage()) {
        @case ('stopped') {
          <div class="alertcard stop">
            <div class="ah"><ion-icon name="pause-circle" /><b>{{ t(unit.stoppedBy() === 'bvas' ? 'Voting stopped: BVAS' : unit.backTo() === 'counting' ? 'Counting stopped' : unit.backTo() === 'closed' ? 'Stopped after voting closed' : 'Voting stopped') }}</b>
              <span>{{ t('for') }} {{ mins(unit.stoppedFor(clockNow())) }}</span></div>
            <p>{{ t('The situation room has it. When it starts again, say what happened so the case is closed.') }}</p>
            <div class="evrow">
              @for (e of resolveEvents(); track e.code) { <button [class]="'ev ' + e.tone" (click)="openEvent(e.code)">{{ t(e.label) }}</button> }
            </div>
          </div>
        }
        @case ('postponed') {
          <div class="alertcard plain">
            <div class="ah"><ion-icon name="calendar" /><b>{{ t('Moved to tomorrow') }}</b></div>
            <p>{{ t('Keep your copy of anything signed. When voting starts again, tap below.') }}</p>
            <div class="evrow"><button class="ev go" (click)="openEvent('resumed_next_day')">{{ t(unit.label('resumed_next_day')) }}</button></div>
          </div>
        }
        @case ('not_held') {
          <div class="alertcard bad"><div class="ah"><ion-icon name="close-circle" /><b>{{ t('Voting did not hold at your unit') }}</b></div>
            <p>{{ t('The situation room has your report. Stay reachable: they may call you.') }}</p></div>
        }
        @case ('cancelled') {
          <div class="alertcard bad"><div class="ah"><ion-icon name="close-circle" /><b>{{ t('Election cancelled at your unit') }}</b></div>
            <p>{{ t('The situation room has your report. Keep any sheet or photo you have: it is evidence.') }}</p></div>
        }
      }
    }

    <!-- Where the agent stands: the phase, the one next thing, and a button that does it -->
    <div class="hero" [class.before]="phase() === 'before' && !mustAct()" [class.after]="phase() === 'after' && !mustAct()" [class.needs]="mustAct()">
      <div class="hero-top">
        <span class="eyebrow">{{ eyebrow() }}</span>
        @if (phase() === 'day') { <span class="count">{{ doneStages() }} / {{ stages.length }}</span> }
      </div>
      <b class="stage-now">{{ heroTitle() }}</b>
      @if (phase() === 'day') {
        <div class="segs">@for (s of stages; track s.id) { <i [class.done]="stageDone(s.id)" [class.now]="current() === s.id"></i> }</div>
      }
      @if (phase() === 'day' && turnout() !== null && !mustAct()) {
        <div class="turn"><b>{{ pct(turnout()!) }}</b><span>{{ t('turnout so far') }} · {{ latest().accredited }} / {{ latest().registered }}</span></div>
      }
      @if (heroAction(); as a) {
        <button class="cta" (click)="a.run()"><ion-icon [name]="a.icon" />{{ t(a.label) }}</button>
      }
      @if (phase() === 'before' && readiness().length) {
        <div class="ready-list">@for (r of readiness(); track r.code) { <span><ion-icon [name]="r.icon" />{{ t(r.text) }}</span> }</div>
      }
      @if (figs.pendingCount()) { <div class="wait"><ion-icon name="cloud-offline" /> {{ figs.pendingCount() }} {{ t('saved on phone, will send when there is signal') }}</div> }
    </div>

    <!-- The check of the result just sent (sheet photo being read, then what it found), until it is settled -->
    @if (api.isAgent() && phase() !== 'before') { <result-check class="pinned" [fade]="true" /> }

    <!-- Quick ways out: only what can be used now. Live count and Result join once counting starts. -->
    <div class="quick" [style.grid-template-columns]="'repeat(' + quick().length + ', 1fr)'">
      @for (q of quick(); track q.label) {
        <button (click)="q.run()"><span class="ico" [class]="'ico ' + q.tone"><ion-icon [name]="q.icon" /></span>{{ t(q.label) }}</button>
      }
    </div>

    <!-- Something that changes the day at the unit: BVAS stopped, disrupted, did not hold… -->
    @if (phase() === 'day' && api.atUnit() && sideEvents().length) {
      <p class="section-title">{{ t('If something happens') }}</p>
      <div class="evrow side">
        @for (e of sideEvents(); track e.code) { <button [class]="'ev ' + e.tone" (click)="openEvent(e.code)">{{ t(e.label) }}</button> }
      </div>
    }

    <!-- Tasks the situation room or my coordinator sent me -->
    @for (k of tasks.open(); track k.id) {
      <button class="card roomtask" (click)="openTask(k.id)">
        <span class="ico blue"><ion-icon [name]="taskIcon(k)" /></span>
        <span class="rt"><small>{{ t(k.kind === 'direct' ? 'Task from your coordinator' : k.kind === 'group' ? 'Task for your team' : 'Task from the room') }}@if (!k.seen_at) { · <b class="new">{{ t('New') }}</b> }</small><b>{{ k.title }}</b></span>
        <ion-icon name="chevron-forward" />
      </button>
    }

    <!-- On election day, a sheet already on IReV is worth stopping for -->
    @if (phase() === 'day' && irev.pending().length) {
      <button class="card irevnow" routerLink="/irev-check">
        <span class="ico orange"><ion-icon name="alert-circle" /></span>
        <span class="rt"><small>{{ t('Your sheet is on IReV') }}</small><b>{{ t('Compare with IReV now') }}</b></span>
        <ion-icon name="chevron-forward" />
      </button>
    }

    <p class="section-title">{{ t(sectionTitle()) }}</p>
    @for (s of phaseStages(); track s.id; let i = $index) {
      <section class="step" [id]="'stage-' + s.id" [class.done]="stageDone(s.id)" [class.now]="isNow(s.id)" [class.locked]="locked(s.id)">
        <button class="head" (click)="toggle(s.id)" [attr.aria-expanded]="isOpen(s.id)">
          <span class="dot">@if (stageDone(s.id)) { <ion-icon name="checkmark" /> } @else if (locked(s.id)) { <ion-icon name="lock-closed" /> }
            @else if (optional(s.id)) { <ion-icon name="create-outline" /> } @else { {{ i + 1 }} }</span>
          <span class="ht"><b>{{ t(s.title) }}</b><small>{{ summary(s.id) || t(s.when) }}</small></span>
          @if (isNow(s.id)) { <span class="tag">{{ t('Now') }}</span> }
          @else if (left(s.id) && isBefore(s.id)) { <span class="tag left">{{ left(s.id) }} {{ t('left') }}</span> }
          <ion-icon class="chev" [name]="isOpen(s.id) ? 'chevron-up' : 'chevron-down'" />
        </button>

        @if (isOpen(s.id)) {
          <div class="body">
            @if (locked(s.id)) { <p class="hint">{{ t('Check in first. It tells the situation room you are in place.') }}</p> }
            @else {
              @for (task of tasksOf(s.id); track $index) {
                @if (waitsFor(s.id, task); as w) {
                  @if (firstWaiting(s.id, task)) { <div class="task waiting"><ion-icon name="hourglass-outline" />{{ t('The rest of this step comes after:') }} <b>{{ t(w.ask) }}</b></div> }
                } @else {
                @switch (task.kind) {
                  @case ('stage') {
                    <div class="task stagetask" [class.ok]="day.taskDone(task)">
                      @if (day.taskDone(task)) {
                        <div class="q"><ion-icon name="checkmark-circle" class="qi ok" />{{ t(unit.label(task.event)) }}@if (eventTime(task.event); as at) { · {{ at }} }</div>
                      } @else {
                        <div class="q">{{ t(task.ask) }}</div>
                        <div class="yn one">
                          <button class="yes" (click)="advance(task)"><ion-icon name="checkmark" />{{ t('Yes') }}: {{ t(unit.label(task.event)) }}</button>
                        </div>
                        <div class="sub">{{ t('Tap it when it happens. If it was earlier, you can set the time.') }}
                          <button class="link" (click)="openEvent(task.event, task)">{{ t('Earlier') }}</button></div>
                      }
                    </div>
                  }
                  @case ('checkin') {
                    <div class="task" [class.ok]="ci.checkedIn() && !ci.onlyOutside()">
                      @if (ci.checkedIn()) {
                        <div class="q">{{ ci.onlyOutside() ? t('Checked in outside your area') : t('Checked in') }} · {{ time(ci.state().arrival ?? ci.state().last ?? ci.state().first!) }}</div>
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
                      @if (task.item.code === 'unit_confirmed') { <div class="unitline"><ion-icon name="location" />{{ unitLine() }}</div> }
                      @if (task.item.hint) { <div class="sub">{{ t(task.item.hint) }}</div> }
                      @if (task.item.kind === 'yesno') {
                        <!-- The answers say what happened (yes is always the good one), so nobody has to untangle a double negative -->
                        <div class="yn">
                          <button class="yes" [class.on]="answer(task.item) === 'yes'" (click)="setAnswer(task.item, 'yes')">
                            @if (answer(task.item) === 'yes') { <ion-icon name="checkmark" /> }{{ t(task.item.yes ?? 'Yes') }}</button>
                          <button class="no" [class.on]="answer(task.item) === 'no'" (click)="setAnswer(task.item, 'no')">
                            @if (answer(task.item) === 'no') { <ion-icon name="alert-circle" /> }{{ t(task.item.no ?? 'No') }}</button>
                        </div>
                        @if (task.item.code === 'materials_present' && answer(task.item) === 'no') {
                          <div class="chips-q">{{ t('Tap what is missing') }}</div>
                          <div class="chips">@for (m of materials; track m) {
                            <button [class.on]="missing().includes(m)" (click)="toggleMissing(m)">@if (missing().includes(m)) { <ion-icon name="close" /> }{{ t(m) }}</button> }</div>
                          <ion-button expand="block" color="warning" (click)="sendMissing()" [disabled]="!missing().length">{{ t(missingSent() ? 'Send the update' : 'Send to the situation room') }}</ion-button>
                          @if (missingSent(); as m) { <div class="sub">{{ t('Sent') }}: {{ m }}</div> }
                        }
                        @if (answer(task.item) === 'no' && readyNote(task.item.code); as n) { <div class="readynote" [class.self]="n.self"><ion-icon [name]="n.icon" />{{ t(n.text) }}</div> }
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
                  @case ('irev') {
                    <!-- Waits for INEC, not the agent: Rumfa watches IReV and says when the sheet is there -->
                    <div class="task irev" [class.ok]="irevState() === 'matches'" [class.ready]="irevState() === 'ready'" [class.bad]="irevState() === 'differs'">
                      <div class="q"><ion-icon [name]="irevState() === 'matches' ? 'cloud-done' : irevState() === 'ready' ? 'alert-circle' : 'cloud-download-outline'" class="qi" />{{ t('Check IReV for your unit') }}</div>
                      @switch (irevState()) {
                        @case ('no_result') { <div class="sub">{{ t('Send your result first. Then Rumfa watches IReV for your unit and tells you when the sheet is there.') }}</div> }
                        @case ('waiting') {
                          <div class="sub">{{ t('Waiting for INEC to upload your sheet. Rumfa looks every 5 minutes and sends you a notification.') }}
                            @if (irev.lastLook(); as at) { · {{ t('Last looked') }} {{ clock(at) }} }</div>
                          <ion-button expand="block" fill="outline" (click)="lookNow()" [disabled]="looking()">{{ t('Look now') }}</ion-button>
                        }
                        @case ('ready') {
                          <div class="sub">{{ t('Your sheet is on IReV. Compare it with the one you signed: if anything is different, the room opens a case with both sheets as evidence.') }}</div>
                          <ion-button expand="block" color="warning" routerLink="/irev-check"><ion-icon slot="start" name="alert-circle" />{{ t('Compare with IReV now') }}</ion-button>
                        }
                        @case ('matches') { <div class="sub">{{ t('IReV matches your sheet. Your day is done, thank you.') }}</div>
                          <ion-button expand="block" fill="clear" routerLink="/irev-check">{{ t('See the IReV sheet') }}</ion-button> }
                        @case ('differs') { <div class="sub">{{ t('You reported that IReV is different. The room has it, with both sheets.') }}</div>
                          <ion-button expand="block" fill="clear" routerLink="/irev-check">{{ t('See your IReV check') }}</ion-button> }
                      }
                    </div>
                  }
                  @case ('pin') {
                    <!-- Where the unit really is: coordinators find it on election day (INEC's list rarely says) -->
                    <div class="task" [class.ok]="loc.known()">
                      @switch (loc.mine().status) {
                        @case ('none') {
                          <div class="q"><ion-icon name="location-outline" class="qi" />{{ t('Pin where your unit is') }}</div>
                          <div class="sub">{{ t('When you are there, tap the button and say what is near it. Coordinators use it to find your unit on election day.') }}</div>
                          <ion-button expand="block" fill="outline" routerLink="/pin-unit"><ion-icon slot="start" name="locate" />{{ t('I am at my unit: pin it') }}</ion-button>
                        }
                        @case ('official') {
                          <div class="q"><ion-icon name="location" class="qi" />{{ t("Your unit is on INEC's map") }}</div>
                          <div class="sub">{{ t('It may not be exact. When you are there, pin it and say what is near it.') }}</div>
                          <ion-button expand="block" fill="clear" routerLink="/pin-unit">{{ t('Pin it from there') }}</ion-button>
                        }
                        @default {
                          <div class="q"><ion-icon [name]="loc.confirmed() ? 'checkmark-circle' : 'location'" class="qi" />{{ t(loc.confirmed() ? 'Unit location confirmed' : 'Unit location pinned') }}</div>
                          <div class="sub">@if (loc.mine().landmark; as lm) { {{ lm }} · }{{ t(loc.confirmed() ? 'by your coordinator' : 'waiting for your coordinator to confirm') }}</div>
                          <ion-button expand="block" fill="clear" routerLink="/pin-unit">{{ t(loc.confirmed() ? 'See it' : 'See or change it') }}</ion-button>
                        }
                      }
                    </div>
                  }
                  @case ('report') {
                    <div class="task plain">
                      <div class="q">{{ t('Did you see anything you would testify to?') }}</div>
                      <div class="sub">{{ t('Vote buying, violence, a sheet changed after signing. Say what, where and when; add photos or a voice note.') }}</div>
                      <ion-button expand="block" fill="outline" (click)="report()"><ion-icon slot="start" name="create-outline" />{{ t('Report what you saw') }}</ion-button>
                    </div>
                  }
                  @case ('result') {
                    <div class="task" [class.ok]="resultSent()">
                      <div class="q">{{ t('The announced figures, the votes for each party and a photo of the signed sheet') }}</div>
                      <div class="sub">{{ resultSent() ? t('Result sent') : t('The figures you already sent are filled in for you.') }}</div>
                      <!-- The full check (reading the sheet photo, settling a difference) is pinned under the top panel until it is done -->
                      @if (resultStatus.latest() && resultLine(); as l) { <div class="outcome" [class.review]="l.tone === 'act'" [class.wait]="l.tone === 'wait'">
                        <ion-icon [name]="l.icon" /><span>{{ t(l.text) }}</span></div> }
                      <ion-button expand="block" [fill]="resultSent() ? 'outline' : 'solid'" routerLink="/result">
                        <ion-icon slot="start" name="document-text" />{{ resultSent() ? t('Correct the result') : t('Fill in the result sheet') }}</ion-button>
                    </div>
                  }

                }
                }
              }
            }
          </div>
        }
      </section>
    }
    <p class="foot hint">@if (phase() === 'day') { {{ t('Copy each figure exactly as announced or written. If a figure does not add up, send it anyway: the situation room needs to know.') }} }</p>
    }
    @if (sheet(); as e) {
      <div class="evsheet-bg" (click)="sheet.set(null)">
        <div class="evsheet" (click)="$event.stopPropagation()" role="dialog" [attr.aria-label]="t(e.label)">
          <h3>{{ t(e.label) }}</h3>
          @if (e.reasons?.length) {
            <div class="sub">{{ t('What happened?') }}</div>
            <div class="reasons">@for (r of e.reasons; track r.code) { <button [class.on]="reason() === r.code" (click)="reason.set(r.code)">{{ t(r.label) }}</button> }</div>
          }
          @if (e.note) {
            <div class="sub">{{ t(e.notePrompt ?? 'Say what happened') }}@if (e.note === 'optional') { ({{ t('if you can') }}) }</div>
            <textarea [(ngModel)]="note" [placeholder]="t(e.note === 'required' ? 'Required' : 'Optional')"></textarea>
          }
          @if (e.category || e.reasons?.length) { <div class="sub">{{ t('The situation room is told at once.') }}</div> }
          <label class="when">{{ t('When') }} <input type="time" [(ngModel)]="when" /> <span class="sub">{{ t('now, or earlier') }}</span></label>
          <div class="evbtns">
            <button class="cancel" (click)="sheet.set(null)">{{ t('Cancel') }}</button>
            <button class="send" [disabled]="!canSendEvent()" (click)="sendEvent()">{{ t('Send') }}</button>
          </div>
        </div>
      </div>
    }
    <!-- Report a problem, from anywhere in the day (after check-in) -->
    <!-- Shown once the Report button at the top has scrolled away, so the screen never shows two -->
    @if (api.atUnit() && phase() !== 'before' && compact()) {
      <ion-fab slot="fixed" vertical="bottom" horizontal="end">
        <button class="report" (click)="report()" [attr.aria-label]="t('Report a problem')"><ion-icon name="warning" /><span>{{ t('Report') }}</span></button>
      </ion-fab>
    }
  </ion-content>`,
  styles: `
    .okic { color: #16a34a; vertical-align: -3px; }
    /* The unit's stage on election day */
    .strip { display: flex; align-items: center; gap: 8px; margin: 10px 12px 0; }
    .strip-steps { flex: 1; display: flex; gap: 3px; }
    .strip-steps span { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 4px; }
    .strip-steps i { height: 5px; border-radius: 3px; background: #dfe3e8; }
    .strip-steps small { font-size: 10px; font-weight: 700; color: #98a2b0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .strip-steps .done i { background: var(--r-accent); } .strip-steps .now i { background: #f59e0b; } .strip-steps .now small { color: var(--r-ink); }
    .strip-steps .stop i { background: #dc2626; } .strip-steps .stop small { color: #b91c1c; }
    .tl { display: flex; align-items: center; gap: 4px; flex: none; border: 1px solid var(--r-line); background: #fff; border-radius: 999px; padding: 6px 10px;
      font: inherit; font-size: 12.5px; font-weight: 700; color: var(--r-ink-2); } .tl ion-icon { font-size: 16px; }
    .alertcard { margin: 12px 12px 0; padding: 14px; border-radius: 18px; border: 1.5px solid; }
    .alertcard.stop { background: #fef2f2; border-color: #fecaca; color: #7f1d1d; } .alertcard.bad { background: #fff1f2; border-color: #fda4af; color: #881337; }
    .alertcard.plain { background: #f8fafc; border-color: #cbd5e1; color: var(--r-ink); }
    .alertcard .ah { display: flex; align-items: center; gap: 8px; } .alertcard .ah ion-icon { font-size: 24px; } .alertcard .ah b { flex: 1; font-size: 17px; }
    .alertcard .ah span { font-weight: 800; font-size: 14px; } .alertcard p { margin: 8px 0 0; font-size: 14px; line-height: 1.4; }
    .evrow { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 12px; } .evrow.side { margin: 0 12px 4px; }
    .ev { min-height: 46px; padding: 0 14px; border-radius: 14px; border: 1.5px solid #d5dae1; background: #fff; font: inherit; font-size: 14.5px; font-weight: 700; color: var(--r-ink); }
    .ev.go { background: #16a34a; border-color: #16a34a; color: #fff; } .ev.bad { border-color: #fca5a5; color: #b91c1c; }
    .task.waiting { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; color: var(--r-muted); font-size: 14px; background: #fff; border-style: dashed; }
    .task.waiting b { color: var(--r-ink); }
    .yn.one { grid-template-columns: 1fr; } .qi.ok { color: #16a34a; }
    .ready-list { display: flex; flex-direction: column; gap: 4px; margin-top: 4px; font-size: 13.5px; }
    .ready-list span { display: flex; align-items: center; gap: 6px; } .ready-list ion-icon { font-size: 16px; flex: none; }
    .readynote { display: flex; gap: 6px; align-items: flex-start; margin-top: 8px; padding: 8px 10px; border-radius: 12px; background: #eff6ff; color: #1e3a8a; font-size: 13.5px; line-height: 1.35; }
    .readynote.self { background: #f8fafc; color: var(--r-ink-2); } .readynote ion-icon { font-size: 17px; flex: none; margin-top: 1px; }
    .chips-q { margin-top: 10px; font-size: 13px; font-weight: 700; color: var(--r-ink-2); }
    .chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
    .chips button { display: flex; align-items: center; gap: 4px; min-height: 38px; padding: 0 12px; border-radius: 999px; border: 1.5px solid #d5dae1; background: #fff;
      font: inherit; font-size: 13.5px; font-weight: 600; color: var(--r-ink); }
    .chips button.on { background: #fff7ed; border-color: #f59e0b; color: #9a3412; }
    /* Reporting an event: reasons, a note, the time */
    .evsheet-bg { position: fixed; inset: 0; background: rgba(15,23,42,.45); z-index: 30; display: flex; align-items: flex-end; }
    .evsheet { width: 100%; max-height: 90%; overflow: auto; background: #fff; border-radius: 22px 22px 0 0; padding: 18px 16px calc(18px + env(safe-area-inset-bottom)); }
    .evsheet h3 { margin: 0 0 4px; font-size: 19px; } .evsheet .sub { margin-bottom: 8px; }
    .reasons { display: grid; gap: 8px; margin: 10px 0; }
    .reasons button { min-height: 50px; text-align: left; padding: 0 14px; border-radius: 14px; border: 1.5px solid #d5dae1; background: #fff; font: inherit; font-weight: 700; font-size: 15px; }
    .reasons button.on { border-color: #dc2626; background: #fef2f2; color: #991b1b; }
    .evsheet textarea { width: 100%; min-height: 84px; margin-top: 8px; padding: 10px 12px; font: inherit; font-size: 16px; border: 1.5px solid #d5dae1; border-radius: 14px; }
    .when { display: flex; align-items: center; gap: 10px; margin-top: 12px; font-size: 14px; }
    .when input { font-size: 17px; padding: 6px 8px; border: 1.5px solid #d5dae1; border-radius: 10px; }
    .evbtns { display: grid; grid-template-columns: 1fr 2fr; gap: 8px; margin-top: 16px; }
    .evbtns button { min-height: 52px; border-radius: 14px; border: 0; font: inherit; font-size: 16px; font-weight: 800; }
    .evbtns .cancel { background: #eef1f4; color: var(--r-ink-2); } .evbtns .send { background: var(--r-accent); color: #fff; } .evbtns .send:disabled { opacity: .45; }
    /* Before / Election day / After */
    .phases { display: flex; gap: 4px; margin: 12px 12px 0; padding: 4px; border-radius: 16px; background: #e6e9ee; }
    .phases button { flex: 1; position: relative; min-height: 42px; border: 0; border-radius: 12px; background: transparent; font: inherit;
      font-size: 15px; font-weight: 700; color: var(--r-muted); }
    .phases button.on { background: #fff; color: var(--r-ink); box-shadow: 0 1px 3px rgba(20,23,31,.12); }
    .phases .live { display: inline-block; width: 7px; height: 7px; margin-left: 5px; vertical-align: 2px; border-radius: 50%; background: var(--r-accent); }
    /* Where the agent stands, and the one thing to do next */
    .hero { margin: 12px 12px 0; padding: 16px; border-radius: 20px; background: linear-gradient(135deg, #0f766e, #115e59); color: #fff; box-shadow: 0 6px 18px rgba(15,118,110,.25); }
    .hero.before { background: linear-gradient(135deg, #1f4e8c, #183f72); box-shadow: 0 6px 18px rgba(31,78,140,.22); }
    .hero.after { background: linear-gradient(135deg, #3d4652, #2b323b); box-shadow: 0 6px 18px rgba(20,23,31,.2); }
    .hero-top { display: flex; justify-content: space-between; align-items: center; font-size: 13px; }
    .eyebrow { font-weight: 800; letter-spacing: .06em; text-transform: uppercase; opacity: .85; } .count { opacity: .85; font-weight: 700; }
    .stage-now { display: block; font-size: 22px; line-height: 1.25; font-weight: 800; margin: 6px 0 12px; }
    .segs { display: flex; gap: 4px; } .segs i { flex: 1; height: 6px; border-radius: 3px; background: rgba(255,255,255,.25); }
    .segs i.done { background: #fff; } .segs i.now { background: #fbbf24; }
    .turn { display: flex; align-items: baseline; gap: 8px; margin-top: 12px; font-size: 14px; } .turn b { font-size: 26px; }
    .cta { display: flex; align-items: center; justify-content: center; gap: 8px; width: 100%; min-height: 52px; margin-top: 14px; border: 0; border-radius: 14px;
      background: #fff; color: #0f5c55; font: inherit; font-size: 17px; font-weight: 800; }
    .hero.needs { background: linear-gradient(135deg, #c2410c, #9a3412); box-shadow: 0 6px 18px rgba(194,65,12,.25); }
    .hero.before .cta { color: #183f72; } .hero.after .cta { color: #2b323b; } .hero.needs .cta { color: #9a3412; }
    result-check.pinned { display: block; margin: 12px 12px 0; }
    .cta ion-icon { font-size: 22px; } .cta:active { transform: scale(.98); }
    .wait { display: flex; align-items: center; gap: 6px; margin-top: 10px; font-size: 13px; background: rgba(255,255,255,.15); padding: 6px 10px; border-radius: 10px; }
    .roomtask, .irevnow { display: flex; align-items: center; gap: 12px; width: calc(100% - 24px); margin: 0 12px 10px; text-align: left; font: inherit; color: var(--r-ink); }
    .roomtask { border-color: #c7d7ee; background: #f3f7fd; } .irevnow { border-color: #fcd34d; background: #fffbeb; }
    .rt { flex: 1; min-width: 0; } .rt small { display: block; color: var(--r-blue); font-weight: 700; font-size: 12px; } .rt b { display: block; }
    .irevnow .rt small { color: #92400e; }
    .new { color: var(--r-urgent); }
    .quick { display: grid; gap: 8px; margin: 12px; }
    .quick button { display: flex; flex-direction: column; align-items: center; gap: 6px; padding: 10px 2px; border: 1px solid var(--r-line); border-radius: 16px;
      background: #fff; font: inherit; font-size: 12.5px; font-weight: 700; color: var(--r-ink); text-align: center; line-height: 1.2; }
    .quick button:active { background: #f8fafb; }
    .section-title { margin: 20px 16px 6px; }
    /* Each stage is a card; each question in it a smaller card of its own */
    .step { margin: 0 12px 10px; border-radius: 18px; background: #fff; border: 1px solid var(--r-line); overflow: hidden; }
    .step.now { border: 2px solid var(--r-accent); box-shadow: 0 4px 14px rgba(15,118,110,.12); }
    .step.locked { opacity: .6; }
    .head { width: 100%; display: flex; align-items: center; gap: 12px; padding: 14px; background: none; border: 0; text-align: left; font: inherit; color: inherit; }
    .dot { width: 36px; height: 36px; border-radius: 50%; display: grid; place-items: center; flex: none; font-weight: 800; background: #eef1f4; color: var(--r-ink-2); }
    .dot ion-icon { font-size: 18px; }
    .step.done .dot { background: #16a34a; color: #fff; } .step.now .dot { background: var(--r-accent); color: #fff; }
    .ht { flex: 1; min-width: 0; display: flex; flex-direction: column; } .ht b { font-size: 17px; font-weight: 800; }
    .ht small { color: var(--r-muted); font-size: 13px; margin-top: 2px; }
    .step.done .ht small { color: #15803d; }
    .chev { color: #98a2b0; font-size: 18px; flex: none; }
    .tag { font-size: 12px; font-weight: 800; color: #fff; background: var(--r-accent); padding: 3px 9px; border-radius: 999px; white-space: nowrap; }
    .tag.left { background: #fde7d6; color: var(--r-high); }
    .body { padding: 0 12px 12px; border-top: 1px solid var(--r-line-soft); }
    .task { margin: 10px 0 0; padding: 12px; border-radius: 14px; background: #f8fafb; border: 1px solid var(--r-line-soft); }
    .task.ok { background: #f3faf5; border-color: #d3ecdb; } .task.bad { background: #fff7ed; border-color: #fed7aa; }
    .task.irev.ready { background: #fffbeb; border-color: #fcd34d; } .task.plain { background: #fff; }
    .q { font-size: 16px; font-weight: 700; line-height: 1.3; color: var(--r-ink); } .qi { font-size: 20px; vertical-align: -4px; margin-right: 6px; color: var(--r-blue); }
    .sub { font-size: 13px; color: var(--r-muted); margin-top: 4px; line-height: 1.4; }
    .unitline { display: flex; align-items: center; gap: 6px; margin-top: 6px; font-weight: 700; color: var(--r-ink-2); } .unitline ion-icon { color: var(--r-accent); }
    .yn { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-top: 10px; }
    .yn button { display: flex; align-items: center; justify-content: center; gap: 6px; min-height: 52px; padding: 6px 8px; border-radius: 14px;
      border: 1.5px solid #d5dae1; background: #fff; font: inherit; font-size: 15px; font-weight: 700; line-height: 1.2; color: var(--r-ink); }
    .yn button ion-icon { font-size: 18px; flex: none; }
    .yn .yes.on { background: #16a34a; border-color: #16a34a; color: #fff; } .yn .no.on { background: #d97706; border-color: #d97706; color: #fff; }
    .task ion-button { margin-top: 10px; }
    .timeset { display: flex; gap: 10px; margin-top: 8px; }
    .timeset .now { flex: 1; min-height: 50px; border-radius: 14px; border: 0; background: var(--r-accent); color: #fff; font: inherit; font-weight: 600; font-size: 16px; }
    .timeset input { width: 130px; font-size: 18px; padding: 8px; border: 1.5px solid #d5dae1; border-radius: 12px; background: #fff; }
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
  phases = PHASES;
  latest = this.figs.latest;
  draft: Record<string, number | null> = {};
  editing = signal<string | null>(null);
  private rev = signal(0);
  /** null: follow the current stage; 'none': all closed; otherwise the stage the agent opened */
  private opened = signal<DayStage | 'none' | null>(null);
  /** null: follow the phase the agent is in; otherwise the one they tapped to look at */
  private picked = signal<Phase | null>(null);

  tasks = inject(Tasks);
  taskIcon(k: FieldTask) { return (TASK_TYPES[k.task_type] ?? TASK_TYPES.go_there).icon; }
  openTask(id: string) { void this.router.navigate(['/task', id]); }
  resultStatus = inject(ResultStatus);
  /** One line in the Counting card on how the check of the result went (the full card is pinned at the top) */
  resultLine(): { icon: string; text: string; tone: 'ok' | 'act' | 'wait' } | null {
    const r = this.resultStatus.latest(), c = this.resultStatus.check();
    if (!r || !c) return null;
    if (c === 'reading') return { icon: 'time-outline', text: r.sheet_status === 'reading' ? 'Reading your sheet photo…' : 'Saved. Checking it now…', tone: 'wait' };
    if (c === 'action') return { icon: 'alert-circle', text: 'Your result needs you: see the top of the screen', tone: 'act' };
    if (r.review?.review === 'resolved') return { icon: 'checkmark-circle', text: 'Final result agreed', tone: 'ok' };
    return { icon: 'checkmark-circle', text: r.sheet_status === 'matches' ? 'Sheet read: it matches the figures you sent.' : 'Result received', tone: 'ok' };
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
  unit = inject(UnitDay);
  private clockSvc = inject(Clock);
  strip = UNIT_STRIP;
  materials = MATERIALS;
  stripTitle(st: UnitStage) { return ({ setup: 'Setting up', voting: 'Voting', closed: 'Closed', counting: 'Counting', announced: 'Result', done: 'After' } as Record<string, string>)[st] ?? UNIT_STAGE_TITLES[st]; }
  clockNow() { this.clockSvc.min(); return Date.now(); }
  mins(n: number) { return n < 60 ? `${n} ${this.t('min')}` : `${Math.floor(n / 60)} h ${n % 60} ${this.t('min')}`; }

  // ---- the unit's stage and its events ----
  /** While stopped or moved: the ways back (and cancelled); the card at the top shows them */
  resolveEvents = computed(() => this.unit.available());
  /** Main steps are asked in the cards; these are the things that can happen at any time */
  private static MAIN = new Set(['voting_started', 'voting_closed', 'counting_started', 'result_announced', 'resumed_next_day']);
  sideEvents = computed(() => ['stopped', 'postponed', 'not_held', 'cancelled'].includes(this.unit.stage()) ? []
    : this.unit.available().filter((e) => !UnitPage.MAIN.has(e.code)));
  sheet = signal<{ code: string; label: string; reasons?: { code: string; label: string }[]; note?: 'required' | 'optional'; notePrompt?: string; category?: string; gate?: Task } | null>(null);
  reason = signal<string | null>(null);
  note = signal('');
  when = signal('');
  openEvent(code: string, gate?: Task) {
    const def = dayEvent(code), custom = this.unit.template().custom.find((c) => c.code === code);
    this.sheet.set({ code, label: this.unit.label(code), reasons: def?.reasons, note: def?.note ?? custom?.note, notePrompt: def?.notePrompt,
      category: def?.category ?? custom?.category, gate });
    this.reason.set(null); this.note.set(''); this.when.set(this.nowHHMM());
  }
  canSendEvent() {
    const e = this.sheet(); if (!e) return false;
    return (!e.reasons?.length || !!this.reason()) && (e.note !== 'required' || !!this.note().trim());
  }
  /** The time the agent set, today in Lagos; never in the future */
  private atFromWhen(): Date {
    const v = this.when(); if (!v) return new Date();
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Lagos' });
    const d = new Date(`${today}T${v}:00+01:00`);
    return isNaN(d.getTime()) || d.getTime() > Date.now() ? new Date() : d;
  }
  async sendEvent() {
    const e = this.sheet(); if (!e || !this.canSendEvent()) return;
    const at = this.atFromWhen();
    this.sheet.set(null);
    if (e.gate?.kind === 'stage') { await this.advanceThrough(e.gate.to, at); return; }
    await this.unit.report(e.code, { note: this.note().trim() || undefined, reason: this.reason() ?? undefined, at });
    this.afterEvent(e.code, at);
    this.rev.update((x) => x + 1);
    await this.ui.toast(e.category || e.reasons?.length ? 'Sent to the situation room' : this.outbox.online() ? 'Saved' : 'Saved on phone. It will send when there is signal.');
  }
  advance(task: Task) { if (task.kind === 'stage') void this.advanceThrough(task.to, new Date()); }
  /** The unit moves on to a stage, through any step the agent skipped (counting started means voting closed) */
  private async advanceThrough(to: UnitStage, at: Date) {
    if (this.unit.stage() === 'stopped') { await this.ui.alert('Voting is stopped', 'First say at the top whether voting started again.'); return; }
    const MAIN: [UnitStage, string][] = [['voting', 'voting_started'], ['closed', 'voting_closed'], ['counting', 'counting_started'], ['announced', 'result_announced']];
    for (const [st, code] of MAIN) {
      if (!this.unit.reached(st)) { await this.unit.report(code, { at }); this.afterEvent(code, at); }
      if (st === to) break;
    }
    this.rev.update((x) => x + 1);
  }
  /** Older parts of the app (and the room) read the times as answers */
  private afterEvent(code: string, at: Date) {
    const hhmm = at.toLocaleTimeString('en-GB', { timeZone: 'Africa/Lagos', hour: '2-digit', minute: '2-digit', hour12: false });
    if (code === 'voting_started' && !this.cl.answers()['start_time']) void this.cl.answer('start_time', hhmm);
    if (code === 'voting_closed' && !this.cl.answers()['voting_ended']) void this.cl.answer('voting_ended', hhmm);
  }
  waitsFor(id: DayStage, task: Task) { this.rev(); this.unit.stage(); return this.day.waitsFor(id, task); }
  /** The "comes after" note shows once, under the step it waits for */
  firstWaiting(id: DayStage, task: Task) { const l = this.tasksOf(id), i = l.indexOf(task); return i > 0 && l[i - 1].kind === 'stage'; }
  eventTime(code: string) {
    const e = [...this.unit.events()].reverse().find((x) => x.code === code);
    if (e) return this.time(e.at);
    const a = this.cl.answers();
    return code === 'voting_started' && a['start_time'] ? this.clock12(a['start_time']) : code === 'voting_closed' && a['voting_ended'] ? this.clock12(a['voting_ended']) : '';
  }

  // ---- readiness before election day ----
  readyNote(code: string): { icon: string; text: string; self: boolean } | null {
    const q = this.unit.question(code);
    switch (q?.readiness) {
      case 'urgent': return { icon: 'call', text: 'Your coordinator and the help desk have been told. They will call you.', self: false };
      case 'coordinator': return { icon: 'person', text: 'Sent to your coordinator. If it is not sorted by 6 pm the day before, the situation room is told.', self: false };
      case 'self': return { icon: 'battery-charging', text: code === 'phone_ready' ? 'Only you can do this: charge them tonight, before you sleep.' : 'Only you can sort this out before election day.', self: true };
      default: return null;
    }
  }
  /** What is still in the way, for the panel at the top */
  readiness = computed(() => {
    const a = this.cl.answers();
    return this.unit.template().questions.filter((q) => q.phase === 'before' && q.readiness && !q.off && a[q.code] === 'no')
      .map((q) => ({ code: q.code, self: q.readiness === 'self',
        icon: q.readiness === 'self' ? 'battery-charging' : 'alert-circle',
        text: `${q.problemTitle ?? q.text}${q.readiness === 'self' ? '' : ': ' + this.t('your coordinator is on it')}` }));
  });

  // ---- missing materials ----
  private missingDraft = signal<string[] | null>(null);
  missing = computed(() => this.missingDraft() ?? (this.cl.answers()['materials_missing'] ? String(this.cl.answers()['materials_missing']).split(', ') : []));
  missingSent = computed(() => this.cl.answers()['materials_missing'] as string | undefined);
  toggleMissing(m: string) { const l = this.missing(); this.missingDraft.set(l.includes(m) ? l.filter((x) => x !== m) : [...l, m]); }
  async sendMissing() {
    const list = this.missing(); if (!list.length) return;
    const text = list.join(', ');
    await this.cl.answer('materials_missing', text);
    await this.outbox.add('incident', { pu: this.api.me()!.area_code, category: 'materials_late', severity: 'medium', description: `Missing: ${text}` }, 'Materials missing');
    this.missingDraft.set(null);
    await this.ui.toast('Sent to the situation room');
  }

  turnout = computed(() => { const l = this.latest(); return l.registered && l.accredited != null ? l.accredited / l.registered : null; });
  resultSent = this.day.resultSent;
  irev = inject(IrevChecks);
  loc = inject(UnitLocations);
  looking = signal(false);
  /** Where the IReV step stands: no result yet, waiting for INEC, sheet ready to compare, or answered */
  irevState = computed<'no_result' | 'waiting' | 'ready' | 'matches' | 'differs'>(() => {
    if (this.irev.pending().length) return 'ready';
    const last = this.irev.list()[0];
    if (last?.status === 'matches' || last?.status === 'differs') return last.status;
    if (last?.status === 'unclear') return 'differs';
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
  // ---- phases ----
  phase = computed<Phase>(() => this.picked() ?? this.day.phase());
  pickPhase(p: Phase) { this.picked.set(p === this.day.phase() ? null : p); this.opened.set(null); }
  phaseStages = computed(() => { this.rev(); return stagesOf(this.phase()).filter((s) => this.tasksOf(s.id).length); });
  sectionTitle() { return PHASES.find((p) => p.id === this.phase())!.section; }
  /** The stage being worked on in the phase on screen */
  here = computed(() => { this.rev(); this.cl.answers(); this.figs.history(); return this.day.currentIn(this.phase()); });
  isNow(id: DayStage) { return this.here() === id && !this.stageDone(id) && !this.locked(id); }
  optional(id: DayStage) { this.rev(); return this.day.optional(id); }
  unitLine() { const m = this.api.me(); return [m?.area_name, m?.area_code].filter(Boolean).join(' · '); }

  /** The result check needs the agent (different figures, unreadable photo, another unit's sheet): it leads the screen */
  mustAct = computed(() => this.api.isAgent() && this.phase() !== 'before' && this.resultStatus.check() === 'action');
  eyebrow(): string {
    if (this.mustAct()) return this.t('Action needed · result');
    switch (this.phase()) {
      case 'before': {
        const d = this.day.daysToGo();
        return d == null || d < 0 ? this.t('Before election day') : d === 0 ? this.t('Election day is today')
          : d === 1 ? this.t('Election day is tomorrow') : `${d} ${this.t('days to election day')}`;
      }
      case 'after': return this.t('After election day');
      default: { const c = this.current(); return c ? `${this.t('Now')} · ${this.t(STAGES.find((s) => s.id === c)!.title)}` : this.t('All done'); }
    }
  }
  /** The one next thing to do in the phase on screen, said plainly */
  heroTitle(): string {
    if (this.mustAct()) {
      const r = this.resultStatus.latest()!;
      return this.t(r.sheet_status === 'unreadable' ? 'Take the sheet photo again' : r.sheet_status === 'wrong_unit' ? 'This photo shows another unit\'s sheet'
        : 'Your sheet photo shows different figures');
    }
    const n = this.nextStep();
    if (n) return n;
    if (this.phase() === 'before') {
      const r = this.readiness();
      if (r.some((x) => !x.self)) return this.t('Not ready yet: your coordinator is sorting it out');
      if (r.length) return this.t('Almost ready');
      return this.t('You are ready for election day');
    }
    if (this.phase() === 'day' && this.unit.ended()) return this.t(this.unit.stage() === 'cancelled' ? 'Cancelled at your unit' : 'Voting did not hold');
    if (this.phase() === 'after') return this.irevState() === 'waiting' ? this.t('Waiting for INEC to upload your sheet') : this.t('Thank you. Your work is done.');
    return this.t('Your day is complete');
  }
  /** What the big button in the hero does: the next task itself where it has a page, otherwise opens its card */
  heroAction(): { label: string; icon: string; run: () => void } | null {
    this.rev();
    if (this.mustAct()) {
      const r = this.resultStatus.latest()!;
      if (r.sheet_status === 'unreadable' || r.sheet_status === 'wrong_unit') {
        return { label: 'Take the photo again', icon: 'camera', run: () => void this.router.navigate(['/result'], { queryParams: { photo: 1 } }) };
      }
      return { label: 'Check it now', icon: 'arrow-down', run: () => document.getElementById('result-check')?.scrollIntoView({ behavior: 'smooth', block: 'center' }) };
    }
    const id = this.here(); if (!id) return null;
    if (this.phase() === 'day' && ['stopped', 'postponed', 'not_held', 'cancelled'].includes(this.unit.stage())) return null;
    if (this.locked(id) || (id === 'opening' && !this.ci.checkedIn())) return { label: 'Check in', icon: 'location', run: () => void this.checkIn() };
    const task = this.tasksOf(id).find((x) => this.day.taskDone(x) === false);
    if (!task) return null;
    const go = (url: string) => () => void this.router.navigateByUrl(url);
    switch (task.kind) {
      case 'accreditation': return { label: 'Count accredited voters', icon: 'people', run: go('/accredited') };
      case 'count': return { label: 'Open live count', icon: 'speedometer', run: go('/count') };
      case 'result': return { label: 'Fill in the result sheet', icon: 'document-text', run: go('/result') };
      case 'irev': return this.irevState() === 'ready' ? { label: 'Compare with IReV now', icon: 'alert-circle', run: go('/irev-check') } : null;
      case 'figures': return { label: 'Enter the figures', icon: 'create-outline', run: () => this.focus(id) };
      case 'stage': return { label: this.unit.label(task.event), icon: 'checkmark-circle', run: () => this.advance(task) };
      default: return { label: 'Answer now', icon: 'chevron-down', run: () => this.focus(id) };
    }
  }
  /** Open a stage's card and bring it into view */
  private focus(id: DayStage) {
    this.opened.set(id);
    setTimeout(() => document.getElementById('stage-' + id)?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50);
  }
  /** The buttons under the hero: only what can be used now. Live count and Result join once counting starts. */
  quick = computed(() => {
    this.rev();
    const go = (url: string) => () => void this.router.navigateByUrl(url);
    const report = { icon: 'warning', tone: 'orange', label: 'Report', run: () => void this.report() };
    const call = { icon: 'call', tone: 'grey', label: 'Ask to be called', run: go('/callback') };
    const count = { icon: 'speedometer', tone: 'teal', label: 'Live count', run: go('/count') };
    const result = { icon: 'document-text', tone: 'blue', label: 'Result', run: go('/result') };
    if (this.phase() === 'before') return [call, { icon: 'chatbubbles', tone: 'teal', label: 'Message your coordinator', run: go('/tabs/chats') }];
    if (this.phase() === 'after') return this.api.isAgent() ? [result, report, call] : [report, call];
    // Live count from counting; Result once it is announced (or already sent)
    if (!this.api.isAgent()) return [report, call];
    const counting = this.day.reached('counting'), announced = this.day.reached('announced');
    return [...(counting ? [count] : []), ...(announced ? [result] : []), report, call];
  });

  /** The first thing still to do in the stage being worked on, said plainly */
  nextStep(): string {
    this.rev();
    const c = this.here(); if (!c) return '';
    if (this.locked(c) || (c === 'opening' && !this.ci.checkedIn())) return this.t('Check in when you reach your polling unit');
    const task = this.tasksOf(c).find((x) => this.day.taskDone(x) === false);
    if (!task) return '';
    switch (task.kind) {
      case 'question': return this.t(task.item.text);
      case 'stage': return this.t(task.ask);
      case 'figures': return this.t('Send the figures for this stage');
      case 'accreditation': return this.t('Send how many are accredited so far');
      case 'count': return this.t('Open live count and tap each ballot');
      case 'result': return this.t('Fill in the result sheet');
      case 'irev': return this.irevState() === 'ready' ? this.t('Your sheet is on IReV. Compare it now.') : this.t('Check IReV for your unit');
      default: return '';
    }
  }
  current = this.day.current;
  isBefore(id: DayStage) {
    const c = this.here(), list = stagesOf(this.phase());
    return !!c && list.findIndex((s) => s.id === id) < list.findIndex((s) => s.id === c);
  }
  /** Election day waits for a check-in (opening holds the check-in itself) */
  locked(id: DayStage) { return this.day.phaseOf(id) === 'day' && id !== 'opening' && this.ci.required(); }
  isOpen(id: DayStage) { this.rev(); return (this.opened() ?? this.here()) === id; }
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
    if (value !== 'no' || !i.problem) return;
    if (i.code === 'materials_present') return;   // the missing items are picked first, then sent
    if (i.code === 'bvas_working' && this.unit.available().some((e) => e.code === 'bvas_stopped')) { this.openEvent('bvas_stopped'); return; }
    const q = this.unit.question(i.code);
    if (q?.raise === 'auto') {
      await this.outbox.add('incident', { pu: this.api.me()!.area_code, category: i.problem, severity: q.severity ?? undefined,
        description: `${q.text}: ${q.no ?? 'No'}` }, q.problemTitle ?? q.text);
      await this.ui.toast('Sent to the situation room');
      return;
    }
    if (await this.ui.confirm('Report this problem?', 'The situation room will be told straight away.', 'Report', 'Not now')) {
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
      case 'opening': if (this.ci.checkedIn()) parts.push(`${this.t('Checked in')} ${this.time(this.ci.state().arrival ?? this.ci.state().last ?? this.ci.state().first!)}`);
        if (l.registered != null) parts.push(`${l.registered} ${this.t('on register')}`); break;
      case 'voting': if (a['start_time']) parts.push(`${this.t('started')} ${this.clock12(a['start_time'])}`);
        if (l.accredited != null) parts.push(`${l.accredited} ${this.t('accredited')}`);
        if (a['voting_ended']) parts.push(`${this.t('ended')} ${this.clock12(a['voting_ended'])}`); break;
      case 'counting': if (l.total_valid != null) parts.push(`${l.total_valid} ${this.t('valid')} · ${this.t('used')} ${usedBallots(l) ?? '?'}`);
        else if (this.total()) parts.push(`${this.total()} ${this.t('ballots called')}`); break;
      case 'sheet': if (a['ec8a_handed'] === 'yes') parts.push(this.t('Copy handed in'));
        if (this.irevState() === 'matches') parts.push(this.t('IReV matches')); else if (this.irevState() === 'differs') parts.push(this.t('IReV differs')); break;
    }
    if (!parts.length && !n) return '';
    if (n < all) parts.push(`${n}/${all}`);
    return parts.join(' · ');
  }

  pct(x: number) { return `${Math.round(x * 100)}%`; }
  time(iso: string) { return new Date(iso).toLocaleTimeString('en-GB', { hour: 'numeric', minute: '2-digit', hour12: true }); }
}
