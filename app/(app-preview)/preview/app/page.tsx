import { DashboardView } from "@/components/dashboard/dashboard-view";
import { demoBalance, demoEmail, demoName, demoOrders, demoPath, demoPendingClaims } from "./demo";

/** The signed-in overview with a made-up account. ?state=used shows today's free report as used. */
export default async function AppPreviewOverview({ searchParams }: PageProps<"/preview/app">) {
  const { state } = await searchParams;
  return (
    <DashboardView
      email={demoEmail}
      displayName={demoName}
      credits={demoBalance}
      dailyReport={state === "unavailable" ? { mode: "unavailable" } : { mode: "account", remaining: state === "used" ? 0 : 1, unlimited: state === "owner" }}
      orders={demoOrders}
      pendingClaims={demoPendingClaims}
      links={{ settings: demoPath.settings, orders: demoPath.orders, order: demoPath.order }}
      reportHref="/preview/app/reports/new"
      preview
    />
  );
}
