import { canSeeRevenue, requireBackOffice } from "@/lib/auth";
import { listAdminClients } from "@/lib/queries";
import { buildXlsx, type XlsxColumn } from "@/lib/xlsx";

export const dynamic = "force-dynamic";

type ClientRow = Awaited<ReturnType<typeof listAdminClients>>[number];

const ROLE_LABELS = { client: "Client", admin: "Administrateur", manager: "Manager", coach: "Coach" } as const;

/** Colonne réservée à l'administrateur : le manager ne voit pas le chiffre d'affaires. */
const SPENT_HEADER = "Dépensé (€)";

const COLUMNS: XlsxColumn<ClientRow>[] = [
  { header: "Nom", width: 20, value: (row) => row.user.lastName },
  { header: "Prénom", width: 18, value: (row) => row.user.firstName },
  { header: "E-mail", width: 32, value: (row) => row.user.email },
  { header: "Téléphone", width: 18, value: (row) => row.user.phone ?? "" },
  { header: "Ville", width: 18, value: (row) => row.user.city ?? "" },
  { header: "Rôle", width: 14, value: (row) => ROLE_LABELS[row.user.role] },
  { header: "E-mail confirmé", width: 16, value: (row) => (row.user.emailVerifiedAt ? "Oui" : "Non") },
  { header: "Langue", width: 10, value: (row) => row.user.locale },
  { header: "Abonnements", width: 13, value: (row) => row.subscriptions, format: "count" },
  { header: "Dont actifs", width: 12, value: (row) => row.active, format: "count" },
  { header: "Billets payés", width: 13, value: (row) => row.tickets, format: "count" },
  { header: SPENT_HEADER, width: 14, value: (row) => row.spentCents / 100, format: "money" },
  { header: "Séances suivies", width: 15, value: (row) => row.attendances, format: "count" },
  { header: "Inscrit le", width: 18, value: (row) => row.user.createdAt, format: "date" },
  { header: "Notes", width: 40, value: (row) => row.user.notes ?? "" },
];

/**
 * Export Excel de la liste des clients.
 *
 * Les mêmes filtres que la page `/admin/clients` sont acceptés : le fichier
 * contient donc exactement les lignes affichées, dans le même ordre.
 * `requireBackOffice()` protège l'accès — le fichier contient des données personnelles.
 * En-tête figé et filtres Excel sur l'en-tête : le fichier reste exploitable tel quel.
 */
export async function GET(request: Request) {
  const viewer = await requireBackOffice();
  const revenue = canSeeRevenue(viewer);

  const params = new URL(request.url).searchParams;
  const rows = await listAdminClients({
    q: params.get("q") ?? undefined,
    role: params.get("role") ?? undefined,
    verifie: params.get("verifie") ?? undefined,
    abo: params.get("abo") ?? undefined,
    // Tri par montant dépensé : réservé à l'administrateur.
    tri: (revenue || params.get("tri") !== "depense" ? params.get("tri") : null) ?? undefined,
  });

  const file = buildXlsx({ sheetName: "Clients", creator: "WANTED TUN EVENTS", columns: revenue ? COLUMNS : COLUMNS.filter((column) => column.header !== SPENT_HEADER), rows });
  const stamp = new Date().toISOString().slice(0, 10);

  return new Response(file.slice().buffer, {
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="clients-wanted-tun-${stamp}.xlsx"`,
      "Cache-Control": "no-store",
    },
  });
}
