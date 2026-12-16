/**
 * Postal addresses in the convention of their country — the admin-side
 * mirror of backend/src/utils/postalAddress.js, for previews that must read
 * like what the backend renders. A US address's city line is
 * "Denver, CO 80202", a UK one's "Glasgow G1 1AA"; everywhere else keeps
 * "LI-9494 Schaan".
 */

export function isUnitedStates(countryCode?: string | null): boolean {
  return String(countryCode || '').trim().toUpperCase() === 'US';
}

/** A business in the United Kingdom (ISO code GB; "UK" is accepted too). */
export function isUnitedKingdom(countryCode?: string | null): boolean {
  const cc = String(countryCode || '').trim().toUpperCase();
  return cc === 'GB' || cc === 'UK';
}

/** A business in Ireland (ISO code IE). */
export function isIreland(countryCode?: string | null): boolean {
  return String(countryCode || '').trim().toUpperCase() === 'IE';
}

interface CityLineParts {
  postalCode?: string | null;
  city?: string | null;
  state?: string | null;
  countryCode?: string | null;
}

/** The line under the street: "Denver, CO 80202" in the US, "Glasgow G1 1AA" in the UK, "LI-9494 Schaan" elsewhere. */
export function cityLine({ postalCode, city, state, countryCode }: CityLineParts): string {
  const pc = (postalCode || '').trim();
  const town = (city || '').trim();
  if (isUnitedKingdom(countryCode)) return [town, pc.toUpperCase()].filter(Boolean).join(' ');
  if (isIreland(countryCode)) {
    const county = (state || '').trim();
    return [town, county, pc.toUpperCase()].filter(Boolean).join(', ');
  }
  if (isUnitedStates(countryCode)) {
    const region = (state || '').trim();
    const stateZip = [region, pc].filter(Boolean).join(' ');
    return [town, stateZip].filter(Boolean).join(region ? ', ' : ' ');
  }
  const cc = (countryCode || '').trim().toUpperCase();
  return [cc && pc ? `${cc}-${pc}` : (pc || cc), town].filter(Boolean).join(' ');
}
