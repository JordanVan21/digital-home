/** Cities offered by the shortlist filter: San Jose first, then the rest alphabetically. */
export const FIRST_CITY = "San Jose";
export const OTHER_CITIES = [
  "Campbell",
  "Castro Valley",
  "Cupertino",
  "Dublin",
  "Fremont",
  "Hayward",
  "Livermore",
  "Los Gatos",
  "Menlo Park",
  "Milpitas",
  "Mountain View",
  "Newark",
  "Palo Alto",
  "Pleasanton",
  "Redwood City",
  "San Leandro",
  "Santa Clara",
  "Saratoga",
  "Sunnyvale",
  "Union City",
] as const;
export const ANY_CITY = "Any city";
/** "Any city", then San Jose, then the rest in alphabetical order. */
export const CITY_OPTIONS = [ANY_CITY, FIRST_CITY, ...OTHER_CITIES];
