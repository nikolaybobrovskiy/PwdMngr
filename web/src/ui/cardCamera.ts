import { decodeImageSourceToTransientRgba, type CardOcrImageBuffer } from "../adapters/cardOcr.ts";
import { CameraSafetyGuard } from "../adapters/profile.ts";
import { el } from "./entryForms.ts";
import type { EntryTranslate } from "./entryLabels.ts";

/** Each opening owns its stream, including a permission grant that arrives after Cancel. */
export function openCardCamera(
  t: EntryTranslate,
  side: "front" | "back",
  isCurrent: () => boolean,
  submit: (frame: CardOcrImageBuffer) => void,
  onClose: () => void,
): () => void {
  const guard = new CameraSafetyGuard();
  const dialog = el("dialog", { className: "modal-dialog card-camera" });
  const title = el("h3", { text: t(side === "front" ? "frontSide" : "backSide") });
  title.id = "card-camera-title";
  dialog.setAttribute("aria-labelledby", title.id);
  const video = el("video");
  video.playsInline = true;
  video.muted = true;
  video.autoplay = true;
  video.disablePictureInPicture = true;
  video.disableRemotePlayback = true;
  const hint = el("p", { className: "muted", text: t("cameraStarting") });
  hint.setAttribute("role", "status");
  const capture = el("button", { className: "primary", text: t("cameraCapture"), type: "button" });
  const cancel = el("button", { text: t("cancel"), type: "button" });
  capture.disabled = true;
  dialog.append(title, video, hint, capture, cancel);
  document.body.append(dialog);

  let closed = false;
  let starting: number | undefined;
  const stop = () => {
    window.clearTimeout(starting);
    guard.stopAll();
    video.pause();
    video.srcObject = null;
    video.remove();
  };
  const close = () => {
    if (closed) return;
    closed = true;
    stop();
    dialog.close();
    dialog.remove();
    onClose();
  };
  const current = () => !closed && dialog.open && document.visibilityState === "visible" && isCurrent();
  const fail = () => {
    if (!current()) return close();
    stop();
    capture.hidden = true;
    hint.setAttribute("role", "alert");
    hint.textContent = t("cameraError");
    cancel.focus();
  };
  cancel.onclick = close;
  dialog.oncancel = close;
  dialog.onclose = close;
  video.onerror = fail;
  capture.onclick = async () => {
    if (!current()) return close();
    if (capture.disabled) return;
    if (video.paused || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return fail();
    capture.disabled = true;
    try {
      const { buffer } = await decodeImageSourceToTransientRgba(video, 1280, 1_500_000);
      try {
        if (current()) submit(buffer);
      } finally {
        // Successful transfer detaches the array. Wipe it on every other path.
        if (buffer.rgba.byteLength) buffer.rgba.fill(0);
      }
      close();
    } catch { fail(); }
  };

  const start = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: "environment",
          width: { ideal: 1920 },
          height: { ideal: 1080 },
        },
        audio: false,
      });
      guard.registerStream(stream);
      if (!current()) {
        guard.stopAll();
        return close();
      }
      const track = stream.getVideoTracks()[0];
      if (!track || track.readyState !== "live") return fail();
      track.onended = fail;
      starting = window.setTimeout(fail, 12_000);
      video.srcObject = stream;
      await video.play();
      if (!current()) return close();
      if (video.srcObject !== stream || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return fail();
      window.clearTimeout(starting);
      hint.textContent = t("cameraAim");
      capture.disabled = false;
    } catch { fail(); }
  };
  dialog.showModal();
  void start();
  return close;
}
