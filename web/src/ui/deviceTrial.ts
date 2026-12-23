import { createTrial, trialAllowed, type TrialResult } from "../adapters/deviceTrial.ts";
import { isHomeScreenApp, type DeviceAuthProvider } from "../adapters/deviceAuth.ts";
import type { I18nController, MessageKey } from "../i18n/messages.ts";
import { el } from "./entryForms.ts";

export function deviceNotice(reason: string): MessageKey {
  switch (reason) {
    case "probing": return "deviceChecking";
    case "insecure_context": return "deviceInsecure";
    case "webauthn_unavailable": return "deviceNoApi";
    case "no_platform_authenticator": return "deviceNoPlatform";
    case "prf_extension_unavailable": return "deviceNoPrf";
    default: return "deviceAuthUnverifiedNote";
  }
}

const messages: Record<TrialResult, MessageKey> = {
  initial: "trialInfo", pending: "trialPending", ready: "trialReady", passed: "trialPassed",
  storage: "trialStorage", cancelled: "trialCancelled", mismatch: "trialMismatch",
  noPrf: "trialNoPrf", failed: "trialFailed", cleared: "trialResetDone",
};

export function prepareDeviceTrial(provider: DeviceAuthProvider, i18n: I18nController, allowed: () => boolean) {
  if (!trialAllowed(location.origin, navigator.userAgent)) return null;
  const app = isHomeScreenApp();
  const trial = createTrial(provider, {
    getItem: key => localStorage.getItem(key), setItem: (key, value) => localStorage.setItem(key, value),
    removeItem: key => localStorage.removeItem(key),
  }, app, () => navigator.onLine);
  let pending: AbortController | null = null;
  const panel = el("div", { className: "form-grid device-trial" });
  const feedback = el("p");
  feedback.setAttribute("role", "status");

  function render(result?: TrialResult) {
    const phase = trial.phase();
    panel.dataset.phase = phase;
    panel.replaceChildren(el("strong", { text: i18n.t(app ? "trialApp" : "trialTab") }));
    if (phase === "initial") panel.append(el("p", { text: i18n.t("deviceAuthUnverifiedNote") }));
    panel.append(el("p", { text: i18n.t(messages[phase]) }), feedback);
    feedback.textContent = pending ? i18n.t("trialWorking") : result && result !== phase ? i18n.t(messages[result]) : "";
    feedback.hidden = !feedback.textContent;
    if (phase === "initial" || phase === "ready") {
      const button = el("button", { className: "primary", type: "button",
        text: i18n.t(phase === "initial" ? "trialStart" : "trialCheck") });
      button.disabled = !!pending;
      button.onclick = async () => {
        if (pending || !panel.contains(button) || !allowed() || document.visibilityState !== "visible") return;
        // Never turn a confirmation into a new key creation if another window reset the test.
        if (trial.phase() !== phase) { render(); return; }
        const ac = new AbortController();
        pending = ac;
        render();
        const outcome = await trial.run(ac.signal, phase);
        if (ac !== pending) return;
        pending = null;
        if (allowed() && panel.isConnected) render(outcome);
      };
      panel.append(button);
    }
    if (phase !== "initial") {
      const reset = el("button", { type: "button", text: i18n.t("trialReset") });
      reset.disabled = !!pending;
      reset.onclick = () => { if (!pending && allowed() && panel.contains(reset)) render(trial.reset()); };
      panel.append(reset);
    }
    panel.append(el("p", { className: "muted", text: i18n.t("trialCleanup") }));
  }
  function cancel() {
    pending?.abort();
    pending = null;
    if (panel.isConnected) render();
  }
  window.addEventListener("online", () => { trial.reconnected(); cancel(); });
  window.addEventListener("pagehide", cancel);
  // Older diagnostic builds may have left a test sample. Keep its explicit
  // cleanup separate from both real enrollment and device-auth removal.
  function appendCleanup(card: HTMLElement) {
    if (trial.phase() === "initial") return;
    const details = el("details");
    const reset = el("button", { type: "button", text: i18n.t("trialReset") });
    const status = el("p", { className: "muted", text: i18n.t("trialCleanup") });
    status.setAttribute("role", "status");
    reset.onclick = () => {
      if (!details.isConnected) return;
      const result = trial.reset();
      status.textContent = i18n.t(messages[result]) + " " + i18n.t("trialCleanup");
      if (result === "cleared") reset.remove();
    };
    details.append(el("summary", { text: "PwdMngr Test" }), status, reset);
    card.append(details);
  }
  return { cancel, appendCleanup, element() { render(); return panel; } };
}
