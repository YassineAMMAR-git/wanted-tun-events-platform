import { requireAdmin } from "@/lib/auth";
import { listAdminClients } from "@/lib/queries";
import { buildXlsx, type XlsxColumn } from "@/lib/xlsx";

export const dynamic = "force-dynamic";

type ClientRow = Awaited<ReturnType<typeof listAdminClients>>[number];

const COLUMNS: XlsxColumn<ClientRow>[] = [
  { header: "Nom", width: 20, value: (row) => row.user.lastName },
  { header: "Prénom", width: 18, value: (row) => row.user.firstName },
  { header: "E-mail", width: 32, value: (row) => row.user.email },
  { header: "Téléphone", width: 18, value: (row) => row.user.phone ?? "" },
  { header: "Ville", width: 18, value: (row) => row.user.city ?? "" },
  { header: "Rôle", width: 14, value: (row) => (row.user.role === "admin" ? "Administrateur" : "Client") },
  { header: "E-mail confirmé", width: 16, value: (row) => (row.user.emailVerifiedAt ? "Oui" : "Non") },
  { header: "Langue", width: 10, value: (row) => row.user.locale },
  { header: "Abonnements", width: 13, value: (row) => row.subscriptions, format: "count" },
  { header: "Dont actifs", width: 12, value: (row) => row.active, format: "count" },
  { header: "Billets payés", width: 13, value: (row) => row.tickets, format: "count" },
  { header: "Dépensé (€)", width: 14, value: (row) => row.spentCents / 100, format: "money" },
  { header: "Séances suivies", width: 15, value: (row) => row.attendances, format: "count" },
  { header: "Inscrit le", width: 18, value: (row) => row.user.createdAt, format: "date" },
  { header: "Notes", width: 40, value: (row) => row.user.notes ?? "" },
];

/**
 * Export Excel de la liste des clients.
 *
 * Les mêmes filtres que la page `/admin/clients` sont acceptés : le fichier
 * contient donc exactement les lignes affichées, dans le même ordre.
 * `requireAdmin()` protège l'accès — le fichier contient des données personnelles.
 * En-tête figé et filtres Excel sur l'en-tête : le fichier reste exploitable tel quel.
 */
export async function GET(request: Request) {
  await requireAdmin();

  const params = new URL(request.url).searchParams;
  const rows = await listAdminClients({
    q: params.get("q") ?? undefined,
    role: params.get("role") ?? undefined,
    verifie: params.get("verifie") ?? undefined,
    abo: params.get("abo") ?? undefined,
    tri: params.get("tri") ?? undefined,
  });

  const file = buildXlsx({ sheetName: "Clients", creator: "WANTED TUN EVENTS", columns: COLUMNS, rows });
  const stamp = new Date().toISOString().slice(0, 10);

  return new Response(file.slice().buffer, {
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="clients-wanted-tun-${stamp}.xlsx"`,
      "Cache-Control": "no-store",
    },
  });
}
