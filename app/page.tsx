import { Suspense } from "react";
import { Dashboard } from "@/components/dashboard/dashboard";

// The dashboard reads its state from the URL (?status=&q=&page=&lead=), so it
// renders on the client inside Suspense; the static shell prerenders.
export default function Home() {
  return (
    <Suspense fallback={<div className="flex min-h-dvh items-center justify-center text-sm text-muted-foreground">Loading…</div>}>
      <Dashboard />
    </Suspense>
  );
}
