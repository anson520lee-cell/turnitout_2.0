import type { Metadata } from "next";
import { Pagination, pageNumber } from "@/components/ui/pagination";
import { escapeSearch } from "@/lib/data/admin";
import { assertAdmin } from "@/lib/auth/session";
import { createAdminClient } from "@/lib/supabase/admin";
import { Badge } from "@/components/ui/badge";
import { AdjustCredits } from "@/components/admin/adjust-credits";
import { formatDate } from "@/lib/utils";

export const metadata: Metadata = { title: "Admin · Users" };

export default async function AdminUsers({ searchParams }: PageProps<"/admin/users">) {
  await assertAdmin();
  const sp = await searchParams;
  const q = typeof sp.q === "string" ? sp.q.trim().slice(0, 200) : "";
  const page = pageNumber(sp.page);
  const size = 50;
  let query = createAdminClient().from("admin_user_directory").select("id,email,display_name,role,created_at,balance,order_count", { count: "exact" });
  if (q) query = query.ilike("search_text", "%" + escapeSearch(q) + "%");
  const { data: profiles, count, error } = await query.order("created_at", { ascending: false }).order("id").range((page - 1) * size, page * size - 1);
  if (error) throw error;
  return (
    <>
      <h1 className="text-2xl font-semibold tracking-tight">Users</h1>
      <p className="mt-1 text-[13px] text-fg-muted">Roles are changed in the database only (see README). The app never trusts a role from the browser.</p>
      <form className="mt-5 flex gap-2" role="search"><input aria-label="Search users by name, email or ID" name="q" defaultValue={q} placeholder="Name, email or ID" className="rounded-lg border bg-ink-900 px-3 py-2" /><button className="rounded-lg border px-3" type="submit">Search</button></form>
      <div className="mt-6 overflow-x-auto rounded-2xl border border-[var(--line)]">
        <table className="w-full min-w-[860px] text-left text-[13px]">
          <thead className="bg-white/[0.03] text-[11.5px] uppercase tracking-wide text-fg-subtle">
            <tr><th className="px-4 py-3 font-medium">Email</th><th className="px-4 py-3 font-medium">Name</th><th className="px-4 py-3 font-medium">Role</th><th className="px-4 py-3 font-medium">Orders</th><th className="px-4 py-3 font-medium">Credits</th><th className="px-4 py-3 font-medium">Joined</th></tr>
          </thead>
          <tbody className="divide-y divide-[var(--line)]">
            {(profiles ?? []).map((p) => (
              <tr key={p.id}>
                <td className="px-4 py-3">{p.email}</td>
                <td className="px-4 py-3 text-fg-muted">{p.display_name ?? "—"}</td>
                <td className="px-4 py-3">{p.role === "admin" ? <Badge tone="progress">admin</Badge> : <span className="text-fg-muted">user</span>}</td>
                <td className="px-4 py-3">{p.order_count}</td>
                <td className="px-4 py-3"><div className="flex flex-wrap items-center gap-3"><span className="w-12">{Number(p.balance).toLocaleString("en-US")}</span><AdjustCredits userId={p.id} /></div></td>
                <td className="px-4 py-3 text-fg-muted">{formatDate(p.created_at)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Pagination base="/admin/users" params={{ q }} page={page} total={count ?? 0} size={size} />
    </>
  );
}
