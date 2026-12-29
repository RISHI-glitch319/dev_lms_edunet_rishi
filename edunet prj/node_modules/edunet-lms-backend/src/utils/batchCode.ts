/**
 * Derives a short uppercase batch-code prefix from a program name when none is supplied.
 * Examples:
 *   "Skills4Future — Foundation Course" -> "S4F"
 *   "AICTE Virtual Internship"          -> "AICTE"
 *   "Faculty Development (FDP)"         -> "FDP"
 */
export const deriveProgramPrefix = (programName: string): string => {
  const lower = programName.toLowerCase();
  if (lower.includes("skills4future") && lower.includes("fdp")) return "FDP";
  if (lower.includes("skills4future")) return "S4F";
  if (lower.includes("aicte")) return "AICTE";

  const parenMatch = programName.match(/\(([A-Za-z0-9]{2,6})\)/);
  if (parenMatch) return parenMatch[1].toUpperCase();

  const words = programName
    .replace(/[^A-Za-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean);

  if (words.length === 1) {
    return words[0].slice(0, 5).toUpperCase();
  }
  const acronym = words
    .slice(0, 4)
    .map((w) => w[0])
    .join("")
    .toUpperCase();
  return acronym.length >= 2 ? acronym : "BAT";
};

export const formatBatchCode = (prefix: string, year: number, seq: number): string => {
  return `${prefix.toUpperCase()}-${year}-${String(seq).padStart(3, "0")}`;
};
