import { describe, expect, it } from "vitest";
import { classifyListing, kindFromHousingType } from "./classify";

const kind = (title: string, housingType?: string | null) => classifyListing({ title, housingType });

// Titles are real ads from the database (AGE-27), including the ones the M1 acceptance test found.
describe("classifyListing: not housing", () => {
  it.each([
    "Office Space Available",
    "Available - 10-25 Acres land for Lease- San Jose, CA",
    "Helping You Fill Your Rental Vacancies",
    "🚩ONE VACANCY OR MULTIPLE UNITS? LET’S TALK!",
    "Mobile Park / RV Trailer Space For Rent (( Space Only))",
    "Mobile Home/RV Space (Castro Valley )",
    "RV Space for rent",
    "Garage for rent",
    "Parking space for rent near BART",
    "Storage unit for lease",
    "WANTED: 2 bedroom near Fremont BART", // a "wanted" ad names a home but offers none
    "ISO a quiet place",
  ])("%s", (title) => {
    expect(kind(title)).toBe("not_housing");
  });
});

describe("classifyListing: rooms", () => {
  it.each([
    "Private bedroom & bathroom for rent (shared house) , East Palo Alto CA",
    "Cozi Private Room - Walk to DeAnza College /Apple",
    "FURNISHED UNIT - Private Rooms at The Claridge - # 513 -",
    "$1050, room in 2 bedr.unit at Mac. Arthur Blvd Bart",
    "Large Furnished Room for Rent in Newark – Private Entrance",
    "Cozy Rooms for Rent in Single Family Home – Castro Valley, CA – $1200/",
    "A private Bedroom w/ private bathroom in law unit",
    "Looking for a roomate!",
    "Attention Working Professionals! I have a room available",
    "Room for rent in a beautiful townhouse",
    "ROOM FOR RENT PRIVATE BATH in Shared Home - North Berryessa",
    "Spare Bedroom and Bathroom for Rent in Shared Townhome",
    "One Bedroom Available in a shared house - Available NOW",
    "SHARED HOUSE, ALL INCLUSIVE - Private 1bd/1bth",
    "SHARED APT @ GOOGLE HQ 2 Bed/1 Ba",
    "Brand New ADU-Furnished,Shares Bath,Co-Living in SanJose_$1550",
    "Habitación privada en casa compartida",
    "Se renta cuarto amueblado",
  ])("%s", (title) => {
    expect(kind(title)).toBe("room");
  });
});

describe("classifyListing: apartments, including look-alikes", () => {
  it.each([
    "1 Bedroom 1 Bath apartment in Fremont",
    "Spacious 2 bedroom 1 bath, ground floor, apartment home in Union City",
    "Studio office", // a studio: never hide it
    "Studio with office space, 1 bath",
    "Garage converted in-law unit, 1 bed 1 bath",
    "Two bedroom in-law for rent in Hayward Hills, near California State Un",
    "1 Bedroom, assigned parking included!",
    "Parking included, 2 bedroom apartment",
    "Garage, Balcony, On-site Maintenance, Controlled Access",
    "Parking, Courtyard, Skyline",
    "Extra Storage Units Available, Laundry facility",
    "Office, Linen Closet, High Ceilings, Microwave",
    "One bedroom one bathroom one office - near beach and park - furnished",
    "Studio, Utilities Included, 6 Acre Lot with Valley Views",
    "Casa en alquiler 1 cuartos / 1 bedrooms rental", // "1 cuartos" counts bedrooms
    "Cuarto y baño - separado de casa principal - 5 minutos del centro RWC",
    "Room to unwind: ample storage & your own patio or balcony",
    "Looking for more room? Spacious 2BR with patio!",
    "Top floor 2x1 with large bedrooms w/parking! Close to laundry room!",
    "1 BATH NEAR BASCOM/LEIGH/280, 1 CAR CARPORT, LAUNDRY ROOM AVAILABLE",
    "Private room/apartment for rent--Available January 15, 2027",
    "Ready Now - Resident Manager Needed ! – 1BR Apartment #12",
    "Fireplaces, Property Manager on Site, Loft Layouts",
    "Small studio apartment with shared bath - uptown",
    "Charming private 1-bedroom guest house",
    "",
  ])("%s", (title) => {
    expect(kind(title)).toBe("apartment");
  });
});

describe("housing type attribute", () => {
  it("non-residential types are not housing, whatever the title says", () => {
    expect(kind("Great 2 bedroom opportunity", "office/commercial")).toBe("not_housing");
    expect(kind("Nice spot", "land")).toBe("not_housing");
    expect(kind("Nice spot", "Parking")).toBe("not_housing");
  });
  it("a room type is a room", () => {
    expect(kind("Nice place", "room")).toBe("room");
    expect(kind("Nice place", "private room")).toBe("room");
  });
  it("residential types do not rule out a room in the title, nor hide an apartment", () => {
    expect(kind("Private room in a house", "house")).toBe("room");
    expect(kind("Sunny 1 bedroom", "apartment")).toBe("apartment");
    expect(kind("Sunny 1 bedroom", "house")).toBe("apartment");
    expect(kind("Sunny 1 bedroom", "condo")).toBe("apartment");
  });
  it("an unknown or empty type falls back to the title", () => {
    expect(kindFromHousingType("in-law")).toBeNull();
    expect(kindFromHousingType("")).toBeNull();
    expect(kind("Office Space Available", "")).toBe("not_housing");
  });
});

// AGE-27 review: a home signal must keep real apartments out of room and not_housing.
describe("adversarial titles", () => {
  it.each([
    "Beautiful 2 bedroom condo with large living room",
    "Large 2 bedroom apartment with laundry room",
    "Modern 1bd 1ba with nice dining room",
    "Cozy 1 bedroom with large family room and patio",
    "Charming house with home office space",
    "House with office for rent",
    "3 bedroom house for rent, office space in garage",
    "Vacancy in Fremont, move in today",
    "No vacancy fees! 1 bedroom available",
    "Looking to rent out my 1 bedroom condo",
    "Need a place to live? 2BR available now",
    "Looking for great tenants! Spacious 2 bedroom for rent",
    "Sunny studio with home office nook, parking included",
    "Townhome for rent with RV parking",
    "2 bedroom in a house for rent near downtown",
    "Large room sizes in this 1BR apartment",
    "Beautiful 2BR duplex, large bedrooms, laundry room available",
    "Garage unit with 1 bedroom loft for rent",
    "Spacious 3BR home with bonus room for rent",
    "Fremont 2 bed 1 bath private patio, storage unit included",
  ])("apartment: %s", (title) => {
    expect(kind(title)).toBe("apartment");
  });

  it.each([
    "Room for rent in a beautiful townhouse",
    "Large room available for rent",
    "1 room in 3BR house, shared kitchen",
    "Private room in a 2 bedroom apartment",
    "One bedroom in a house near downtown San Jose",
    "Roommate wanted for 2BR apartment",
    "Looking for a roommate to share 2 bedroom",
    "Co-living 5BR house, rooms from $900",
  ])("room: %s", (title) => {
    expect(kind(title)).toBe("room");
  });

  it.each([
    "Looking for a room near Fremont BART",
    "Wanted: studio apartment under $2000",
    "Seeking a 1 bedroom in San Jose",
    "Need a room ASAP",
    "Office space available",
    "RV space for rent",
    "Parking space for rent near BART",
    "Storage unit for lease",
    "Retail space for lease on Main St",
    "Helping you fill your rental vacancies",
  ])("not housing: %s", (title) => {
    expect(kind(title)).toBe("not_housing");
  });

  it("an explicit residential housing type is not overridden by an office-sounding title", () => {
    expect(kind("Office space available", "house")).toBe("apartment");
    expect(kind("Private room for rent", "house")).toBe("room");
  });
});

describe("seekers, tenants and roommates (AGE-27 round 2)", () => {
  it.each([
    "Wanted: tenant for 2BR house",
    "ISO tenant for my condo",
    "Wanted - responsible tenant for studio",
  ])("landlord seeking a tenant is an apartment: %s", (t) => expect(kind(t)).toBe("apartment"));
  it.each([
    "Seeking roommate for 3BR house",
    "Seeking a roommate for 2BR apt",
    "Wanted: roommate for 2BR",
    "Seeking housemate for 2BR",
    "ISO roommate, private room",
    "Master bedroom for rent in 3BR house",
  ])("room: %s", (t) => expect(kind(t)).toBe("room"));
  it("a seeker is still not housing", () => {
    expect(kind("Seeking a 1 bedroom in San Jose")).toBe("not_housing");
    expect(kind("Wanted: 2 bedroom near BART")).toBe("not_housing");
  });
});

// AGE-37: "furnished or unfurnished room with a view", 4 bd / 1 ba, 132 sq ft, $985, housing type "house".
describe("a room in a shared house (AGE-37)", () => {
  it("'unfurnished room' is room phrasing like 'furnished room'", () => {
    expect(kind("furnished or unfurnished room with a view", "house")).toBe("room");
    expect(kind("furnished or unfurnished room with a view")).toBe("room");
    expect(kind("Unfurnished room for rent near Lake Merritt")).toBe("room");
    // A whole unit stays one.
    expect(kind("Unfurnished studio apartment near Lake Merritt")).toBe("apartment");
    expect(kind("Spacious unfurnished 2BR apartment")).toBe("apartment");
  });

  const facts = (title: string, beds: number | null, sqft: number | null, housingType: string | null = null) =>
    classifyListing({ title, housingType, beds, sqft });
  it("a room word with a size too small for its bedroom count is a room: the size is the room's", () => {
    // Real titles; the 4 bd / 132 sq ft facts are the AGE-37 ad's.
    expect(facts("Mountain Room", 4, 132, "house")).toBe("room");
    expect(facts("Apartment 3 room 1 bath for rent near SJSU downtown san jose", 3, 250)).toBe("room");
    // A plausible size, or one bedroom, is not enough.
    expect(facts("Mountain Room", 1, 200)).toBe("apartment");
    expect(facts("Apartment 3 room 1 bath for rent near SJSU downtown san jose", 3, 900)).toBe("apartment");
  });
  it("a tiny size alone, or an amenity room, never hides an apartment (AGE-27)", () => {
    expect(facts("Lovely fittings and good neigbourhood", 3, 100, "apartment")).toBe("apartment");
    expect(facts("Top floor 2x1 w/parking! Close to laundry room!", 2, 150)).toBe("apartment");
    expect(facts("Community Clubhouse w/ Media Room, Game Room & Saunas", 2, 150)).toBe("apartment");
    expect(facts("2 bed room apartment", 2, 150)).toBe("apartment");
    expect(facts("Newly remodeled 1-bedroom apartment with spacious living room", 2, 150)).toBe("apartment");
    expect(facts("Room to Unwind: Ample Storage & Your Own Patio or Balcony", 2, 150)).toBe("apartment");
  });
});
