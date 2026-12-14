import { InputError, isPlainObject } from "./dataset.js";
import { logDrillFault } from "./drills.js";
import type { DatasetCase } from "./types.js";

export const DEFAULT_ALLOWED_HOSTS = [
  "127.0.0.1",
  "localhost",
  "::1",
  "*.svc",
  "*.svc.cluster.local",
  "*.n8n",
  "*.eval-gate",
] as const;

export function getAllowedHosts(
  envVal = process.env.EVAL_ALLOWED_HOSTS,
): string[] {
  if (typeof envVal === "string" && envVal.trim().length > 0) {
    const parsed = envVal
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter((s) => s.length > 0);
    if (parsed.length > 0) {
      return parsed;
    }
  }
  return [...DEFAULT_ALLOWED_HOSTS];
}

export function isHostAllowed(
  hostname: string,
  patterns: readonly string[],
): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (normalized.length === 0) {
    return false;
  }
  for (const rawPattern of patterns) {
    const pattern = rawPattern.trim().toLowerCase();
    if (pattern.length === 0) {
      continue;
    }
    if (pattern.startsWith("*.")) {
      const suffix = pattern.slice(1);
      if (normalized.endsWith(suffix) && normalized.length > suffix.length) {
        return true;
      }
    } else if (normalized === pattern) {
      return true;
    }
  }
  return false;
}

export function assertEndpointAllowed(
  endpoint: string,
  allowedHosts?: readonly string[],
): URL {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new InputError(`Invalid --endpoint URL "${endpoint}"`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new InputError(`Unsupported --endpoint protocol "${url.protocol}"`);
  }

  const patterns = allowedHosts ? [...allowedHosts] : getAllowedHosts();
  if (!isHostAllowed(url.hostname, patterns)) {
    throw new InputError(
      `egress_blocked: endpoint host "${url.hostname}" is not in EVAL_ALLOWED_HOSTS (${patterns.join(", ")})`,
    );
  }

  return url;
}

const SAFE_EMAIL_EXACT_DOMAINS = new Set([
  "example.com",
  "example.org",
  "example.net",
]);

const SAFE_EMAIL_SUFFIXES = [
  ".example.com",
  ".example.org",
  ".example.net",
  ".test",
  ".invalid",
  ".example",
] as const;

function isSyntheticEmailDomain(domain: string): boolean {
  const lower = domain.trim().toLowerCase();
  if (SAFE_EMAIL_EXACT_DOMAINS.has(lower)) {
    return true;
  }
  return SAFE_EMAIL_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

const EMAIL_RE =
  /\b[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)\b/g;

const NUMERIC_SPAN_RE =
  /(?<![A-Za-z0-9])(?:\+?\s*[\d(][\d\s.\-()+]*\d\)?)(?![A-Za-z0-9])/g;

const DIGIT_GROUP_RE = /(?:\+\s*)?\(?\d+\)?/g;

const ISO_DATE_RE = /\b(?:19|20)\d{2}-\d{2}-\d{2}\b/g;

const EXTENSION_SUFFIX_RE =
  /(?<=\d)\s*(?:(?:[;,]\s*)?(?:ext\.?|extension|x)\s*[=:#]?\s*\d{1,6}\b|\(\s*(?:ext\.?|extension|x)\s*[=:#]?\s*\d{1,6}\s*\))/gi;

// Exact Ofcom UK drama/fiction reserved ranges
const UK_DRAMA_RANGES: readonly RegExp[] = [
  /^07700900\d{3}$/, // 07700 900000 - 900999
  /^01632960\d{3}$/, // 01632 960000 - 960999
  /^02079460\d{3}$/, // 020 7946 0000 - 0999
  /^02920180\d{3}$/, // 029 2018 0000 - 0999
  /^02896496\d{3}$/, // 028 9649 6000 - 6999
  /^011[3-8]4960\d{3}$/, // 0113-0118 496 0000 - 0999
  /^01[2-6]14960\d{3}$/, // 0121/0131/0141/0151/0161 496 0000 - 0999
];

function isUkDramaNumber(nationalUkDigits: string): boolean {
  return UK_DRAMA_RANGES.some((re) => re.test(nationalUkDigits));
}

function isUsFictionNumber(tenDigitNanp: string): boolean {
  return (
    tenDigitNanp.slice(3, 6) === "555" &&
    /^01\d{2}$/.test(tenDigitNanp.slice(6, 10))
  );
}

type PhoneCandidateKind = "none" | "synthetic" | "real";

function classifyPhoneCandidate(raw: string): PhoneCandidateKind {
  const trimmed = raw.trim();
  const hasPlus = trimmed.startsWith("+");
  const normalized = hasPlus
    ? trimmed.replace(/^\+\s*44[\s.\-()]*\(?0\)?/, "+44")
    : trimmed;
  const digits = normalized.replace(/\D/g, "");

  // UK +44 / 44 international format
  if (digits.startsWith("44")) {
    if (
      (digits[2] === "7" && digits.length === 12) ||
      ((digits[2] === "1" || digits[2] === "2") &&
        (digits.length === 11 || digits.length === 12))
    ) {
      const national = `0${digits.slice(2)}`;
      return isUkDramaNumber(national) ? "synthetic" : "real";
    }
  }

  // UK national format (07 mobiles: 11 digits; 01/02 landlines: 10-11 digits)
  if (!hasPlus) {
    if (
      /^07\d{9}$/.test(digits) ||
      /^0[12]\d{8,9}$/.test(digits)
    ) {
      return isUkDramaNumber(digits) ? "synthetic" : "real";
    }
  }

  // US/NANP (+1/1 + 10 digits, or bare 10 digits without '+')
  let usTen: string | null = null;
  if (digits.length === 11 && digits.startsWith("1")) {
    usTen = digits.slice(1);
  } else if (digits.length === 10 && !hasPlus) {
    usTen = digits;
  }

  if (usTen && /^[2-9]\d{2}[2-9]\d{6}$/.test(usTen)) {
    return isUsFictionNumber(usTen) ? "synthetic" : "real";
  }

  return "none";
}

interface DigitGroupToken {
  start: number;
  end: number;
  digitCount: number;
  hasPlus: boolean;
}

function hasNonSyntheticPhoneInSpan(span: string): boolean {
  DIGIT_GROUP_RE.lastIndex = 0;
  const tokens: DigitGroupToken[] = [];
  for (const match of span.matchAll(DIGIT_GROUP_RE)) {
    const start = match.index ?? 0;
    const text = match[0];
    const digitCount = text.replace(/\D/g, "").length;
    if (digitCount > 0) {
      tokens.push({
        start,
        end: start + text.length,
        digitCount,
        hasPlus: text.startsWith("+"),
      });
    }
  }

  let i = 0;
  while (i < tokens.length) {
    let sum = 0;
    let maxJ = i - 1;
    for (let j = i; j < tokens.length; j++) {
      if (j > i && tokens[j].hasPlus) {
        break;
      }
      sum += tokens[j].digitCount;
      if (sum > 13) {
        break;
      }
      maxJ = j;
    }

    let matchedSyntheticEnd = -1;
    let runningSum = 0;
    const prefixSums: number[] = [];
    for (let j = i; j <= maxJ; j++) {
      runningSum += tokens[j].digitCount;
      prefixSums.push(runningSum);
    }

    for (let j = maxJ; j >= i; j--) {
      const windowDigits = prefixSums[j - i];
      if (windowDigits < 10) {
        continue;
      }
      const candidate = span.slice(tokens[i].start, tokens[j].end);
      const kind = classifyPhoneCandidate(candidate);
      if (kind === "real") {
        return true;
      }
      if (kind === "synthetic") {
        matchedSyntheticEnd = j;
        break;
      }
    }

    if (matchedSyntheticEnd >= i) {
      i = matchedSyntheticEnd + 1;
    } else {
      i++;
    }
  }

  return false;
}

export function collectStrings(value: unknown): string[] {
  if (typeof value === "string") {
    return [value];
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return [String(value)];
  }
  if (Array.isArray(value)) {
    const out: string[] = [];
    for (const item of value) {
      out.push(...collectStrings(item));
    }
    return out;
  }
  if (isPlainObject(value)) {
    const out: string[] = [];
    for (const [k, v] of Object.entries(value)) {
      out.push(k);
      out.push(...collectStrings(v));
    }
    return out;
  }
  return [];
}

function detectPersonalDataKind(text: string): string | null {
  EMAIL_RE.lastIndex = 0;
  for (const match of text.matchAll(EMAIL_RE)) {
    const domain = match[1];
    if (domain && !isSyntheticEmailDomain(domain)) {
      return "email";
    }
  }

  const scrubbed = text
    .replace(ISO_DATE_RE, " ")
    .replace(EXTENSION_SUFFIX_RE, " ");
  NUMERIC_SPAN_RE.lastIndex = 0;
  for (const match of scrubbed.matchAll(NUMERIC_SPAN_RE)) {
    if (hasNonSyntheticPhoneInSpan(match[0])) {
      return "phone";
    }
  }

  return null;
}

export function assertSyntheticDataset(
  cases: readonly DatasetCase[],
  allowPersonalData = false,
): void {
  if (allowPersonalData) {
    logDrillFault(
      "allow_personal_data",
      "synthetic-data guard bypassed via --allow-personal-data",
    );
    return;
  }

  for (const c of cases) {
    const idKind = detectPersonalDataKind(c.id);
    if (idKind !== null) {
      throw new InputError(
        `personal_data_blocked: case "${c.id}" case_id appears to contain personal data (${idKind}); use synthetic data or pass --allow-personal-data for drills`,
      );
    }
    const strings = collectStrings(c.input);
    for (const str of strings) {
      const kind = detectPersonalDataKind(str);
      if (kind !== null) {
        throw new InputError(
          `personal_data_blocked: case "${c.id}" input appears to contain personal data (${kind}); use synthetic data or pass --allow-personal-data for drills`,
        );
      }
    }
  }
}
