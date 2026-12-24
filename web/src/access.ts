/** UI ↔ dedicated worker. Only public account metadata crosses back, except a newly issued invitation. */
export interface DeviceItem {
  deviceAuthId: string;
  deviceLabel: string;
  createdAt: string;
  isCurrentDevice: boolean;
}
export interface MemberItem {
  accountId: string;
  username: string;
  enabled: boolean;
  isAdmin: boolean;
  createdAt: string;
}
export interface InviteItem {
  inviteId: string;
  createdAt: string;
  expiresAt: string;
  redeemedAt: string | null;
  cancelledAt: string | null;
}
export type AccessRequest =
  | { kind: "devices" }
  | { kind: "revoke"; targetDeviceAuthId: string; password: string }
  | { kind: "members" }
  | { kind: "setEnabled"; targetAccountId: string; enabled: boolean }
  | { kind: "deleteMember"; targetAccountId: string; targetUsername: string; password: string }
  | { kind: "invites" }
  | { kind: "issueInvite" }
  | { kind: "cancelInvite"; inviteId: string };
export type AccessResult =
  | { ok: false; code: string; uncertain?: boolean }
  | { ok: true; kind: "devices"; devices: readonly DeviceItem[] }
  | { ok: true; kind: "members"; members: readonly MemberItem[] }
  | { ok: true; kind: "invites"; invites: readonly InviteItem[]; serverNow: string }
  | { ok: true; kind: "issueInvite"; inviteId: string; token: string; expiresAt: string }
  | { ok: true; kind: "revoke" | "setEnabled" | "deleteMember" | "cancelInvite" };
export type AccessCall = (request: AccessRequest) => Promise<AccessResult>;
export interface AccessPanel {
  element: HTMLElement;
  dispose(): void;
  mask(): void;
  setOnline(online: boolean): void;
}
export interface AccessPanelOptions {
  locale: "en" | "ru";
  online: boolean;
  call: AccessCall;
  onClose(): void;
  onAccount(): void;
  onLinkCopied?(): void;
  onToast?(message: string): void;
  accountId: string;
  startInvite?: boolean;
}
