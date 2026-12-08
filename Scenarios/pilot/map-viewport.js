const BASEMAP_STYLE = "https://tiles.openfreemap.org/styles/liberty";
const BASEMAP_TIMEOUT_MS = 6500;
const RTL_PLUGIN_URL = new URL("./vendor/mapbox-gl-rtl-text/dist/mapbox-gl-rtl-text.js", import.meta.url).href;
let rtlPluginReady;

function ensureRTLPluginLoadedOnce(mapLibre) {
  rtlPluginReady ??= (async () => {
    if (mapLibre.getRTLTextPluginStatus() !== "loaded") {
      await mapLibre.setRTLTextPlugin(RTL_PLUGIN_URL, false);
    }
    if (mapLibre.getRTLTextPluginStatus() !== "loaded") {
      throw new Error("MapLibre RTL text plugin did not load");
    }
  })();
  return rtlPluginReady;
}

export function projectMapCoordinate(coordinate, view) {
  const radians = Math.PI / 180;
  const mercatorY = latitude => Math.asinh(Math.tan(latitude * radians));
  const pixelsPerRadian = 512 * 2 ** view.zoom / (2 * Math.PI);
  return {
    x: view.width / 2 + (coordinate[0] - view.center[0]) * radians * pixelsPerRadian,
    y: view.height / 2 - (mercatorY(coordinate[1]) - mercatorY(view.center[1])) * pixelsPerRadian
  };
}

function getBounds(points) {
  return points.reduce((bounds, [x, y]) => [
    [Math.min(bounds[0][0], x), Math.min(bounds[0][1], y)],
    [Math.max(bounds[1][0], x), Math.max(bounds[1][1], y)]
  ], [[Infinity, Infinity], [-Infinity, -Infinity]]);
}

function boundsPadding(panel, top = 24) {
  const legend = panel.querySelector(".mapLegend");
  return { top, bottom: 30, left: 62, right: legend.offsetWidth + 22 };
}

function setAttribution(panel, entries) {
  const attribution = panel.querySelector(".map-attribution");
  attribution.replaceChildren();
  for (const [label, href] of entries) {
    if (attribution.childNodes.length) attribution.append(" · ");
    if (!href) {
      attribution.append(label);
      continue;
    }
    const link = document.createElement("a");
    link.href = href;
    link.textContent = label;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    attribution.append(link);
  }
  attribution.hidden = entries.length === 0;
}

export async function mountMapViewport(panel, data, onInteraction) {
  const stage = panel.querySelector("#mapStage");
  const image = panel.querySelector("#baseImg");
  const surface = panel.querySelector("#mapSurface");
  const view = data.mapView;
  const routePoints = [...Object.values(data.routes).flat(), data.start, data.end,
    ...data.badges.map(badge => badge.coord)].filter(Boolean);
  const entityPoints = [
    ...data.manualParks.flatMap(park => park.ring),
    ...data.catCommZones.flatMap(zone => zone.ring),
    ...data.catTrafficSegs.flatMap(segment => segment.coords),
    ...data.catTollSegs.flatMap(segment => segment.coords),
    ...data.catTollLabels.map(label => label.coord)
  ];
  const geographicBounds = getBounds([...routePoints, ...entityPoints]);
  const imageBounds = getBounds(routePoints.map(coordinate => {
    const { x, y } = projectMapCoordinate(coordinate, view);
    return [x, y];
  }));

  let map;
  let live = false;
  let scale = 1;
  let minimumScale = 1;
  let panX = 0;
  let panY = 0;
  let measuredWidth = 0;
  let measuredHeight = 0;

  function placeStage(x, y, zoom) {
    stage.style.transform = `translate(${x}px, ${y}px) scale(${zoom})`;
  }

  function syncLiveOverlay() {
    const center = map.project(view.center);
    const zoom = 2 ** (map.getZoom() - view.zoom);
    placeStage(center.x - view.width * zoom / 2, center.y - view.height * zoom / 2, zoom);
  }

  function moveRaster() {
    const remainingWidth = panel.clientWidth - image.naturalWidth * scale;
    const remainingHeight = panel.clientHeight - image.naturalHeight * scale;
    panX = remainingWidth >= 0 ? remainingWidth / 2 : Math.max(remainingWidth, Math.min(0, panX));
    panY = remainingHeight >= 0 ? remainingHeight / 2 : Math.max(remainingHeight, Math.min(0, panY));
    placeStage(panX, panY, scale);
  }

  function fit() {
    measuredWidth = panel.clientWidth;
    measuredHeight = panel.clientHeight;
    if (!measuredWidth || !measuredHeight) return;

    const padding = boundsPadding(panel, view.topPadding);
    if (map) {
      map.resize();
      map.fitBounds(geographicBounds, { padding, duration: 0, maxZoom: view.zoom + 1 });
      if (live) syncLiveOverlay();
    }
    if (live) return;

    const [[left, top], [right, bottom]] = imageBounds;
    const usableWidth = Math.max(1, measuredWidth - padding.left - padding.right);
    const usableHeight = Math.max(1, measuredHeight - padding.top - padding.bottom);
    const fittingScale = Math.min(usableWidth / (right - left + 80), usableHeight / (bottom - top + 64));
    const fillingScale = Math.max(measuredWidth / image.naturalWidth, measuredHeight / image.naturalHeight);
    scale = Math.min(fittingScale, fillingScale);
    minimumScale = scale;
    panX = padding.left + usableWidth / 2 - (left + right) * scale / 2;
    panY = padding.top + usableHeight / 2 - (top + bottom) * scale / 2;
    moveRaster();
  }

  function zoom(factor, x = panel.clientWidth / 2, y = panel.clientHeight / 2) {
    if (live) {
      const zoomLevel = Math.max(map.getMinZoom(), Math.min(map.getMaxZoom(), map.getZoom() + Math.log2(factor)));
      map.zoomTo(zoomLevel, { around: map.unproject([x, y]), duration: 0 });
      return;
    }
    const nextScale = Math.max(minimumScale, Math.min(Math.max(5, minimumScale), scale * factor));
    panX = x - (x - panX) * nextScale / scale;
    panY = y - (y - panY) * nextScale / scale;
    scale = nextScale;
    moveRaster();
  }

  const recordZoom = factor => onInteraction?.("map_zoom", { direction: factor > 1 ? "in" : "out" });
  panel.querySelector("#zoomIn").onclick = () => { zoom(1.2); recordZoom(1.2); };
  panel.querySelector("#zoomOut").onclick = () => { zoom(1 / 1.2); recordZoom(1 / 1.2); };
  panel.querySelector("#fitView").onclick = () => { fit(); onInteraction?.("map_reset"); };

  const onControl = target => target.closest("button, a, .mapLegend, .map-attribution");
  let lastWheelEvent = -Infinity;
  panel.addEventListener("wheel", event => {
    if (event.ctrlKey || event.metaKey || onControl(event.target)) return;
    event.preventDefault();
    const rect = panel.getBoundingClientRect();
    const factor = event.deltaY < 0 ? 1.1 : 1 / 1.1;
    zoom(factor, event.clientX - rect.left - panel.clientLeft, event.clientY - rect.top - panel.clientTop);
    if (event.timeStamp - lastWheelEvent > 200) recordZoom(factor);
    lastWheelEvent = event.timeStamp;
  }, { passive: false });

  panel.addEventListener("mousedown", event => {
    if (event.button !== 0 || onControl(event.target)) return;
    event.preventDefault();
    let previousX = event.clientX;
    let previousY = event.clientY;
    let moved = false;
    const move = nextEvent => {
      const dx = nextEvent.clientX - previousX;
      const dy = nextEvent.clientY - previousY;
      moved ||= dx !== 0 || dy !== 0;
      previousX = nextEvent.clientX;
      previousY = nextEvent.clientY;
      if (live) {
        map.jumpTo({ center: map.unproject([panel.clientWidth / 2 - dx, panel.clientHeight / 2 - dy]) });
      } else {
        panX += dx;
        panY += dy;
        moveRaster();
      }
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", () => {
      window.removeEventListener("mousemove", move);
      if (moved) onInteraction?.("map_pan");
    }, { once: true });
  });

  new ResizeObserver(() => {
    if (panel.clientWidth !== measuredWidth || panel.clientHeight !== measuredHeight) fit();
  }).observe(panel);

  setAttribution(panel, data.mapAttribution ? [[data.mapAttribution]] : []);
  fit();
  if (globalThis.maplibregl) {
    try {
      await ensureRTLPluginLoadedOnce(maplibregl);
      map = new maplibregl.Map({
        container: surface,
        style: BASEMAP_STYLE,
        center: view.center,
        zoom: view.zoom,
        maxZoom: view.zoom + Math.log2(5),
        interactive: false,
        attributionControl: false,
        trackResize: false
      });
      fit();
      const ready = await new Promise(resolve => {
        const timer = setTimeout(() => resolve(false), BASEMAP_TIMEOUT_MS);
        map.once("idle", () => {
          clearTimeout(timer);
          resolve(map.areTilesLoaded());
        });
      });
      if (!ready) throw new Error("Basemap did not finish loading");
      live = true;
      syncLiveOverlay();
      image.hidden = true;
      surface.classList.add("map-surface-ready");
      map.on("move", syncLiveOverlay);
      setAttribution(panel, [
        ["OpenFreeMap", "https://openfreemap.org/"],
        ["© OpenMapTiles", "https://openmaptiles.org/"],
        ["© OpenStreetMap contributors", "https://www.openstreetmap.org/copyright"]
      ]);
    } catch {
      map?.remove();
      map = undefined;
      fit();
    }
  }

  return { fit };
}
