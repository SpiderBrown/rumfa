import { bootstrapApplication } from '@angular/platform-browser';
import { appConfig } from './app/app.config';
import { App } from './app/app';

bootstrapApplication(App, appConfig)
  .then(() => {
    if ('serviceWorker' in navigator) {
      // The service worker shows notifications (and, online, keeps the app for offline use). On a local copy it
      // caches nothing (file names there don't change with the code), and any cache left from before is removed.
      if (['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname)) {
        void caches?.keys().then((ks) => ks.filter((k) => k.startsWith('rumfa-')).forEach((k) => void caches.delete(k)));
      }
      void navigator.serviceWorker.register('/service-worker.js').catch((err) => console.error('PWA service worker registration failed', err));
    }
  })
  .catch((err) => console.error(err));
