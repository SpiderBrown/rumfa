import * as L from 'leaflet';
import { ISSUE_BANDS, REPORTING_BANDS, issueBand, leadOpacity, partyColour, reportingBand, type MapLayer } from '@rumfa/shared';

/**
 * The situation-room map (Leaflet): sub-areas of one area, coloured by open issues, leading party or
 * reporting. Outlines for states, LGAs and wards; points for polling units. Same file in the dashboard and
 * the agent app.
 */
export interface MapArea {
  code: string; name: string; shape: any | null; lat: number | null; lng: number | null;
  units: number; registered: number; reported: number; ec8a: number; irev: number; quick: number; live: number; verified: number; mismatch: number;
  votes: Record<string, number>; leader: { party: string; votes: number; share: number; margin: number } | null;
  open: number; critical: number; high: number; medium: number; low: number; escalated: number;
  agents: number; coordinator: { id: string; full_name: string } | null;
  checked_in?: number; turnout_units?: number; accredited?: number; turnout_registered?: number;
  /** No outline or location yet: lat/lng is a rough place inside the parent, drawn as a dashed circle of radius_m */
  approx?: boolean; radius_m?: number | null;
}
export interface MapData {
  scope: string; parent: string; level: string; childLevel: 'zone' | 'state' | 'senatorial' | 'lga' | 'ward' | 'pu'; group?: 'zone' | 'senatorial' | null; election: string | null;
  parties: string[]; partyColours: Record<string, string>; breadcrumb: { code: string; name: string }[];
  shape: any | null; center: { lat: number; lng: number } | null;
  /** The area itself has no outline: its rough place (as its children are placed around it) */
  approxArea?: { lat: number; lng: number; radius_m: number } | null; areaWide: { open: number; critical: number }; children: MapArea[];
  /** The area as a whole: votes confirmed (EC8A, IReV) and counted (live counts, quick tallies), and the expected final result scaled up from them */
  totals?: { units: number; reported: number; confirmed: Record<string, number>; counted: Record<string, number>; estimate: Record<string, number> };
}
export interface MapTiles { url: string; attribution?: string }

const NIGERIA: L.LatLngBoundsExpression = [[4.2, 2.6], [13.9, 14.7]];

export function fillFor(a: MapArea, layer: MapLayer, d: MapData): { colour: string; opacity: number } {
  if (layer === 'issues') return { colour: ISSUE_BANDS[issueBand(a)].colour, opacity: 0.75 };
  if (layer === 'reporting') return { colour: REPORTING_BANDS[reportingBand(a.reported, d.childLevel === 'pu' ? 1 : a.units)], opacity: 0.8 };
  if (!a.leader) return { colour: '#c9ced6', opacity: 0.35 };
  return { colour: partyColour(a.leader.party, d.parties, d.partyColours), opacity: leadOpacity(a.leader.margin) };
}

export function tipFor(a: MapArea, layer: MapLayer): string {
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
  const line = layer === 'issues'
    ? (a.open ? `${a.open} open issue${a.open > 1 ? 's' : ''}${a.critical ? `, ${a.critical} critical` : ''}` : 'No open issues')
    : layer === 'votes'
      ? (a.leader ? `${a.leader.party} leads: ${Math.round(a.leader.share * 100)}% (${a.leader.votes.toLocaleString()} votes)` : 'No results yet')
      : `${a.reported} of ${a.units || 1} units reported`;
  return `<b>${esc(a.name)}</b><br>${esc(line)}` + (a.approx ? '<br><i>Rough place: no outline or location yet</i>' : '');
}

const NAMES_KEY = 'rumfa.map.names';

export class AreaMap {
  private map: L.Map;
  private layer = L.layerGroup();
  /** Names on the map (state, district, LGA, ward; unit names once zoomed in close) */
  private labels = L.layerGroup();
  private labelPts: { lat: number; lng: number; name: string; unit: boolean }[] = [];
  /** Polling unit dots: they grow as the map zooms in, so they stay easy to see and tap */
  private units: L.CircleMarker[] = [];
  private unitRadius() { const z = Number(this.map.getZoom()) || 11; return Math.round(Math.max(9, Math.min(28, 9 + (z - 11) * 3.5))); }
  private lastParent = '';

  constructor(el: HTMLElement, tiles?: MapTiles | null) {
    this.map = L.map(el, { preferCanvas: true, zoomSnap: 0.5 });
    if (tiles?.url) L.tileLayer(tiles.url, { attribution: tiles.attribution ?? '', maxZoom: 18 }).addTo(this.map);
    // Credit the open boundary data (required by its licences)
    this.map.attributionControl.addAttribution('Boundaries: OCHA (CC BY-IGO), GRID3');
    this.map.fitBounds(NIGERIA);
    this.layer.addTo(this.map);
    if (this.showNames) this.labels.addTo(this.map);
    this.map.on('zoomend', () => { this.drawLabels(); const r = this.unitRadius(); for (const m of this.units) m.setRadius(r); });
    this.addNamesButton();
    addLabelStyle();
  }

  /** Names on or off (a button on the map; the choice is remembered for every map) */
  private showNames = (() => { try { return localStorage.getItem(NAMES_KEY) !== 'off'; } catch { return true; } })();
  private addNamesButton() {
    const Btn = L.Control.extend({
      onAdd: () => {
        const b = L.DomUtil.create('button', 'rumfa-names-btn');
        b.type = 'button';
        const paint = () => {
          b.textContent = this.showNames ? 'Hide names' : 'Show names';
          b.setAttribute('aria-pressed', String(this.showNames));
          b.title = this.showNames ? 'Hide the names of states, LGAs, wards and units' : 'Show the names of states, LGAs, wards and units';
        };
        paint();
        L.DomEvent.disableClickPropagation(b);
        L.DomEvent.on(b, 'click', () => {
          this.showNames = !this.showNames;
          try { localStorage.setItem(NAMES_KEY, this.showNames ? 'on' : 'off'); } catch { /* private mode */ }
          if (this.showNames) { this.labels.addTo(this.map); this.drawLabels(); } else this.labels.remove();
          paint();
        });
        return b;
      },
    });
    new Btn({ position: 'topright' }).addTo(this.map);
  }

  private drawLabels() {
    this.labels.clearLayers();
    const units = this.labelPts.filter((p) => p.unit).length;
    // Unit names only when they won't pile up: few of them, or zoomed in to street level
    const showUnits = units <= 12 || this.map.getZoom() >= 15;
    for (const p of this.labelPts) {
      if (p.unit && !showUnits) continue;
      const name = p.name.length > 26 ? p.name.slice(0, 25) + '…' : p.name;
      L.marker([p.lat, p.lng], { interactive: false, keyboard: false,
        icon: L.divIcon({ className: p.unit ? 'rumfa-label unit' : 'rumfa-label', html: `<span>${escHtml(name)}</span>`, iconSize: [0, 0] }) }).addTo(this.labels);
    }
  }

  /** Draws the sub-areas. Zooms to them only when the area changes, not on live refreshes. */
  render(d: MapData, layer: MapLayer, onClick: (a: MapArea) => void, selected?: string | null) {
    this.layer.clearLayers();
    this.labelPts = [];
    this.units = [];
    const unit = d.childLevel === 'pu';
    const label = (a: MapArea, at: L.LatLng | null) => {
      const p = a.lat != null && a.lng != null && !a.shape ? L.latLng(Number(a.lat), Number(a.lng)) : at;
      if (p) this.labelPts.push({ lat: p.lat, lng: p.lng, name: a.name, unit });
    };
    const bounds = L.latLngBounds([]);
    if (d.shape) {
      const o = L.geoJSON(d.shape, { style: { color: '#1f2937', weight: 2, dashArray: '6 4', fill: false }, interactive: false });
      o.addTo(this.layer);
      bounds.extend(o.getBounds());
    } else if (d.approxArea) {
      const o = L.circle([d.approxArea.lat, d.approxArea.lng], { radius: d.approxArea.radius_m, color: '#1f2937', weight: 2, dashArray: '6 4', fill: false, interactive: false });
      o.addTo(this.layer);
      bounds.extend(o.getBounds());
    }
    for (const a of d.children) {
      const f = fillFor(a, layer, d);
      const sel = a.code === selected;
      if (a.shape) {
        const g = L.geoJSON(a.shape, { style: { color: sel ? '#111827' : '#4b5563', weight: sel ? 3 : 1, fillColor: f.colour, fillOpacity: f.opacity } });
        g.bindTooltip(tipFor(a, layer), { sticky: true }).on('click', () => onClick(a)).addTo(this.layer);
        bounds.extend(g.getBounds());
        label(a, a.lat != null && a.lng != null ? L.latLng(Number(a.lat), Number(a.lng)) : g.getBounds().getCenter());
      } else if (a.approx && a.lat != null && a.lng != null && d.childLevel !== 'pu' && a.radius_m) {
        // Rough place of an area with no outline: a dashed circle about its size
        const c = L.circle([a.lat, a.lng], { radius: a.radius_m, color: sel ? '#111827' : '#4b5563', weight: sel ? 3 : 1.5, dashArray: '5 4',
          fillColor: f.colour, fillOpacity: Math.max(f.opacity * 0.8, 0.45) });
        c.bindTooltip(tipFor(a, layer), { sticky: true }).on('click', () => onClick(a)).addTo(this.layer);
        bounds.extend(c.getBounds());
        label(a, null);
      } else if (a.lat != null && a.lng != null) {
        const m = L.circleMarker([a.lat, a.lng], { radius: d.childLevel === 'pu' ? this.unitRadius() : 11, color: sel ? '#111827' : '#374151', weight: sel ? 3 : 1,
          fillColor: f.colour, fillOpacity: Math.max(f.opacity, 0.6), dashArray: a.approx ? '3 3' : undefined });
        m.bindTooltip(tipFor(a, layer)).on('click', () => onClick(a)).addTo(this.layer);
        if (d.childLevel === 'pu') this.units.push(m);
        bounds.extend(m.getLatLng());
        label(a, null);
      }
    }
    if (d.parent !== this.lastParent) {
      this.lastParent = d.parent;
      if (bounds.isValid()) this.map.fitBounds(bounds, { padding: [16, 16], maxZoom: 15 });
      else if (d.center?.lat != null) this.map.setView([d.center.lat, d.center.lng], 9);
      else this.map.fitBounds(NIGERIA);
    }
    this.drawLabels();
  }

  resize() { this.map.invalidateSize(); }
  destroy() { this.map.remove(); }
}

/** Label look (the map is outside the component's styles): dark text with a white halo, readable on any fill */
function addLabelStyle() {
  if (document.getElementById('rumfa-label-style')) return;
  const st = document.createElement('style');
  st.id = 'rumfa-label-style';
  st.textContent = `.rumfa-label { pointer-events: none; }
    .rumfa-label span { position: absolute; transform: translate(-50%, -50%); white-space: nowrap; font: 700 12px/1.2 system-ui, sans-serif;
      color: #111827; text-shadow: 0 0 3px #fff, 0 0 3px #fff, 0 0 3px #fff, 0 0 2px #fff; letter-spacing: .01em; }
    .rumfa-label.unit span { font-weight: 600; font-size: 11px; transform: translate(-50%, 9px); color: #1f2937; }
    .rumfa-names-btn { background: #fff; border: 2px solid rgba(0,0,0,.2); border-radius: 6px; padding: 5px 10px; font: 600 12px system-ui, sans-serif;
      color: #1f2937; cursor: pointer; background-clip: padding-box; }
    .rumfa-names-btn:hover { background: #f4f4f5; } .rumfa-names-btn:focus-visible { outline: 2px solid #0f766e; }`;
  document.head.appendChild(st);
}

const escHtml = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;" })[c]!);
