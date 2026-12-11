import React from "react";
import { createRoot } from "react-dom/client";
import { NexusBrowserPage } from "../src/NexusBrowserPage";

declare global {
  interface Window {
    setNexusTestToken?: (token: string) => void;
  }
}

const container = document.getElementById("root");
if (!container) throw new Error("NEXUS test root element is missing.");
const root = createRoot(container);

function render(token: string) {
  root.render(<NexusBrowserPage apiBase="/mock-api" token={token} />);
}

window.setNexusTestToken = (token: string) => render(token);
render("user-a");
