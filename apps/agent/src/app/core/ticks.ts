import { ChangeDetectionStrategy, Component, inject, input } from '@angular/core';
import { IonIcon } from '@ionic/angular';
import { I18n } from './i18n';

/**
 * Chat-style ticks, which people already read without thinking: grey ✓ sent, grey ✓✓ reached their app,
 * blue ✓✓ read (a task: seen). The same marks in a chat, the chat list and on tasks.
 */
@Component({
  selector: 'app-ticks',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [IonIcon],
  template: `<ion-icon [name]="state() === 'sent' ? 'checkmark' : 'checkmark-done'" [class.read]="state() === 'read'"
    [attr.aria-label]="i18n.t(state() === 'read' ? (seen() ? 'Seen' : 'Read') : state() === 'delivered' ? 'Delivered' : 'Sent')" role="img" />`,
  styles: `:host { display: inline-flex; align-items: center; flex: none; }
    ion-icon { font-size: var(--tick-size, 16px); color: var(--ion-color-medium, #8a94a0); } ion-icon.read { color: #2b8be6; }`,
})
export class Ticks {
  readonly state = input.required<'sent' | 'delivered' | 'read'>();
  /** a task: "Seen" rather than "Read" */
  readonly seen = input(false);
  protected readonly i18n = inject(I18n);
}
