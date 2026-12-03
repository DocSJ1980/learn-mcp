import { z } from "zod";
import { userKeyPrefix, type Tenant } from "./tenant";

/**
 * All Workers KV access for notes lives here, so the tools never touch KV keys directly.
 *
 * Each note is one KV entry under `org:<orgId>:user:<userId>:note:<id>`. The
 * company and user come from the tenant context (the verified token plus a
 * membership check), never from a tool argument, so a note id on its own can
 * never reach another user's note, and listing only ever scans the caller's
 * own prefix. A short summary of the note is also saved as KV metadata, so
 * list_notes can show a page of notes with a single `list()` call instead of
 * one `get()` per note.
 */

export const NOTE_CATEGORIES = ["call", "meeting", "follow_up", "general"] as const;
export type NoteCategory = (typeof NOTE_CATEGORIES)[number];

export const NoteSchema = z.object({
  id: z.string(),
  account: z.string(),
  category: z.enum(NOTE_CATEGORIES),
  body: z.string(),
  follow_up_on: z.string().nullable(),
  created_at: z.string(),
});
export type Note = z.infer<typeof NoteSchema>;

export const NoteSummarySchema = z.object({
  id: z.string(),
  account: z.string(),
  category: z.enum(NOTE_CATEGORIES),
  preview: z.string(),
  follow_up_on: z.string().nullable(),
  created_at: z.string(),
});
export type NoteSummary = z.infer<typeof NoteSummarySchema>;

/** The KV key prefix for one user's notes in one company. */
export function notesPrefix(tenant: Tenant): string {
  return `${userKeyPrefix(tenant)}note:`;
}
const PREVIEW_LENGTH = 80;

// Note ids are short and easy for a model to copy back: "n_" plus 12 hex characters.
export const NOTE_ID_PATTERN = /^n_[0-9a-f]{12}$/;

function newNoteId(): string {
  return `n_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
}

function toSummary(note: Note): NoteSummary {
  const flat = note.body.replace(/\s+/g, " ").trim();
  return {
    id: note.id,
    account: note.account,
    category: note.category,
    preview: flat.length > PREVIEW_LENGTH ? `${flat.slice(0, PREVIEW_LENGTH - 1)}…` : flat,
    follow_up_on: note.follow_up_on,
    created_at: note.created_at,
  };
}

export async function createNote(
  kv: KVNamespace,
  tenant: Tenant,
  input: { account: string; category: NoteCategory; body: string; follow_up_on?: string | undefined },
): Promise<Note> {
  const note: Note = {
    id: newNoteId(),
    account: input.account,
    category: input.category,
    body: input.body,
    follow_up_on: input.follow_up_on ?? null,
    created_at: new Date().toISOString(),
  };
  await kv.put(notesPrefix(tenant) + note.id, JSON.stringify(note), { metadata: toSummary(note) });
  return note;
}

export async function getNote(kv: KVNamespace, tenant: Tenant, id: string): Promise<Note | null> {
  const raw = await kv.get(notesPrefix(tenant) + id, "json");
  if (raw === null) return null;
  // Parse rather than trust what comes back from storage.
  const parsed = NoteSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** Returns false when there was no such note, so the tool can say so. */
export async function deleteNote(kv: KVNamespace, tenant: Tenant, id: string): Promise<boolean> {
  const key = notesPrefix(tenant) + id;
  const existing = await kv.get(key);
  if (existing === null) return false;
  await kv.delete(key);
  return true;
}

export type NotePage = { notes: NoteSummary[]; next_cursor: string | null };

/**
 * One page of notes. The cursor is KV's own, so the server keeps nothing
 * between calls. When an account filter is given, it is applied to the page
 * KV returns, so a filtered page can hold fewer than `limit` notes even though
 * more exist: callers keep going while `next_cursor` is not null.
 */
export async function listNotes(
  kv: KVNamespace,
  tenant: Tenant,
  options: { limit: number; cursor?: string | undefined; account?: string | undefined },
): Promise<NotePage> {
  const page = await kv.list<NoteSummary>({ prefix: notesPrefix(tenant), limit: options.limit, cursor: options.cursor });
  const wanted = options.account?.toLowerCase();
  const notes = page.keys.flatMap((key) => {
    const parsed = NoteSummarySchema.safeParse(key.metadata);
    if (!parsed.success) return [];
    return wanted === undefined || parsed.data.account.toLowerCase() === wanted ? [parsed.data] : [];
  });
  return { notes, next_cursor: page.list_complete ? null : page.cursor };
}
