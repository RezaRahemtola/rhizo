import { Pagination, PaginationContent, PaginationEllipsis, PaginationItem, PaginationLink, PaginationNext, PaginationPrevious } from "@/components/ui/pagination";

// Page numbers with the first, last and current +-1 always shown; gaps collapse to an ellipsis.
function pageItems(page: number, total: number): (number | "gap")[] {
  const keep = [...new Set([1, total, page - 1, page, page + 1])].filter((p) => p >= 1 && p <= total).sort((a, b) => a - b);
  const out: (number | "gap")[] = [];
  keep.forEach((p, i) => {
    const prev = keep[i - 1];
    if (prev !== undefined && p - prev === 2) out.push(prev + 1);
    else if (prev !== undefined && p - prev > 2) out.push("gap");
    out.push(p);
  });
  return out;
}

export function ListPager({ page, count, pageSize, onPage }: { page: number; count: number; pageSize: number; onPage: (p: number) => void }) {
  const pages = Math.ceil(count / pageSize);
  const from = (page - 1) * pageSize + 1;
  const to = Math.min(page * pageSize, count);
  return (
    <div className="flex flex-col items-center justify-between gap-3 px-5 sm:flex-row">
      <p className="text-sm text-muted-foreground tabular" aria-live="polite">
        Showing {from}–{to} of {count}
      </p>
      {pages > 1 && (
        <Pagination className="mx-0 w-auto">
          <PaginationContent>
            <PaginationItem>
              <PaginationPrevious disabled={page === 1} onClick={() => onPage(page - 1)} />
            </PaginationItem>
            {pageItems(page, pages).map((p, i) => (
              <PaginationItem key={p === "gap" ? `gap-${i}` : p}>
                {p === "gap" ? (
                  <PaginationEllipsis />
                ) : (
                  <PaginationLink isActive={p === page} aria-label={`Go to page ${p}`} onClick={() => onPage(p)}>
                    {p}
                  </PaginationLink>
                )}
              </PaginationItem>
            ))}
            <PaginationItem>
              <PaginationNext disabled={page === pages} onClick={() => onPage(page + 1)} />
            </PaginationItem>
          </PaginationContent>
        </Pagination>
      )}
    </div>
  );
}
