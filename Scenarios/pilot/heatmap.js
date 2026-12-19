import { mountMapViewport, projectMapCoordinate } from "./map-viewport.js";
import { roundAttributeScore } from "./score-display.js";

const ROUTE_IDS = ["A", "B", "C"];
const FEATURES = [
  { key: "speedScore", label: "מהירות", description: "פחות עומסי תנועה" },
  { key: "economyScore", label: "חיסכון", description: "פחות כבישי אגרה" },
  { key: "commScore", label: "קליטה", description: "קליטה טובה ורציפה יותר" },
  { key: "scenicScore", label: "נוף", description: "יותר נוף לאורך המסלול" }
];

const params = new URLSearchParams(location.search);
const scenarioId = params.get("scenario");
const audioCondition = params.get("audio");
const root = document.querySelector(".root");
const status = document.getElementById("scenario-status");
const confirmDialog = document.getElementById("confirmModal");
const filterDialog = document.getElementById("filterModal");
const submit = document.getElementById("submitBtn");
const filters = { routes: true, traffic: true, toll: true, comm: true, parks: true };
const filterLabels = { routes: "מסלולים", traffic: "עומס", toll: "אגרה", comm: "תקשורת" };
const routeRows = new Map();
const els = {
  mapPanel: document.querySelector(".mapPanel"),
  mapStage: document.getElementById("mapStage"),
  baseImg: document.getElementById("baseImg"),
  svg: document.getElementById("overlaySvg"),
  taskText: document.getElementById("taskText"),
  requirementsText: document.getElementById("requirementsText"),
  recRoute: document.getElementById("recRoute"),
  vizContainer: document.getElementById("viz-container"),
  vizLegend: document.getElementById("vizLegendContent"),
  gantt: document.getElementById("ganttContainer"),
  gAxis: document.getElementById("ganttAxis"),
  filterBtn: document.getElementById("openFilter"),
  filterList: document.getElementById("filterList"),
  confirmText: document.getElementById("confirmText")
};

let DATA;
let palette;
let mapViewport;
let displayedRoute;
let selectedRoute = null;
let scenarioAudio;

function routeLabel(id) {
  return "מסלול " + heb(id) + " (" + id + ")";
}

async function loadJson(path) {
  const response = await fetch(path);
  if (!response.ok) throw new Error("Could not load " + path);
  return response.json();
}

function validateScenario(data) {
  const ids = new Set(data.routeScores.map(segment => segment.id));
  if (data.id !== scenarioId || data.vizType !== "HEATMAP" ||
      !ROUTE_IDS.includes(data.recommendedRoute) || !ROUTE_IDS.includes(data.correctRoute) ||
      Object.keys(data.routes).length !== 3 || data.routeScores.length !== 9 || ids.size !== 9 ||
      !ROUTE_IDS.every(route => Array.isArray(data.routes[route]) &&
        [1, 2, 3].every(segment => ids.has(route + ":" + segment))) ||
      data.routeScores.some(segment => segment.id !== segment.route + ":" + segment.segment ||
        FEATURES.some(({ key }) => !Number.isFinite(segment[key]) || segment[key] < 0 || segment[key] > 100))) {
    throw new Error("Invalid Heatmap scenario data");
  }
}

function rgb(channels) {
  return "rgb(" + channels.join(", ") + ")";
}

function scoreStyle(score) {
  const position = (score / 100) * (palette.length - 1);
  const low = Math.floor(position);
  const high = Math.ceil(position);
  const ratio = position - low;
  const channels = palette[low].map((value, index) =>
    Math.round(255 * (value + (palette[high][index] - value) * ratio)));
  const channelLuminance = channels.map(channel => {
    const normalized = channel / 255;
    return normalized <= 0.04045 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
  });
  const luminance = channelLuminance[0] * 0.2126 + channelLuminance[1] * 0.7152 + channelLuminance[2] * 0.0722;
  return {
    background: rgb(channels),
    foreground: (luminance + 0.05) / 0.05 >= 1.05 / (luminance + 0.05) ? "#000" : "#fff"
  };
}

function renderLegend() {
  document.getElementById("score-gradient").style.backgroundImage =
    "linear-gradient(90deg in srgb, " + palette.map(color => rgb(color.map(value => value * 255))).join(", ") + ")";

  for (const feature of FEATURES) {
    const row = document.createElement("div");
    row.className = "legItem";
    const title = document.createElement("div");
    title.className = "legTitle";
    title.textContent = feature.label;
    const description = document.createElement("div");
    description.className = "legDesc";
    description.textContent = feature.description;
    row.append(title, description);
    els.vizLegend.appendChild(row);
  }
}

// Projection Helpers
function project(coordinate) {
  return projectMapCoordinate(coordinate, DATA.mapView);
}
function heb(id) { return id === 'A' ? 'א' : id === 'B' ? 'ב' : 'ג'; }

function getTickLine(p1, p2, p3, len) {
    let vx1 = p2.x - p1.x, vy1 = p2.y - p1.y;
    let vx2 = p3.x - p2.x, vy2 = p3.y - p2.y;
    const l1 = Math.hypot(vx1, vy1) || 1;
    const l2 = Math.hypot(vx2, vy2) || 1;
    vx1/=l1; vy1/=l1; vx2/=l2; vy2/=l2;
    let bx = vx1 + vx2, by = vy1 + vy2;
    const bl = Math.hypot(bx, by);
    if(bl < 1e-5) { bx = -vy1; by = vx1; } else { bx/=bl; by/=bl; }
    const nx = -by, ny = bx;
    return [{x: p2.x - nx*len, y: p2.y - ny*len}, {x: p2.x + nx*len, y: p2.y + ny*len}];
}

function getOffsetPath(coords, offsetPx) {
    if(coords.length < 2) return '';
    let d = '';
    for(let i=0; i<coords.length; i++) {
        const curr = project(coords[i]);
        const next = coords[i+1] ? project(coords[i+1]) : null;
        let dx, dy;
        if (next) { dx = next.x - curr.x; dy = next.y - curr.y; }
        else { dx = curr.x - project(coords[i-1]).x; dy = curr.y - project(coords[i-1]).y; }
        const len = Math.hypot(dx, dy) || 1;
        const nx = -dy/len, ny = dx/len;
        d += (i===0 ? 'M' : 'L') + (curr.x + nx * offsetPx).toFixed(1) + ',' + (curr.y + ny * offsetPx).toFixed(1) + ' ';
    }
    return d;
}

// Drawing Map
// Drawing Map
function drawMap() {
    els.svg.innerHTML = '';

    // יצירת קבוצות (Groups) לכל שכבה
    const gParks = g('gp');       // פארקים (הכי למטה)
    const gComm = g('gc');        // קליטה (מעל פארקים, מתחת למסלולים)
    const gToll = g('gt');        // אגרה (מתחת למסלולים)
    const gRoutesHalo = g('grh'); // הילה של המסלולים
    const gRoutes = g('gr');      // המסלולים עצמם
    const gTraffic = g('gtr');    // עומס (מעל המסלולים)
    const gTollIco = g('gti');    // אייקונים של אגרה
    const gSegs = g('gs');        // סימוני מקטעים (1, 2, 3)
    const gOver = g('go');        // אלמנטים עליונים (דגלונים, מוצא/יעד)

    // סדר ההוספה קובע את סדר ה-Z (מי שמתווסף אחרון - עליון יותר)
    // שים לב: gComm מתווסף בהתחלה כדי להיות מתחת ל-gRoutes
    els.svg.append(gParks, gComm, gToll, gRoutesHalo, gRoutes, gTraffic, gTollIco, gSegs, gOver);

    // ציור תקשורת (Purple Zones)
    if(filters.comm) DATA.catCommZones.forEach(z => gComm.appendChild(mkPoly(z.ring, DATA.colors.comm.fill, DATA.colors.comm.outline)));


    // ציור פארקים
    if(filters.parks) DATA.manualParks.forEach(p => gParks.appendChild(mkPoly(p.ring, DATA.colors.parks.fill, DATA.colors.parks.outline)));

    // ציור אגרה (עם הצל שהוספנו קודם)
    if(filters.toll) DATA.catTollSegs.forEach(seg => {
         const shadow = mkPath(seg.coords, 'rgba(0,0,0,0.35)', 10);
         gToll.appendChild(shadow);

         const p1 = document.createElementNS('http://www.w3.org/2000/svg','path');
         p1.setAttribute('d', getOffsetPath(seg.coords, 3));
         p1.setAttribute('stroke', DATA.colors.toll);
         p1.setAttribute('stroke-width', 2);
         p1.setAttribute('fill', 'none');

         const p2 = document.createElementNS('http://www.w3.org/2000/svg','path');
         p2.setAttribute('d', getOffsetPath(seg.coords, -3));
         p2.setAttribute('stroke', DATA.colors.toll);
         p2.setAttribute('stroke-width', 2);
         p2.setAttribute('fill', 'none');

         gToll.append(p1, p2);
    });

    // ציור מסלולים
    if(filters.routes) {
        const routeKeys = [...ROUTE_IDS.filter(id => id !== displayedRoute), displayedRoute];

        routeKeys.forEach(rid => {
            const pts = DATA.routes[rid];
            if(!pts) return;
            const isSel = rid === selectedRoute;
            const color = isSel ? DATA.colors.routeSelected : DATA.colors.routeRegular;

            // Halo (צללית סביב המסלול להפרדה)
            gRoutesHalo.appendChild(mkPath(pts, 'rgba(0,0,0,0.3)', isSel ? 10 : 8));
            if (rid === DATA.recommendedRoute) {
                const outline = mkPath(pts, '#ffe08a', 11);
                outline.setAttribute('stroke-dasharray', '6 5');
                outline.setAttribute('pointer-events', 'none');
                outline.dataset.routeId = rid;
                outline.classList.add('map-recommendation');
                gRoutesHalo.appendChild(outline);
            }

            // הקו עצמו
            const line = mkPath(pts, color, isSel ? 6 : 5);
            line.dataset.routeId = rid;
            line.style.cursor = 'pointer';
            line.onclick = (e) => { e.stopPropagation(); selectRoute(rid); };
            gRoutes.appendChild(line);

            // קו שקוף רחב ללחיצה נוחה
            const hit = mkPath(pts, 'transparent', 20);
            hit.style.cursor = 'pointer';
            hit.onclick = (e) => { e.stopPropagation(); selectRoute(rid); };
            gRoutes.appendChild(hit);

            // סימוני מקטעים על המסלול שמוצג בטבלה
            if (rid === displayedRoute) {
                const proj = pts.map(project);
                const total = getPathLen(proj);
                const boundaries = DATA.routeSegmentFractions?.[rid];
                (boundaries ?? [0.33, 0.66]).forEach(f => {
                    const {p, idx} = getPointAtFrac(proj, total, f);
                    if(p && idx>0 && idx<proj.length-1) {
                         const lg = getTickLine(proj[idx-1], p, proj[idx+1], 10);
                         const l = document.createElementNS('http://www.w3.org/2000/svg','line');
                         l.setAttribute('x1', lg[0].x); l.setAttribute('y1', lg[0].y);
                         l.setAttribute('x2', lg[1].x); l.setAttribute('y2', lg[1].y);
                         l.setAttribute('stroke', '#000'); l.setAttribute('stroke-width', 2);
                         gSegs.appendChild(l);
                    }
                });
                const labelFractions = boundaries
                    ? [boundaries[0] / 2, (boundaries[0] + boundaries[1]) / 2, (boundaries[1] + 1) / 2]
                    : [0.16, 0.5, 0.83];
                labelFractions.forEach((f,i) => {
                    const {p} = getPointAtFrac(proj, total, f);
                    if(p) {
                         const g = document.createElementNS('http://www.w3.org/2000/svg','g');
                         g.append(circle(p.x, p.y, 9, '#14243d', '#fff'), text(p.x, p.y+4, String(i+1), 11, '#fff'));
                         gSegs.appendChild(g);
                    }
                });
            }
        });

        // באדג'ים (דגלונים)
        if(DATA.badges) DATA.badges.forEach(b => {
             const isSel = b.id === selectedRoute;
             const p = project(b.coord);
             const col = isSel ? DATA.colors.routeSelected : DATA.colors.routeRegular;
             const g = document.createElementNS('http://www.w3.org/2000/svg','g');
             g.style.cursor = 'pointer'; g.onclick = (e) => { e.stopPropagation(); selectRoute(b.id); };
             const rect = document.createElementNS('http://www.w3.org/2000/svg','rect');
             rect.setAttribute('x', p.x-40); rect.setAttribute('y', p.y-13); rect.setAttribute('width', 80); rect.setAttribute('height', 26);
             rect.setAttribute('rx', 7); rect.setAttribute('fill', col); rect.setAttribute('stroke', 'rgba(0,0,0,0.3)');
             const label = (b.label ? String(b.label) : ('מסלול ' + heb(b.id)));
             const t = text(p.x, p.y+6, label, 13, isSel ? '#fff' : '#000'); t.setAttribute('font-weight','900');
             g.append(rect, t);
             gOver.appendChild(g);
        });
    }

    // עומס תנועה (חייב להיות מעל המסלולים כדי שיראו אותו)
    if(filters.traffic) DATA.catTrafficSegs.forEach(s => {
        const p = mkPath(s.coords, DATA.colors.traffic, 5); p.setAttribute('stroke-dasharray', '5,5'); gTraffic.appendChild(p);
    });

    // אייקונים של אגרה
    if(filters.toll) DATA.catTollLabels.forEach(l => {
        const p = project(l.coord);
        const g = document.createElementNS('http://www.w3.org/2000/svg','g');
        g.append(circle(p.x, p.y, 7, DATA.colors.toll, '#000'), text(p.x, p.y+3, '₪', 10, '#000'));
        gTollIco.appendChild(g);
    });

    // מוצא ויעד
    if(DATA.start) { const p = project(DATA.start); gOver.append(circle(p.x, p.y, 7, '#fff', '#000'), drawLabel(p.x, p.y-20, 'מוצא')); }
    if(DATA.end) {
        const p = project(DATA.end);
        const g = document.createElementNS('http://www.w3.org/2000/svg','g');
        g.innerHTML = '<path transform="translate('+(p.x-10)+','+(p.y-22)+') scale(0.85)" d="M12 0c-6.6 0-12 5.4-12 12 0 8 12 24 12 24s12-16 12-24c0-6.6-5.4-12-12-12zm0 16c-2.2 0-4-1.8-4-4s1.8-4 4-4 4 1.8 4 4-1.8 4-4 4z" fill="#d11111" stroke="#000" stroke-width="1"/>';
        gOver.append(g, drawLabel(p.x, p.y-30, 'יעד'));
    }
}

// Map SVG Helpers
function g(id){ const e = document.createElementNS('http://www.w3.org/2000/svg','g'); e.id=id; return e; }
function mkPath(c,col,w){
    const d=c.map((pt,i)=>(i==0?'M':'L')+project(pt).x+','+project(pt).y).join(' ');
    const p=document.createElementNS('http://www.w3.org/2000/svg','path');
    p.setAttribute('d',d); p.setAttribute('stroke',col); p.setAttribute('stroke-width',w); p.setAttribute('fill','none'); p.setAttribute('stroke-linecap','round'); p.setAttribute('stroke-linejoin','round');
    return p;
}
function mkPoly(r,f,s){
    const pts=r.map(pt=>project(pt).x+','+project(pt).y).join(' ');
    const p=document.createElementNS('http://www.w3.org/2000/svg','polygon');
    p.setAttribute('points',pts); p.setAttribute('fill',f); p.setAttribute('stroke',s); p.setAttribute('stroke-width',2);
    return p;
}
function circle(x,y,r,f,s){
    const c=document.createElementNS('http://www.w3.org/2000/svg','circle');
    c.setAttribute('cx',x); c.setAttribute('cy',y); c.setAttribute('r',r); c.setAttribute('fill',f); c.setAttribute('stroke',s);
    return c;
}
function text(x,y,t,sz,f){
    const el=document.createElementNS('http://www.w3.org/2000/svg','text');
    el.setAttribute('x',x); el.setAttribute('y',y); el.setAttribute('text-anchor','middle'); el.setAttribute('font-size',sz); el.setAttribute('fill',f); el.setAttribute('font-family','Arial, sans-serif'); el.textContent=t;
    return el;
}
function drawLabel(x,y,txt){
    const g=document.createElementNS('http://www.w3.org/2000/svg','g');
    const w=txt.length*7+10, h=18;
    const r=document.createElementNS('http://www.w3.org/2000/svg','rect');
    r.setAttribute('x',x-w/2); r.setAttribute('y',y-h/2); r.setAttribute('width',w); r.setAttribute('height',h); r.setAttribute('rx',4); r.setAttribute('fill','rgba(0,0,0,0.8)');
    const t=text(x,y+4,txt,11,'#fff'); t.setAttribute('font-weight','bold');
    g.append(r,t); return g;
}
function getPathLen(pts){ let l=0; for(let i=1;i<pts.length;i++) l+=Math.hypot(pts[i].x-pts[i-1].x, pts[i].y-pts[i-1].y); return l; }
function getPointAtFrac(pts,total,frac){
    const tg=total*frac; let d=0;
    for(let i=1;i<pts.length;i++){
        const dist=Math.hypot(pts[i].x-pts[i-1].x, pts[i].y-pts[i-1].y);
        if(d+dist>=tg){ const t=(tg-d)/dist; return {p:{x:pts[i-1].x+(pts[i].x-pts[i-1].x)*t, y:pts[i-1].y+(pts[i].y-pts[i-1].y)*t}, idx:i}; }
        d+=dist;
    }
    return {p:pts[pts.length-1], idx:pts.length-1};
}

function updateIndicatorPosition() {
    const indicator = document.getElementById('displayed-route-indicator');
    const displayedRow = routeRows.get(displayedRoute)?.row;
    const panel = document.querySelector('.vizPanel');

    if (displayedRow && indicator && panel) {
        const rowRect = displayedRow.getBoundingClientRect();
        const panelRect = panel.getBoundingClientRect();

        indicator.style.display = 'block';
        // חישוב המיקום היחסי: מיקום השורה פחות מיקום הפאנל פלוס חצי גובה השורה פחות חצי מגובה המשולש (12)
        const topPos = (rowRect.top - panelRect.top) + (rowRect.height / 2) - 12;
        indicator.style.top = topPos + 'px';
    }
}

function renderVizContainer() {
  const segments = DATA.routeScores.filter(segment => segment.route === displayedRoute)
    .sort((first, second) => first.segment - second.segment);
  const table = document.createElement("table");
  table.className = "heatmap-table";
  const caption = table.createCaption();
  caption.textContent = "ציוני מקטעים · מוצג " + routeLabel(displayedRoute);
  const header = table.createTHead().insertRow();
  const featureHeader = document.createElement("th");
  featureHeader.scope = "col";
  featureHeader.textContent = "מאפיין";
  header.appendChild(featureHeader);

  for (const segment of segments) {
    const heading = document.createElement("th");
    heading.scope = "col";
    heading.dataset.segmentId = segment.id;
    heading.textContent = "מקטע " + segment.segment;
    const audioButton = scenarioAudio?.makeButton(segment.id);
    if (audioButton) heading.appendChild(audioButton);
    header.appendChild(heading);
  }

  const body = table.createTBody();
  for (const feature of FEATURES) {
    const row = body.insertRow();
    const heading = document.createElement("th");
    heading.scope = "row";
    heading.textContent = feature.label;
    row.appendChild(heading);

    for (const segment of segments) {
      const value = roundAttributeScore(segment[feature.key]);
      const cell = row.insertCell();
      const score = document.createElement("span");
      score.className = "heatmap-cell";
      score.dataset.segmentId = segment.id;
      score.dataset.feature = feature.key;
      score.dataset.score = value;
      const { background, foreground } = scoreStyle(value);
      score.style.backgroundColor = background;
      score.style.color = foreground;
      score.textContent = String(value);
      score.title = score.textContent;
      cell.appendChild(score);
    }
  }
  els.vizContainer.replaceChildren(table);
}

function formatTravelTime(seconds) {
  const rounded = Math.round(seconds);
  return String(Math.floor(rounded / 60)).padStart(2, "0") + ":" + String(rounded % 60).padStart(2, "0");
}

function renderGantt() {
  const routes = ROUTE_IDS.map(id => {
    const segments = DATA.routeScores.filter(segment => segment.route === id)
      .sort((first, second) => first.segment - second.segment);
    return { id, segments, total: segments.reduce((sum, segment) => sum + segment.timeS, 0) };
  });
  const maxTime = Math.max(1, ...routes.map(route => route.total));
  const tickMinutes = DATA.timeAxisStepMinutes ?? 1;
  for (let minute = 0; minute * 60 <= maxTime; minute += tickMinutes) {
    const tick = document.createElement("span");
    tick.className = "axis-tick";
    tick.style.right = (minute * 60 / maxTime) * 100 + "%";
    tick.textContent = minute;
    els.gAxis.appendChild(tick);
  }

  for (const { id, segments, total } of routes) {
    const row = document.createElement("div");
    row.className = "ganttRow";
    row.dataset.routeId = id;
    row.classList.toggle("recommended", id === DATA.recommendedRoute);

    const controls = document.createElement("div");
    controls.className = "route-controls";
    const button = document.createElement("button");
    button.type = "button";
    button.className = "gLabel";
    button.textContent = routeLabel(id);
    button.onclick = () => selectRoute(id);
    const labels = document.createElement("span");
    labels.className = "route-status";
    const audioButton = scenarioAudio?.makeButton("route:" + id);
    controls.appendChild(button);
    if (audioButton) controls.appendChild(audioButton);
    if (DATA.showRouteTimes) {
      const summary = document.createElement("div");
      summary.className = "route-meta";
      summary.appendChild(labels);
      if (DATA.showRouteTotals !== false) {
        const time = document.createElement("span");
        time.className = "route-time";
        time.dir = "ltr";
        time.textContent = formatTravelTime(total);
        time.title = "זמן נסיעה כולל (דקות:שניות)";
        summary.appendChild(time);
      }
      controls.appendChild(summary);
    } else {
      controls.appendChild(labels);
    }

    const track = document.createElement("div");
    track.className = "gTrackContainer";
    track.onclick = () => selectRoute(id);
    const bar = document.createElement("div");
    bar.className = "gBar";
    bar.style.width = (total / maxTime) * 100 + "%";
    for (const segment of segments) {
      const part = document.createElement("div");
      part.className = "gSeg";
      part.dataset.segmentId = segment.id;
      part.style.width = (total ? segment.timeS / total * 100 : 0) + "%";
      part.textContent = segment.segment;
      if (DATA.showRouteTimes) part.title = "מקטע " + segment.segment + ": " +
        formatTravelTime(segment.timeS) + " (דקות:שניות)";
      bar.appendChild(part);
    }
    track.appendChild(bar);
    row.append(controls, track);
    els.gantt.appendChild(row);
    routeRows.set(id, { row, button, labels });
  }
}

function selectRoute(id) {
  logScenarioInteraction("route_inspected", { routeId: id });
  selectedRoute = id;
  displayedRoute = id;
  renderRouteState();
}

function renderRouteState() {
  for (const [route, { row, button, labels }] of routeRows) {
    const selected = route === selectedRoute;
    const recommended = route === DATA.recommendedRoute;
    row.classList.toggle("active", selected);
    button.setAttribute("aria-pressed", String(selected));
    labels.textContent = [recommended && "מומלץ", selected && "נבחר"].filter(Boolean).join(" · ");
    button.setAttribute("aria-label", labels.textContent ? routeLabel(route) + " — " + labels.textContent : routeLabel(route));
  }
  submit.textContent = selectedRoute ? "אישור בחירה – " + routeLabel(selectedRoute) : "אישור בחירה";
  submit.disabled = selectedRoute === null;
  renderVizContainer();
  drawMap();
  updateIndicatorPosition();
}

function postScenarioEvent(type, details = {}) {
  if (window.parent === window) return;
  window.parent.postMessage({ type, scenarioId, ...details }, location.origin);
}

function logScenarioInteraction(action, details = {}) {
  if (DATA.logScenarioInteractions) postScenarioEvent("scenario_interaction", { action, ...details });
}

submit.onclick = () => {
  if (selectedRoute === null) return;
  els.confirmText.textContent = "בחרת " + routeLabel(selectedRoute) + ". האם לאשר את הבחירה?";
  confirmDialog.showModal();
  logScenarioInteraction("route_confirmation_opened", { routeId: selectedRoute });
};
function logCancelledConfirmation() {
  logScenarioInteraction("route_confirmation_cancelled", { routeId: selectedRoute });
}
confirmDialog.addEventListener("cancel", logCancelledConfirmation);
document.getElementById("cancelConfirm").onclick = () => {
  logCancelledConfirmation();
  confirmDialog.close();
};
document.getElementById("doConfirm").onclick = () => {
  if (!confirmDialog.open || selectedRoute === null) return;
  confirmDialog.close();
  postScenarioEvent("scenario_route_selected", { route: selectedRoute });
};

function renderFilters() {
  els.filterList.replaceChildren();
  for (const [key, label] of Object.entries(filterLabels)) {
    const row = document.createElement("div");
    row.className = "filterRow";
    const name = document.createElement("span");
    name.textContent = label;
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "mBtn no filter-toggle";
    toggle.setAttribute("aria-label", label);
    const update = () => {
      toggle.textContent = filters[key] ? "מוצג" : "מוסתר";
      toggle.setAttribute("aria-pressed", String(filters[key]));
    };
    toggle.onclick = () => {
      filters[key] = !filters[key];
      logScenarioInteraction("map_layer_changed", { layer: key, visible: filters[key] });
      update();
      refreshMapLayers();
    };
    update();
    row.append(name, toggle);
    els.filterList.appendChild(row);
  }
}

function refreshMapLayers() {
  const hiddenLayer = Object.keys(filterLabels).some(key => !filters[key]);
  els.filterBtn.classList.toggle("has-active", hiddenLayer);
  drawMap();
}

function setAllLayers(visible) {
  logScenarioInteraction("map_layer_changed", { layer: "all", visible });
  for (const key of Object.keys(filters)) filters[key] = visible;
  renderFilters();
  refreshMapLayers();
}
els.filterBtn.onclick = () => {
  renderFilters();
  filterDialog.showModal();
  logScenarioInteraction("map_filters_opened");
};
function logFilterClose() {
  logScenarioInteraction("map_filters_closed");
}
filterDialog.addEventListener("cancel", logFilterClose);
document.getElementById("closeFilter").onclick = () => {
  logFilterClose();
  filterDialog.close();
};
document.getElementById("showAll").onclick = () => setAllLayers(true);
document.getElementById("hideAll").onclick = () => setAllLayers(false);

async function initialize() {
  if (!/^SCN_\d{3}_H$/.test(scenarioId ?? "")) throw new Error("Unknown scenario");
  els.baseImg.src = "data/" + scenarioId + ".png";
  const [scenario, colors, , audioModule] = await Promise.all([
    loadJson("data/" + scenarioId + ".json"),
    loadJson("cividis.json"),
    els.baseImg.decode(),
    audioCondition ? import("./scenario-audio.js") : null
  ]);
  validateScenario(scenario);
  DATA = scenario;
  palette = colors;

  document.title = "תרחיש ניווט – " + DATA.scenarioName;
  els.taskText.textContent = DATA.taskText;
  els.requirementsText.textContent = DATA.requirementsText.trim();
  els.requirementsText.classList.toggle("prominent", Boolean(DATA.prominentRequirements));
  const tieBreak = document.querySelector(".task-details .small-note");
  if (DATA.tieBreakText !== undefined) tieBreak.textContent = DATA.tieBreakText;
  if (DATA.completeTaskText) {
    document.getElementById("task-title").textContent = DATA.scenarioName;
    els.requirementsText.hidden = true;
    tieBreak.hidden = true;
  }
  root.classList.toggle("exact-route-times", Boolean(DATA.showRouteTimes));
  els.recRoute.textContent = routeLabel(DATA.recommendedRoute);
  const width = els.baseImg.naturalWidth;
  const height = els.baseImg.naturalHeight;
  els.mapStage.style.width = width + "px";
  els.mapStage.style.height = height + "px";
  els.svg.setAttribute("viewBox", "0 0 " + width + " " + height);
  renderLegend();
  if (audioCondition) {
    root.classList.add("audio-scenario");
    root.dataset.scenarioId = scenarioId;
    root.dataset.audioCondition = audioCondition;
    const { loadScenarioAudio } = audioModule;
    scenarioAudio = await loadScenarioAudio(scenarioId, audioCondition, DATA.routeScores, () => mapViewport?.fit());
    const general = scenarioAudio?.makeButton("general");
    if (general) {
      general.append("הנחיה כללית");
      document.getElementById("scenario-audio-tools").prepend(general);
    }
  }
  root.style.visibility = "hidden";
  root.hidden = false;
  mapViewport = await mountMapViewport(els.mapPanel, DATA, logScenarioInteraction);
  status.hidden = true;
  root.style.visibility = "";
  renderGantt();
  displayedRoute = DATA.recommendedRoute;
  renderRouteState();
  postScenarioEvent("scenario_loaded", {
    recommendedRoute: DATA.recommendedRoute,
    correctRoute: DATA.correctRoute
  });
}

window.addEventListener("resize", updateIndicatorPosition);

initialize().catch(error => {
  console.error(error);
  status.textContent = "לא ניתן לטעון את התרחיש. רעננו את הדף והמשיכו מנקודת השמירה.";
});
