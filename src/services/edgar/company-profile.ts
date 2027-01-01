/** @fileoverview Sparse filer metadata on SEC submissions. @module services/edgar/company-profile */
import { isRecord } from '@cyanheads/mcp-ts-core/utils';
import type { SubmissionsResponse } from './types.js';

function present(value: unknown): string | undefined {
  return typeof value === 'string' ? value.trim() || undefined : undefined;
}

function calendarDate(value: unknown): string | undefined {
  return present(value)?.match(/^(\d{4}-\d{2}-\d{2})(?:T|$)/)?.[1];
}

function businessAddress(addresses: unknown): string | undefined {
  if (!isRecord(addresses) || !isRecord(addresses.business)) return;
  const a = addresses.business;
  const region =
    present(a.foreignStateTerritory) ??
    present(a.stateOrCountryDescription) ??
    present(a.stateOrCountry);
  const locality = [region, present(a.zipCode)].filter(Boolean).join(' ');
  const country = present(a.country);
  return (
    [
      present(a.street1),
      present(a.street2),
      present(a.city),
      locality,
      country === region ? undefined : country,
    ]
      .filter(Boolean)
      .join(', ') || undefined
  );
}

/** SEC records overlapping name intervals. Keep its order and the written calendar dates. */
export function companyProfile(
  feed: Pick<SubmissionsResponse, 'addresses' | 'phone' | 'ein' | 'category' | 'formerNames'>,
) {
  const names = Array.isArray(feed.formerNames)
    ? feed.formerNames.flatMap((entry: unknown) => {
        if (!isRecord(entry)) return [];
        const name = present(entry.name);
        return name ? [{ name, from: calendarDate(entry.from), to: calendarDate(entry.to) }] : [];
      })
    : [];
  const ein = present(feed.ein)?.replaceAll('-', '');
  return {
    former_names: names.length ? names : undefined,
    filer_category:
      present(feed.category)
        ?.split(/<br\s*\/?>/i)
        .map(present)
        .filter(Boolean)
        .join(', ') || undefined,
    business_address: businessAddress(feed.addresses),
    phone: present(feed.phone),
    ein:
      ein && /^\d{9}$/.test(ein) && ein !== '000000000'
        ? `${ein.slice(0, 2)}-${ein.slice(2)}`
        : undefined,
  };
}
