import { inject } from '@angular/core';
import { Router, type CanActivateFn, type Routes } from '@angular/router';
import { Api } from './core/api';
import { Pin } from './core/pin';
import { Checkin } from './core/checkin';

/** Phone activated, PIN entered, and onboarded. */
const ready: CanActivateFn = (_route, state) => {
  const s = inject(Api), pin = inject(Pin), r = inject(Router);
  if (!s.hasDevice() || !pin.hasPin() || !s.me()) return r.parseUrl('/login');
  // also renews an expired session with the PIN; then goes on to where they were going (a tapped notification)
  if (!pin.unlocked()) return r.createUrlTree(['/lock'], { queryParams: state.url && state.url !== '/' ? { next: state.url } : {} });
  if (!s.me()!.onboarded_at) return r.parseUrl('/onboarding');
  return true;
};

/** Field pages (checklist, report, live count, result) wait for check-in at the unit. SOS never waits. */
const checkedIn: CanActivateFn = (route) => {
  const s = inject(Api), r = inject(Router);
  if (route.queryParamMap.get('sos') === '1' || !s.atUnit() || !inject(Checkin).required()) return true;
  return r.parseUrl('/');
};

/** Where "/" lands: coordinators on their area, everyone else on Today. */
const landing: CanActivateFn = () => inject(Router).parseUrl(inject(Api).isCoordinator() ? '/tabs/area' : '/tabs/today');

export const routes: Routes = [
  { path: 'login', loadComponent: () => import('./pages/login').then((m) => m.default) },
  { path: 'lock', loadComponent: () => import('./pages/lock').then((m) => m.default) },
  { path: 'onboarding', loadComponent: () => import('./pages/onboarding').then((m) => m.default) },
  // Main sections as bottom tabs (by role); everything below opens on top of them
  {
    path: 'tabs', canActivate: [ready], loadComponent: () => import('./pages/tabs').then((m) => m.default),
    children: [
      { path: 'today', loadComponent: () => import('./pages/unit').then((m) => m.default) },
      { path: 'chats', loadComponent: () => import('./pages/messages').then((m) => m.default) },
      { path: 'me', loadComponent: () => import('./pages/me').then((m) => m.default) },
      { path: 'area', loadComponent: () => import('./pages/coord-map').then((m) => m.default) },
      { path: 'requests', loadComponent: () => import('./pages/coord-callbacks').then((m) => m.default) },
      { path: 'tasks', loadComponent: () => import('./pages/tasks').then((m) => m.default) },
      { path: 'issues', loadComponent: () => import('./pages/issues').then((m) => m.default) },
      { path: '', pathMatch: 'full', redirectTo: 'today' },
    ],
  },
  { path: '', pathMatch: 'full', canActivate: [ready, landing], children: [] },
  // After holding SOS (already sent): never waits for check-in
  { path: 'sos/:id', canActivate: [ready], loadComponent: () => import('./pages/sos').then((m) => m.default) },
  { path: 'report', canActivate: [ready, checkedIn], loadComponent: () => import('./pages/report').then((m) => m.default) },
  { path: 'result', canActivate: [ready, checkedIn], loadComponent: () => import('./pages/result').then((m) => m.default) },
  { path: 'timeline', canActivate: [ready], loadComponent: () => import('./pages/timeline').then((m) => m.default) },
  { path: 'irev-check', canActivate: [ready], loadComponent: () => import('./pages/irev-check').then((m) => m.default) },
  { path: 'count', canActivate: [ready, checkedIn], loadComponent: () => import('./pages/count').then((m) => m.default) },
  { path: 'accredited', canActivate: [ready, checkedIn], loadComponent: () => import('./pages/accredited').then((m) => m.default) },
  { path: 'callback', canActivate: [ready], loadComponent: () => import('./pages/callback').then((m) => m.default) },
  { path: 'chat/:id', canActivate: [ready], loadComponent: () => import('./pages/chat').then((m) => m.default) },
  { path: 'announcements', canActivate: [ready], loadComponent: () => import('./pages/announcements').then((m) => m.default) },
  { path: 'photos', canActivate: [ready], loadComponent: () => import('./pages/photos').then((m) => m.default) },
  { path: 'coord/ready', canActivate: [ready], loadComponent: () => import('./pages/coord-ready').then((m) => m.default) },
  { path: 'coord/team', canActivate: [ready], loadComponent: () => import('./pages/coord-team').then((m) => m.default) },
  { path: 'coord/contact', canActivate: [ready], loadComponent: () => import('./pages/coord-contact').then((m) => m.default) },
  { path: 'person/:id', canActivate: [ready], loadComponent: () => import('./pages/person').then((m) => m.default) },
  { path: 'issue/:id', canActivate: [ready], loadComponent: () => import('./pages/issue').then((m) => m.default) },
  { path: 'pin-unit', canActivate: [ready], loadComponent: () => import('./pages/pin-unit').then((m) => m.default) },
  { path: 'pin-unit/:code', canActivate: [ready], loadComponent: () => import('./pages/pin-unit').then((m) => m.default) },
  { path: 'unit-view/:code', canActivate: [ready], loadComponent: () => import('./pages/unit-view').then((m) => m.default) },
  { path: 'task-new', canActivate: [ready], loadComponent: () => import('./pages/new-task').then((m) => m.default) },
  { path: 'task/:id', canActivate: [ready], loadComponent: () => import('./pages/task').then((m) => m.default) },
  { path: 'live/:id', canActivate: [ready], loadComponent: () => import('./pages/live').then((m) => m.default) },
  // Older addresses (links, notifications) lead to the tabs
  { path: 'unit', redirectTo: 'tabs/today' },
  { path: 'checklist', redirectTo: 'tabs/today' },
  { path: 'quick', redirectTo: 'count' },
  { path: 'messages', redirectTo: 'tabs/chats' },
  { path: 'help', redirectTo: 'tabs/me' },
  { path: 'coord/map', redirectTo: 'tabs/area' },
  { path: 'coord/callbacks', redirectTo: 'tabs/requests' },
  { path: '**', redirectTo: '' },
];
