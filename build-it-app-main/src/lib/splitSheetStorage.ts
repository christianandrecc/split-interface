import {
  isStoredSplitSheetDocument,
  type StoredSplitSheetDocument,
} from "@/components/contract-builder/document";
import { isSupabaseConfigured, supabase } from "@/integrations/supabase/client";
import type { Json } from "@/integrations/supabase/types";
import { validateDocumentSplit } from "@/lib/splitSheetWorkflow";
import type { UserProfile } from "@/lib/userProfile";
import { monitorRequest, reportFailure } from "@/lib/monitoring";

const LOCAL_DOCUMENTS_KEY = "split.generatedDocuments.v3";
const LOCAL_DOCUMENTS_BY_OWNER_KEY = "split.generatedDocuments.byOwner.v1";

type SplitSheetRpcRow = {
  id: string;
  updated_at: string | null;
  creator_user_id?: string | null;
  document_payload: Json;
};

export type SplitSheetSaveMode = "draft" | "send" | "update" | "contract_delivery";
export type SplitSheetParticipantAction =
  | "invite_accept"
  | "invite_decline"
  | "split_accept"
  | "split_reject"
  | "counter_offer"
  | "sign"
  | "local_chat";

export type SplitSheetUpdateContext = {
  action?: SplitSheetParticipantAction;
  responseType?: "invite_accept" | "invite_reject" | "split_accept" | "split_reject" | "signature";
  notes?: string;
};

export type SplitSheetSaveResult = {
  document: StoredSplitSheetDocument;
  persisted: boolean;
};

function ensureBrowserStorage() {
  if (typeof window === "undefined") return null;
  try { return window.localStorage; } catch { return null; }
}

export function splitSheetLocalStorageOwnerForAuthUser(userId?: string | null) {
  const cleanedUserId = (userId ?? "").trim();
  return cleanedUserId ? `auth:${cleanedUserId}` : undefined;
}

function readOwnedLocalDocuments(ownerKey: string) {
  const storage = ensureBrowserStorage();
  if (!storage) return [];

  try {
    const stored = storage.getItem(LOCAL_DOCUMENTS_BY_OWNER_KEY);
    if (!stored) return [];

    const parsed = JSON.parse(stored);
    const documents = parsed?.[ownerKey];
    return Array.isArray(documents)
      ? documents.filter(isStoredSplitSheetDocument)
      : [];
  } catch {
    return [];
  }
}

function writeOwnedLocalDocuments(ownerKey: string, documents: StoredSplitSheetDocument[]) {
  const storage = ensureBrowserStorage();
  if (!storage) throw new Error("Device storage is unavailable.");

  const stored = storage.getItem(LOCAL_DOCUMENTS_BY_OWNER_KEY);
  const parsed = stored ? JSON.parse(stored) : {};
  const next = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  next[ownerKey] = documents;
  // Storage failures must not replace other accounts' drafts with a smaller map.
  storage.setItem(LOCAL_DOCUMENTS_BY_OWNER_KEY, JSON.stringify(next));
}

function documentVisibleToProfile(document: StoredSplitSheetDocument, profile?: UserProfile) {
  if (!profile) return true;
  if (documentBelongsToProfile(document, profile)) return true;
  if (document.status === "Draft" || !document.sentAt) return false;
  return Boolean(findInviteForProfile(document, profile));
}

export function loadLocalSplitSheetDocuments(profile?: UserProfile, ownerKey?: string): StoredSplitSheetDocument[] {
  if (ownerKey) {
    return readOwnedLocalDocuments(ownerKey).filter((document) => documentVisibleToProfile(document, profile));
  }

  const storage = ensureBrowserStorage();
  if (!storage) return [];

  try {
    const stored = storage.getItem(LOCAL_DOCUMENTS_KEY) || storage.getItem("split.generatedDocuments.v2");
    if (!stored) return [];

    const parsed = JSON.parse(stored);
    return Array.isArray(parsed)
      ? parsed
          .filter(isStoredSplitSheetDocument)
          .filter((document) => documentVisibleToProfile(document, profile))
      : [];
  } catch {
    return [];
  }
}

export function saveLocalSplitSheetDocuments(documents: StoredSplitSheetDocument[], ownerKey?: string) {
  if (ownerKey) {
    writeOwnedLocalDocuments(ownerKey, documents);
    return;
  }

  const storage = ensureBrowserStorage();
  if (!storage) throw new Error("Device storage is unavailable.");

  storage.setItem(LOCAL_DOCUMENTS_KEY, JSON.stringify(documents));
}

export function cacheLocalSplitSheetDocuments(documents: StoredSplitSheetDocument[], ownerKey?: string) {
  try {
    saveLocalSplitSheetDocuments(documents, ownerKey);
  } catch {
    console.warn("SPLIT draft cache is unavailable. Confirmed server records are unaffected.");
    reportFailure("draft_cache_failure");
  }
}

function upsertLocalDocument(document: StoredSplitSheetDocument, ownerKey?: string) {
  const current = loadLocalSplitSheetDocuments(undefined, ownerKey);
  const next = current.some((item) => item.id === document.id)
    ? current.map((item) => (item.id === document.id ? document : item))
    : [document, ...current];

  saveLocalSplitSheetDocuments(next, ownerKey);
}

function removeLocalDocument(documentId: string, ownerKey?: string) {
  const next = loadLocalSplitSheetDocuments(undefined, ownerKey).filter((document) => document.id !== documentId);
  cacheLocalSplitSheetDocuments(next, ownerKey);
}

export function splitSheetCanUseLocalDraftFallback(document: StoredSplitSheetDocument) {
  return document.status === "Draft" || !document.sentAt;
}

function localDraftResults(documents: StoredSplitSheetDocument[]): SplitSheetSaveResult[] {
  return documents
    .filter(splitSheetCanUseLocalDraftFallback)
    .map((document) => ({ document, persisted: false }));
}

function dedupeDocuments(documents: StoredSplitSheetDocument[]) {
  const byId = new Map<string, StoredSplitSheetDocument>();

  for (const document of documents) {
    const current = byId.get(document.id);
    if (!current || new Date(document.updatedAt).getTime() >= new Date(current.updatedAt).getTime()) {
      byId.set(document.id, document);
    }
  }

  return [...byId.values()].sort(
    (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
  );
}

function rawPersistenceMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error || "");
}

export function explainSplitSheetPersistenceError(error: unknown) {
  const message = rawPersistenceMessage(error);
  const normalizedMessage = message.toLowerCase();

  if (
    normalizedMessage.includes("sign in before") ||
    normalizedMessage.includes("jwt") ||
    normalizedMessage.includes("session")
  ) {
    return "Your session is not active. Sign in again, reopen the split from Messages, and retry.";
  }

  if (
    normalizedMessage.includes("row-level security") ||
    normalizedMessage.includes("permission denied") ||
    normalizedMessage.includes("not authorized") ||
    normalizedMessage.includes("not a participant") ||
    normalizedMessage.includes("blocked")
  ) {
    return "Your account is not allowed to update this split yet. Use the invited account, accept the invite if needed, then retry.";
  }

  if (
    (normalizedMessage.includes("function") && normalizedMessage.includes("does not exist")) ||
    normalizedMessage.includes("schema cache") ||
    normalizedMessage.includes("load_my_split_sheets") ||
    normalizedMessage.includes("upsert_split_sheet_document") ||
    normalizedMessage.includes("apply_split_sheet_participant_update")
  ) {
    return "SPLIT's database is missing the latest split-sheet migration. Apply the newest Supabase migration, then retry.";
  }

  if (
    normalizedMessage.includes("network") ||
    normalizedMessage.includes("failed to fetch") ||
    normalizedMessage.includes("timeout") ||
    normalizedMessage.includes("unavailable")
  ) {
    return "SPLIT could not reach the backend. Check your connection, refresh, and try again.";
  }

  if (normalizedMessage.includes("duplicate key")) {
    return "This split already has a matching backend record. Refresh to load the latest version, then retry.";
  }

  return message
    ? `SPLIT could not confirm the backend update. ${message}`
    : "SPLIT could not confirm the backend update. Refresh and try again.";
}

function requireSupabaseConfig() {
  if (!isSupabaseConfigured) {
    throw new Error("Supabase is not configured for split-sheet storage.");
  }
}

function inferCreatorName(profile: UserProfile) {
  return profile.displayName || profile.legalName || profile.emailAddress || profile.username || "SPLIT user";
}

async function getActiveUserId(expectedUserId?: string) {
  requireSupabaseConfig();

  const { data, error } = await supabase.auth.getUser();
  if (error || !data.user) {
    throw Object.assign(new Error("Sign in before saving split sheets to Supabase."), {
      code: expectedUserId ? "42501" : undefined,
    });
  }
  if (expectedUserId && data.user.id !== expectedUserId) {
    throw Object.assign(new Error("Your account changed. Refresh SPLIT before continuing."), { code: "42501" });
  }
  return data.user.id;
}

function normalizeIdentifier(value?: string | null) {
  return (value ?? "").trim().toLowerCase().replace(/^@+/, "");
}

function phoneDigits(value?: string | null) {
  return (value ?? "").replace(/\D/g, "");
}

function partyMatchesProfile(
  party: StoredSplitSheetDocument["data"]["parties"][number] | undefined,
  profile: UserProfile,
) {
  if (!party) return false;

  const profileUsername = normalizeIdentifier(profile.username);
  const profileEmail = normalizeIdentifier(profile.emailAddress);
  const profilePhone = phoneDigits(`${profile.phoneCountryCode ?? ""} ${profile.phoneNumber ?? ""}`);
  const partyUsernameValues = [party.inviteValue, party.splitId]
    .map(normalizeIdentifier)
    .filter(Boolean);
  const partyEmailValues = [party.email, party.inviteMethod === "email" ? party.inviteValue : ""]
    .map(normalizeIdentifier)
    .filter(Boolean);
  const partyPhoneValues = [party.phoneNumber, party.inviteMethod === "phone" ? party.inviteValue : ""]
    .map(phoneDigits)
    .filter(Boolean);

  if (profileUsername && partyUsernameValues.includes(profileUsername)) return true;
  if (profileEmail && partyEmailValues.includes(profileEmail)) return true;

  return Boolean(
    profilePhone &&
      partyPhoneValues.some((value) => value && profilePhone.endsWith(value.slice(-10))),
  );
}

export function documentBelongsToProfile(document: StoredSplitSheetDocument, profile: UserProfile) {
  const creator = document.creatorProfile;
  const documentCreatorUserId = normalizeIdentifier(document.creatorUserId || creator.authUserId);
  const profileAuthUserId = normalizeIdentifier(profile.authUserId);

  if (documentCreatorUserId) {
    return Boolean(profileAuthUserId && documentCreatorUserId === profileAuthUserId);
  }

  return Boolean(
    (creator.username && normalizeIdentifier(creator.username) === normalizeIdentifier(profile.username)) ||
      (creator.emailAddress && normalizeIdentifier(creator.emailAddress) === normalizeIdentifier(profile.emailAddress)) ||
      (creator.splitId && normalizeIdentifier(creator.splitId) === normalizeIdentifier(profile.splitId))
  );
}

export function canDeleteSplitSheetDraft(document: StoredSplitSheetDocument, profile: UserProfile) {
  return document.status === "Draft" && !document.sentAt && !document.verifiedAt
    && !document.splitSignatures.some((signature) => signature.status === "Signed" || signature.signedAt)
    && documentBelongsToProfile(document, profile);
}

export async function deleteSplitSheetDraft(document: StoredSplitSheetDocument, profile: UserProfile): Promise<void> {
  if (!canDeleteSplitSheetDraft(document, profile)) {
    throw new Error("Only your own unsent drafts can be deleted.");
  }

  if (isSupabaseConfigured) {
    const userId = await getActiveUserId();
    if ((profile.authUserId && profile.authUserId !== userId)
      || !canDeleteSplitSheetDraft(document, { ...profile, authUserId: userId })) {
      throw new Error("Your account changed. Sign in to the draft owner's account and try again.");
    }
    const { data, error } = await monitorRequest("draft_delete_failure", () => supabase.rpc("delete_split_sheet_draft", {
      p_split_sheet_id: document.id,
      p_expected_revision: document.serverRevision ?? null,
    }));
    if (error) throw new Error(`Could not delete this draft. ${explainSplitSheetPersistenceError(new Error(error.message))}`);
    if (data !== document.id) throw new Error("Deletion was not confirmed. Your draft is still here; please try again.");
    const ownerKey = splitSheetLocalStorageOwnerForAuthUser(userId);
    saveLocalSplitSheetDocuments(loadLocalSplitSheetDocuments(undefined, ownerKey).filter(item => item.id !== document.id), ownerKey);
  } else if (document.serverRevision !== undefined || document.storedAt) {
    throw new Error("Connect to Supabase before deleting a stored draft.");
  }

  // Remove only this owner's legacy copy, so it cannot reappear after a reload.
  const legacy = loadLocalSplitSheetDocuments();
  const remaining = legacy.filter((item) => item.id !== document.id || !documentBelongsToProfile(item, profile));
  saveLocalSplitSheetDocuments(remaining);
}

export function findInviteForProfile(document: StoredSplitSheetDocument, profile: UserProfile) {
  const profileUsername = normalizeIdentifier(profile.username);
  const profileEmail = normalizeIdentifier(profile.emailAddress);
  const profilePhone = phoneDigits(`${profile.phoneCountryCode ?? ""} ${profile.phoneNumber ?? ""}`);

  return document.collaboratorInvites.find((invite) => {
    if (invite.collaboratorUserId !== undefined) {
      return Boolean(invite.collaboratorUserId && invite.collaboratorUserId === profile.authUserId);
    }
    const inviteValue = normalizeIdentifier(invite.inviteValue);
    const snapshot = invite.profileSnapshot;
    const party = document.data.parties.find((item) => item.id === invite.partyId);

    if (profileUsername && (
      inviteValue === profileUsername ||
      normalizeIdentifier(snapshot?.username) === profileUsername
    )) {
      return true;
    }

    if (profileEmail && (
      inviteValue === profileEmail ||
      normalizeIdentifier(snapshot?.email) === profileEmail
    )) {
      return true;
    }

    const invitePhone = phoneDigits(invite.inviteValue || snapshot?.phoneNumber);
    return Boolean(
      (profilePhone && invitePhone && profilePhone.endsWith(invitePhone.slice(-10))) ||
        partyMatchesProfile(party, profile)
    );
  });
}

export function documentParticipantIdsForProfile(document: StoredSplitSheetDocument, profile: UserProfile) {
  const ids = new Set<string>();
  const viewerInvite = findInviteForProfile(document, profile);
  const viewerInviteParty = viewerInvite
    ? document.data.parties.find((party) => party.id === viewerInvite.partyId)
    : undefined;
  const hasCollaboratorIdentity = Boolean(viewerInvite && !viewerInviteParty?.isCurrentUser);
  const documentCreatorUserId = normalizeIdentifier(document.creatorUserId || document.creatorProfile.authUserId);
  const isAuthenticatedCreator = documentBelongsToProfile(document, profile);

  if (isAuthenticatedCreator && !hasCollaboratorIdentity) {
    ids.add("creator");
    const creatorParty = document.data.parties.find((party) => party.isCurrentUser);
    if (creatorParty?.id) ids.add(creatorParty.id);
  }

  if (viewerInvite) {
    ids.add(viewerInvite.id);
    ids.add(viewerInvite.partyId);
  }

  document.data.parties.forEach((party) => {
    if (hasCollaboratorIdentity && party.isCurrentUser) return;
    if (documentCreatorUserId && party.isCurrentUser && !isAuthenticatedCreator) return;
    const invite = document.collaboratorInvites.find((item) => item.partyId === party.id);
    if (invite?.collaboratorUserId !== undefined && invite.collaboratorUserId !== profile.authUserId) return;
    if (!partyMatchesProfile(party, profile)) return;

    ids.add(party.id);
    if (invite) {
      ids.add(invite.id);
      ids.add(invite.partyId);
    }
  });

  return ids;
}

function documentWithServerIdentity(document: StoredSplitSheetDocument, creatorUserId?: string | null) {
  const normalizedCreatorUserId = normalizeIdentifier(creatorUserId || document.creatorUserId || document.creatorProfile.authUserId);
  if (!normalizedCreatorUserId) return document;

  return {
    ...document,
    creatorUserId: normalizedCreatorUserId,
    creatorProfile: {
      ...document.creatorProfile,
      authUserId: normalizedCreatorUserId,
    },
  };
}

function rpcRowToDocument(row: SplitSheetRpcRow): StoredSplitSheetDocument | null {
  return isStoredSplitSheetDocument(row.document_payload)
    ? documentWithServerIdentity(row.document_payload, row.creator_user_id)
    : null;
}

export async function loadSplitSheetDocuments(profile?: UserProfile, onLoadError?: (error: unknown) => void): Promise<SplitSheetSaveResult[]> {
  const localDocuments = loadLocalSplitSheetDocuments(profile).map((document) => ({ document, persisted: false }));

  if (!isSupabaseConfigured) return localDocuments;

  const legacyLocalDrafts = localDraftResults(loadLocalSplitSheetDocuments(profile));
  let scopedLocalDrafts: SplitSheetSaveResult[] = [];
  let authenticatedUserLoaded = false;

  try {
    const userId = await getActiveUserId(profile?.authUserId);
    authenticatedUserLoaded = true;
    const ownerKey = splitSheetLocalStorageOwnerForAuthUser(userId);
    scopedLocalDrafts = localDraftResults(loadLocalSplitSheetDocuments(profile, ownerKey));
    const { data, error } = await monitorRequest("split_load_failure", () => supabase.rpc("load_my_split_sheets"));
    if (error) throw new Error(error.message);
    // A read started in another session must not publish or rewrite draft caches.
    await getActiveUserId(userId);

    const remoteDocuments = ((data ?? []) as SplitSheetRpcRow[])
      .map(rpcRowToDocument)
      .filter((document): document is StoredSplitSheetDocument => Boolean(document));
    const remoteDocumentIds = new Set(remoteDocuments.map((document) => document.id));
    const scopedLocalOnlyDocuments = scopedLocalDrafts
      .map((result) => result.document)
      .filter((document) => !remoteDocumentIds.has(document.id));
    const mergedDocuments = dedupeDocuments([...remoteDocuments, ...scopedLocalOnlyDocuments]);

    cacheLocalSplitSheetDocuments(scopedLocalOnlyDocuments, ownerKey);
    cacheLocalSplitSheetDocuments([]);

    return mergedDocuments.map((document) => ({
      document,
      persisted: remoteDocumentIds.has(document.id),
    }));
  } catch (error) {
    reportFailure("split_load_failure", error);
    console.warn("SPLIT could not load split sheets from Supabase.");
    onLoadError?.(error);
    if (error instanceof Error && "code" in error && error.code === "42501") return [];
    return authenticatedUserLoaded ? scopedLocalDrafts : legacyLocalDrafts;
  }
}

// Bind provenance to the read that supplied the record for the PDF model.
// Configured clients can still export unsent drafts without a server read.
export async function loadSplitSheetExportSource(snapshot: StoredSplitSheetDocument) {
  if (!isSupabaseConfigured || splitSheetCanUseLocalDraftFallback(snapshot)) {
    return { document: snapshot, evidenceSource: "local" as const };
  }
  await getActiveUserId();
  // Reuse the participant-scoped RPC. An inaccessible or failed read must not export stale data.
  const { data, error } = await supabase.rpc("load_my_split_sheets");
  if (error) throw new Error("SPLIT could not refresh this record. Check your connection and try exporting again.");
  const row = ((data ?? []) as SplitSheetRpcRow[]).find((item) => item.id === snapshot.id);
  const document = row ? rpcRowToDocument(row) : null;
  if (!document) throw new Error("This split sheet is no longer available to your account. Refresh and reopen it.");
  return { document, evidenceSource: "server" as const };
}

export async function loadSplitSheetDocumentForExport(snapshot: StoredSplitSheetDocument): Promise<StoredSplitSheetDocument> {
  return (await loadSplitSheetExportSource(snapshot)).document;
}

export async function saveSplitSheetDocument(
  document: StoredSplitSheetDocument,
  mode: SplitSheetSaveMode,
  profile: UserProfile,
): Promise<SplitSheetSaveResult> {
  if (mode === "contract_delivery") {
    throw new Error("External delivery is unavailable. Send an in-app invitation or download the PDF.");
  }
  const actor = inferCreatorName(profile);
  const splitValidation = validateDocumentSplit(document);
  if (!splitValidation.valid) {
    throw new Error(splitValidation.errors.join(" "));
  }

  if (!isSupabaseConfigured) {
    if (mode === "send") {
      throw new Error("Connect to Supabase before sending split invitations. You can save a draft instead.");
    }
    upsertLocalDocument(document);
    return { document, persisted: false };
  }

  let fallbackDocument: StoredSplitSheetDocument | undefined;
  let fallbackOwner: string | undefined;
  try {
    const userId = await getActiveUserId(profile.authUserId);
    const ownerKey = splitSheetLocalStorageOwnerForAuthUser(userId);
    const canUseLocalDraftFallback = splitSheetCanUseLocalDraftFallback(document);
    const documentForSave = documentWithServerIdentity(document, userId);
    if (canUseLocalDraftFallback && mode !== "send") {
      fallbackDocument = documentForSave;
      fallbackOwner = ownerKey;
    }

    const { data, error } = await monitorRequest(mode === "send" ? "split_send_failure" : "split_save_failure", () => supabase.rpc("upsert_split_sheet_document", {
      p_document_payload: documentForSave as unknown as Json,
      p_mode: mode,
      p_actor_label: actor,
    }));

    if (error) throw Object.assign(new Error(error.message), { code: error.code });

    if (!isStoredSplitSheetDocument(data) || data.id !== document.id) {
      throw new Error("The server did not return a confirmed split sheet. Refresh and try again.");
    }
    const persistedDocument = documentWithServerIdentity(data, userId);
    removeLocalDocument(persistedDocument.id, ownerKey);

    return {
      document: persistedDocument,
      persisted: true,
    };
  } catch (error) {
    reportFailure(mode === "send" ? "split_send_failure" : "split_save_failure", error);
    console.warn("SPLIT could not save this split sheet to Supabase.");
    if (mode === "send") {
      throw new Error(`Could not send this split sheet. ${explainSplitSheetPersistenceError(error)}`);
    }
    const rejectedByDatabase = error instanceof Error && "code" in error &&
      ["40001", "42501", "22023", "55000"].includes(String(error.code));
    if (!fallbackDocument || !fallbackOwner || rejectedByDatabase) {
      throw new Error(`Could not save this split sheet. ${explainSplitSheetPersistenceError(error)}`);
    }
    try {
      upsertLocalDocument(fallbackDocument, fallbackOwner);
    } catch {
      throw new Error("This draft could not be saved to Supabase or this device. Keep this form open and try again.");
    }
    return {
      document: fallbackDocument,
      persisted: false,
    };
  }
}

export async function saveSplitSheetParticipantAction(
  document: StoredSplitSheetDocument,
  context: SplitSheetUpdateContext,
  profile: UserProfile,
): Promise<SplitSheetSaveResult> {
  const actor = inferCreatorName(profile);
  const splitValidation = validateDocumentSplit(document);
  if (!splitValidation.valid) {
    throw new Error(splitValidation.errors.join(" "));
  }

  if (!isSupabaseConfigured) {
    upsertLocalDocument(document);
    return { document, persisted: false };
  }

  if (!context.action) {
    if (!splitSheetCanUseLocalDraftFallback(document)) {
      throw new Error("Use a Messages action to update a sent split sheet.");
    }
    return saveSplitSheetDocument(document, "update", profile);
  }

  try {
    const userId = await getActiveUserId(profile.authUserId);
    const ownerKey = splitSheetLocalStorageOwnerForAuthUser(userId);

    const { data, error } = await monitorRequest(context.action === "sign" ? "split_sign_failure" : "split_action_failure", () => supabase.rpc("apply_split_sheet_participant_update", {
      p_split_sheet_id: document.id,
      p_document_payload: document as unknown as Json,
      p_action: context.action,
      p_actor_label: actor,
      p_response_type: context.responseType ?? null,
      p_notes: context.notes ?? null,
    }));

    if (error) throw new Error(error.message);

    if (!isStoredSplitSheetDocument(data) || data.id !== document.id) {
      throw new Error("The server did not return a confirmed split sheet. Refresh and try again.");
    }
    const persistedDocument = data;
    removeLocalDocument(persistedDocument.id, ownerKey);

    return {
      document: persistedDocument,
      persisted: true,
    };
  } catch (error) {
    reportFailure(context.action === "sign" ? "split_sign_failure" : "split_action_failure", error);
    console.warn("SPLIT could not save this participant action to Supabase.");
    throw new Error(`Could not save this Messages update. ${explainSplitSheetPersistenceError(error)}`);
  }
}
