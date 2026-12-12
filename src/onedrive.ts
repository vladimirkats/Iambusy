// Choosing OneDrive and SharePoint files to attach to a task, through the person's own
// Microsoft connection (files permission). Only the file's name and link are kept in I'm busy;
// the file stays in OneDrive with its own sharing.
import { db, type Row } from "./db.js";
import { AppError } from "./core.js";
import * as ms from "./microsoft.js";
import { attachExternal } from "./files.js";

const ID = /^[A-Za-z0-9!_.,:-]{1,300}$/;
const SELECT = "$select=id,name,size,webUrl,folder,file,package,parentReference,remoteItem,lastModifiedDateTime";

export interface DriveItem {
  id: string;
  driveId: string;
  name: string;
  folder: boolean;
  size: number | null;
  mime: string;
  modified: string | null;
  webUrl: string;
}

async function mustFiles(userId: number) {
  const a = await db.one("SELECT scopes FROM ms_accounts WHERE user_id = ?", userId);
  if (!a) throw new AppError(409, "Microsoft 365 isn't connected.");
  if (!ms.hasFiles(a.scopes)) throw new AppError(409, "OneDrive files aren't connected yet.");
}

// Shared items point at another person's drive: use the item they point to.
function item(r: Row): DriveItem | null {
  const src = r.remoteItem || r;
  const driveId = src.parentReference?.driveId || r.parentReference?.driveId;
  if (!src.id || !driveId) return null;
  return {
    id: src.id,
    driveId,
    name: r.name || src.name || "Untitled",
    folder: Boolean(src.folder || r.folder || src.package?.type === "oneNote"),
    size: typeof (src.size ?? r.size) === "number" ? src.size ?? r.size : null,
    mime: src.file?.mimeType || r.file?.mimeType || "",
    modified: src.lastModifiedDateTime || r.lastModifiedDateTime || null,
    webUrl: src.webUrl || r.webUrl || "",
  };
}

const list = (data: any): DriveItem[] => ((data?.value || []) as Row[]).map(item).filter((x): x is DriveItem => Boolean(x));
const enc = encodeURIComponent;

/** One page of the picker: my files, a folder, shared with me, a search, or SharePoint sites and libraries. */
export async function browse(userId: number, q: { view?: unknown; drive?: unknown; item?: unknown; site?: unknown; search?: unknown }) {
  await mustFiles(userId);
  const drive = typeof q.drive === "string" && ID.test(q.drive) ? q.drive : "";
  const itemId = typeof q.item === "string" && ID.test(q.item) ? q.item : "";
  const site = typeof q.site === "string" && ID.test(q.site) ? q.site : "";
  const search = typeof q.search === "string" ? q.search.trim().slice(0, 100).replace(/'/g, "''") : "";
  try {
    if (search) return { items: list(await ms.graph(userId, "GET", `/me/drive/root/search(q='${enc(search)}')?${SELECT}&$top=50`)) };
    if (drive && itemId) return { items: list(await ms.graph(userId, "GET", `/drives/${enc(drive)}/items/${enc(itemId)}/children?${SELECT}&$top=200`)) };
    if (drive) return { items: list(await ms.graph(userId, "GET", `/drives/${enc(drive)}/root/children?${SELECT}&$top=200`)) };
    if (q.view === "shared") return { items: list(await ms.graph(userId, "GET", `/me/drive/sharedWithMe?$top=100`)) };
    if (q.view === "sites") {
      if (site) {
        const d = (await ms.graph(userId, "GET", `/sites/${enc(site)}/drives?$select=id,name,webUrl`)) as Row;
        return { libraries: ((d?.value || []) as Row[]).map((x) => ({ id: x.id as string, name: x.name as string })) };
      }
      const s = (await ms.graph(userId, "GET", `/me/followedSites?$select=id,displayName,webUrl`)) as Row;
      return { sites: ((s?.value || []) as Row[]).map((x) => ({ id: x.id as string, name: (x.displayName || x.webUrl) as string })) };
    }
    return { items: list(await ms.graph(userId, "GET", `/me/drive/root/children?${SELECT}&$top=200`)) };
  } catch (e) {
    // A personal Microsoft account has no SharePoint sites; show none rather than an error.
    if (q.view === "sites" && !site && e instanceof AppError) return { sites: [] };
    if ((e as AppError)?.status === 404) throw new AppError(404, "That folder or file wasn't found in OneDrive.");
    throw e;
  }
}

/** Attaches a OneDrive / SharePoint file or folder to a task by its link. */
export async function attach(userId: number, taskId: number, driveIn: unknown, itemIn: unknown) {
  await mustFiles(userId);
  if (typeof driveIn !== "string" || !ID.test(driveIn) || typeof itemIn !== "string" || !ID.test(itemIn)) {
    throw new AppError(400, "Pick a file.");
  }
  const r = item((await ms.graph(userId, "GET", `/drives/${enc(driveIn)}/items/${enc(itemIn)}?${SELECT}`)) as Row);
  if (!r?.webUrl) throw new AppError(404, "That file wasn't found in OneDrive.");
  return attachExternal(userId, taskId, {
    kind: "onedrive",
    name: r.name,
    url: r.webUrl,
    mime: r.folder ? "folder" : r.mime,
    size: r.folder ? null : r.size,
    externalId: `${r.driveId}/${r.id}`,
  });
}
