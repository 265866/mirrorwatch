import { answers, draw, press, settle, type } from "./pages";
import { expect, test } from "bun:test";
import { act } from "react";
import { OVERVIEW, STORAGE, WATCHLIST } from "./fixtures";

const { SettingsPage } = await import("../src/pages/Settings");
const { navigate } = await import("../src/lib/router");

const dialog = () => document.querySelector('[role="alertdialog"]');
const region = () => document.querySelector<HTMLInputElement>('input[placeholder="us-west-004"]');

test("leaving an edited storage form asks first, and staying keeps the draft", async () => {
    Object.assign(answers, { "/api/overview": OVERVIEW, "/api/storage": STORAGE, "/api/watchlist": WATCHLIST });
    navigate("/settings");
    await draw(<SettingsPage />);
    navigate("/alerts");
    expect(window.location.pathname).toBe("/alerts");
    navigate("/settings");
    expect(dialog()).toBeNull();

    await type(region(), "eu-1");
    expect(document.body.textContent).toContain("Not saved yet");
    await act(async () => navigate("/alerts"));
    await settle();
    expect(dialog()?.textContent).toContain("the new storage settings");
    expect(window.location.pathname).toBe("/settings");
    await press("Stay");
    expect(window.location.pathname).toBe("/settings");
    expect(region()?.value).toBe("eu-1");

    await act(async () => navigate("/alerts"));
    await settle();
    await press("Leave");
    expect(window.location.pathname).toBe("/alerts");
});
