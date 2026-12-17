import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "@/App";
import { createEmptyProfile, type UserProfile } from "@/lib/userProfile";

const auth = vi.hoisted(() => ({
  user: null as null | { id: string; email: string; user_metadata: object },
  listeners: new Set<(event: string, session: unknown) => void>(),
  getUser: vi.fn(), signInWithPassword: vi.fn(), signOut: vi.fn(), setSession: vi.fn(),
  maybeSingle: vi.fn(), upsert: vi.fn(),
}));

vi.mock("@/integrations/supabase/client", () => ({
  isSupabaseConfigured: true,
  supabase: {
    auth: {
      getUser: auth.getUser, signInWithPassword: auth.signInWithPassword, signOut: auth.signOut,
      setSession: auth.setSession,
      onAuthStateChange: (listener: (event: string, session: unknown) => void) => {
        auth.listeners.add(listener);
        return { data: { subscription: { unsubscribe: () => auth.listeners.delete(listener) } } };
      },
    },
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: auth.maybeSingle }) }), upsert: auth.upsert }),
  },
}));

vi.mock("@/pages/Index", () => ({ default: ({ userProfile }: { userProfile: UserProfile }) => (
  <main><h1>Your Profile</h1><p>{userProfile.displayName}</p></main>
) }));

const profile = { ...createEmptyProfile(), username: "test_artist", displayName: "Test Artist", emailAddress: "artist@example.test" };
const user = { id: "synthetic-artist", email: profile.emailAddress, user_metadata: {} };
const row = { user_id: user.id, username: profile.username, display_name: profile.displayName, email: user.email, profile_data: profile };

function emit(event: string) {
  for (const listener of auth.listeners) listener(event, auth.user ? { user: auth.user } : null);
}

beforeEach(() => {
  vi.resetAllMocks();
  auth.listeners.clear();
  auth.user = null;
  vi.stubEnv("VITE_PHONE_VERIFICATION_ENABLED", undefined);
  window.localStorage.clear();
  window.localStorage.setItem(`split.newUserOnboarding.v1:${user.id}`, "complete");
  window.history.replaceState({}, "", "/");
  auth.getUser.mockImplementation(async () => ({ data: { user: auth.user }, error: null }));
  auth.signInWithPassword.mockImplementation(async () => {
    auth.user = user;
    emit("SIGNED_IN");
    return { data: { user, session: { user } }, error: null };
  });
  auth.signOut.mockImplementation(async () => {
    auth.user = null;
    emit("SIGNED_OUT");
    return { error: null };
  });
  auth.upsert.mockImplementation(() => { throw new Error("Unexpected profile write"); });
});

afterEach(() => { vi.unstubAllEnvs(); window.localStorage.clear(); });

function failProfileRead() {
  auth.maybeSingle.mockResolvedValue({ data: null, error: { code: "PGRST303", message: "synthetic private database detail" }, status: 401 });
}

function restoreProfileRead() {
  auth.maybeSingle.mockResolvedValue({ data: row, error: null });
}

async function signIn() {
  await screen.findByRole("heading", { name: "Personal information" });
  fireEvent.click(screen.getByRole("button", { name: "Sign In" }));
  fireEvent.change(screen.getByRole("textbox", { name: /email address/i }), { target: { value: user.email } });
  fireEvent.change(screen.getByLabelText(/password/i), { target: { value: "synthetic-password-only" } });
  fireEvent.click(screen.getAllByRole("button", { name: "Sign In" }).at(-1)!);
}

describe("authenticated profile-read recovery", () => {
  it("keeps an authenticated startup failure out of sign-in and retries the profile without credentials", async () => {
    auth.user = user;
    failProfileRead();
    window.localStorage.setItem("split.userProfile.v6", JSON.stringify({ ...profile, displayName: "Stale Other Artist" }));
    render(<App />);
    await screen.findByRole("heading", { name: "Your profile couldn't load" });
    expect(screen.queryByRole("textbox", { name: /email address/i })).not.toBeInTheDocument();
    expect(screen.queryByText("Stale Other Artist")).not.toBeInTheDocument();
    expect(screen.queryByText("synthetic private database detail")).not.toBeInTheDocument();
    expect(localStorage.getItem("split.userProfile.v6")).toBeNull();
    expect(auth.user).toEqual(user);
    restoreProfileRead();
    fireEvent.click(screen.getByRole("button", { name: "Retry profile" }));
    await screen.findByText("Test Artist");
    expect(auth.signInWithPassword).not.toHaveBeenCalled();
    expect(auth.signOut).not.toHaveBeenCalled();
    expect(auth.upsert).not.toHaveBeenCalled();
  });

  it("recovers a successful password sign-in whose profile request failed", async () => {
    failProfileRead();
    render(<App />);
    await signIn();
    await screen.findByRole("heading", { name: "Your profile couldn't load" });
    expect(auth.signInWithPassword).toHaveBeenCalledOnce();
    expect(auth.user).toEqual(user);
    restoreProfileRead();
    fireEvent.click(screen.getByRole("button", { name: "Retry profile" }));
    await screen.findByText("Test Artist");
    expect(auth.signInWithPassword).toHaveBeenCalledOnce();
    expect(auth.upsert).not.toHaveBeenCalled();
  });

  it("allows explicit sign-out from the profile failure screen", async () => {
    auth.user = user;
    failProfileRead();
    render(<App />);
    await screen.findByRole("heading", { name: "Your profile couldn't load" });
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    await screen.findByRole("heading", { name: "Sign in to SPLIT" });
    expect(auth.signOut).toHaveBeenCalledExactlyOnceWith({ scope: "local" });
    expect(auth.user).toBeNull();
  });

  it("does not restore the failed account when a pending retry completes after sign-out", async () => {
    auth.user = user;
    failProfileRead();
    render(<App />);
    await screen.findByRole("heading", { name: "Your profile couldn't load" });
    let finish!: (value: unknown) => void;
    auth.maybeSingle.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    fireEvent.click(screen.getByRole("button", { name: "Retry profile" }));
    await waitFor(() => expect(auth.maybeSingle).toHaveBeenCalledTimes(2));
    act(() => { auth.user = null; emit("SIGNED_OUT"); });
    await act(async () => finish({ data: row, error: null }));
    expect(screen.getByRole("heading", { name: "Sign in to SPLIT" })).toBeInTheDocument();
    expect(screen.queryByText("Test Artist")).not.toBeInTheDocument();
    expect(localStorage.getItem("split.userProfileSession.v1")).toBeNull();
  });

  it("keeps repeated denied reads blocked without cached data, writes, or repeated password sign-in", async () => {
    auth.user = user;
    failProfileRead();
    render(<App />);
    await screen.findByRole("heading", { name: "Your profile couldn't load" });
    fireEvent.click(screen.getByRole("button", { name: "Retry profile" }));
    await waitFor(() => expect(auth.maybeSingle).toHaveBeenCalledTimes(2));
    await screen.findByRole("heading", { name: "Your profile couldn't load" });
    expect(screen.queryByRole("heading", { name: "Your Profile" })).not.toBeInTheDocument();
    expect(localStorage.getItem("split.userProfileSession.v1")).toBeNull();
    expect(auth.upsert).not.toHaveBeenCalled();
    expect(auth.signInWithPassword).not.toHaveBeenCalled();
    expect(auth.signOut).not.toHaveBeenCalled();
  });

  it("does not use a cached profile when the authorized read returns no row", async () => {
    auth.user = user;
    auth.maybeSingle.mockResolvedValue({ data: null, error: null });
    render(<App />);
    await screen.findByRole("heading", { name: "Your profile couldn't load" });
    expect(auth.upsert).not.toHaveBeenCalled();
    expect(screen.queryByText("Test Artist")).not.toBeInTheDocument();
  });

  it("preserves verified password-recovery intent across a failed profile read and retry", async () => {
    window.history.replaceState({}, "", "/#access_token=synthetic-access&refresh_token=synthetic-refresh&type=recovery");
    auth.setSession.mockImplementation(async () => {
      auth.user = user;
      emit("SIGNED_IN");
      return { data: { user, session: { user } }, error: null };
    });
    failProfileRead();
    render(<App />);
    await screen.findByRole("heading", { name: "Your profile couldn't load" });
    expect(window.location.hash).toBe("");
    restoreProfileRead();
    fireEvent.click(screen.getByRole("button", { name: "Retry profile" }));
    await screen.findByRole("heading", { name: "Create a new password" });
    expect(screen.queryByRole("heading", { name: "Your Profile" })).not.toBeInTheDocument();
    expect(auth.setSession).toHaveBeenCalledOnce();
  });

  it("ignores a previous account's retry after switching to a new authenticated account", async () => {
    auth.user = user;
    failProfileRead();
    render(<App />);
    await screen.findByRole("heading", { name: "Your profile couldn't load" });
    let finish!: (value: unknown) => void;
    auth.maybeSingle.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    fireEvent.click(screen.getByRole("button", { name: "Retry profile" }));
    await waitFor(() => expect(auth.maybeSingle).toHaveBeenCalledTimes(2));
    const other = { ...user, id: "synthetic-other", email: "other@example.test" };
    window.localStorage.setItem(`split.newUserOnboarding.v1:${other.id}`, "complete");
    auth.maybeSingle.mockResolvedValue({ data: { ...row, user_id: other.id, display_name: "Other Artist" }, error: null });
    act(() => { auth.user = other; emit("SIGNED_IN"); });
    await screen.findByText("Other Artist");
    await act(async () => finish({ data: row, error: null }));
    expect(screen.queryByText("Test Artist")).not.toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem("split.userProfileSession.v1")!).userId).toBe(other.id);
  });
});
