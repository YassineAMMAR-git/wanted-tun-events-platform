"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import type { ContentTranslations } from "@/db/schema";
import { TranslationFields } from "@/components/translation-fields";

type Props = {
  /** Libellé du champ « prix » (différent selon le type d'activité). */
  priceLabel: string;
  /** Prix en euros, tel qu'il s'affiche dans le champ (« 25.00 »). */
  defaultPrice?: string;
  defaultTicketUrl?: string | null;
  defaultPriceText?: string | null;
  translations?: ContentTranslations<string> | null;
};

/**
 * Prix de l'activité et billetterie externe. La case « Billetterie externe » active le lien de billetterie et la
 * description du prix (affichée à la place du prix, ex. « À partir de 30 € »), et désactive le prix : un champ
 * désactivé n'est pas envoyé, le prix enregistré reste donc inchangé.
 */
export function ExternalTicketFields({ priceLabel, defaultPrice = "0", defaultTicketUrl, defaultPriceText, translations }: Props) {
  const t = useTranslations("admin.externalTicket");
  const [external, setExternal] = useState(Boolean(defaultTicketUrl));

  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <div className="sm:col-span-2">
        <label className="flex items-center gap-2 text-sm font-semibold text-zinc-800">
          <input
            type="checkbox"
            name="externalTicket"
            checked={external}
            onChange={(event) => setExternal(event.target.checked)}
            className="h-4 w-4"
          />
          {t("toggle")}
        </label>
        <p className="mt-1 text-xs text-zinc-500">{t("toggleHint")}</p>
      </div>
      <div>
        <label className="label" htmlFor="price">
          {priceLabel}
        </label>
        <input
          id="price"
          name="price"
          type="number"
          step="0.01"
          min={0}
          defaultValue={defaultPrice}
          disabled={external}
          className="input disabled:cursor-not-allowed disabled:opacity-50"
        />
        {external ? <p className="mt-1 text-xs text-zinc-500">{t("priceDisabled")}</p> : null}
      </div>
      <div>
        <label className="label" htmlFor="ticketUrl">
          {t("url")}
        </label>
        <input
          id="ticketUrl"
          name="ticketUrl"
          type="url"
          maxLength={500}
          defaultValue={defaultTicketUrl ?? ""}
          placeholder="https://…"
          required={external}
          disabled={!external}
          className="input disabled:cursor-not-allowed disabled:opacity-50"
          dir="ltr"
        />
        <p className="mt-1 text-xs text-zinc-500">{t("urlHint")}</p>
      </div>
      <div className={`sm:col-span-2 ${external ? "" : "opacity-50"}`}>
        <TranslationFields
          values={{ priceText: defaultPriceText }}
          translations={translations}
          fields={[
            {
              name: "priceText",
              label: t("priceText"),
              maxLength: 160,
              placeholder: t("priceTextPlaceholder"),
              disabled: !external,
            },
          ]}
        />
        <p className="mt-1 text-xs text-zinc-500">{t("priceTextHint")}</p>
      </div>
    </div>
  );
}
