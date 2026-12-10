import type { Metadata } from "next";
import { OrdersView, ORDER_FILTERS } from "@/components/orders/orders-view";
import { listOrders } from "@/lib/data/user";
import { requireUser } from "@/lib/auth/session";
import { Pagination, pageNumber } from "@/components/ui/pagination";

export const metadata: Metadata = { title: "Orders" };

export default async function OrdersPage({ searchParams }: PageProps<"/orders">) {
  const [user, sp] = await Promise.all([requireUser("/orders"), searchParams]);
  const filter = ORDER_FILTERS.find(f => f.id === sp.filter)?.id ?? "all";
  const page = pageNumber(sp.page);
  const size = 40;
  const { orders, total, pendingClaims } = await listOrders(user.id, size, page, filter);
  return <>
    <OrdersView orders={orders} pendingClaims={pendingClaims} filter={filter} />
    <Pagination base="/orders" params={{ filter }} page={page} total={total} size={size} />
  </>;
}
