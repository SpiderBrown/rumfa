import { bootstrapApplication } from '@angular/platform-browser';
import { Capacitor } from '@capacitor/core';
import { addIcons } from 'ionicons';
import {
  alertCircle, arrowBack, arrowForward, location, call, callOutline, camera, chatbubbles, checkmarkCircle, chevronForward, cloudUploadOutline, documentText, helpCircle, home, list, locationOutline, logOut, mail, people, personAdd, refresh, send, shieldCheckmark, speedometer, timeOutline, videocam, warning, closeCircle, phonePortrait, map, arrowUndo, flame, fileTrayFull, skull, handLeft, cash, hourglass, fingerPrint, personRemove, newspaper, cloudOffline, ellipsisHorizontalCircle, ellipseOutline, clipboard, checkmark, today, personCircle, chatbubble, lockClosed, createOutline, informationCircleOutline, cloudDoneOutline, cloudOfflineOutline, cloudDone, language, business, key, backspaceOutline, wifi, notifications, notificationsOutline, mic, micOutline, school, add, remove, image, images, trash, close, navigate, walk, ban, megaphone, headset, calendar, alarm, barChart, statsChart, pulse, checkmarkDone, chevronBack, chevronDown, chevronUp, cameraOutline, imagesOutline, documentTextOutline, alertCircleOutline, personOutline, peopleOutline, chatbubblesOutline, timerOutline, flag, helpCircleOutline, phonePortraitOutline, trendingUp, archive, cube, eyeOff, cameraReverse, flash, flashOff, stopCircle, radioButtonOn, mapOutline, homeOutline, listOutline, sync, layers, ellipsisHorizontal, sendOutline, attach, radioButtonOff, checkmarkCircleOutline, personAddOutline, locationSharp, pin, shieldOutline, sparkles, calendarOutline, reader, readerOutline, cloudDownloadOutline, downloadOutline, eye, refreshOutline, thumbsUp, thumbsDown, closeCircleOutline, caretForward, playCircle, search, checkbox, person, addCircle, paperPlane, power, removeCircle,
} from 'ionicons/icons';
import { appConfig } from './app/app.config';
import { App } from './app/app';

addIcons({
  alertCircle, arrowBack, arrowForward, location, call, callOutline, camera, chatbubbles, checkmarkCircle, chevronForward, cloudUploadOutline, documentText, helpCircle, home, list, locationOutline, logOut, mail, people, personAdd, refresh, send, shieldCheckmark, speedometer, timeOutline, videocam, warning, closeCircle, phonePortrait, map, arrowUndo, flame, fileTrayFull, skull, handLeft, cash, hourglass, fingerPrint, personRemove, newspaper, cloudOffline, ellipsisHorizontalCircle, ellipseOutline, clipboard, checkmark, today, personCircle, chatbubble, lockClosed, createOutline, informationCircleOutline, cloudDoneOutline, cloudOfflineOutline, cloudDone, language, business, key, backspaceOutline, wifi, notifications, notificationsOutline, mic, micOutline, school, add, remove, image, images, trash, close, navigate, walk, ban, megaphone, headset, calendar, alarm, barChart, statsChart, pulse, checkmarkDone, chevronBack, chevronDown, chevronUp, cameraOutline, imagesOutline, documentTextOutline, alertCircleOutline, personOutline, peopleOutline, chatbubblesOutline, timerOutline, flag, helpCircleOutline, phonePortraitOutline, trendingUp, archive, cube, eyeOff, cameraReverse, flash, flashOff, stopCircle, radioButtonOn, mapOutline, homeOutline, listOutline, sync, layers, ellipsisHorizontal, sendOutline, attach, radioButtonOff, checkmarkCircleOutline, personAddOutline, locationSharp, pin, shieldOutline, sparkles, calendarOutline, reader, readerOutline, cloudDownloadOutline, downloadOutline, eye, refreshOutline, thumbsUp, thumbsDown, closeCircleOutline, caretForward, playCircle, search, checkbox, person, addCircle, paperPlane, power, removeCircle,
});
bootstrapApplication(App, appConfig)
  .then(() => {
    if (!Capacitor.isNativePlatform() && 'serviceWorker' in navigator) {
      // On a local copy (ng serve, a dev build) the offline cache would keep serving the first code it saw, since
      // file names there don't change with the code: no offline cache there, and any left from before is removed.
      if (['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname)) {
        void navigator.serviceWorker.getRegistrations().then((rs) => rs.forEach((r) => void r.unregister()));
        void caches?.keys().then((ks) => ks.filter((k) => k.startsWith('rumfa-')).forEach((k) => void caches.delete(k)));
      } else {
        void navigator.serviceWorker.register('/service-worker.js').catch((err) => console.error('PWA service worker registration failed', err));
      }
    }
  })
  .catch((err) => console.error(err));
