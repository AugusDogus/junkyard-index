function Skeleton({ className }: { readonly className: string }) {
  return <div data-slot="skeleton" className={"bg-muted animate-pulse rounded-md " + className} />;
}

export function SearchPageSkeleton() {
  return (
    <div className="shell min-h-screen" aria-busy="true" aria-label="Loading search">
      <div className="flex flex-col gap-2.5 py-3.5 lg:flex-row">
        <Skeleton className="h-10 w-full rounded-lg" />
        <div className="flex gap-2">
          <Skeleton className="h-10 w-24 rounded-lg" />
          <Skeleton className="h-10 w-36 rounded-lg" />
          <Skeleton className="h-10 w-28 rounded-lg" />
        </div>
      </div>
      <Skeleton className="mt-4 mb-4 h-5 w-28" />
      <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
        {Array.from({ length: 6 }, (_, index) => (
          <div key={index} className="bg-card overflow-hidden rounded-xl border">
            <Skeleton className="aspect-[2/1] rounded-none" />
            <div className="flex flex-col gap-3 p-4">
              <Skeleton className="h-5 w-3/4" />
              <Skeleton className="h-3.5 w-1/2" />
              <Skeleton className="h-24 w-full" />
              <Skeleton className="h-9 w-full rounded-lg" />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
