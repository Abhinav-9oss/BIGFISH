import React from "react";
import { createRoot } from "react-dom/client";
import { NexusDesktopShell } from "../src/NexusDesktopShell";

const container = document.getElementById("root");
if (!container) throw new Error("NEXUS desktop test root is missing.");
createRoot(container).render(<NexusDesktopShell apiBase="/mock-api" token="user-a" />);
