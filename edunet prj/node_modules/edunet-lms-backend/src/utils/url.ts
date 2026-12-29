/** Checks that a string is a valid http:// or https:// URL (blocks javascript:, data:, etc.). */
export const isSafeHttpUrl = (value: string): boolean => {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
};
