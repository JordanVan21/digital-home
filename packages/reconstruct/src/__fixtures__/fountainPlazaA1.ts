import type { PlanIR } from "@house/contracts";

// Hand-built PlanIR shaped like Legacy Fountain Plaza A1 (1 bed, 634 sq ft):
// a 544 × 900 px tall rectangle at 27 px/ft, rooms traced on wall centrelines.
// Left column top to bottom: kitchen (W/D closet under the fridge), hall,
// bath, walk-in, bedroom. Right column: entry + linen closet, dining, living,
// patio. The HVAC closet sits between the hall and the living/bedroom wall.
//
//   x: 0   90  200 272     420 544
//   y=0   ┌─────────┬──────┬────┐
//         │ kitchen │entry │lin │ 108
//   170   ├──┬──────┤──────┴────┤
//         │wd│ hall │  dining   │
//   250   ├──┴───┬──┤           │
//         │ bath │h │           │ 418
//   470   ├──────┤a ├───────────┤
//   500   │walkin├──┤  living   │
//   572   ├──────┼hv┤           │
//         │ bedroom │           │ 741
//         │         ├───────────┤
//   900   │         │  patio    │
//         └─────────┴───────────┘

const rect = (x0: number, y0: number, x1: number, y1: number): [number, number][] => [
  [x0, y0],
  [x1, y0],
  [x1, y1],
  [x0, y1],
];

export const fountainPlazaA1 = (): PlanIR => ({
  units: "plan_px",
  rooms: [
    { id: "kitchen", type: "kitchen", label: "Kitchen", polygon: rect(0, 0, 272, 170) },
    { id: "wd", type: "laundry", label: "W/D", polygon: rect(0, 170, 90, 250) },
    {
      id: "hall",
      type: "hall",
      polygon: [
        [90, 170],
        [272, 170],
        [272, 500],
        [200, 500],
        [200, 250],
        [90, 250],
      ],
    },
    { id: "bath", type: "bathroom", label: "Bath", polygon: rect(0, 250, 200, 470) },
    { id: "walkin", type: "closet", label: "Walk-in", polygon: rect(0, 470, 200, 572) },
    { id: "hvac", type: "utility", label: "HVAC", polygon: rect(200, 500, 272, 572) },
    {
      id: "bedroom",
      type: "bedroom",
      label: "Bedroom",
      polygon: rect(0, 572, 272, 900),
      dims: { w_ft: 9 + 8 / 12, h_ft: 11 + 9 / 12 },
    },
    { id: "entry", type: "entry", polygon: rect(272, 0, 420, 108) },
    { id: "linen", type: "closet", label: "Linen", polygon: rect(420, 0, 544, 108) },
    {
      id: "dining",
      type: "dining",
      label: "Dining",
      polygon: rect(272, 108, 544, 418),
      dims: { w_ft: 9 + 8 / 12, h_ft: 11 + 1 / 12 },
    },
    {
      id: "living",
      type: "living",
      label: "Living",
      polygon: rect(272, 418, 544, 741),
      dims: { w_ft: 9 + 8 / 12, h_ft: 11 + 7 / 12 },
    },
    { id: "patio", type: "patio", label: "Patio", polygon: rect(272, 741, 544, 900) },
  ],
  openings: [
    { kind: "door", roomIds: ["entry"], at: [346, 0], width_px: 85, swing: "in" },
    { kind: "door", roomIds: ["entry", "linen"], at: [420, 54], width_px: 60, swing: "in" },
    { kind: "door", roomIds: ["hall", "wd"], at: [90, 210], width_px: 60, swing: "in" },
    { kind: "door", roomIds: ["hall", "bath"], at: [200, 300], width_px: 75, swing: "in" },
    { kind: "door", roomIds: ["living", "hvac"], at: [272, 536], width_px: 55, swing: "in" },
    { kind: "door", roomIds: ["living", "bedroom"], at: [272, 620], width_px: 80, swing: "in" },
    { kind: "door", roomIds: ["bedroom", "walkin"], at: [100, 572], width_px: 60, swing: "in" },
    { kind: "slider", roomIds: ["living", "patio"], at: [408, 741], width_px: 160 },
    { kind: "window", roomIds: ["bedroom"], at: [136, 900], width_px: 120 },
    { kind: "window", roomIds: ["living"], at: [544, 580], width_px: 120 },
  ],
  fixtures: [
    { kind: "fridge", roomId: "kitchen", at: [45, 20], size_px: [80, 70] },
    { kind: "range", roomId: "kitchen", at: [140, 18], size_px: [80, 65] },
    { kind: "pantry", roomId: "kitchen", at: [230, 20], size_px: [70, 60] },
    { kind: "sink", roomId: "kitchen", at: [130, 150], size_px: [80, 50] },
    { kind: "dishwasher", roomId: "kitchen", at: [200, 150], size_px: [65, 50] },
    { kind: "washer_dryer", roomId: "wd", at: [45, 210], size_px: [70, 70] },
    { kind: "tub", roomId: "bath", at: [20, 360], size_px: [40, 150] },
    { kind: "toilet", roomId: "bath", at: [100, 445], size_px: [40, 50] },
    { kind: "vanity", roomId: "bath", at: [165, 445], size_px: [60, 45] },
  ],
  furniture: [{ kind: "bed", roomId: "bedroom", at: [136, 780], size_px: [160, 200], rotation_deg: 0 }],
  confidence: 0.8,
  notes: [],
});
