import Link from "next/link";
import type { ReactNode } from "react";
import { getTranslations } from "next-intl/server";
import { canManage, requireStaff } from "@/lib/auth";
import { ensureSeeded } from "@/lib/seed";

export const dynamic = "force-dynamic";

const links = [
  { href: "/admin", key: "dashboard", icon: "📊" },
  { href: "/admin/clients", key: "clients", icon: "👥" },
  { href: "/admin/carrousel", key: "carousel", icon: "🖼️" },
  { href: "/admin/categories", key: "categories", icon: "🗂️" },
  { href: "/admin/activites", key: "activities", icon: "🎯" },
  { href: "/admin/seances", key: "sessions", icon: "🗓️" },
  { href: "/admin/abonnements", key: "plans", icon: "💳" },
  { href: "/admin/paiements", key: "payments", icon: "💶" },
  { href: "/admin/notifications", key: "notifications", icon: "✉️" },
  { href: "/admin/equipe", key: "team", icon: "🧑‍🏫" },
] as const;

/** Un coach ne voit que ses séances (et chaque page vérifie elle-même les droits : voir src/lib/auth/permissions.ts). */
const coachLinks = [{ href: "/admin/seances", key: "sessions", icon: "🗓️" }] as const;

export default async function AdminLayout({ children }: { children: ReactNode }) {
  await ensureSeeded();
  const admin = await requireStaff();
  const t = await getTranslations("admin");
  const tStatus = await getTranslations("status");
  const menu = canManage(admin) ? links : coachLinks;

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <p className="eyebrow">{t("eyebrow")}</p>
          <h1 className="mt-1 text-2xl font-black text-zinc-900">{t("title")}</h1>
        </div>
        <p className="text-sm text-zinc-600">
          {t("connectedAs", { name: `${admin.firstName} ${admin.lastName}` })} · {tStatus(`role.${admin.role}`)}
        </p>
      </div>

      <nav className="scroll-x">
        <ul className="flex min-w-max gap-2">
          {menu.map((link) => (
            <li key={link.href}>
              <Link
                href={link.href}
                className="flex items-center gap-1.5 rounded-full border border-zinc-200 bg-white px-3 py-1.5 text-sm font-medium text-zinc-800 transition hover:border-amber-300 hover:bg-amber-50 hover:text-gold-dark"
              >
                <span>{link.icon}</span>
                {t(`nav.${link.key}`)}
              </Link>
            </li>
          ))}
        </ul>
      </nav>

      {children}
    </div>
  );
}
