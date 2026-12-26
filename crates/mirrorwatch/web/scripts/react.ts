// Never loaded. As an entry of the build, it puts React in a file of its own, which the page runs by itself.
import { startTransition } from "react";
import { jsx } from "react/jsx-runtime";
import { createRoot, hydrateRoot } from "react-dom/client";

export default [startTransition, jsx, createRoot, hydrateRoot];
