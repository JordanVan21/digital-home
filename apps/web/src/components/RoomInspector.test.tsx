// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { createFixtureScene, FLOOR_FINISH_IDS, FLOOR_FINISHES, WALL_PAINTS } from "@house/contracts";
import { editor } from "../state/editor";
import { RoomInspector } from "./RoomInspector";

beforeEach(() => editor.scene.setState({ scene: createFixtureScene(), ready: true }));
afterEach(() => {
  cleanup();
  editor.discard();
});

/** Nothing selected: the inspector is a "Room finishes" chip until it is opened. */
const openFinishes = () => fireEvent.click(screen.getByRole("button", { name: "Room finishes" }));

it("starts as a small movable chip and opens and closes on click", () => {
  render(<RoomInspector />);
  const chip = screen.getByRole("button", { name: "Room finishes" });
  expect(chip.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByLabelText("Floor finish")).toBeNull();
  expect(screen.getByRole("button", { name: "Move Room finishes" })).toBeTruthy();
  fireEvent.click(chip);
  expect(screen.getByLabelText("Floor finish")).toBeTruthy();
  fireEvent.click(chip);
  expect(screen.queryByLabelText("Floor finish")).toBeNull();
});

it("offers every floor finish, grouped, and keeps the current one selected", () => {
  render(<RoomInspector />);
  openFinishes();
  const select = screen.getByLabelText("Floor finish") as HTMLSelectElement;
  const values = [...select.options].map((o) => o.value);
  expect(values.sort()).toEqual([...FLOOR_FINISH_IDS].sort());
  expect(within(select).getByText(FLOOR_FINISHES["carpet-light"].label)).toBeTruthy();
  expect(select.querySelectorAll("optgroup").length).toBeGreaterThanOrEqual(3);
  fireEvent.change(select, { target: { value: "tile-hex" } });
  expect(editor.working().appearance?.floorMaterial).toBe("tile-hex");
});

it("suggests a wall paint from a swatch", () => {
  render(<RoomInspector />);
  openFinishes();
  const paint = WALL_PAINTS[5];
  fireEvent.click(screen.getByRole("button", { name: `Wall paint: ${paint.name}` }));
  expect(editor.working().appearance?.wallColor).toBe(paint.hex);
});
