import { isSupabaseConfigured, supabase } from "@/integrations/supabase/client";
import type { Json, Tables, TablesInsert } from "@/integrations/supabase/types";
import { formatNationalPhoneNumber } from "@/lib/phone";
import { normalizeUserProfile, normalizeUsername, type UserProfile } from "@/lib/userProfile";
import { monitorRequest } from "@/lib/monitoring";
import { authCallbackCleanPath, withPendingSplitInvitation } from "@/lib/splitInvitationLink";
import { verifiedPhoneFields } from "@/lib/verifiedPhone";

type ProfileRow = Tables<"profiles">;
type ProfileInsert = TablesInsert<"profiles">;
type AuthUserLike = {
  id: string;
  email?: string | null;
  phone?: string | null;
  phone_confirmed_at?: string | null;
  user_metadata?: Record<string, unknown> | null;
};

export type ProfileStorageResult = {
  profile: UserProfile;
  saved: boolean;
  userId?: string;
  needsEmailConfirmation?: boolean;
};

export type ActiveProfileSession = {
  userId: string;
  profile: UserProfile;
  passwordRecovery?: boolean;
};

export class AuthenticatedProfileLoadError extends Error {
  constructor(public readonly userId: string, public readonly passwordRecovery = false) {
    super("Your sign-in succeeded, but your SPLIT profile could not be loaded.");
    this.name = "AuthenticatedProfileLoadError";
  }
}

export type PasswordResetResult = {
  requested: boolean;
};

export class AccountAccessError extends Error {
  constructor(public readonly code: "username_unavailable" | "email_not_confirmed", message: string) {
    super(message);
    this.name = "AccountAccessError";
  }
}

function usernameUnavailable() {
  return new AccountAccessError("username_unavailable", "That username is already taken. Choose another username. Already signed up? Sign in instead to confirm your email or recover access.");
}

export async function checkSignupUsername(username: string): Promise<boolean> {
  requireSupabaseConfig();
  const normalized = normalizeUsername(username);
  if (!/^[a-z0-9._]{3,24}$/.test(normalized)) {
    throw new Error("Choose a username with 3 to 24 letters, numbers, periods, or underscores.");
  }
  try {
    const { data, error } = await supabase.rpc("is_signup_username_available", { p_username: normalized });
    if (error || typeof data !== "boolean") throw new Error("Unavailable");
    return data;
  } catch {
    throw new Error("Could not check that username. Check your connection and try again. Your details are still here.");
  }
}

const DEFAULT_AUTH_REDIRECT_URL = "https://www.mysplit.co/";
const LOCAL_AUTH_HOSTS = new Set(["localhost", "127.0.0.1", "0.0.0.0"]);

function requireSupabaseConfig() {
  if (!isSupabaseConfigured) {
    throw new Error("Supabase is not configured. Add VITE_SUPABASE_URL and VITE_SUPABASE_PUBLISHABLE_KEY to .env.local.");
  }
}

function clean(value?: string | null) {
  const next = (value ?? "").trim();
  return next || null;
}

function cleanUnknown(value: unknown) {
  if (typeof value === "string") return clean(value);
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

function recordFromUnknown(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function firstMetaText(metadata: Record<string, unknown>, ...keys: string[]) {
  for (const key of keys) {
    const value = cleanUnknown(metadata[key]);
    if (value) return value;
  }

  return undefined;
}

export function normalizeEmailAddress(value?: string | null) {
  return (value ?? "").trim().toLowerCase();
}

export function isValidEmailAddress(value?: string | null) {
  const email = normalizeEmailAddress(value);
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function normalizeHttpRedirectUrl(value?: string | null) {
  const rawValue = clean(value);
  if (!rawValue) return null;

  try {
    const url = new URL(rawValue);
    if (!["http:", "https:"].includes(url.protocol)) return null;
    url.hash = "";
    url.search = "";
    if (!url.pathname.endsWith("/")) url.pathname = `${url.pathname}/`;
    return url.toString();
  } catch {
    return null;
  }
}

export function resolveSupabaseAuthRedirectUrl(currentOrigin?: string | null, configuredUrl?: string | null) {
  const configuredRedirect = normalizeHttpRedirectUrl(configuredUrl);
  if (configuredRedirect) return configuredRedirect;

  const currentRedirect = normalizeHttpRedirectUrl(currentOrigin);
  if (!currentRedirect) return DEFAULT_AUTH_REDIRECT_URL;

  try {
    const url = new URL(currentRedirect);
    if (url.protocol === "http:" && LOCAL_AUTH_HOSTS.has(url.hostname)) {
      return DEFAULT_AUTH_REDIRECT_URL;
    }
  } catch {
    return DEFAULT_AUTH_REDIRECT_URL;
  }

  return currentRedirect;
}

export function getSupabaseAuthRedirectUrl() {
  const configuredUrl =
    import.meta.env.VITE_SUPABASE_AUTH_REDIRECT_URL ||
    import.meta.env.VITE_PUBLIC_APP_URL ||
    import.meta.env.VITE_APP_URL;
  const currentOrigin = typeof window === "undefined" ? null : window.location.origin;

  return withPendingSplitInvitation(resolveSupabaseAuthRedirectUrl(currentOrigin, configuredUrl));
}

function buildLegalName(profile: UserProfile) {
  return [profile.legalFirstName, profile.legalMiddleName, profile.legalLastName]
    .map((part) => part.trim())
    .filter(Boolean)
    .join(" ");
}

function buildLegalAddress(profile: UserProfile) {
  return [profile.addressLine, profile.city, profile.state, profile.zipCode, profile.country]
    .map((part) => part.trim())
    .filter(Boolean)
    .join(", ");
}

export function phoneNumberForStorage(profile: UserProfile) {
  return formatNationalPhoneNumber(profile.phoneNumber, profile.phoneCountryCode);
}

export function stripStoredCountryCode(phoneNumber: string, countryCode: string) {
  const digits = phoneNumber.replace(/\D/g, "");
  const countryDigits = countryCode.replace(/\D/g, "");

  if (countryDigits && digits.startsWith(countryDigits) && digits.length > countryDigits.length) {
    return digits.slice(countryDigits.length);
  }

  return phoneNumber;
}

export function phoneNumberFromRow(row: Pick<ProfileRow, "phone_country_code" | "phone_number">, payload: Partial<UserProfile>) {
  const countryCode = row.phone_country_code ?? payload.phoneCountryCode ?? "+1";
  const storedPhone = row.phone_number ?? payload.phoneNumber ?? "";

  return formatNationalPhoneNumber(stripStoredCountryCode(storedPhone, countryCode), countryCode);
}

function fullPhoneForMetadata(profile: UserProfile) {
  const number = formatNationalPhoneNumber(profile.phoneNumber, profile.phoneCountryCode);
  return [profile.phoneCountryCode, number].map((part) => part.trim()).filter(Boolean).join(" ");
}

function profileStoragePayload(profile: UserProfile): Omit<ProfileInsert, "user_id"> {
  const normalized = normalizeUserProfile(profile);
  const legalName = clean(normalized.legalName) ?? clean(buildLegalName(normalized));
  const legalAddress = clean(normalized.legalAddress) ?? clean(buildLegalAddress(normalized));
  const stageName = clean(normalized.pkaNames.split(",")[0]) ?? clean(normalized.displayName);

  return {
    username: clean(normalized.username),
    display_name: clean(normalized.displayName),
    profile_image_url: clean(normalized.profileImageUrl),
    role_tags: clean(normalized.roleTags),
    social_instagram: clean(normalized.socialInstagram),
    social_tiktok: clean(normalized.socialTikTok),
    social_x: clean(normalized.socialX),
    social_website: clean(normalized.socialWebsite),
    profile_location: clean(normalized.profileLocation),
    profile_visibility: clean(normalized.profileVisibility),
    email: clean(normalized.emailAddress),
    phone_country_code: clean(normalized.phoneCountryCode),
    phone_number: clean(phoneNumberForStorage(normalized)),
    legal_name: legalName,
    legal_first_name: clean(normalized.legalFirstName),
    legal_middle_name: clean(normalized.legalMiddleName),
    legal_last_name: clean(normalized.legalLastName),
    pka_names: clean(normalized.pkaNames),
    stage_name: stageName,
    legal_address: legalAddress,
    address_street: clean(normalized.addressLine),
    address_line: clean(normalized.addressLine),
    address_city: clean(normalized.city),
    address_state: clean(normalized.state),
    address_zip: clean(normalized.zipCode),
    address_country: clean(normalized.country),
    zip_code: clean(normalized.zipCode),
    city: clean(normalized.city),
    state: clean(normalized.state),
    country: clean(normalized.country),
    mlc_number: clean(normalized.mlcNumber),
    pro_affiliation: clean(normalized.proAffiliation),
    ipi_number: clean(normalized.ipiNumber),
    custom_pro_name: clean(normalized.customProName),
    publishing_status: clean(normalized.publishingStatus),
    publisher_name: clean(normalized.publisherName),
    publisher_ipi: clean(normalized.publisherIpi),
    publisher_pro: clean(normalized.publisherPro),
    publishing_share: clean(normalized.publishingShare),
    admin_company_name: clean(normalized.adminCompanyName),
    admin_ipi: clean(normalized.adminIpi),
    admin_collection_share: clean(normalized.adminCollectionShare),
    publisher_contact: clean(normalized.publisherContact),
    terms_accepted_at: clean(normalized.termsAcceptedAt),
    terms_version: clean(normalized.termsVersion),
    privacy_acknowledged_at: clean(normalized.privacyAcknowledgedAt),
    privacy_policy_version: clean(normalized.privacyPolicyVersion),
    profile_data: normalized as unknown as Json,
  };
}

function rowToProfile(row: ProfileRow): UserProfile {
  const payload = row.profile_data && typeof row.profile_data === "object" && !Array.isArray(row.profile_data)
    ? row.profile_data as Partial<UserProfile>
    : {};

  return normalizeUserProfile({
    ...payload,
    authUserId: row.user_id,
    username: row.username ?? payload.username,
    displayName: row.display_name ?? payload.displayName,
    profileImageUrl: row.profile_image_url ?? payload.profileImageUrl,
    roleTags: row.role_tags ?? payload.roleTags,
    socialInstagram: row.social_instagram ?? payload.socialInstagram,
    socialTikTok: row.social_tiktok ?? payload.socialTikTok,
    socialX: row.social_x ?? payload.socialX,
    socialWebsite: row.social_website ?? payload.socialWebsite,
    profileLocation: row.profile_location ?? payload.profileLocation,
    profileVisibility: row.profile_visibility ?? payload.profileVisibility,
    legalName: row.legal_name ?? payload.legalName,
    legalFirstName: row.legal_first_name ?? payload.legalFirstName,
    legalMiddleName: row.legal_middle_name ?? payload.legalMiddleName,
    legalLastName: row.legal_last_name ?? payload.legalLastName,
    pkaNames: row.pka_names ?? row.stage_name ?? payload.pkaNames,
    phoneCountryCode: row.phone_country_code ?? payload.phoneCountryCode,
    phoneNumber: phoneNumberFromRow(row, payload),
    emailAddress: row.email ?? payload.emailAddress,
    legalAddress: row.legal_address ?? payload.legalAddress,
    addressLine: row.address_line ?? row.address_street ?? payload.addressLine,
    zipCode: row.zip_code ?? row.address_zip ?? payload.zipCode,
    city: row.city ?? row.address_city ?? payload.city,
    state: row.state ?? row.address_state ?? payload.state,
    country: row.country ?? row.address_country ?? payload.country,
    mlcNumber: row.mlc_number ?? payload.mlcNumber,
    proAffiliation: row.pro_affiliation ?? payload.proAffiliation,
    ipiNumber: row.ipi_number ?? payload.ipiNumber,
    customProName: row.custom_pro_name ?? payload.customProName,
    publishingStatus: row.publishing_status ?? payload.publishingStatus,
    publisherName: row.publisher_name ?? payload.publisherName,
    publisherIpi: row.publisher_ipi ?? payload.publisherIpi,
    publisherPro: row.publisher_pro ?? payload.publisherPro,
    publishingShare: row.publishing_share ?? payload.publishingShare,
    adminCompanyName: row.admin_company_name ?? payload.adminCompanyName,
    adminIpi: row.admin_ipi ?? payload.adminIpi,
    adminCollectionShare: row.admin_collection_share ?? payload.adminCollectionShare,
    publisherContact: row.publisher_contact ?? payload.publisherContact,
    termsAcceptedAt: row.terms_accepted_at ?? payload.termsAcceptedAt,
    termsVersion: row.terms_version ?? payload.termsVersion,
    privacyAcknowledgedAt: row.privacy_acknowledged_at ?? payload.privacyAcknowledgedAt,
    privacyPolicyVersion: row.privacy_policy_version ?? payload.privacyPolicyVersion,
  });
}

export function profileFromStoredRowForTest(row: ProfileRow): UserProfile {
  return rowToProfile(row);
}

function profileToRow(userId: string, profile: UserProfile): ProfileInsert {
  return {
    user_id: userId,
    ...profileStoragePayload(profile),
  };
}

export function profileSignupMetadata(profile: UserProfile) {
  return {
    ...profileStoragePayload(profile),
    full_phone_number: clean(fullPhoneForMetadata(profile)),
  };
}

const PROFILE_BACKFILL_KEYS: Array<keyof UserProfile> = [
  "username",
  "displayName",
  "profileImageUrl",
  "roleTags",
  "socialInstagram",
  "socialTikTok",
  "socialX",
  "socialWebsite",
  "profileLocation",
  "profileVisibility",
  "legalName",
  "legalFirstName",
  "legalMiddleName",
  "legalLastName",
  "pkaNames",
  "phoneCountryCode",
  "phoneNumber",
  "emailAddress",
  "legalAddress",
  "addressLine",
  "zipCode",
  "city",
  "state",
  "country",
  "mlcNumber",
  "proAffiliation",
  "ipiNumber",
  "customProName",
  "publishingStatus",
  "publisherName",
  "publisherIpi",
  "publisherPro",
  "publishingShare",
  "adminCompanyName",
  "adminIpi",
  "adminCollectionShare",
  "publisherContact",
  "termsAcceptedAt",
  "termsVersion",
  "privacyAcknowledgedAt",
  "privacyPolicyVersion",
];

function profileValue(profile: UserProfile, key: keyof UserProfile) {
  return clean(profile[key]);
}

function profileHasMeaningfulMetadata(profile: UserProfile) {
  return Boolean(
    profile.username ||
      profile.displayName ||
      profile.legalName ||
      profile.legalFirstName ||
      profile.legalLastName ||
      profile.roleTags ||
      profile.phoneNumber ||
      profile.addressLine ||
      profile.city ||
      profile.state ||
      profile.proAffiliation ||
      profile.ipiNumber,
  );
}

function mergeProfileWithFallback(primary: UserProfile, fallback: UserProfile) {
  const merged: UserProfile = { ...fallback, ...primary };

  for (const key of PROFILE_BACKFILL_KEYS) {
    if (!profileValue(primary, key) && profileValue(fallback, key)) {
      merged[key] = fallback[key];
    }
  }

  if (
    primary.country === "United States" &&
    fallback.country &&
    fallback.country !== "United States" &&
    !primary.addressLine &&
    !primary.city &&
    !primary.state
  ) {
    merged.country = fallback.country;
  }

  return normalizeUserProfile(merged);
}

function profileGainedBackfillData(before: UserProfile, after: UserProfile) {
  return PROFILE_BACKFILL_KEYS.some((key) => !profileValue(before, key) && Boolean(profileValue(after, key)));
}

function profileFromAuthUserMetadata(user: AuthUserLike) {
  const metadata = recordFromUnknown(user.user_metadata);
  const payload = recordFromUnknown(metadata.profile_data) as Partial<UserProfile>;
  const profile = normalizeUserProfile({
    ...payload,
    authUserId: user.id,
    username: firstMetaText(metadata, "username") ?? payload.username,
    displayName: firstMetaText(metadata, "display_name", "displayName", "name", "full_name") ?? payload.displayName,
    profileImageUrl: firstMetaText(metadata, "profile_image_url", "profileImageUrl", "avatar_url") ?? payload.profileImageUrl,
    roleTags: firstMetaText(metadata, "role_tags", "roleTags") ?? payload.roleTags,
    socialInstagram: firstMetaText(metadata, "social_instagram", "socialInstagram") ?? payload.socialInstagram,
    socialTikTok: firstMetaText(metadata, "social_tiktok", "socialTikTok") ?? payload.socialTikTok,
    socialX: firstMetaText(metadata, "social_x", "socialX") ?? payload.socialX,
    socialWebsite: firstMetaText(metadata, "social_website", "socialWebsite") ?? payload.socialWebsite,
    profileLocation: firstMetaText(metadata, "profile_location", "profileLocation") ?? payload.profileLocation,
    profileVisibility: firstMetaText(metadata, "profile_visibility", "profileVisibility") ?? payload.profileVisibility,
    legalName: firstMetaText(metadata, "legal_name", "legalName") ?? payload.legalName,
    legalFirstName: firstMetaText(metadata, "legal_first_name", "legalFirstName") ?? payload.legalFirstName,
    legalMiddleName: firstMetaText(metadata, "legal_middle_name", "legalMiddleName") ?? payload.legalMiddleName,
    legalLastName: firstMetaText(metadata, "legal_last_name", "legalLastName") ?? payload.legalLastName,
    pkaNames: firstMetaText(metadata, "pka_names", "stage_name", "pkaNames") ?? payload.pkaNames,
    phoneCountryCode: firstMetaText(metadata, "phone_country_code", "phoneCountryCode") ?? payload.phoneCountryCode,
    phoneNumber: firstMetaText(metadata, "phone_number", "phoneNumber", "full_phone_number") ?? payload.phoneNumber,
    emailAddress: normalizeEmailAddress(user.email),
    legalAddress: firstMetaText(metadata, "legal_address", "legalAddress") ?? payload.legalAddress,
    addressLine: firstMetaText(metadata, "address_line", "address_street", "addressLine") ?? payload.addressLine,
    zipCode: firstMetaText(metadata, "zip_code", "address_zip", "zipCode") ?? payload.zipCode,
    city: firstMetaText(metadata, "city", "address_city") ?? payload.city,
    state: firstMetaText(metadata, "state", "address_state") ?? payload.state,
    country: firstMetaText(metadata, "country", "address_country") ?? payload.country,
    mlcNumber: firstMetaText(metadata, "mlc_number", "mlcNumber") ?? payload.mlcNumber,
    proAffiliation: firstMetaText(metadata, "pro_affiliation", "proAffiliation") ?? payload.proAffiliation,
    ipiNumber: firstMetaText(metadata, "ipi_number", "ipiNumber") ?? payload.ipiNumber,
    customProName: firstMetaText(metadata, "custom_pro_name", "customProName") ?? payload.customProName,
    publishingStatus: firstMetaText(metadata, "publishing_status", "publishingStatus") ?? payload.publishingStatus,
    publisherName: firstMetaText(metadata, "publisher_name", "publisherName") ?? payload.publisherName,
    publisherIpi: firstMetaText(metadata, "publisher_ipi", "publisherIpi") ?? payload.publisherIpi,
    publisherPro: firstMetaText(metadata, "publisher_pro", "publisherPro") ?? payload.publisherPro,
    publishingShare: firstMetaText(metadata, "publishing_share", "publishingShare") ?? payload.publishingShare,
    adminCompanyName: firstMetaText(metadata, "admin_company_name", "adminCompanyName") ?? payload.adminCompanyName,
    adminIpi: firstMetaText(metadata, "admin_ipi", "adminIpi") ?? payload.adminIpi,
    adminCollectionShare: firstMetaText(metadata, "admin_collection_share", "adminCollectionShare") ?? payload.adminCollectionShare,
    publisherContact: firstMetaText(metadata, "publisher_contact", "publisherContact") ?? payload.publisherContact,
    termsAcceptedAt: firstMetaText(metadata, "terms_accepted_at", "termsAcceptedAt") ?? payload.termsAcceptedAt,
    termsVersion: firstMetaText(metadata, "terms_version", "termsVersion") ?? payload.termsVersion,
    privacyAcknowledgedAt: firstMetaText(metadata, "privacy_acknowledged_at", "privacyAcknowledgedAt") ?? payload.privacyAcknowledgedAt,
    privacyPolicyVersion: firstMetaText(metadata, "privacy_policy_version", "privacyPolicyVersion") ?? payload.privacyPolicyVersion,
  });

  return profileHasMeaningfulMetadata(profile) ? profile : null;
}

export function profileFromAuthUserMetadataForTest(user: AuthUserLike) {
  return profileFromAuthUserMetadata(user);
}

export function mergeProfileWithFallbackForTest(primary: UserProfile, fallback: UserProfile) {
  return mergeProfileWithFallback(primary, fallback);
}

async function loadProfileForAuthUser(user: AuthUserLike) {
  const storedProfile = await loadProfileForUser(user.id);
  const metadataProfile = profileFromAuthUserMetadata(user);

  if (!metadataProfile) return storedProfile ? { ...storedProfile, emailAddress: normalizeEmailAddress(user.email), ...verifiedPhoneFields(user) } : null;

  if (!storedProfile) {
    return upsertProfileForUser(user.id, { ...metadataProfile, ...verifiedPhoneFields(user) });
  }

  const mergedProfile = { ...mergeProfileWithFallback(storedProfile, metadataProfile), emailAddress: normalizeEmailAddress(user.email), ...verifiedPhoneFields(user) };
  if (profileGainedBackfillData(storedProfile, mergedProfile)) {
    return upsertProfileForUser(user.id, mergedProfile);
  }

  return mergedProfile;
}

function explainStorageError(error: { message?: string }) {
  const message = error.message ?? "Supabase profile storage failed.";

  if (/profiles_username_unique_idx/i.test(message)) {
    return "That username is already taken. Choose another username, or sign in to your existing account.";
  }
  if (/already registered|already exists|user already|duplicate key|unique constraint/i.test(message)) {
    return "We could not complete account creation with those details. Try signing in or use different account details.";
  }

  if (/schema cache|profile_data|username|display_name|profiles/i.test(message)) {
    return "We could not load or save your SPLIT profile. Please retry, or contact SPLIT support if this continues.";
  }

  if (/row-level security|violates row-level security/i.test(message)) {
    return "Your profile could not be saved. Sign in again, then retry.";
  }

  return message;
}

async function upsertProfileForUser(userId: string, profile: UserProfile) {
  const { data, error } = await monitorRequest("profile_save_failure", () => supabase
    .from("profiles")
    .upsert(profileToRow(userId, profile), { onConflict: "user_id" })
    .select("*")
    .single());

  if (error) throw new Error(explainStorageError(error));
  return rowToProfile(data);
}

async function loadProfileForUser(userId: string) {
  const { data, error } = await monitorRequest("profile_load_failure", () => supabase
    .from("profiles")
    .select("*")
    .eq("user_id", userId)
    .maybeSingle());

  if (error) throw new Error(explainStorageError(error));
  return data ? rowToProfile(data) : null;
}

export async function loadProfileSessionForActiveSession(): Promise<ActiveProfileSession | null> {
  requireSupabaseConfig();
  const callback = await consumeSupabaseAuthCallbackFromUrl();

  const { data, error } = await supabase.auth.getUser();
  if (error || !data.user) return null;
  if (callback && callback.userId !== data.user.id) {
    throw new Error("Your account changed while opening this link. Please request a new link.");
  }

  const passwordRecovery = Boolean(callback && callback.passwordRecovery);
  try {
    const profile = await loadProfileForAuthUser(data.user);
    if (!profile) throw new AuthenticatedProfileLoadError(data.user.id, passwordRecovery);
    return { userId: data.user.id, profile, passwordRecovery };
  } catch {
    // A denied/failed profile read is not a failed Auth session. Never use a cached profile here.
    throw new AuthenticatedProfileLoadError(data.user.id, passwordRecovery);
  }
}

export async function loadProfileForActiveSession() {
  const session = await loadProfileSessionForActiveSession();
  return session?.profile ?? null;
}

function authHashParams() {
  if (typeof window === "undefined" || !window.location.hash) return new URLSearchParams();
  return new URLSearchParams(window.location.hash.replace(/^#/, ""));
}

function hasAuthCallbackUrl() {
  if (typeof window === "undefined") return false;

  const url = new URL(window.location.href);
  const hashParams = authHashParams();

  return Boolean(
    url.searchParams.get("code") ||
      url.searchParams.get("error") ||
      url.searchParams.get("error_description") ||
      url.searchParams.get("error_code") ||
      hashParams.get("access_token") ||
      hashParams.get("refresh_token") ||
      hashParams.get("error") ||
      hashParams.get("error_description") ||
      hashParams.get("error_code"),
  );
}

function clearSupabaseAuthUrl() {
  if (typeof window === "undefined" || !hasAuthCallbackUrl()) return;
  window.history.replaceState(null, "", authCallbackCleanPath());
}

export async function consumeSupabaseAuthCallbackFromUrl() {
  if (typeof window === "undefined" || !hasAuthCallbackUrl()) return false;

  const url = new URL(window.location.href);
  const hashParams = authHashParams();
  const callbackError = url.searchParams.get("error_description") || hashParams.get("error_description")
    || url.searchParams.get("error") || hashParams.get("error")
    || url.searchParams.get("error_code") || hashParams.get("error_code");
  if (callbackError) {
    clearSupabaseAuthUrl();
    throw new Error(callbackError);
  }

  try {
    const authCode = url.searchParams.get("code");
    const accessToken = hashParams.get("access_token");
    const refreshToken = hashParams.get("refresh_token");
    if (!authCode && (!accessToken || !refreshToken)) {
      throw new Error("This sign-in link is incomplete. Please request a new link.");
    }
    const { data, error } = authCode
      ? await supabase.auth.exchangeCodeForSession(authCode)
      : await supabase.auth.setSession({ access_token: accessToken!, refresh_token: refreshToken! });
    if (error) throw new Error(error.message);
    if (!data.session || !data.user) throw new Error("This sign-in link could not be verified. Please request a new link.");
    const passwordRecovery = authCode
      ? "redirectType" in data && data.redirectType === "recovery"
      : hashParams.get("type") === "recovery";
    return { userId: data.user.id, passwordRecovery };
  } finally {
    // Never leave credentials behind, including when the network call throws.
    clearSupabaseAuthUrl();
  }
}

export async function createSupabaseAccountProfile(profile: UserProfile, password: string): Promise<ProfileStorageResult> {
  requireSupabaseConfig();

  const normalized = normalizeUserProfile(profile);
  const email = clean(normalizeEmailAddress(normalized.emailAddress));
  if (!email) throw new Error("Add an email address before creating the account.");
  if (!isValidEmailAddress(email)) throw new Error("Enter a valid email address.");
  if (password.length < 8) throw new Error("Use at least 8 characters for your password.");
  if (!(await checkSignupUsername(normalized.username))) throw usernameUnavailable();

  const { data, error } = await monitorRequest("auth_signup_failure", () => supabase.auth.signUp({
    email,
    password,
    options: {
      emailRedirectTo: getSupabaseAuthRedirectUrl(),
      data: profileSignupMetadata(normalized),
    },
  }));

  if (error) {
    // Auth hides trigger constraint details. Recheck only after a database
    // failure so a competing signup gets an actionable, non-destructive retry.
    if (error.code === "unexpected_failure" || /database error|profiles_username_unique_idx/i.test(error.message)) {
      const available = await checkSignupUsername(normalized.username).catch(() => null);
      if (available === false) throw usernameUnavailable();
      throw new Error("We could not finish account setup. Please retry or contact SPLIT support. Your details are still here.");
    }
    if (error.code === "email_address_not_authorized") {
      throw new Error("Confirmation email delivery is not available for this address yet. Please contact SPLIT support before trying again.");
    }
    if (error.status === 429 || error.code === "over_email_send_rate_limit" || error.code === "over_request_rate_limit") {
      throw new Error("Too many account or email requests. Please wait before trying again, or contact SPLIT support if this continues.");
    }
    throw new Error(explainStorageError(error));
  }

  if (!data.session || !data.user) {
    return {
      profile: normalized,
      saved: false,
      userId: data.user?.id,
      needsEmailConfirmation: true,
    };
  }

  return {
    profile: await upsertProfileForUser(data.user.id, normalized),
    saved: true,
    userId: data.user.id,
  };
}

export async function signInAndLoadSupabaseProfile(emailAddress: string, password: string): Promise<ProfileStorageResult> {
  requireSupabaseConfig();

  const email = clean(normalizeEmailAddress(emailAddress));
  if (!email) throw new Error("Enter the email address for this SPLIT account.");
  if (!isValidEmailAddress(email)) throw new Error("Enter a valid email address.");

  const { data, error } = await monitorRequest("auth_signin_failure", () => supabase.auth.signInWithPassword({
    email,
    password,
  }));

  if (error?.code === "email_not_confirmed") {
    throw new AccountAccessError("email_not_confirmed", "Confirm your email before signing in.");
  }
  if (error) throw new Error(error.message);
  if (!data.user) throw new Error("Supabase did not return a signed-in user.");

  let storedProfile: UserProfile | null;
  try {
    storedProfile = await loadProfileForAuthUser(data.user);
  } catch {
    throw new AuthenticatedProfileLoadError(data.user.id);
  }
  if (storedProfile) {
    return { profile: storedProfile, saved: true, userId: data.user.id };
  }

  const fallbackProfile = normalizeUserProfile({
    username: email.split("@")[0],
    displayName: email.split("@")[0],
    // A contact address is not a supplied legal identity. Complete it before signing.
    legalName: "",
    legalFirstName: "",
    emailAddress: email,
  });

  return {
    profile: await upsertProfileForUser(data.user.id, fallbackProfile),
    saved: true,
    userId: data.user.id,
  };
}

export async function saveSupabaseProfile(profile: UserProfile) {
  requireSupabaseConfig();

  const { data, error } = await supabase.auth.getUser();
  if (error || !data.user) throw new Error("Sign in before saving profile changes to Supabase.");
  if (profile.authUserId && profile.authUserId !== data.user.id) {
    throw new Error("Your account changed. Reload your profile before saving.");
  }

  const verified = verifiedPhoneFields(data.user);
  if (verified.phoneNumber && `${profile.phoneCountryCode}${profile.phoneNumber}`.replace(/\D/g, "") !== `${verified.phoneCountryCode}${verified.phoneNumber}`.replace(/\D/g, "")) {
    throw new Error("Your verified phone cannot be changed through profile edits. Contact SPLIT to change it during beta.");
  }
  return upsertProfileForUser(data.user.id, { ...profile, emailAddress: normalizeEmailAddress(data.user.email), ...verified });
}

export async function requestSupabasePasswordReset(emailAddress: string): Promise<PasswordResetResult> {
  requireSupabaseConfig();

  const email = clean(normalizeEmailAddress(emailAddress));
  if (!email || !isValidEmailAddress(email) || email.length > 254) {
    throw new Error("Enter a valid email address.");
  }

  let result;
  try {
    result = await monitorRequest("auth_recovery_failure", () => supabase.auth.resetPasswordForEmail(email, {
      redirectTo: getSupabaseAuthRedirectUrl(),
    }));
  } catch {
    throw new Error("Could not request a reset email. Check your connection and try again.");
  }
  if (result.error?.code === "over_email_send_rate_limit" || result.error?.code === "over_request_rate_limit" || result.error?.status === 429) {
    throw new Error("Please wait a minute before requesting another reset email.");
  }
  if (result.error?.code === "email_address_not_authorized") {
    throw new Error("Password reset email delivery is unavailable. Please contact SPLIT support.");
  }
  if (result.error) throw new Error("Could not request a reset email. Please try again later or contact SPLIT support.");

  // Acceptance by Auth is not proof of delivery or of an existing account.
  return { requested: true };
}

export async function requestSignupConfirmation(emailAddress: string) {
  requireSupabaseConfig();
  const email = normalizeEmailAddress(emailAddress);
  if (!isValidEmailAddress(email) || email.length > 254) throw new Error("Enter a valid email address.");
  const { error } = await monitorRequest("auth_confirmation_failure", () => supabase.auth.resend({
    type: "signup", email, options: { emailRedirectTo: getSupabaseAuthRedirectUrl() },
  }));
  if (error?.code === "over_email_send_rate_limit" || error?.code === "over_request_rate_limit") {
    throw new Error("Please wait a minute before requesting another confirmation email.");
  }
  if (error?.code === "email_address_not_authorized") {
    throw new Error("Confirmation email delivery is unavailable for this address. Please contact SPLIT support.");
  }
  if (error) throw new Error("Could not request a confirmation email. Check your connection and try again.");
  // Supabase deliberately does not reveal whether an address is registered/confirmed.
  return { requested: true };
}

export async function updateSupabasePassword(password: string) {
  requireSupabaseConfig();

  if (password.length < 8) throw new Error("Use at least 8 characters for your password.");

  const { error } = await monitorRequest("auth_password_failure", () => supabase.auth.updateUser({ password }));
  if (error) throw new Error(error.message);
}
