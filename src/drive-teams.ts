import type { GSyncApi } from "./gsync-api";

const API = "https://www.googleapis.com/drive/v3";

export type DriveRole = "reader" | "commenter" | "writer" | "fileOrganizer" | "organizer" | "owner";

export interface DrivePermission {
  id: string;
  type: "user" | "group" | "domain" | "anyone";
  role: DriveRole;
  emailAddress?: string;
  displayName?: string;
  domain?: string;
  /** Inherited from a parent folder or the Shared Drive (can't be changed here). */
  inherited?: boolean;
}

/**
 * A one-way id for the signed-in Google account, for the free trial: SHA-256 of the account's
 * Drive permission id. The server never sees the email, name or the Drive id itself.
 */
export async function trialAccountId(api: GSyncApi): Promise<string> {
  const r = await api.request(`${API}/about?fields=${encodeURIComponent("user(permissionId)")}`);
  const id = (r.json as { user?: { permissionId?: string } }).user?.permissionId;
  if (!id) throw new Error("Sign in to Google in GSync first.");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`gsync-teams-trial:${id}`));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Escape a value for a Drive query string. */
const q = (s: string) => s.replace(/\\/g, "\\\\").replace(/'/g, "\\'");

/** Look up a Shared Drive the user belongs to, by its exact name. */
export async function findSharedDrive(api: GSyncApi, name: string): Promise<string> {
  const params = new URLSearchParams({ q: `name = '${q(name)}'`, fields: "drives(id,name)", pageSize: "10" });
  const r = await api.request(`${API}/drives?${params.toString()}`);
  const drives = (r.json as { drives?: { id: string; name: string }[] }).drives ?? [];
  const match = drives.find((d) => d.name === name);
  if (!match) throw new Error(`Shared drive "${name}" not found, or you're not a member of it.`);
  return match.id;
}

export async function listPermissions(api: GSyncApi, fileId: string): Promise<DrivePermission[]> {
  const fields = "permissions(id,type,role,emailAddress,displayName,domain,permissionDetails(inherited))";
  const r = await api.request(`${API}/files/${encodeURIComponent(fileId)}/permissions?fields=${encodeURIComponent(fields)}&supportsAllDrives=true`);
  const list = (r.json as { permissions?: (DrivePermission & { permissionDetails?: { inherited?: boolean }[] })[] }).permissions ?? [];
  return list.map(({ permissionDetails, ...p }) => ({ ...p, inherited: !!permissionDetails?.length && permissionDetails.every((d) => d.inherited) }));
}

export async function addPermission(api: GSyncApi, fileId: string, emailAddress: string, role: DriveRole, notify: boolean): Promise<void> {
  await api.request(`${API}/files/${encodeURIComponent(fileId)}/permissions?supportsAllDrives=true&sendNotificationEmail=${notify}`, {
    method: "POST",
    contentType: "application/json",
    body: JSON.stringify({ type: "user", role, emailAddress }),
    retry: false,
  });
}

export async function updatePermission(api: GSyncApi, fileId: string, permissionId: string, role: DriveRole): Promise<void> {
  await api.request(`${API}/files/${encodeURIComponent(fileId)}/permissions/${encodeURIComponent(permissionId)}?supportsAllDrives=true`, {
    method: "PATCH",
    contentType: "application/json",
    body: JSON.stringify({ role }),
  });
}

export async function removePermission(api: GSyncApi, fileId: string, permissionId: string): Promise<void> {
  await api.request(`${API}/files/${encodeURIComponent(fileId)}/permissions/${encodeURIComponent(permissionId)}?supportsAllDrives=true`, {
    method: "DELETE",
  });
}
