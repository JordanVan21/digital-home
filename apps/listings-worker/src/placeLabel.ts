const GOVERNMENT = / (unified government|consolidated government|metro government|metropolitan government|urban county)$/;
const KIND = / (city and borough|city|town|village|borough|municipality|CDP|zona urbana|comunidad)$/;

/**
 * A Gazetteer place name as a search box takes it: "San Jose city" + "CA" -> "San Jose, CA".
 * A consolidated government keeps its city part: "Nashville-Davidson metropolitan
 * government (balance)" -> "Nashville, TN".
 */
export function placeLabel(name: string, usps: string): string | null {
  let n = name.trim();
  const balance = n.endsWith(" (balance)");
  if (balance) n = n.slice(0, -" (balance)".length);
  let consolidated = GOVERNMENT.test(n);
  n = n.replace(GOVERNMENT, "");
  if (KIND.test(n)) n = n.replace(KIND, "");
  else if (balance) consolidated = true;
  if (consolidated) n = n.split(/[-/]/)[0]!;
  n = n.trim();
  return n ? `${n}, ${usps}` : null;
}
