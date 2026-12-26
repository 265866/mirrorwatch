import { PergolaProvider } from "pergola";
import { StrictMode } from "react";
import { Shell } from "./components/Shell";
import { Link } from "./lib/router";
import { THEME } from "./lib/theme";
import { FORMAT } from "./lib/times";
import { Routes } from "./routes";

export function App() {
    return (
        <StrictMode>
            <PergolaProvider link={Link} theme={THEME} {...FORMAT}>
                <Shell>
                    <Routes />
                </Shell>
            </PergolaProvider>
        </StrictMode>
    );
}
