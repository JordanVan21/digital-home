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
