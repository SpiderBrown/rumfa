import { inject } from '@angular/core';
import { Router, type CanActivateFn, type Routes } from '@angular/router';
import { Api } from './core/api';

const signedIn: CanActivateFn = () => {
  const s = inject(Api);
  return s.me() ? true : inject(Router).parseUrl('/login');
};
/** Where "/" lands: each role on the page it works from */
const landing: CanActivateFn = () => {
  const role = inject(Api).me()?.role ?? '';
  const to = role === 'analyst' ? '/election-day' : role === 'voice_ops' ? '/voice' : '/room';
  return inject(Router).parseUrl(to);
};
const addon = (a: 'voice' | 'airtime'): CanActivateFn => () => inject(Api).addons()[a] || inject(Router).parseUrl('/');
const roles = (...r: string[]): CanActivateFn => () => r.includes(inject(Api).me()?.role ?? '') || inject(Router).parseUrl('/');

export const routes: Routes = [
  { path: 'login', loadComponent: () => import('./pages/login').then((m) => m.LoginPage) },
  {
    path: '', canActivate: [signedIn], loadComponent: () => import('./shell').then((m) => m.Shell),
    children: [
      { path: '', pathMatch: 'full', canActivate: [landing], children: [] },
      // One page for the queue and the case open beside it: opening a case keeps the list as it is (no reload, no flicker)
      { path: 'room', loadComponent: () => import('./pages/room/queue').then((m) => m.QueuePage),
        children: [{ path: '', children: [] }, { path: 'case/:id', children: [] }] },
      { path: 'team', canActivate: [roles('operator', 'supervisor', 'analyst', 'legal', 'security', 'admin')], loadComponent: () => import('./pages/team').then((m) => m.TeamPage) },
      { path: 'election-day', canActivate: [roles('operator', 'supervisor', 'analyst', 'legal', 'security', 'admin')], loadComponent: () => import('./pages/election-day').then((m) => m.ElectionDayPage) },
      { path: 'map', canActivate: [roles('operator', 'supervisor', 'analyst', 'legal', 'security', 'admin')], loadComponent: () => import('./pages/map').then((m) => m.MapPage) },
      { path: 'unit/:pu', canActivate: [roles('operator', 'supervisor', 'analyst', 'legal', 'security', 'admin')], loadComponent: () => import('./pages/unit-day').then((m) => m.UnitDayPage) },
      { path: 'polling-day', canActivate: [roles('operator', 'supervisor', 'analyst', 'legal', 'security', 'admin')], loadComponent: () => import('./pages/polling-day').then((m) => m.PollingDayPage) },
      { path: 'checkins', canActivate: [roles('operator', 'supervisor', 'analyst', 'legal', 'security', 'admin')], loadComponent: () => import('./pages/checkins').then((m) => m.CheckinsPage) },
      { path: 'live-count', canActivate: [roles('operator', 'supervisor', 'analyst', 'legal', 'security', 'admin')], loadComponent: () => import('./pages/live-count').then((m) => m.LiveCountPage) },
      { path: 'messages', loadComponent: () => import('./pages/messages').then((m) => m.MessagesPage) },
      // Call requests now live in Messages and calls
      { path: 'callbacks', redirectTo: 'messages?f=requests' },
      { path: 'results', canActivate: [roles('analyst', 'supervisor', 'admin', 'legal', 'operator')], loadComponent: () => import('./pages/results').then((m) => m.ResultsPage) },
      { path: 'irev', canActivate: [roles('analyst', 'supervisor', 'admin')], loadComponent: () => import('./pages/irev').then((m) => m.IrevPage) },
      { path: 'results/review', canActivate: [roles('analyst', 'supervisor', 'admin', 'legal', 'operator')], loadComponent: () => import('./pages/results-review').then((m) => m.ResultsReviewPage) },
      { path: 'irev/review', canActivate: [roles('analyst', 'supervisor', 'admin', 'legal')], loadComponent: () => import('./pages/irev-review').then((m) => m.IrevReviewPage) },
      { path: 'contacts', loadComponent: () => import('./pages/contacts').then((m) => m.ContactsPage) },
      { path: 'people', loadComponent: () => import('./pages/people').then((m) => m.PeoplePage) },
      { path: 'shifts', canActivate: [roles('supervisor', 'admin')], loadComponent: () => import('./pages/shifts').then((m) => m.ShiftsPage) },
      { path: 'topups', canActivate: [roles('admin'), addon('airtime')], loadComponent: () => import('./pages/topups').then((m) => m.TopupsPage) },
      { path: 'settings', canActivate: [roles('admin')], loadComponent: () => import('./pages/settings').then((m) => m.SettingsPage) },
      { path: 'voice', canActivate: [roles('voice_ops', 'admin'), addon('voice')], loadComponent: () => import('./pages/voice').then((m) => m.VoicePage) },
    ],
  },
  { path: '**', redirectTo: '' },
];
