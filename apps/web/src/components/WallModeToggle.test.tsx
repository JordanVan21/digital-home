// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { editor } from "../state/editor";
import { WallModeToggle } from "./ViewControls";

afterEach(() => {
  cleanup();
  editor.interaction.setState({ wallMode: "cutaway", walk: false });
});

it("shows both labels, defaults to Viewing, and switches modes", () => {
  render(<WallModeToggle />);
  const viewing = screen.getByRole("radio", { name: "Viewing" });
  const realistic = screen.getByRole("radio", { name: "Realistic" });
  expect(viewing.getAttribute("aria-checked")).toBe("true");
  fireEvent.click(realistic);
  expect(editor.interaction.getState().wallMode).toBe("show");
  expect(realistic.getAttribute("aria-checked")).toBe("true");
  fireEvent.click(viewing);
  expect(editor.interaction.getState().wallMode).toBe("cutaway");
});

it("is locked to Realistic while walking", () => {
  editor.interaction.setState({ walk: true });
  render(<WallModeToggle />);
  expect((screen.getByRole("radio", { name: "Viewing" }) as HTMLButtonElement).disabled).toBe(true);
});
