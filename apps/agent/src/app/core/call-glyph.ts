import { Component, input } from '@angular/core';

/**
 * A call's direction and outcome, drawn like WhatsApp's call log: a handset with a straight arrow, ↗ for a call out,
 * ↙ for a call in; red when nobody answered, green when someone did. (Material's own missed-call icons bounce.)
 */
@Component({
  selector: 'app-call-glyph',
  template: `
  <svg viewBox="0 0 24 24" [attr.width]="size()" [attr.height]="size()" [class.miss]="missed()" role="img" [attr.aria-label]="label()">
    <!-- handset, lower left -->
    <path transform="translate(0 4) scale(.8)"
      d="M6.62 10.79c1.44 2.83 3.76 5.14 6.59 6.59l2.2-2.2c.27-.27.67-.36 1.02-.24 1.12.37 2.33.57 3.57.57.55 0 1 .45 1 1V20c0 .55-.45 1-1 1-9.39 0-17-7.61-17-17 0-.55.45-1 1-1h3.5c.55 0 1 .45 1 1 0 1.25.2 2.45.57 3.57.11.35.03.74-.25 1.02l-2.2 2.2z" />
    <!-- straight arrow, upper right: out points up and away, in points down towards the handset -->
    @if (way() === 'out') {
      <path class="arrow" d="M14 9.5 L21 2.5 M15.5 2.5 H21 V8" />
    } @else {
      <path class="arrow" d="M21 2.5 L14 9.5 M14 4 V9.5 H19.5" />
    }
  </svg>`,
  styles: `
    :host { display: inline-flex; flex: none; vertical-align: middle; }
    svg { fill: #16a34a; } svg.miss { fill: #dc2626; }
    .arrow { fill: none; stroke: #16a34a; stroke-width: 2.2; stroke-linecap: round; stroke-linejoin: round; } svg.miss .arrow { stroke: #dc2626; }
  `,
})
export class CallGlyph {
  way = input<'out' | 'in'>('out');
  missed = input(false);
  size = input(16);
  label = input('');
}
