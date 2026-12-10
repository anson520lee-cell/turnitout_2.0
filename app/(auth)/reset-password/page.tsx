import type { Metadata } from "next";
import { ResetForm } from "@/components/auth/auth-forms";
import { redirect } from "next/navigation";
import { getSessionUser } from "@/lib/auth/session";

export const metadata: Metadata = { title: "New password" };

export default async function Page() {
  if (!(await getSessionUser())) redirect("/forgot-password");
  return <ResetForm />;
}
