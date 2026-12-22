/**
 * Worker-side account access service: devices, family members and member invitations.
 * Talks only to fixed, existing server routes; returns allowlisted public metadata.
 */
import type { AccessRequest, AccessResult, DeviceItem, InviteItem, MemberItem } from "../access.ts";

export type AccessErrorCode =
  | "offline"
  | "unavailable"
  | "admin_required"
  | "invalid_current_password"
  | "invalid_username"
  | "not_found"
  | "changed"
  | "session_expired"
  | "blocked"
  | "unknown";

export interface AccessApiResponse {
  ok: boolean;
  status: number;
  data: unknown;
}

export interface AccessContext {
  accountId: string;
  deviceAuthId: string;
  isAdmin: boolean;
  isCurrent: () => boolean;
  verify: (password: string) => Promise<string | null>;
  api: (method: "GET" | "POST", path: string, body?: unknown) => Promise<AccessApiResponse>;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const MAX_TEXT = 256;

function fail(code: AccessErrorCode, uncertain = false): AccessResult {
  return uncertain ? { ok: false, code, uncertain: true } : { ok: false, code };
}
const isUuid = (v: unknown): v is string => typeof v === "string" && UUID_RE.test(v);
const isIso = (v: unknown): v is string =>
  typeof v === "string" && ISO_RE.test(v) && !Number.isNaN(Date.parse(v));
const isText = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= MAX_TEXT;
const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Maps a non-2xx server reply to a public code. */
function mapError(status: number, data: unknown): AccessErrorCode {
  const raw = isRecord(data) && typeof data.code === "string" ? data.code.toLowerCase() : "";
  switch (raw) {
    case "missing_auth":
    case "invalid_token":
    case "unknown_device":
      return "session_expired";
    case "account_not_active": {
      // Disabled account -> blocked; revoked device, deleted account, password changed -> session over.
      const snap = isRecord(data) && isRecord(data.statusSnapshot) ? data.statusSnapshot.status : undefined;
      return snap === "Disabled" ? "blocked" : "session_expired";
    }
    case "admin_required":
      return "admin_required";
    case "invalid_current_password":
    case "invalid_admin_password":
      return "invalid_current_password";
    case "username_mismatch":
      return "invalid_username";
    case "target_not_found":
    case "device_not_found":
      return "not_found";
    case "cannot_modify_admin_via_api":
    case "cannot_delete_admin_via_api":
    case "last_admin_protected":
      return "blocked";
    case "invite_not_cancellable":
    case "concurrent_role_change":
    case "concurrent_role_or_state_change":
    case "concurrent_conflict":
      return "changed";
  }
  if (status === 401) return "session_expired";
  if (status >= 500 || status === 0) return "unavailable";
  return "unknown";
}

type Sent = { kind: "ok"; data: unknown } | { kind: "err"; result: AccessResult };

/** One request; mutations report uncertainty whenever the request may have reached the server. */
async function send(
  ctx: AccessContext,
  method: "GET" | "POST",
  path: string,
  body: unknown,
  mutation: boolean,
): Promise<Sent> {
  let resp: AccessApiResponse;
  try {
    resp = method === "GET" ? await ctx.api("GET", path) : await ctx.api("POST", path, body);
  } catch {
    return { kind: "err", result: fail("offline", mutation) };
  }
  if (!ctx.isCurrent()) return { kind: "err", result: fail("changed", mutation) };
  if (!isRecord(resp) || typeof resp.status !== "number") {
    return { kind: "err", result: fail("unknown", mutation) };
  }
  if (!resp.ok || resp.status < 200 || resp.status > 299) {
    const code = mapError(resp.status, resp.data);
    // A 5xx/unparsed failure on a mutation may hide a committed change.
    const uncertain = mutation && (code === "unavailable" || code === "unknown");
    return { kind: "err", result: fail(code, uncertain) };
  }
  return { kind: "ok", data: resp.data };
}

function normalizeDevices(data: unknown, currentId: string): DeviceItem[] | null {
  if (!isRecord(data) || !Array.isArray(data.devices)) return null;
  const out: DeviceItem[] = [];
  for (const d of data.devices) {
    if (!isRecord(d) || !isUuid(d.deviceAuthId) || typeof d.deviceLabel !== "string" || !isIso(d.createdAt)) {
      return null;
    }
    out.push({
      deviceAuthId: d.deviceAuthId,
      deviceLabel: d.deviceLabel.slice(0, MAX_TEXT),
      createdAt: d.createdAt,
      isCurrentDevice: same(d.deviceAuthId, currentId),
    });
  }
  return out;
}

function normalizeMembers(data: unknown): MemberItem[] | null {
  if (!isRecord(data) || !Array.isArray(data.members)) return null;
  const out: MemberItem[] = [];
  for (const m of data.members) {
    if (
      !isRecord(m) ||
      !isUuid(m.accountId) ||
      !isText(m.username) ||
      typeof m.enabled !== "boolean" ||
      typeof m.isAdmin !== "boolean" ||
      !isIso(m.createdAt)
    ) {
      return null;
    }
    out.push({
      accountId: m.accountId,
      username: m.username,
      enabled: m.enabled,
      isAdmin: m.isAdmin,
      createdAt: m.createdAt,
    });
  }
  return out;
}

function normalizeInvites(data: unknown): { invites: InviteItem[]; serverNow: string } | null {
  if (!isRecord(data) || !Array.isArray(data.invites)) return null;
  const nullableIso = (v: unknown) => v === null || v === undefined || isIso(v);
  const out: InviteItem[] = [];
  for (const i of data.invites) {
    if (
      !isRecord(i) ||
      !isUuid(i.inviteId) ||
      !isIso(i.createdAt) ||
      !isIso(i.expiresAt) ||
      !nullableIso(i.redeemedAt) ||
      !nullableIso(i.cancelledAt)
    ) {
      return null;
    }
    out.push({
      inviteId: i.inviteId,
      createdAt: i.createdAt,
      expiresAt: i.expiresAt,
      redeemedAt: (i.redeemedAt as string | null | undefined) ?? null,
      cancelledAt: (i.cancelledAt as string | null | undefined) ?? null,
    });
  }
  let serverNow: string;
  if (data.serverNow === undefined) serverNow = new Date().toISOString(); // older server: local clock
  else if (isIso(data.serverNow)) serverNow = data.serverNow;
  else return null;
  return { invites: out, serverNow };
}

/** Rebuilds the request from known fields only; anything else is rejected. */
function parseRequest(r: unknown): AccessRequest | null {
  if (!isRecord(r) || typeof r.kind !== "string") return null;
  switch (r.kind) {
    case "devices":
    case "members":
    case "invites":
    case "issueInvite":
      return { kind: r.kind };
    case "revoke":
      return typeof r.targetDeviceAuthId === "string" && typeof r.password === "string"
        ? { kind: "revoke", targetDeviceAuthId: r.targetDeviceAuthId, password: r.password }
        : null;
    case "setEnabled":
      return typeof r.targetAccountId === "string" && typeof r.enabled === "boolean"
        ? { kind: "setEnabled", targetAccountId: r.targetAccountId, enabled: r.enabled }
        : null;
    case "deleteMember":
      return typeof r.targetAccountId === "string" &&
        typeof r.targetUsername === "string" &&
        typeof r.password === "string"
        ? {
            kind: "deleteMember",
            targetAccountId: r.targetAccountId,
            targetUsername: r.targetUsername,
            password: r.password,
          }
        : null;
    case "cancelInvite":
      return typeof r.inviteId === "string" ? { kind: "cancelInvite", inviteId: r.inviteId } : null;
    default:
      return null;
  }
}

async function freshVerifier(ctx: AccessContext, password: string): Promise<string | AccessResult> {
  let v: string | null;
  try {
    v = await ctx.verify(password);
  } catch {
    return fail("unknown");
  }
  if (!ctx.isCurrent()) return fail("changed");
  if (typeof v !== "string" || v.length === 0) return fail("unknown");
  return v;
}

export async function executeAccess(request: AccessRequest, context: AccessContext): Promise<AccessResult> {
  const ctx = context;
  const req = parseRequest(request);
  if (!req) return fail("unknown");
  if (!ctx.isCurrent()) return fail("changed");

  const familyKinds = new Set(["members", "setEnabled", "deleteMember", "invites", "issueInvite", "cancelInvite"]);
  if (familyKinds.has(req.kind) && !ctx.isAdmin) return fail("admin_required");

  switch (req.kind) {
    case "devices": {
      const r = await send(ctx, "GET", "/api/devices", undefined, false);
      if (r.kind === "err") return r.result;
      const devices = normalizeDevices(r.data, ctx.deviceAuthId);
      return devices ? { ok: true, kind: "devices", devices } : fail("unknown");
    }
    case "revoke": {
      if (!isUuid(req.targetDeviceAuthId)) return fail("not_found");
      if (same(req.targetDeviceAuthId, ctx.deviceAuthId)) return fail("blocked");
      if (req.password.length === 0) return fail("invalid_current_password");
      const v = await freshVerifier(ctx, req.password);
      if (typeof v !== "string") return v;
      const target = req.targetDeviceAuthId.toLowerCase();
      const r = await send(ctx, "POST", "/api/devices/revoke", { targetDeviceAuthId: target, currentAuthVerifier: v }, true);
      if (r.kind === "err") return r.result;
      if (!isRecord(r.data) || typeof r.data.revokedDeviceAuthId !== "string" || !same(r.data.revokedDeviceAuthId, target)) {
        return fail("unknown", true);
      }
      return { ok: true, kind: "revoke" };
    }
    case "members": {
      const r = await send(ctx, "GET", "/api/admin/members", undefined, false);
      if (r.kind === "err") return r.result;
      const members = normalizeMembers(r.data);
      return members ? { ok: true, kind: "members", members } : fail("unknown");
    }
    case "setEnabled": {
      if (!isUuid(req.targetAccountId)) return fail("not_found");
      if (same(req.targetAccountId, ctx.accountId)) return fail("blocked");
      const target = req.targetAccountId.toLowerCase();
      const r = await send(ctx, "POST", "/api/admin/members/disable", { targetAccountId: target, enabled: req.enabled }, true);
      if (r.kind === "err") return r.result;
      if (
        !isRecord(r.data) ||
        typeof r.data.targetAccountId !== "string" ||
        !same(r.data.targetAccountId, target) ||
        r.data.enabled !== req.enabled
      ) {
        return fail("unknown", true);
      }
      return { ok: true, kind: "setEnabled" };
    }
    case "deleteMember": {
      if (!isUuid(req.targetAccountId)) return fail("not_found");
      if (same(req.targetAccountId, ctx.accountId)) return fail("blocked");
      if (req.targetUsername.length === 0 || req.targetUsername.length > MAX_TEXT) return fail("invalid_username");
      if (req.password.length === 0) return fail("invalid_current_password");
      const v = await freshVerifier(ctx, req.password);
      if (typeof v !== "string") return v;
      const target = req.targetAccountId.toLowerCase();
      const r = await send(
        ctx,
        "POST",
        "/api/admin/members/delete",
        { targetAccountId: target, targetUsername: req.targetUsername, adminAuthVerifier: v, confirmIrreversible: true },
        true,
      );
      if (r.kind === "err") return r.result;
      if (!isRecord(r.data) || typeof r.data.deletedAccountId !== "string" || !same(r.data.deletedAccountId, target)) {
        return fail("unknown", true);
      }
      return { ok: true, kind: "deleteMember" };
    }
    case "invites": {
      const r = await send(ctx, "GET", "/api/admin/invites", undefined, false);
      if (r.kind === "err") return r.result;
      const n = normalizeInvites(r.data);
      return n ? { ok: true, kind: "invites", invites: n.invites, serverNow: n.serverNow } : fail("unknown");
    }
    case "issueInvite": {
      const r = await send(ctx, "POST", "/api/admin/invites", undefined, true);
      if (r.kind === "err") return r.result;
      const d = r.data;
      if (!isRecord(d) || !isUuid(d.inviteId) || !isText(d.token) || !isIso(d.expiresAt)) {
        return fail("unknown", true);
      }
      return { ok: true, kind: "issueInvite", inviteId: d.inviteId, token: d.token, expiresAt: d.expiresAt };
    }
    case "cancelInvite": {
      if (!isUuid(req.inviteId)) return fail("not_found");
      const r = await send(ctx, "POST", "/api/admin/invites/cancel", { inviteId: req.inviteId.toLowerCase() }, true);
      if (r.kind === "err") return r.result;
      if (!isRecord(r.data) || r.data.ok !== true) return fail("unknown", true);
      return { ok: true, kind: "cancelInvite" };
    }
  }
}
