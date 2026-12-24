import { useEffect, useRef, useState } from "react";
import { MapPin } from "lucide-react";
import "leaflet/dist/leaflet.css";
import { centerName } from "./format";

type Point = { lat: number; lon: number };

/**
 * Small map of where an apartment is (AGE-46): its pin plus the search centre, fitted to show
 * both. OpenStreetMap tiles with attribution. Not draggable or zoomable; tapping it opens the
 * spot in OpenStreetMap in a new tab. Leaflet is imported and the map created only once the
 * element is on screen, so tiles are fetched for visible cards only (OSM tile usage policy).
 * No coordinates: "Location not listed" and the city, never a made-up pin.
 */
export function MiniMap({
  point,
  center,
  centerLabel,
  city,
}: {
  point: Point | null;
  center?: Point | null;
  centerLabel: string;
  city: string | null;
}) {
  if (!point)
    return (
      <div className="minimap minimap-none" role="note">
        <MapPin size={14} aria-hidden="true" />
        <span>
          Location not listed{city ? ` · ${city}` : ""}
        </span>
      </div>
    );
  return <LiveMap point={point} center={center ?? null} centerLabel={centerLabel} />;
}

function LiveMap({
  point,
  center,
  centerLabel,
}: {
  point: Point;
  center: Point | null;
  centerLabel: string;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(
    () => typeof IntersectionObserver === "undefined",
  );
  useEffect(() => {
    const el = box.current;
    if (visible || !el) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setVisible(true);
          io.disconnect();
        }
      },
      { rootMargin: "100px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [visible]);

  const { lat, lon } = point;
  const cLat = center?.lat;
  const cLon = center?.lon;
  useEffect(() => {
    const el = box.current;
    if (!visible || !el) return;
    let cancelled = false;
    let remove: (() => void) | null = null;
    void import("leaflet").then((mod) => {
      if (cancelled) return;
      const L = mod.default ?? mod;
      const map = L.map(el, {
        zoomControl: false,
        dragging: false,
        touchZoom: false,
        doubleClickZoom: false,
        scrollWheelZoom: false,
        boxZoom: false,
        keyboard: false,
        attributionControl: true,
      });
      map.attributionControl.setPrefix(false);
      L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
        maxZoom: 19,
        attribution:
          '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a>',
      }).addTo(map);
      const dot = (cls: string) =>
        L.divIcon({ className: "", html: `<span class="${cls}"></span>`, iconSize: [18, 18], iconAnchor: [9, 9] });
      L.marker([lat, lon], { icon: dot("map-pin map-pin-home"), keyboard: false }).addTo(map);
      const pts: [number, number][] = [[lat, lon]];
      if (cLat !== undefined && cLon !== undefined) {
        L.marker([cLat, cLon], { icon: dot("map-pin map-pin-centre"), keyboard: false }).addTo(map);
        pts.push([cLat, cLon]);
      }
      if (pts.length > 1) map.fitBounds(pts, { padding: [22, 22], maxZoom: 15 });
      else map.setView([lat, lon], 15);
      remove = () => map.remove();
    });
    return () => {
      cancelled = true;
      remove?.();
    };
  }, [visible, lat, lon, cLat, cLon]);

  const href = `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}#map=16/${lat}/${lon}`;
  return (
    <div className="minimap" data-testid="minimap">
      <div ref={box} className="minimap-map" />
      <a
        className="minimap-open"
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        aria-label="Open this location in OpenStreetMap"
        title="Open in OpenStreetMap"
      />
      <ul className="minimap-legend" aria-label="Map key">
        <li>
          <span className="map-pin map-pin-home" aria-hidden="true" /> Apartment
        </li>
        {center && (
          <li>
            <span className="map-pin map-pin-centre" aria-hidden="true" /> {centerName(centerLabel)}
          </li>
        )}
      </ul>
    </div>
  );
}
