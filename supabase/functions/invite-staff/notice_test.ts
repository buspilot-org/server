// Unit tests for the notice to existing accounts (no SMTP).
import { assert, assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import { assertNameRule } from "../_shared/name_rule.ts";
import { addedNotice } from "./notice.ts";

const NAME = { ja: "北野デモ国際学校", en: "Kitano Demo School" };

Deno.test("driver: Crew app, no Office address, role and operator in both languages", () => {
  const n = addedNotice("a@example.org", "driver", NAME, "https://office.example.org/");
  assertEquals(n.subject, "Buspilotに追加されました / You have been added to Buspilot: Kitano Demo School");
  assertStringIncludes(n.text, "「北野デモ国際学校」の運転手として");
  assertStringIncludes(n.text, "as a driver of Kitano Demo School.");
  assertStringIncludes(n.text, "Buspilot Crew app");
  assert(
    !n.text.includes("Buspilot Office at") && !n.text.includes(" でBuspilot Office"),
    "no Office address for drivers",
  );
  assertStringIncludes(n.text, "(a@example.org)");
  assertStringIncludes(n.text, "「設定をやり直す」");
  assertStringIncludes(n.text, '"Set up again"');
  assert(n.text.indexOf("運転手") < n.text.indexOf("driver"), "Japanese first");
});

Deno.test("office staff: Office with its address, trailing slash removed", () => {
  const n = addedNotice("a@example.org", "editor", NAME, "https://office.example.org/");
  assertStringIncludes(n.text, "https://office.example.org でBuspilot Officeを開いて");
  assertStringIncludes(n.text, "Open Buspilot Office at https://office.example.org and sign in");
  assertStringIncludes(n.text, "編集者として");
  assertStringIncludes(n.text, "open Office again");
  assert(!n.text.includes("設定をやり直す"));
  assertStringIncludes(addedNotice("a@example.org", "owner", NAME, null).text, "as an owner of");
});

Deno.test("without an Office address or operator name", () => {
  const n = addedNotice("a@example.org", "owner", {}, null);
  assertEquals(n.subject, "Buspilotに追加されました / You have been added to Buspilot");
  assertStringIncludes(n.text, "\nオーナーとして、Buspilotに追加されました。".slice(1));
  assertStringIncludes(n.text, "Open Buspilot Office and sign in");
  assertStringIncludes(n.text, "You have been added to Buspilot as an owner.");
});

Deno.test("Japanese texts write Buspilot, without spaces around it (#352)", () => {
  for (const role of ["owner", "editor", "driver"] as const) {
    const n = addedNotice("a@example.org", role, NAME, "https://office.example.org/");
    for (const text of [n.subject, n.text]) assertNameRule(text);
  }
});

Deno.test("the name rule refuses the katakana names and spaces around the name", () => {
  const bad = ["バスパイロットに追加", "クルーを使って", "オフィスを開き", "Buspilot に追加", "を Buspilot"];
  bad.push("Buspilot Crew のアプリ", "Buspilot 「設定」", "、 Buspilotに", "Buspilot\u3000に");
  for (const text of bad) assertThrows(() => assertNameRule(text), Error, undefined, text);
  assertNameRule("Buspilotに追加 / Added to Buspilot\nバスパイロット · Buspilot · https://buspilot.org");
});
