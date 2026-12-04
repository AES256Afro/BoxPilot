import { StrictMode, Suspense, lazy } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { watchSessionRenewals } from "./auth";
import { registerServiceWorker } from "./pwa/register";
import { watchConnection } from "./pwa/connection";
import "./styles.css";
// After the tokens, so a look's values win over the defaults they replace (M41).
import "./looks/skins";

watchSessionRenewals();

// The family status page (M63) opens from a shared link with no sign-in, so it stands apart from the
// console: none of App's session checks, and its own small chunk.
const FamilyStatusPage = lazy(() => import("./pages/family/FamilyStatusPage"));
const familyPage = /^\/status\/?$/.test(window.location.pathname);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    {familyPage ? <Suspense fallback={null}><FamilyStatusPage /></Suspense> : <App />}
  </StrictMode>,
);

// After the first paint, so the worker never competes with it (M25.1).
window.addEventListener("load", () => { void registerServiceWorker(); }, { once: true });
watchConnection();
