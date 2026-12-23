import type { EnrollmentStep } from "../adapters/deviceAuth.ts";
import type { I18nController, MessageKey } from "../i18n/messages.ts";
import { el } from "./entryForms.ts";

export function clearLegacyTrialStorage(storage?: Pick<Storage, "removeItem">): void {
  try {
    const store = storage ?? globalThis.localStorage;
    store?.removeItem("pwdmngr:trial:v1:app");
    store?.removeItem("pwdmngr:trial:v1:tab");
  } catch {
    // Ignore restricted storage; quick unlock does not depend on legacy diagnostic keys.
  }
}

export function deviceNotice(reason: string): MessageKey {
  switch (reason) {
    case "probing": return "deviceChecking";
    case "insecure_context": return "deviceInsecure";
    case "webauthn_unavailable": return "deviceNoApi";
    case "no_platform_authenticator": return "deviceNoPlatform";
    case "prf_extension_unavailable": return "deviceNoPrf";
    default: return "deviceUnavailable";
  }
}

// Panel-local, deliberately not part of the persisted profile or sync diagnostics.
// Neither the credential, user, PRF input/output nor raw DOMException is retained.
export function enrollmentFeedback(i18n: I18nController, banner: HTMLElement) {
  const details = el("details", { className: "enroll-diagnostics" });
  const summary = el("summary");
  const trace = el("code");
  details.append(summary, trace);
  const dialog = el("dialog", { className: "modal-dialog enroll-error" });
  dialog.setAttribute("role", "alertdialog");
  dialog.setAttribute("aria-labelledby", "enroll-error-title");
  document.body.append(dialog);
  let attempt: { id: number; epoch: number; failure?: string } | null = null;
  let steps: EnrollmentStep[] = [];
  let outcome = "";
  let controls: HTMLFieldSetElement | undefined;

  function update() {
    if (controls) controls.disabled = !!attempt;
    summary.textContent = i18n.t("enrollLocal");
    details.hidden = !attempt && !outcome;
    trace.textContent = ["prepare", ...steps, outcome].filter(Boolean).join(" → ");
  }
  function reset() {
    dialog.close();
    dialog.replaceChildren();
    details.open = false;
    attempt = null;
    steps = [];
    outcome = "";
    update();
    controls = undefined;
  }
  function start(id: number, epoch: number) {
    attempt = { id, epoch };
    steps = [];
    outcome = "";
    delete banner.dataset.error;
    banner.textContent = i18n.t("enrollChecking");
    update();
  }
  function step(label: EnrollmentStep) {
    if (!attempt) return;
    steps.push(label);
    banner.textContent = i18n.t(label === "create" ? "enrollCreating" : label === "prf" ? "enrollSaving" : "enrollGetting");
    update();
  }
  function complete(ok: boolean, code?: string) {
    if (!attempt) return;
    // The failed finish command only clears the worker operation. Its generic
    // cancellation must not replace the error from create/get on this attempt.
    const reason = attempt.failure ?? (steps.length === 0
      ? safePreparationReason(code)
      : safeReason(code ?? "device_auth_enroll_cancelled"));
    attempt = null;
    outcome = ok ? "saved" : reason;
    update();
    banner.dataset.error = String(!ok);
    banner.textContent = i18n.translateError(ok ? "device_auth_enrolled" : outcome);
    if (ok) return;
    const title = el("h3", { text: i18n.t("enrollFailed") });
    title.id = "enroll-error-title";
    const close = el("button", { className: "primary", text: i18n.t("closeBtn") });
    close.onclick = () => dialog.close();
    dialog.replaceChildren(title);
    if (steps.includes("created") && outcome !== "device_auth_finish_failed") {
      dialog.append(el("p", { text: i18n.t("enrollCreated") }));
    }
    dialog.append(el("p", { text: banner.textContent }), el("p", { text: i18n.t("enrollHint") }),
      el("code", { text: trace.textContent ?? "" }), close);
    dialog.showModal();
  }
  return {
    reset, start, step, complete,
    get busy() { return attempt !== null; },
    matches(id: number, epoch: number) { return attempt?.id === id && attempt.epoch === epoch; },
    failed(code: string) { if (attempt) attempt.failure = safeReason(code); },
    render(card: HTMLElement, fields?: HTMLFieldSetElement) {
      controls = fields;
      update();
      card.append(details);
    },
  };
}

const preparationReasons = new Set([
  "fresh_auth_failed", "device_auth_unverified_environment", "device_auth_pin_disclosure_required",
  "device_auth_enroll_cancelled", "device_auth_prepare_failed", "device_auth_requires_unlocked",
  "device_auth_enroll_rejected", "rng_failed", "kdf_wasm_required",
]);
function safePreparationReason(code?: string): string {
  return code && preparationReasons.has(code) ? code : "device_auth_prepare_failed";
}

const reasons = new Set([
  "device_auth_enroll_cancelled", "device_auth_store_failed",
  "device_auth_wrap_failed", "device_auth_finish_failed", "os_check_cancelled", "os_check_not_allowed",
  "os_check_security", "os_check_invalid_state", "os_check_unsupported", "os_check_timeout", "os_check_failed",
  "prf_missing_output", "prf_unsupported", "prf_wrong_credential", "prf_invalid_output",
]);
function safeReason(code: string): string {
  return reasons.has(code) ? code : "device_auth_finish_failed";
}
