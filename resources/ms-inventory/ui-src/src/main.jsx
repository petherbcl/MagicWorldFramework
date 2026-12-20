import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.jsx";
import { send } from "./bridge.js";
import { createFailureReport, watchFailures } from "./lib/pageFailure.js";
import "./index.css";

// A broken page must not keep the cursor and the HUD: it reports `failed` and the client script tears the view down.
const report = createFailureReport(send);
watchFailures(window, report);
createRoot(document.getElementById("root"), { onUncaughtError: report }).render(<StrictMode><App /></StrictMode>);
