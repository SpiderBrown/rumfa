import { Injectable, inject, signal } from '@angular/core';
import { Api } from './api';

export type PushState = 'on' | 'off' | 'denied' | 'install' | 'unsupported';

/**
 * Notifications for the app installed from the browser (Web Push): when the app is closed, the phone still shows new
 * messages, tasks and calls. The browser gets a subscription made with Rumfa's public key, and the API keeps it as
 * this person's "device". On an iPhone this works only in the app added to the Home Screen (iOS 16.4 and later).
 */
@Injectable({ providedIn: 'root' })
export class WebPush {
  private api = inject(Api);
  readonly state = signal<PushState>('off');

  supported() { return typeof window !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window; }
  /** An iPhone or iPad in Safari, not the Home Screen app: it must be added first */
  needsInstall() {
    const ios = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const standalone = matchMedia('(display-mode: standalone)').matches || (navigator as any).standalone === true;
    return ios && !standalone;
  }

  /**
   * Make sure this browser gets notifications. `ask`: show the browser's question if it hasn't been answered (only
   * from a tap: browsers ignore it otherwise). Without `ask` it only refreshes a subscription already allowed.
   */
  async ensure(ask = false): Promise<PushState> {
    if (!this.supported()) return this.set(this.needsInstall() ? 'install' : 'unsupported');
    let perm = Notification.permission;
    if (perm === 'default' && ask) perm = await Notification.requestPermission();
    if (perm === 'denied') return this.set('denied');
    if (perm !== 'granted') return this.set('off');
    try {
      const reg = await navigator.serviceWorker.ready;
      const { publicKey } = await this.api.get<{ publicKey: string }>('/me/push-key');
      const key = fromB64(publicKey);
      let sub = await reg.pushManager.getSubscription();
      // made with another key (a new server): start again
      if (sub && sub.options.applicationServerKey && !same(new Uint8Array(sub.options.applicationServerKey), key)) { await sub.unsubscribe(); sub = null; }
      sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key as BufferSource });
      const token = JSON.stringify(sub);
      await this.api.post('/me/device-tokens', { token, platform: 'web' });
      this.api.pushToken = token;   // removed when they sign out
      return this.set('on');
    } catch (e) {
      console.warn('Notifications could not be turned on', e);
      return this.set('off');
    }
  }
  private set(s: PushState) { this.state.set(s); return s; }
}

function fromB64(b64: string): Uint8Array {
  const pad = '='.repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}
function same(a: Uint8Array, b: Uint8Array) { return a.length === b.length && a.every((x, i) => x === b[i]); }
