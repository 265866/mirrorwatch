import { answers, draw, settle } from "./pages";
import { expect, mock, spyOn, test } from "bun:test";
import { act } from "react";
import { OVERVIEW } from "./fixtures";

const Works = () => <h1>Settings</h1>;
mock.module("../src/pages", () => ({
    AlertsPage: () => {
        throw new RangeError("bad date");
    },
    SettingsPage: Works,
}));
const { Routes } = await import("../src/routes");
const { navigate } = await import("../src/lib/router");

test("a page that fails offers Reload, and the next page is tried anew", async () => {
    const logged = spyOn(console, "error").mockImplementation(() => {});
    answers["/api/overview"] = OVERVIEW;
    navigate("/alerts");
    await draw(<Routes />);
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Something went wrong in this view.");
    await act(async () => navigate("/settings"));
    await settle();
    expect(document.querySelector("h1")?.textContent).toBe("Settings");
    logged.mockRestore();
});
