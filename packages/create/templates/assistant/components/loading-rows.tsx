import { Skeleton } from "@/components/ui/skeleton";

/** Where the rows of a page will be. It waits a moment first, so a page that is quick does not flash. */
export function LoadingRows() {
  return <div role="status" aria-label="Loading" className="mx-auto grid w-full max-w-3xl animate-in gap-6 px-4 py-5 delay-200 fade-in fill-mode-backwards">
    {[0, 1, 2].map(row => <div key={row} className="grid gap-2"><Skeleton className="h-4 w-1/2" /><Skeleton className="h-4 w-1/4" /></div>)}
  </div>;
}
