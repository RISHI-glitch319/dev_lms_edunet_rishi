/** Fixed option lists for the admin forms. Swap for API lists if the backend adds them. */

export const YEARS = [1, 2, 3, 4].map((y) => ({ value: y, label: `Year ${y}` }));

export const BRANCHES = [
  "Computer Science", "Information Technology", "Electronics & Communication", "Electrical", "Mechanical",
  "Civil", "Chemical", "AI & Data Science", "Biotechnology", "Diploma (any)",
].map((b) => ({ value: b, label: b }));

/** Certificate template ids are assumed — confirm the real ids with the backend. */
export const CERT_TEMPLATES = [
  { value: "cert-standard", label: "Standard completion" },
  { value: "cert-merit", label: "Merit (with grade)" },
  { value: "cert-cobranded", label: "Co-branded with sponsor" },
];

export const INDIAN_STATES = [
  "Andhra Pradesh", "Arunachal Pradesh", "Assam", "Bihar", "Chhattisgarh", "Goa", "Gujarat", "Haryana",
  "Himachal Pradesh", "Jharkhand", "Karnataka", "Kerala", "Madhya Pradesh", "Maharashtra", "Manipur",
  "Meghalaya", "Mizoram", "Nagaland", "Odisha", "Punjab", "Rajasthan", "Sikkim", "Tamil Nadu", "Telangana",
  "Tripura", "Uttar Pradesh", "Uttarakhand", "West Bengal",
  "Andaman and Nicobar Islands", "Chandigarh", "Dadra and Nagar Haveli and Daman and Diu", "Delhi",
  "Jammu and Kashmir", "Ladakh", "Lakshadweep", "Puducherry",
];

const dateFmt = new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

/** "2026-01-12" → "12 Jan 2026". Dates are calendar dates, so they're read as UTC to avoid a day shift. */
export function formatDate(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso.length === 10 ? `${iso}T00:00:00Z` : iso);
  return Number.isNaN(d.getTime()) ? iso : dateFmt.format(d);
}

/** "14:30" → "2:30 PM". Returns "—" when empty. */
export function formatTime(hhmm: string | null | undefined): string {
  if (!hhmm) return "—";
  const match = /^(\d{2}):(\d{2})$/.exec(hhmm.trim());
  if (!match) return hhmm;
  const h = Number(match[1]);
  const m = match[2];
  if (h < 0 || h > 23) return hhmm;
  const period = h >= 12 ? "PM" : "AM";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${m} ${period}`;
}
