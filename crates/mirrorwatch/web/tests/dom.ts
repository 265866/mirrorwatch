// react-dom and the theme look for a DOM when they load, so a test imports this before them.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register({ url: "http://localhost/" });
// Lets act() flush a render before the test reads the page.
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
