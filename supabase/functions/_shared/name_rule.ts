// Test helper: how the Japanese part of our emails writes the name (#352).
// The Latin name, as in the apps and on the website, with no spaces around it;
// the katakana only next to the logo and in the signature line.

import { assert } from "@std/assert";

const JA = "[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}]";
const SPACED = new RegExp(`${JA} Buspilot|Buspilot(?: Crew| Office)? ${JA}`, "u");

export function assertNameRule(text: string) {
  const rest = text.replaceAll("Buspilot · バスパイロット", "").replaceAll("バスパイロット · Buspilot", "");
  assert(!rest.includes("バスパイロット"), "write Buspilot, not the katakana");
  const spaced = SPACED.exec(rest);
  assert(!spaced, `no space between the name and Japanese text: ${spaced?.[0]}`);
}
