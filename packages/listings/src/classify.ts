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
  return kindFromTitle(p.title);
}

/** Non-residential or room attribute values; null for apartment-like or unknown values. */
export function kindFromHousingType(type: string | null | undefined): ListingKind | null {
  const t = (type ?? "").trim().toLowerCase();
  if (!t) return null;
  if (/\b(land|lot|office|commercial|retail|industrial|warehouse|parking|garage|storage|rv|boat)\b/.test(t) && !/\bgarage apartment\b/.test(t))
    return "not_housing";
  if (/\b(rooms?|shared|sublet|sublease)\b/.test(t)) return "room";
  return null;
}

/** Words that show an ad is about a home: they veto the "not housing" title rules. */
const HOME_SIGNAL =
  /\d\s*[-/]?\s*(?:br|brs|bd|bds|bdr|bdrm|bed|beds|bedrooms?|ba|bth|bath|baths|bathrooms?)\b|\b(?:one|two|three|four)[-\s]+bed(?:room)?s?\b|\bstudios?\b|\bestudio\b|\bapartments?\b|\bapts?\b|\bcondo\b|\btownho(?:me|use)s?\b|\bin-?laws?\b|\badu\b|\bduplex\b|\bcottage\b|\bflat\b|\bloft\b|\bsuites?\b.*\bbath/;

/** A "wanted" ad names the home it wants, so the home signal must not rescue it. */
const WANTED =
  /^\W*(?:wanted|wtb|iso)\b|\bwanted:|\blooking to rent\b|\bin search of (?:a |an )?(?:room|apartment|place|home)\b|\bneed(?:ed)? (?:a|an) (?:room|apartment|place to)\b/;

const NOT_HOUSING: RegExp[] = [
  // Office / commercial space (a "home office" or "office space" inside an apartment ad has a home signal).
  /\b(?:office|offices|commercial|retail|industrial|warehouse|medical|restaurant|storefront)\s+(?:space|spaces|suites?|building|unit|units|property|lease)\b/,
  /\boffice\b.{0,20}\bfor (?:rent|lease)\b|\bfor (?:rent|lease)\b.{0,20}\boffice\b|\bcommercial (?:property|lease|use)\b|\bwarehouse\b|\bstorefront\b|\bretail space\b/,
  // Land and lots.
  /\bland\b.{0,20}\b(?:for|to) (?:lease|rent)\b|\b\d+(?:\s*-\s*\d+)?\s*acres?\b.{0,20}\bland\b|\b(?:vacant )?lots? for (?:lease|rent)\b/,
  // Parking, garages, storage, RV and boat spots. An amenity list that starts "Parking, Courtyard"
  // or "Garage, Balcony" is an apartment ad, so only "for rent/lease" or "available" makes it a spot.
  /^\W*(?:parking|garage|storage|carport)(?:\s+(?:space|spaces|spot|spots|unit|units))?\s+(?:for (?:rent|lease)|available)\b/,
  /\b(?:parking|garage|storage|carport)\s+(?:space|spot|unit)s?\s+for (?:rent|lease)\b|\bstorage units? for (?:rent|lease)\b|\bself[- ]storage\b/,
  /\b(?:rv|trailer|boat)\s*(?:\/\s*\w+\s+)?(?:parking|space|spot|slip|berth|storage)\b|\bspace only\b|\bboat slips?\b/,
  // Services and "wanted" ads.
  /\bfill (?:your )?(?:rental )?vacanc|\bvacanc(?:y|ies)\b|\bproperty management (?:services?|company)\b|\bmanagement services\b|\blist your (?:property|unit)\b/,
];

const NOT_A_UNIT = String.raw`(?!\s*(?:\/|or |and )?\s*(?:apartment|condo|studio|unit|apt)\b)`;
const ROOM: RegExp[] = [
  // "private room", "furnished rooms for rent", "large room available". Only these words make a
  // bare "bedroom" a rental of one room; "large bedrooms" or "cozy bedroom" describe an apartment.
  new RegExp(String.raw`\b(?:private|shared|furnished|spare|temporary_)\s+(?:bed)?rooms?\b${NOT_A_UNIT}`),
  new RegExp(String.raw`\b(?:large|cozy|cozi|small|beautiful|nice|modern|big|neat|clean)\s+(?:\w+\s+)*rooms?\b${NOT_A_UNIT}`),
  /\brooms?\s+(?:for rent|to rent)\b|\broom in (?:a |an |the |my |our |\d|two |three |shared|house|home|townhome)|\brent(?:ing)? (?:a |out a )?rooms?\b|\bi have a room\b|^\W*(?:a )?room\b(?! to\b)/,
  /\bbedrooms\s+(?:available )?for rent\b|\bco-?living\b/,
  /\bshared (?:house|home|apt|apartment|townhome|townhouse|housing)\b|\(shared house\)/,
  /\bbed(?:room)? (?:available |for rent )?in (?:a |our |the )?(?:shared|house|home|townhome)\b|\broom ?mates?\b|\broomates?\b|\bsub-?let(?:ting)? (?:a )?room\b/,
  // Spanish: "cuarto" is a bedroom after a count ("1 cuartos"), a room to rent otherwise.
  /(?<!\d\s)(?<!\d)\b(?:se renta |un )?cuarto (?:en|para|amueblado|privado|disponible)\b|\bhabitaci[oó]n (?:en|para|privada|amueblada)\b/,
];

function kindFromTitle(rawTitle: string): ListingKind {
  const title = rawTitle.toLowerCase().replace(/\s+/g, " ").trim();
  if (!title) return "apartment";
  if (WANTED.test(title)) return "not_housing";
  const home = HOME_SIGNAL.test(title);
  if (!home && NOT_HOUSING.some((re) => re.test(title))) return "not_housing";
  // "Looking for more room?" and "room to unwind" are about space, not a room rental.
  if (ROOM.some((re) => re.test(title)) && !/\b(?:room|rooms) (?:to unwind|for your)\b|\bmore room\b/.test(title)) return "room";
  return "apartment";
}
