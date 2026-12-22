import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { assertNameRule } from "../_shared/name_rule.ts";
import { generate } from "./gen_templates.ts";
import { render } from "./render.ts";
import { TEMPLATES } from "./templates.gen.ts";

Deno.test("templates.gen.ts is up to date (run gen_templates.ts)", async () => {
  assertEquals(await Deno.readTextFile(new URL("templates.gen.ts", import.meta.url)), await generate());
});

const data = {
  Token: "482913",
  Email: "driver@example.org",
  SiteURL: "https://office.example",
  Data: { invited_to_ja: "北野バス", invited_to_en: "Kitano Bus" },
};

for (const [name, template] of Object.entries(TEMPLATES)) {
  Deno.test(`${name}: both parts render completely`, () => {
    for (const html of [true, false]) {
      const out = render(html ? template.html : template.text, data, html);
      assert(!out.includes("{{") && !out.includes("}}"), "no template actions left");
      assertStringIncludes(out, "driver@example.org");
      assertStringIncludes(out, "https://buspilot.org");
    }
    const text = render(template.text, data, false);
    assert(!/<[a-z]/i.test(text), "no HTML in the plain-text part");
    assert(text.startsWith("Buspilot"), "the plain-text part starts with the heading");
  });

  Deno.test(`${name}: Japanese texts write Buspilot, without spaces around it (#352)`, () => {
    for (const part of [template.subject, template.html, template.text]) assertNameRule(render(part, data, false));
  });
}

Deno.test("magic_link: the code in both parts", () => {
  assertStringIncludes(render(TEMPLATES.magic_link.html, data, true), ">482913</td>");
  assertStringIncludes(render(TEMPLATES.magic_link.text, data, false), "\n482913\n");
});

Deno.test("invite: the operator name and Office address in both parts", () => {
  for (const html of [true, false]) {
    const out = render(html ? TEMPLATES.invite.html : TEMPLATES.invite.text, data, html);
    assertStringIncludes(out, "「北野バス」の");
    assertStringIncludes(out, "of Kitano Bus.");
    assertStringIncludes(out, "https://office.example");
  }
  const noName = render(TEMPLATES.invite.text, { ...data, Data: {} }, false);
  assertStringIncludes(noName, "\nスタッフとして、Buspilotに追加されました。");
  assertStringIncludes(noName, "as a staff member.");
});
