import { assertEquals, assertThrows } from "@std/assert";
import { render, type TemplateData } from "./render.ts";

const data: TemplateData = {
  Token: "123456",
  Email: "a@example.org",
  SiteURL: "https://office.example",
  Data: { invited_to_ja: "北野<バス>", invited_to_en: "" },
};

Deno.test("values, escaped in HTML only", () => {
  assertEquals(
    render("{{ .Token }} {{ .Email }} {{ .SiteURL }}", data, true),
    "123456 a@example.org https://office.example",
  );
  assertEquals(render("{{ .Data.invited_to_ja }}", data, true), "北野&#60;バス&#62;");
  assertEquals(render("{{ .Data.invited_to_ja }}", data, false), "北野<バス>");
});

Deno.test("with: shown only for a non-empty string", () => {
  const src = "[{{ with .Data.invited_to_ja }}of {{ . }}{{ end }}][{{ with .Data.invited_to_en }}x{{ end }}]" +
    "[{{ with .Data.missing }}y{{ end }}]";
  assertEquals(render(src, data, false), "[of 北野<バス>][][]");
});

Deno.test("comments and trim markers", () => {
  assertEquals(render("{{- /* note */ -}}\n  <p>{{ .Token }}</p>", data, true), "<p>123456</p>");
  assertEquals(render("a   {{- .Token -}}   b", data, true), "a123456b");
});

Deno.test("unknown actions and unbalanced blocks throw", () => {
  assertThrows(() => render("{{ .Password }}", data, true));
  assertThrows(() => render("{{ if .Token }}x{{ end }}", data, true));
  assertThrows(() => render("{{ .Data.x | html }}", data, true));
  assertThrows(() => render("{{ with .Token }}x", data, true));
  assertThrows(() => render("x{{ end }}", data, true));
  assertThrows(() => render("{{ . }}", data, true));
  assertThrows(() => render("{{ /* open }}", data, true));
  // also inside a block that is not shown
  assertThrows(() => render("{{ with .Data.missing }}{{ .Foo }}{{ end }}", data, true));
});

Deno.test("trim markers keep the full-width space, as in Go", () => {
  assertEquals(render("{{ .Token -}}\n\u3000x", data, false), "123456\u3000x");
});
