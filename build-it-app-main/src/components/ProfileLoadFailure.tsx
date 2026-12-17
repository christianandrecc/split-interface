import { AlertTriangle, LogOut, RotateCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import splitLockup from "@/assets/split-navy-amber-lockup.png";

export default function ProfileLoadFailure({ onRetry, onSignOut, signingOut }: {
  onRetry: () => void;
  onSignOut: () => Promise<void>;
  signingOut: boolean;
}) {
  return (
    <main className="flex min-h-screen items-center justify-center bg-background px-6 py-12 text-foreground">
      <section role="alert" className="w-full max-w-md space-y-4">
        <img src={splitLockup} alt="SPLIT" className="mb-8 h-10 w-auto max-w-full object-contain object-left" />
        <AlertTriangle aria-hidden="true" className="h-6 w-6 text-primary" />
        <h1 className="text-xl font-bold">Your profile couldn't load</h1>
        <p className="text-sm leading-6 text-muted-foreground">Your sign-in succeeded. Try loading your profile again.</p>
        <div className="flex flex-wrap gap-3">
          <Button onClick={onRetry} disabled={signingOut} className="gap-2"><RotateCw aria-hidden="true" className="h-4 w-4" />Retry profile</Button>
          <Button variant="ghost" onClick={() => void onSignOut()} disabled={signingOut} className="gap-2"><LogOut aria-hidden="true" className="h-4 w-4" />{signingOut ? "Signing out..." : "Sign out"}</Button>
        </div>
      </section>
    </main>
  );
}
