import type { ListingKind } from "@house/contracts";

export type { ListingKind };

export type ClassifyInput = {
  title: string;
  /** Craigslist's housing-type attribute from the detail page ("apartment", "house", "room", "office/commercial"...). */
  housingType?: string | null;
  beds?: number | null;
  baths?: number | null;
  sqft?: number | null;
};

/**
 * What kind of listing this is (AGE-27). Craigslist's housing-type attribute settles it
 * when it says the ad is not a residence ("land", "office/commercial") or a room. A
 * residential type (apartment, house, ...) proves nothing about a room for rent in a house,
 * so the title is read too. The title rules are conservative: anything unclear is an
 * apartment, because wrongly hiding a real apartment costs more than showing a stray ad.
 */
export function classifyListing(p: ClassifyInput): ListingKind {
  const fromType = kindFromHousingType(p.housingType);
  if (fromType) return fromType;
  // An explicit residential type means the ad is a home: only a room rental can still be read from the title.
  const kind = isResidentialType(p.housingType)
    ? roomFromTitle(norm(p.title)) ? "room" : "apartment"
    : kindFromTitle(p.title);
  return kind === "apartment" && roomBySize(p) ? "room" : kind;
}

/** Less floor area per bedroom than any apartment has: the stated size is one room's. */
const MIN_SQFT_PER_BEDROOM = 100;
/** "room" as a word, not an amenity ("laundry room") or a spelt-out bedroom ("bed room"). */
const ROOM_WORD =
  /(?<!\b(?:bed|bath|laundry|living|dining|family|game|media|bonus|storage|community|parcel|bike|fitness|yoga|craft|billiards|conference|homework|great|sun|mud|rec|club|multi-use|guest|play|party|study) )\brooms?\b/;

/**
 * A title that says "room" on an ad whose size cannot hold its bedrooms (AGE-37: "4 bd",
 * 132 sq ft) is a room in a shared home, the counts being the whole house's. Both signals
 * are needed: a tiny size alone is often a typo, and AGE-27 keeps real apartments shown.
 */
function roomBySize(p: ClassifyInput): boolean {
  const { beds, sqft } = p;
  if (beds == null || sqft == null || beds < 2 || sqft <= 0) return false;
  if (sqft >= MIN_SQFT_PER_BEDROOM * beds) return false;
  const title = norm(p.title);
  return !NOT_A_ROOM.test(title) && ROOM_WORD.test(title);
}

const RESIDENTIAL_TYPE =
  /\b(?:apartment|condo|cottage|cabin|duplex|flat|house|in-?law|loft|townhou?se|townhome|manufactured|assisted living)\b/;
const isResidentialType = (t: string | null | undefined) => RESIDENTIAL_TYPE.test((t ?? "").toLowerCase());

/** Non-residential or room attribute values; null for apartment-like or unknown values. */
export function kindFromHousingType(type: string | null | undefined): ListingKind | null {
  const t = (type ?? "").trim().toLowerCase();
  if (!t) return null;
  if (/\b(land|lot|office|commercial|retail|industrial|warehouse|parking|garage|storage|rv|boat)\b/.test(t) && !/\bgarage apartment\b/.test(t))
    return "not_housing";
  if (/\b(rooms?|shared|sublet|sublease)\b/.test(t)) return "room";
  return null;
}

/** A count or plan type: a whole unit is described. */
const COUNT_SIGNAL =
  /\d\s*[-/]?\s*(?:br|brs|bd|bds|bdr|bdrm|bed|beds|bedrooms?|ba|bth|bath|baths|bathrooms?)\b|\b(?:one|two|three|four)[-\s]+bed(?:room)?s?\b|\bstudios?\b|\bestudio\b|\b\d\s*x\s*\d\b/;
/** Words that show an ad is about a home: they veto the "not housing" title rules. */
const HOME_SIGNAL = new RegExp(
  COUNT_SIGNAL.source +
    String.raw`|\bapartments?\b|\bapts?\b|\bcondos?\b|\btownho(?:me|use)s?\b|\bin-?laws?\b|\badu\b|\bduplex\b|\btriplex\b|\bfourplex\b|\bcottage\b|\bflat\b|\bloft\b|\bhouses?\b|(?<!mobile |manufactured )\bhomes?\b|(?<!storage |parking |garage |office |commercial |retail |industrial |warehouse )\bunits?\b`,
);

/**
 * A seeker's ad ("wanted", "looking for a room", "need a place") offers nothing, even when it names
 * the home it wants. Words that offer ("available", "for rent", "rent out") make it not a seeker's.
 */
const SEEKER =
  /^\W*(?:wanted|wtb|iso)\b|\bwanted:|\blooking to rent\b(?! out)|\blooking for (?:a |an )?(?:room|place|apartment|studio|house|home|\d)\b|\bseeking\b (?:a |an )?(?:room|apartment|place|studio|house|home|\d)\b|\bin search of (?:a |an )?(?:room|apartment|place|home)\b|\bneed(?:ed)? (?:a|an) (?:room|apartment|place to)\b/;
const OFFERING = /\brent(?:ing)? out\b|\bavailable\b|\bfor rent\b|\bfor lease\b|\boffering\b|\bnow leasing\b/;
/** A landlord looking for a tenant, or a household looking for a roommate, is offering a place. */
const TENANT = /\btenants?\b|\blessees?\b/;
const HOUSEMATE = /\broom ?mates?\b|\broommates?\b|\bhouse ?mates?\b|\bflat ?mates?\b/;

/** Solicitations from property managers: explicit enough that a home word cannot rescue them. */
const SERVICE =
  /\bfill (?:your )?(?:rental )?vacanc|\bvacanc(?:y|ies)\b.{0,20}\bmultiple units\b|\bproperty management (?:services?|company)\b|\bmanagement services\b|\blist your (?:property|unit)\b/;

const NOT_HOUSING: RegExp[] = [
  // Office / commercial space (a "home office" or "office space" inside a home's ad has a home signal).
  /\b(?:office|offices|commercial|retail|industrial|warehouse|medical|restaurant|storefront)\s+(?:space|spaces|suites?|building|unit|units|property|lease)\b/,
  /\boffice\b.{0,20}\bfor (?:rent|lease)\b|\bfor (?:rent|lease)\b.{0,20}\boffice\b|\bcommercial (?:property|lease|use)\b|\bwarehouse\b|\bstorefront\b|\bretail space\b/,
  // Land and lots.
  /\bland\b.{0,20}\b(?:for|to) (?:lease|rent)\b|\b\d+(?:\s*-\s*\d+)?\s*acres?\b.{0,20}\bland\b|\b(?:vacant )?lots? for (?:lease|rent)\b/,
  // Parking, garages, storage, RV and boat spots. An amenity list that starts "Parking, Courtyard"
  // or "Garage, Balcony" is an apartment ad, so only "for rent/lease" or "available" makes it a spot.
  /^\W*(?:parking|garage|storage|carport)(?:\s+(?:space|spaces|spot|spots|unit|units))?\s+(?:for (?:rent|lease)|available)\b/,
  /\b(?:parking|garage|storage|carport)\s+(?:space|spot|unit)s?\s+for (?:rent|lease)\b|\bstorage units? for (?:rent|lease)\b|\bself[- ]storage\b/,
  /\b(?:rv|trailer|boat)\s*(?:\/\s*\w+\s+)?(?:parking|space|spot|slip|berth|storage)\b|\bspace only\b|\bboat slips?\b/,
];

const NOT_A_UNIT = String.raw`(?!\s*(?:\/|or |and )?\s*(?:apartment|condo|studio|unit|apt)\b)`;
/** Phrasing that offers a room (or part of a shared home), whatever else the title says. */
const ROOM_EXPLICIT: RegExp[] = [
  // "furnished or unfurnished room" (AGE-37).
  new RegExp(String.raw`\b(?:private|shared|(?:un)?furnished|spare|temporary_)\s+(?:bed)?rooms?\b${NOT_A_UNIT}`),
  /\broom in (?:a |an |the |my |our |\d|two |three |shared|house|home|townhome)/,
  /\bmaster bed(?:room)? (?:for rent|available) in\b|\brent(?:ing)? (?:a |out a )?rooms?\b|\bshared (?:house|home|apt|apartment|townhome|townhouse|housing)\b|\(shared house\)|\bco-?living\b|\broom ?mates?\b|\broomates?\b|\bsub-?let(?:ting)? (?:a )?room\b/,
  // "One bedroom in a house" is a room; "2 bedroom in a house" is not.
  /(?<!\b[2-9] )(?<!\b[2-9]-)(?<!two )(?<!three )(?<!four )\bbed(?:room)? (?:available |for rent )?in (?:a |our |the )?(?:shared|house|home|townhome)\b/,
  // Spanish: "cuarto" is a bedroom after a count ("1 cuartos"), a room to rent otherwise.
  /(?<!\d\s)(?<!\d)\b(?:se renta |un )?cuarto (?:en|para|amueblado|privado|disponible)\b|\bhabitaci[oó]n (?:en|para|privada|amueblada)\b/,
];
/** Looser phrasing: a room only when the title does not describe a whole unit by its counts. */
const ROOM_LOOSE: RegExp[] = [
  new RegExp(String.raw`(?<![\w-])(?:large|cozy|cozi|small|beautiful|nice|modern|big|neat|clean)\s+rooms?\b${NOT_A_UNIT}`),
  /\brooms?\s+(?:for rent|to rent|available)\b|\bi have a room\b|^\W*(?:a )?room\b(?! to\b)/,
  /\bbedrooms\s+(?:available )?for rent\b/,
];
const NOT_A_ROOM = /\b(?:room|rooms) (?:to unwind|for your)\b|\bmore room\b|\b(?:laundry|living|dining|family|game|media|bonus|storage|community|conference) rooms? available\b/;

const norm = (t: string) => t.toLowerCase().replace(/\s+/g, " ").trim();

function roomFromTitle(title: string): boolean {
  if (NOT_A_ROOM.test(title)) return false;
  if (ROOM_EXPLICIT.some((re) => re.test(title))) return true;
  return !COUNT_SIGNAL.test(title) && ROOM_LOOSE.some((re) => re.test(title));
}

function kindFromTitle(rawTitle: string): ListingKind {
  const title = norm(rawTitle);
  if (!title) return "apartment";
  if (HOUSEMATE.test(title)) return "room";
  if (SEEKER.test(title) && !OFFERING.test(title) && !TENANT.test(title)) return "not_housing";
  if (SERVICE.test(title)) return "not_housing";
  if (!HOME_SIGNAL.test(title) && NOT_HOUSING.some((re) => re.test(title))) return "not_housing";
  return roomFromTitle(title) ? "room" : "apartment";
}
