import Link from "next/link";

export function pageNumber(value: unknown) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 && n <= 1000000 ? n : 1;
}

export function Pagination({ base, params = {}, page, total, size }: { base: string; params?: Record<string, string>; page: number; total: number; size: number }) {
  const pages = Math.max(1, Math.ceil(total / size));
  if (pages === 1 && page === 1) return null;
  const href = (n: number) => {
    const sp = new URLSearchParams(params);
    sp.set("page", String(n));
    return base + "?" + sp;
  };
  return <nav aria-label="Pagination" className="my-5 flex flex-wrap items-center gap-4 text-sm">
    {page > 1 && <Link className="text-accent underline" href={href(Math.min(page - 1, pages))}>Previous</Link>}
    <span>{page > pages ? "No results on this page" : `Page ${page} of ${pages}`} · {total.toLocaleString("en-US")} results</span>
    {page < pages && <Link className="text-accent underline" href={href(page + 1)}>Next</Link>}
  </nav>;
}
