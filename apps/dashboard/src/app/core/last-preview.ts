import { Component, computed, input } from '@angular/core';
import { MatIconModule } from '@angular/material/icon';
import { CallGlyph } from './call-glyph';
import type { Conversation } from './inbox';

/**
 * The last line of a conversation in a list, like a chat app: "You: " or the sender's name, an icon for what it is
 * (a call drawn which way it went and whether anyone answered, a mic for a voice note, a camera for a photo), then
 * the words.
 */
@Component({
  selector: 'app-last-preview',
  imports: [MatIconModule, CallGlyph],
  template: `
    @if (c().last; as l) {
      <span class="who">{{ prefix() }}</span>
      @if (l.kind === 'call') { <app-call-glyph [way]="l.call?.dir ?? (l.body?.includes('You called') || l.body?.includes('No answer') ? 'out' : 'in')"
        [missed]="l.call?.missed ?? (!!l.body && (l.body.includes('Missed') || l.body.includes('No answer')))" [size]="15" /> }
      @else if (icon(); as i) { <mat-icon class="k" aria-hidden="true">{{ i }}</mat-icon> }
      <span class="txt" [class.miss]="l.kind === 'call' && (l.call?.missed ?? l.body?.includes('Missed'))">{{ text() }}</span>
    }`,
  styles: `
    :host { display: flex; align-items: center; gap: 3px; min-width: 0; overflow: hidden; }
    .who { flex: none; } .txt { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; } .txt.miss { color: #b42318; }
    .k { font-size: 15px; width: 15px; height: 15px; flex: none; color: var(--r-muted); }
  `,
})
export class LastPreview {
  c = input.required<Conversation>();
  /** 'mine': only "You: " (a direct chat); 'sender': also who wrote it (groups and cases) */
  who = input<'mine' | 'sender'>('sender');
  prefix = computed(() => {
    const l = this.c().last;
    if (!l || l.kind === 'call') return '';
    return l.mine ? 'You: ' : this.who() === 'sender' && l.sender ? `${l.sender}: ` : '';
  });
  icon = computed(() => ({ voice: 'mic', photo: 'photo_camera', video: 'videocam' } as Record<string, string>)[this.c().last?.kind ?? ''] ?? null);
  text = computed(() => {
    const l = this.c().last!;
    if (l.kind === 'call') return (l.body ?? 'Call').replace(/^📞\s*/u, '');
    return l.body || ({ photo: 'Photo', video: 'Video', voice: 'Voice note' } as Record<string, string>)[l.kind] || 'Message';
  });
}
